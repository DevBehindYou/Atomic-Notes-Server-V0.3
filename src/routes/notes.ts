import { saveNoteMetadata, saveNoteMetadataBatch, type NoteMetadataEntry } from '../lib/noteMetadata.js';
import { archiveVault } from '../lib/vaultArchive.js';
import { directNotes } from '../lib/directNotes.js';
import { driveClient } from '../lib/googleDrive.js';
import { finishSync, findSync, openManualSync, openSync, recordSyncQuotaRefusal, recordSyncResult, settleAbandonedSyncs, type SyncOperation } from '../lib/syncOperation.js';
import { currentPerf, runWithPerf, timedDrive } from '../lib/perf.js';
import { effectiveNoteLimit } from '../lib/noteCapacity.js';
import { createHash } from 'node:crypto';
import { admitLogoutAttempt, findLogoutBatch, openLogoutBatch, settleLogoutBatch,
  completeLogoutAttempt, abortLogoutAttempt } from '../lib/logoutAttempt.js';
import { logoutBatchCost, logoutBatchSchema, LOGOUT_BOUNDS } from '../lib/logoutContract.js';
import { inspectLogoutRecovery, readLogoutRecoveryReceipts, commitLogoutRecovery } from '../lib/logoutRecovery.js';
import { readLogoutRecoveryBody } from '../lib/logoutRecoveryBody.js';
import { noteContentHash, resolveNoteImportance } from '../lib/contentHash.js';
import { acquireOperationLock } from '../lib/operationLock.js';
import { remoteNoteRowSchema } from '../types/noteWire.js';
import { mapConcurrent } from '../lib/concurrency.js';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { getDb as getCentralDb } from '../db/mongo.js';
import { claimBrowserQuotaRefusal } from '../db/browserStore.js';
import { collections, type NoteDoc } from '../db/collections.js';
import { requireAuth } from '../middleware/auth.js';
import { decryptToken, encryptToken } from '../lib/crypto.js';
import { createNoteFile, updateNoteFile, deleteNoteFile, getNoteFileContent, ensureAppFolders, isDriveNotFound, withDriveRetry,
  driveSession, type DriveCalls } from '../lib/googleDrive.js';
import { isInvalidGrant, refreshAccessToken } from '../lib/googleOAuth.js';
import { migrateAtomicFile, CorruptAtomicFileError } from '../types/atomicFile.js';
import { httpError } from '../lib/httpError.js';
import { logEvent } from '../lib/logs.js';
import { logoutSyncFromEnv } from '../lib/capabilities.js';

export type DriveAdapter = {
  createNoteFile: typeof createNoteFile;
  updateNoteFile: typeof updateNoteFile;
  deleteNoteFile: typeof deleteNoteFile;
  getNoteFileContent: typeof getNoteFileContent;
  ensureAppFolders?: typeof ensureAppFolders;
  /**
   * Builds one request's Drive calls for one user, sharing one client (see driveSession). Adapters
   * without it, such as test fixtures, are called through the token functions above.
   */
  forRequest?: (accessToken: string, refreshToken: string) => DriveCalls;
};

/** Protocol bound per request, independent of the account's purchased capacity. */
export const MAX_PUSH_ROWS = 100;
/**
 * Drive calls in flight at once within one request. Each write is ~1.5 s of waiting on Google, so they overlap
 * well: 21 notes take 3 rounds instead of 6. Google's per-user quota is far above this; a rate-limit answer is
 * retried with backoff (withDriveRetry).
 */
const DRIVE_CONCURRENCY = 8;
/** Rows per pull page. All of a page's Drive reads run at once, so a page costs one Drive round trip. */
const PULL_PAGE = 10;

// Legacy rows without a fingerprint retain the identity and flag checks.
function matchesNoteContent(note: NoteDoc, content: ReturnType<typeof migrateAtomicFile>) {
  return content.id === note._id && content.kind === note.kind && content.pinned === note.pinned &&
    !!content.important === !!note.important && content.encV === note.encV &&
    (!note.contentHash || noteContentHash({ ...content, enc_v: content.encV }) === note.contentHash);
}

export function createNotesRoute(drive: DriveAdapter = { createNoteFile, updateNoteFile, deleteNoteFile, getNoteFileContent,
  forRequest: driveSession }, options: {
    logoutSync?: boolean;
    auth?: MiddlewareHandler;
    browserStandard?: boolean;
    getDb?: typeof getCentralDb;
  } = {}) {
  const { browserStandard = false, auth = requireAuth, getDb = getCentralDb } = options;
  const browserPrimary = browserStandard ? { readPreference: 'primary' as const } : undefined;
  // Rollout is disabled until Server/App acceptance and deployment approval.
  const logoutSync = options.logoutSync ?? logoutSyncFromEnv();
  /**
   * One request's Drive calls for one user. Every call is timed so a slow request shows how much of it was
   * Google (see Server-Timing); rate limits and passing Google errors are retried with backoff inside the timing.
   */
  const driveCallsFor = (accessToken: string, refreshToken: string): DriveCalls => {
    const calls: DriveCalls = drive.forRequest?.(accessToken, refreshToken) ?? {
      createNoteFile: (parentId, name, content) => drive.createNoteFile(accessToken, refreshToken, parentId, name, content),
      updateNoteFile: (fileId, content) => drive.updateNoteFile(accessToken, refreshToken, fileId, content),
      deleteNoteFile: (fileId) => drive.deleteNoteFile(accessToken, refreshToken, fileId),
      getNoteFileContent: (fileId) => drive.getNoteFileContent(accessToken, refreshToken, fileId),
      ensureAppFolders: () => (drive.ensureAppFolders ?? ensureAppFolders)(accessToken, refreshToken),
    };
    const timed = <T>(call: () => Promise<T>) => timedDrive(() => withDriveRetry(call));
    return {
      createNoteFile: (parentId, name, content) => timed(() => calls.createNoteFile(parentId, name, content)),
      updateNoteFile: (fileId, content) => timed(() => calls.updateNoteFile(fileId, content)),
      deleteNoteFile: (fileId) => timed(() => calls.deleteNoteFile(fileId)),
      getNoteFileContent: (fileId) => timed(() => calls.getNoteFileContent(fileId)),
      ensureAppFolders: () => timed(() => calls.ensureAppFolders()),
    };
  };
  const notesRoute = new Hono();
  // Notes are written through /push only, where sync is charged and rate limited. The single-note REST writes
  // would be a way around both, so they are closed.
  const usePush = (c: Context) => c.json({ error: 'use_push', hint: 'Write notes through POST /notes/push.' }, 410);
  notesRoute.post('/', usePush);
  notesRoute.patch('/:id', usePush);
  // Completion replay is deliberately before normal live-session authentication:
  // a successful prior completion revoked this token. Only its own immutable
  // receipt is returned; a still-open attempt must pass live-session checks.
  notesRoute.post('/logout-attempt/complete', async c => {
    if (!logoutSync) return c.json({ error: 'logout_sync_unavailable' }, 404);
    const authorization = c.req.header('authorization');
    if (!authorization?.startsWith('Bearer ')) return c.json({ error: 'missing_token' }, 401);
    const token = authorization.slice(7), db = await getDb();
    const owner = await collections.sessions(db).findOne({ _id: createHash('sha256').update(token).digest('hex') }, { projection: { userId: 1 } });
    if (!owner) return c.json({ error: 'invalid_token' }, 401);
    const { attemptId } = z.object({ attemptId: z.guid() }).strict().parse(await c.req.json());
    const release = await acquireOperationLock(db, `notes:${owner.userId}`, 15000);
    try {
      const result = await completeLogoutAttempt(db, owner.userId, token, attemptId);
      return c.json({ ok: true, attemptId: result.attemptId, state: result.state });
    } finally { await release(); }
  });
  notesRoute.use('*', auth);
  // IDs only, scoped to this account. Tombstones count as present so a
  // missing-cloud repair cannot turn a remote deletion into a new note.
  if (!browserStandard) notesRoute.post('/manual-inventory', async c => {
    const { ids } = z.object({ ids: z.array(z.guid()).max(250) }).strict().parse(await c.req.json());
    const db = await getDb();
    const present = new Set((await collections.notes(db).find({ userId: c.get('userId'), _id: { $in: ids } },
      { projection: { _id: 1 }, readPreference: 'primary' }).toArray()).map(n => n._id));
    return c.json({ version: 1, missing: ids.filter(id => !present.has(id)) });
  });
  // Advisory reads must precede legacy write-lock/reconciliation middleware.
  // No abandoned operation is settled, no wallet initialized, no session touched.
  notesRoute.post('/logout-attempt/recovery-status', async c => {
    if (!logoutSync) return c.json({ error: 'logout_sync_unavailable' }, 404);
    const { attemptId, previousSessionHash, batches } = z.object({ attemptId: z.guid(),
      previousSessionHash: z.string().regex(/^[a-f0-9]{64}$/),
      batches: z.array(logoutBatchSchema).min(1).max(LOGOUT_BOUNDS.batches) }).strict()
      .parse(await readLogoutRecoveryBody(c.req.raw));
    return c.json(await inspectLogoutRecovery(await getDb(), c.get('userId'), c.get('sessionToken'),
      attemptId, previousSessionHash, batches));
  });
  // Separate whitelist of immutable receipts; inspection cannot close/adopt an
  // attempt. This also precedes the legacy write/reconciliation middleware.
  notesRoute.post('/logout-attempt/recovery-receipts', async c => {
    if (!logoutSync) return c.json({ error: 'logout_sync_unavailable' }, 404);
    const { attemptId, previousSessionHash, batches } = z.object({ attemptId: z.guid(),
      previousSessionHash: z.string().regex(/^[a-f0-9]{64}$/),
      batches: z.array(logoutBatchSchema).min(1).max(LOGOUT_BOUNDS.batches) }).strict()
      .parse(await readLogoutRecoveryBody(c.req.raw));
    return c.json(await readLogoutRecoveryReceipts(await getDb(), c.get('userId'), c.get('sessionToken'),
      attemptId, previousSessionHash, batches));
  });
  // Deliberately before legacy reconciliation: missing/pending receipts must
  // refuse recovery rather than settle/refund abandoned work as a side effect.
  notesRoute.post('/logout-attempt/recovery-commit', async c => {
    if (!logoutSync) return c.json({ error: 'logout_sync_unavailable' }, 404);
    const { attemptId, previousSessionHash, batches } = z.object({ attemptId: z.guid(),
      previousSessionHash: z.string().regex(/^[a-f0-9]{64}$/),
      batches: z.array(logoutBatchSchema).min(1).max(LOGOUT_BOUNDS.batches) }).strict()
      .parse(await readLogoutRecoveryBody(c.req.raw));
    const db = await getDb();
    const release = await acquireOperationLock(db, `notes:${c.get('userId')}`, 15000);
    try {
      return c.json(await commitLogoutRecovery(db, c.get('userId'), c.get('sessionToken'),
        attemptId, previousSessionHash, batches));
    } finally { await release(); }
  });
  notesRoute.use('*', (c, next) => runWithPerf(async () => {
    const started = performance.now();
    // Writes are serialized per user across Vercel instances. Reads take no lock: pull reads the sequence
    // counter first and only rows up to it, and each sequence is committed before the next is issued.
    const readOnly = ['GET', 'HEAD'].includes(c.req.method);
    const release = readOnly ? null : await acquireOperationLock(await getDb(), `notes:${c.get('userId')}`, 15000);
    try {
      if (!readOnly && !c.req.path.endsWith('/push') && !c.req.path.endsWith('/manual-push') && !c.req.path.endsWith('/vault-archive') && !c.req.path.endsWith('/vault-reset')) {
        const current = await collections.vaults(await getDb()).findOne({_id:c.get('userId')},{projection:{generation:1}});
        if(current?.generation && current.generation!==c.req.header('X-Atomic-Vault'))
          throw httpError('vault_changed',409);
      }
      const logoutPath = c.req.path.endsWith('/logout-attempt') || c.req.path.endsWith('/logout-attempt/abort');
      if (!readOnly && !c.req.path.endsWith('/push') && !c.req.path.endsWith('/manual-push') && !logoutPath) {
        // The lock is ours, so an operation still pending belongs to a request that died.
        await settleAbandonedSyncs(await getDb(), c.get('userId'));
      }
      await next();
    } finally { if (release) await release(); }
    const perf = currentPerf();
    c.header('Server-Timing', `total;dur=${Math.round(performance.now() - started)}, drive;dur=${Math.round(perf?.driveMs ?? 0)};desc="${perf?.driveCalls ?? 0} calls"`);
  }));

  // Read-only preflight before the App persists a new frozen logout attempt.
  // Availability is advisory; admission still rechecks the deployment gate.
  notesRoute.get('/logout-capability', c => c.json({ available: logoutSync }));

  notesRoute.post('/logout-attempt', async c => {
    if (!logoutSync) return c.json({ error: 'logout_sync_unavailable' }, 404);
    const { attemptId, batches } = z.object({ attemptId: z.guid(),
      batches: z.array(logoutBatchSchema).min(1).max(LOGOUT_BOUNDS.batches) }).strict().parse(await c.req.json());
    const result = await admitLogoutAttempt(await getDb(), c.get('userId'), c.get('sessionToken'), attemptId, batches);
    return c.json({ attemptId: result.attemptId, funding: result.funding, batches: result.batches.length,
      costPerBatch: logoutBatchCost(result) });
  });
  notesRoute.post('/logout-attempt/abort', async c => {
    if (!logoutSync) return c.json({ error: 'logout_sync_unavailable' }, 404);
    const { attemptId } = z.object({ attemptId: z.guid() }).strict().parse(await c.req.json());
    const result = await abortLogoutAttempt(await getDb(), c.get('userId'), c.get('sessionToken'), attemptId);
    return c.json({ ok: true, attemptId: result.attemptId, state: result.state });
  });

  /**
   * Loads this user's Google tokens, refreshing the access token first if it's about to expire, and returns
   * this request's Drive calls for them. Call it once per request; the calls end with the request.
   */
  async function getLiveGoogleTokens(db: Awaited<ReturnType<typeof getDb>>, userId: string) {
    const account = await collections.googleAccounts(db).findOne({ userId });
    if (!account) throw Object.assign(new Error('no_google_account_linked'), { status: 409 });

    let accessToken = decryptToken(account.encryptedAccessToken);
    const refreshToken = decryptToken(account.encryptedRefreshToken);

    if (account.tokenExpiry.getTime() < Date.now() + 60_000) {
      let refreshed;
      try {
        refreshed = await refreshAccessToken(refreshToken);
      } catch (error) {
        // Revoked, or expired after seven days while the OAuth app is in Testing: the App signs in again.
        if (isInvalidGrant(error)) throw httpError('google_reauth_required', 401);
        throw error;
      }
      accessToken = refreshed.access_token!;
      await collections.googleAccounts(db).updateOne(
        { userId },
        { $set: { encryptedAccessToken: encryptToken(accessToken), tokenExpiry: new Date(refreshed.expiry_date!) } },
      );
    }

    if (!account.driveRootFolderId) throw Object.assign(new Error('drive_not_initialized'), { status: 409 });
    return { google: driveCallsFor(accessToken, refreshToken), driveFolderId: account.driveRootFolderId,
      account: account.googleAccountId, direct: () => driveClient(accessToken,refreshToken) };
  }

  // ---------------------------------------------------------------------------
  // Per-note REST CRUD — a simpler surface than /push and /pull below, for
  // anything that isn't the bulk sync path.
  // ---------------------------------------------------------------------------

  notesRoute.get('/', async (c) => {
    const userId = c.get('userId') as string;
    const db = await getDb();
    const rows = await collections.notes(db).find({ userId, deleted: false }).toArray();
    return c.json(rows);
  });

  notesRoute.get('/count', async (c) => {
    const userId = c.get('userId') as string;
    const db = await getDb();
    const count = await collections.notes(db).countDocuments({ userId, deleted: false });
    return c.json({ count });
  });

  notesRoute.delete('/:id', async (c) => {
    const userId = c.get('userId') as string;
    const id = c.req.param('id');
    const db = await getDb();
    const existing = await collections.notes(db).findOne({ _id: id, userId });
    if (!existing) return c.json({ error: 'not_found' }, 404);

    const { google } = await getLiveGoogleTokens(db, userId);
    await google.deleteNoteFile(existing.driveFileId);
    await saveNoteMetadata(db, userId, id, { deleted: true, updatedAt: new Date() });
    await logEvent(db, 'note_deleted', { userId, meta: { noteId: id } });
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Batch sync — /push and /pull. These exist specifically to match the shape
  // notes_repository.dart's `_push`/`_pull` already send/expect from Supabase
  // (snake_case row keys: id, kind, title, body, items, pinned, deleted,
  // created_at, updated_at, enc_v, payload), so the client's sync ALGORITHM
  // (dirty tracking, tombstones, merge-by-updated_at) needs no rewrite — only
  // the transport (Supabase client -> HTTP) does. `user_id` is deliberately
  // omitted from the wire shape below; it's implied by the session, never
  // trusted from the client.
  // ---------------------------------------------------------------------------
  type RemoteNoteRow = Omit<z.infer<typeof remoteNoteRowSchema>, 'base_version'> & { updated_at: string; version: number };

  function toWireRow(m: NoteDoc, content: { title: string; body: string; items: unknown[]; payload: string | null }): RemoteNoteRow {
    return {
      id: m._id,
      version: m.localVersion,
      kind: m.kind,
      title: content.title,
      body: content.body,
      items: content.items as RemoteNoteRow['items'],
      pinned: m.pinned,
      ...(m.important === undefined ? {} : { important: m.important }),
      deleted: m.deleted,
      created_at: m.createdAt.toISOString(),
      updated_at: m.updatedAt.toISOString(),
      enc_v: m.encV,
      payload: content.payload,
    };
  }

  /** The response for a closed operation, identical for the original request and every retry. */
  function pushResponse(c: Context, operation: SyncOperation) {
    const { results, charged, refunded, quotaRefusal } = operation;
    if (quotaRefusal) {
      return c.json({
        error: 'note_limit_reached', limit: quotaRefusal.limit,
        ...(browserStandard ? { noRowsCommitted: true, availableSlots: quotaRefusal.availableSlots } : {}),
      }, 409);
    }
    // The App reads per-row results from a 502 and keeps failed notes dirty.
    if (results.some((r) => !r.ok)) return c.json({ error: 'note_sync_failed', ok: false, results, charged, refunded }, 502);
    return c.json({ ok: true, results, charged, refunded });
  }

  if (!browserStandard) notesRoute.on('POST', ['/vault-archive','/vault-reset'], async c=>{
    const db=await getDb(), user=c.get('userId') as string;
    const provider=await getLiveGoogleTokens(db,user);
    const reset=c.req.path.endsWith('/vault-reset')?await c.req.json():undefined;
    return c.json(await archiveVault(db,user,id=>provider.google.getNoteFileContent(id),reset));
  });

  if (!browserStandard) notesRoute.on('POST', ['/direct/begin','/direct/commit'], async c=>{
    const db=await getDb(), user=c.get('userId') as string;
    const result=await directNotes(db,user,c.get('sessionToken'),await c.req.json(),
      c.req.path.endsWith('/commit'),async()=>{
        const session=await getLiveGoogleTokens(db,user);
        const client=session.direct();
        return {
          folder:session.driveFolderId,account:session.account,
          allocate:async count=>(await client.files.generateIds({count,space:'drive'})).data.ids??[],
          metadata:async fileId=>(await client.files.get({fileId,
            fields:'id,name,parents,ownedByMe,trashed,size,sha256Checksum,headRevisionId'})).data,
          trash:session.google.deleteNoteFile
        };
      });
    return 'operation' in result?pushResponse(c,result.operation):c.json(result.ticket);
  });

  notesRoute.on('POST', ['/push', '/manual-push'], async (c) => {
    const pushStarted = performance.now();
    const userId = c.get('userId') as string;
    const db = await getDb();
    const manual = c.req.path.endsWith('/manual-push');
    const { rows, requestId, mode, logoutAttemptId, manualRoot, plan } = z.object({
      rows: z.array(remoteNoteRowSchema).max(MAX_PUSH_ROWS), requestId: z.guid(),
      mode: z.enum(['standard', 'instant']).default('standard'), logoutAttemptId: z.guid().optional(),
      manualRoot: z.guid().optional(), plan: z.array(z.guid()).min(1).max(1000).optional(),
    }).parse(await c.req.json());
    if (manual ? (browserStandard || mode !== 'instant' || logoutAttemptId || !manualRoot || !rows.length ||
        (manualRoot === requestId) !== !!plan) : (manualRoot || plan)) return c.json({ error: 'invalid_manual_sync' }, 400);
    if (browserStandard && (mode !== 'standard' || logoutAttemptId)) return c.json({ error: 'standard_mode_required' }, 400);
    if (logoutAttemptId && (!logoutSync || mode !== 'instant')) return c.json({ error: 'logout_sync_unavailable' }, 409);
    if (!browserStandard && rows.length === 0) return c.json({ ok: true, results: [] });
    if (new Set(rows.map((row) => row.id)).size !== rows.length) {
      return c.json({ error: 'duplicate_note_ids' }, 400);
    }
    // A finished request is answered from its record before any check that depends on
    // current state (quota, Google tokens): those must not block recovery of a delivered sync.
    const recorded = logoutAttemptId
      ? await findLogoutBatch(db, userId, c.get('sessionToken'), logoutAttemptId, requestId, rows)
      : await findSync(db, userId, requestId, rows, mode,
        browserStandard ? { readPreference: 'primary', readConcern: 'majority' } : undefined);
    if (recorded && (recorded.manualRoot !== manualRoot ||
        (plan && recorded.manualPlan?.digest !== createHash('sha256').update(JSON.stringify(plan)).digest('hex')))) {
      return c.json({ error: 'sync_request_mismatch' }, 409);
    }
    if (recorded?.status === 'complete') return pushResponse(c, recorded);
    if (rows.length === 0) return c.json({ ok: true, results: [] });
    if (browserStandard && rows.some(row => row.enc_v !== 0)) return c.json({ error: 'protected_note' }, 403);

    const activeVault = await collections.vaults(db).findOne({_id:userId},{projection:{generation:1}});
    if(activeVault?.generation && activeVault.generation!==c.req.header('X-Atomic-Vault'))
      throw httpError('vault_changed',409);
    // One lookup serves both: reject another account's IDs before touching Drive, and find this user's existing notes.
    const found = await collections.notes(db).find({ _id: { $in: rows.map(row => row.id) } }, browserPrimary).toArray();
    if (found.some((doc) => doc.userId !== userId)) return c.json({ error: 'note_id_conflict' }, 409);
    const existingById = new Map(found.map((d) => [d._id, d]));

    // A batch may delete a note and add one at the limit. Only deletions that will really happen make room:
    // a stale delete (a version conflict) frees nothing, or it could be used to add notes beyond the limit.
    const existingOf = (r: { id: string }) => existingById.get(r.id);
    const protectedRow = (existing: NoteDoc | undefined) => browserStandard && existing !== undefined && existing.encV !== 0;
    const addsNote = (r: (typeof rows)[number]) => {
      const existing = existingOf(r);
      return !r.deleted && !protectedRow(existing) && (!existing || existing.deleted);
    };
    const freesRoom = (r: (typeof rows)[number]) => {
      const existing = existingOf(r);
      return r.deleted && existing && !protectedRow(existing) && !existing.deleted && r.base_version === existing.localVersion;
    };
    const resumingBrowser = browserStandard && recorded?.status === 'pending';
    const alreadyDecided = new Set(resumingBrowser ? recorded.results.map(result => result.id) : []);
    const undecided = rows.filter(row => !alreadyDecided.has(row.id));
    const incomingNewCount = undecided.filter(addsNote).length;
    let availableSlots = Number.POSITIVE_INFINITY;
    if (incomingNewCount > 0) {
      const wallet = await collections.atomicUsers(db).findOne({ _id: userId }, browserPrimary);
      const noteLimit = effectiveNoteLimit(wallet);
      const activeCount = await collections.notes(db).countDocuments({ userId, deleted: false }, browserPrimary);
      if (!resumingBrowser && activeCount + incomingNewCount - undecided.filter(freesRoom).length > noteLimit) {
        if (!browserStandard) return c.json({ error: 'note_limit_reached', limit: noteLimit }, 409);
        const retryAfter = await claimBrowserQuotaRefusal(db, userId);
        if (retryAfter !== null) {
          throw httpError('quota_refusal_rate_limited', 429, { retry_after_seconds: retryAfter });
        }
        // Reserve this request ID before returning a guarantee that lets the browser replace its envelope.
        const refusal = await recordSyncQuotaRefusal(db, userId, requestId, rows, {
          limit: noteLimit, availableSlots: Math.max(0, Math.floor(noteLimit - activeCount)),
        });
        return pushResponse(c, refusal);
      }
      // Pending browser receipts settle through the per-row admission below even
      // at the limit. Count only deletions that actually succeed as free slots.
      availableSlots = noteLimit - activeCount;
    }

    const { google, driveFolderId } = await getLiveGoogleTokens(db, userId);
    const needsWrite = () => rows.some(row => {
      const existing = existingOf(row);
      return !existing || (existing.localVersion === row.base_version &&
        (existing.deleted !== row.deleted || existing.contentHash !== noteContentHash(resolveNoteImportance(row, existing))));
    });
    const operation = recorded ?? (manualRoot
      ? await openManualSync(db, userId, requestId, rows, manualRoot, plan,
        createHash('sha256').update(c.get('sessionToken')).digest('hex'), needsWrite())
      : logoutAttemptId
      ? await openLogoutBatch(db, userId, c.get('sessionToken'), logoutAttemptId, requestId, rows)
      : await openSync(db, userId, requestId, rows, mode));
    const decided = new Set(operation.results.map((result) => result.id));

    // Files and folders the user deleted in Drive are recreated instead of failing every later push. Notes are
    // written in parallel, so the folder is recreated once and every write that hit the gap waits for it.
    let folderId = driveFolderId;
    let recreating: Promise<void> | null = null;
    const recreateFolder = () => (recreating ??= (async () => {
      folderId = (await google.ensureAppFolders()).notesId;
      await collections.googleAccounts(db).updateOne({ userId }, { $set: { driveRootFolderId: folderId } });
      await logEvent(db, 'drive_folder_recreated', { userId, level: 'warn' });
    })());
    const createInFolder = async (name: string, content: object) => {
      try {
        return await google.createNoteFile(folderId, name, content);
      } catch (error) {
        if (!isDriveNotFound(error)) throw error;
        await recreateFolder();
        return google.createNoteFile(folderId, name, content);
      }
    };

    // Decide each note first. A conflict or a note that already holds exactly this content needs no Drive write.
    type Job = { row: (typeof rows)[number]; existing: NoteDoc | undefined; hash: string };
    const possibleWrites: Job[] = [];
    const needsReadback: NoteDoc[] = [];
    let unchanged = 0;
    const recordUnchanged = async (existing: NoteDoc) => {
      unchanged++;
      await recordSyncResult(db, operation, { id: existing._id, ok: true, version: existing.localVersion,
        updated_at: existing.updatedAt.toISOString(), unchanged: true });
    };
    for (const row of rows) {
      if (decided.has(row.id)) continue;
      const existing = existingOf(row);
      if (existing && protectedRow(existing)) {
        await recordSyncResult(db, operation, { id: row.id, ok: false, error: 'note_protected', version: existing.localVersion });
        continue;
      }
      if (existing && row.base_version !== existing.localVersion) {
        await recordSyncResult(db, operation, { id: row.id, ok: false, error: 'note_conflict', version: existing.localVersion });
        continue;
      }
      const effectiveRow = resolveNoteImportance(row, existing);
      const hash = noteContentHash(effectiveRow);
      if (existing && existing.contentHash === hash && existing.deleted === row.deleted) {
        if (browserStandard && !existing.deleted) {
          // A previous Drive write may have survived a metadata failure. The hash alone cannot
          // confirm that a reverted browser draft is still the content stored in Drive.
          needsReadback.push(existing);
        } else {
          await recordUnchanged(existing);
          continue;
        }
      }
      possibleWrites.push({ row: effectiveRow, existing, hash });
    }
    if (operation.manualFree === 'no-write' && possibleWrites.length) throw httpError('manual_plan_invalid', 409);
    const verified = await mapConcurrent(needsReadback, DRIVE_CONCURRENCY, async existing => {
      try {
        const content = migrateAtomicFile(await google.getNoteFileContent(existing.driveFileId));
        return matchesNoteContent(existing, content) ? existing : null;
      } catch (error) {
        if (!isDriveNotFound(error) && !(error instanceof CorruptAtomicFileError)) throw error;
        return null;
      }
    });
    const verifiedIds = new Set<string>();
    for (const existing of verified) {
      if (!existing) continue;
      await recordUnchanged(existing);
      verifiedIds.add(existing._id);
    }
    const jobs = possibleWrites.filter(({ row }) => !verifiedIds.has(row.id));

    // Drive writes overlap; nothing is committed to MongoDB until they are all done.
    const writeToDrive = async ({ row, existing }: Job) => {
      const driveContent = {
        version: 1 as const,
        id: row.id,
        kind: row.kind,
        title: row.title,
        body: row.body,
        items: row.items,
        pinned: row.pinned,
        ...(row.important === undefined ? {} : { important: row.important }),
        encV: row.enc_v,
        payload: row.payload,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date().toISOString(),
      };
      let driveFileId: string;
      let driveRevisionId: string | null;
      if (existing) {
        try {
          const f = await google.updateNoteFile(existing.driveFileId, driveContent);
          driveFileId = existing.driveFileId;
          driveRevisionId = f.headRevisionId ?? existing.driveRevisionId;
        } catch (error) {
          if (!isDriveNotFound(error)) throw error;
          driveFileId = existing.driveFileId;
          driveRevisionId = existing.driveRevisionId;
          // Deleted outside the app. A deleted note needs no file; a live one is written again.
          if (!row.deleted) {
            const f = await createInFolder(`${row.id}.atomic`, driveContent);
            driveFileId = f.id!;
            driveRevisionId = f.headRevisionId ?? null;
            await logEvent(db, 'drive_file_recreated', { userId, level: 'warn', meta: { noteId: row.id } });
          }
        }
      } else {
        const f = await createInFolder(`${row.id}.atomic`, driveContent);
        driveFileId = f.id!;
        driveRevisionId = f.headRevisionId ?? null;
      }
      if (row.deleted) {
        try {
          await google.deleteNoteFile(driveFileId);
        } catch (error) {
          if (!isDriveNotFound(error)) throw error; // already gone
        }
      }
      return { driveFileId, driveRevisionId };
    };
    const write = async (job: Job) => {
      try { return { ok: true as const, ...(await writeToDrive(job)) }; }
      catch (error) { return { ok: false as const, error }; }
    };
    type WriteResult = Awaited<ReturnType<typeof write>>;
    let written: WriteResult[];
    if (incomingNewCount > availableSlots) {
      // This request needs deletions to make room. Settle them first, then reserve
      // only real slots before starting inserts/restores. All successful metadata
      // and results still commit in the existing single transaction, in row order.
      const deletions = jobs.filter((job) => freesRoom(job.row));
      const deleted = await mapConcurrent(deletions, DRIVE_CONCURRENCY, write);
      const outcomes = new Map<Job, WriteResult>();
      deletions.forEach((job, i) => {
        outcomes.set(job, deleted[i]);
        if (deleted[i].ok) availableSlots++;
      });
      const admitted: Job[] = [];
      for (const job of jobs) {
        if (outcomes.has(job)) continue;
        if (addsNote(job.row)) {
          if (availableSlots <= 0) {
            outcomes.set(job, { ok: false, error: new Error('note_limit_reached') });
            continue;
          }
          // Keep reservations until this request ends even if a later Drive write
          // fails. A subsequent request can use that space without an ordering race.
          availableSlots--;
        }
        admitted.push(job);
      }
      const remaining = await mapConcurrent(admitted, DRIVE_CONCURRENCY, write);
      admitted.forEach((job, i) => outcomes.set(job, remaining[i]));
      written = jobs.map((job) => outcomes.get(job)!);
    } else {
      written = await mapConcurrent(jobs, DRIVE_CONCURRENCY, write);
    }
    // A revoked grant fails every row alike. Stop here without recording failures: the operation stays open,
    // the App signs in again and retries the same request, which resumes it.
    if (written.some((w) => !w.ok && isInvalidGrant(w.error))) throw httpError('google_reauth_required', 401);

    // Rows whose Drive write failed are recorded now; rows that succeeded are committed
    // together below, in the order the rows were sent, so their sequence numbers stay
    // consecutive — one transaction for the whole push instead of one per row, since Drive
    // writes already overlap but a commit is a network round trip Mongo can't parallelize
    // the same way.
    const entries: NoteMetadataEntry[] = [];
    for (let i = 0; i < jobs.length; i++) {
      const { row, existing, hash } = jobs[i];
      const w = written[i];
      if (!w.ok) {
        if (!browserStandard) console.error('note_write_failed', row.id, w.error instanceof Error ? w.error.message : 'unknown');
        await recordSyncResult(db, operation, { id: row.id, ok: false, error: 'note_write_failed' });
        continue;
      }
      const setFields = {
        userId,
        kind: row.kind,
        pinned: row.pinned,
        ...(row.important === undefined ? {} : { important: row.important }),
        deleted: row.deleted,
        encV: row.enc_v,
        driveFileId: w.driveFileId,
        driveRevisionId: w.driveRevisionId,
        contentHash: hash,
        updatedAt: new Date(),
        lastSyncedAt: new Date(),
        syncStatus: 'synced' as const,
      };
      entries.push(existing
        ? { id: row.id, fields: setFields, existing }
        : { id: row.id, fields: setFields, fresh: {
            _id: row.id, ...setFields, folderId: null, createdAt: new Date(row.created_at), localVersion: 1,
          } });
    }
    if (entries.length > 0) {
      try {
        const { notFound } = await saveNoteMetadataBatch(db, userId, entries, operation._id);
        for (const id of notFound) {
          if (!browserStandard) console.error('note_write_failed', id, 'note_not_found');
          await recordSyncResult(db, operation, { id, ok: false, error: 'note_write_failed' });
        }
      } catch (e) {
        // The whole batch's transaction rolled back: nothing in it committed.
        const message = e instanceof Error ? e.message : 'unknown';
        for (const entry of entries) {
          if (!browserStandard) console.error('note_write_failed', entry.id, message);
          await recordSyncResult(db, operation, { id: entry.id, ok: false, error: 'note_write_failed' });
        }
      }
    }
    const completed = logoutAttemptId
      ? await settleLogoutBatch(db, userId, c.get('sessionToken'), logoutAttemptId, requestId)
      : await finishSync(db, operation);

    // ms is the whole handler; driveMs is the part spent waiting for Google.
    await logEvent(db, 'notes_pushed', { userId, meta: {
      count: rows.length, failed: completed.results.filter((r) => !r.ok).length, unchanged, mode,
      ms: Math.round(performance.now() - pushStarted), driveMs: Math.round(currentPerf()?.driveMs ?? 0), driveCalls: currentPerf()?.driveCalls ?? 0,
    } });
    return pushResponse(c, completed);
  });

  notesRoute.get('/pull', async (c) => {
    const userId = c.get('userId') as string;
    const db = await getDb();
    const since = c.req.query('since');
    const afterValue = c.req.query('after');
    const after = afterValue === undefined ? null : z.coerce.number().refine(Number.isInteger).nonnegative().parse(afterValue);
    const encOnly = !browserStandard && c.req.query('encOnly') === 'true';

    if (after === null && since && !Number.isFinite(new Date(since).getTime())) return c.json({ error: 'invalid_since' }, 400);

    // Read the sequence counter first and take only rows up to it. A sequence is committed before the next
    // one is issued (writes are serialized per user), so everything at or below the counter is visible and
    // a write that lands during this request is picked up by the next pull. No lock is needed.
    const cursor = new Date().toISOString();
    const latest = await db.collection<{ _id: string; value: number }>('sync_counters').findOne({ _id: userId }, browserPrimary);
    const upper = latest?.value ?? 0;
    if (upper === 0 || (after !== null && after >= upper)) return c.json({ rows: [], cursor, nextCursor: upper, hasMore: false });

    const filter: Record<string, unknown> = { userId, syncSequence: { ...(after !== null ? { $gt: after } : {}), $lte: upper } };
    // Retain compatibility with older App requests that omit a timezone.
    if (after === null && since) filter.updatedAt = { $gte: new Date(since) };
    if (encOnly) filter.encV = 0;

    const metaRows = await collections.notes(db).find(filter, browserPrimary).sort({ syncSequence: 1, _id: 1 }).limit(PULL_PAGE + 1).toArray();
    const hasMore = metaRows.length > PULL_PAGE;
    if (hasMore) metaRows.pop();
    const nextCursor = hasMore ? metaRows[metaRows.length - 1].syncSequence ?? 0 : upper;
    if (metaRows.length === 0) return c.json({ rows: [], cursor, nextCursor, hasMore: false });

    if (!browserStandard && c.req.query('direct')==='1') {
      const owner=await collections.googleAccounts(db).findOne({userId},{projection:{googleAccountId:1}});
      if(!owner)throw httpError('no_google_account_linked',409);
      return c.json({cursor,nextCursor,hasMore,account:owner.googleAccountId,
        rows:metaRows.map(m=>({id:m._id,version:m.localVersion,kind:m.kind,pinned:m.pinned,
          important:m.important??false,deleted:m.deleted,created_at:m.createdAt.toISOString(),
          updated_at:m.updatedAt.toISOString(),enc_v:m.encV,file:m.driveFileId,hash:m.contentHash}))});
    }
    // A page made entirely of protected markers can be read from metadata alone.
    const provider = !browserStandard || metaRows.some(row => row.encV === 0)
      ? await getLiveGoogleTokens(db, userId) : null;

    // Bound Drive requests while retaining row order. This does not replace
    // pagination or a durable sync cursor for large accounts.
    const unreadable: string[] = [];
    const rows = (await mapConcurrent(metaRows, PULL_PAGE, async (m) => {
        if (browserStandard && m.encV !== 0) {
          return { ...toWireRow(m, { title: '', body: '', items: [], payload: null }), enc_v: 1, protected: true };
        }
        if (!provider) throw new Error('missing_drive_provider');
        try {
          // A deleted note's file is only in the Drive trash, where it stays readable. Sending its content
          // lets every device keep it in a Recycle Bin and restore the real note, not an empty one.
          const raw = await provider.google.getNoteFileContent(m.driveFileId);
          const content = migrateAtomicFile(raw);
          // Drive can change before the metadata transaction commits (or remain
          // changed after a failed commit). Never label that content with the old
          // metadata version or advance the caller past it.
          if (!matchesNoteContent(m, content)) {
            throw httpError('note_content_mismatch', 409,
              browserStandard ? { noteId: m._id, version: m.localVersion } : undefined);
          }
          return toWireRow(m, { title: content.title, body: content.body, items: content.items, payload: content.payload });
        } catch (error) {
          // Collect unreadable live files so the page can fail without advancing past them.
          // Transient Google or network errors also fail the request so the App retries.
          if (!isDriveNotFound(error) && !(error instanceof CorruptAtomicFileError)) throw error;
          // A deleted note whose file is gone still has to reach every device as a deletion, just without content.
          if (m.deleted) return toWireRow(m, { title: '', body: '', items: [], payload: null });
          // A live note cannot be silently omitted from a successful page.
          unreadable.push(m._id);
          return null;
        }
      })).filter((row): row is RemoteNoteRow => row !== null);
    if (unreadable.length) {
      await logEvent(db, 'notes_unreadable', { userId, level: 'warn', meta: { noteIds: unreadable } });
      // Returning nextCursor here would permanently skip these rows even if their
      // Drive files later become readable without another metadata update.
      throw httpError('note_content_unavailable', 409);
    }

    return c.json({ rows, cursor, nextCursor, hasMore, skipped: unreadable.length });
  });

  /**
   * Empties the CLOUD copy: trashes every Drive file and removes every metadata row. It leaves no tombstones,
   * because a tombstone tells every device, including the one that asked, to delete its own local copy on the
   * next pull. The owner asked to empty the cloud, not their notes. A device that still holds a note simply
   * writes it to the cloud again the next time it is edited.
   */
  notesRoute.delete('/', async (c) => {
    const userId = c.get('userId') as string;
    const db = await getDb();
    const all = await collections.notes(db).find({ userId }).toArray();

    if (all.length > 0) {
      const { google } = await getLiveGoogleTokens(db, userId);
      await mapConcurrent(all, DRIVE_CONCURRENCY, async (n) => {
        try {
          await google.deleteNoteFile(n.driveFileId);
        } catch (error) {
          if (!isDriveNotFound(error)) throw error; // already deleted in Drive
        }
      });
    }
    // Only after every Drive file is gone: a failure above leaves the metadata in place so the wipe can be retried.
    await collections.notes(db).deleteMany({ userId });
    await logEvent(db, 'notes_wiped', { userId, meta: { count: all.length } });
    return c.json({ ok: true, deleted: all.length });
  });

  return notesRoute;
}

export default createNotesRoute();
