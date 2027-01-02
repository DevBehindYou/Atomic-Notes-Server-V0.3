import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { openingGrant, workerWeekStart } from '../src/lib/energyPolicy';
import { assertSyncWindow } from '../src/lib/syncWindow';
import { mapConcurrent } from '../src/lib/concurrency';
import { escapeRegex } from '../src/lib/validation';
import { registerErrorHandler } from '../src/middleware/errorHandler';
import { requireAdmin } from '../src/middleware/adminAuth';
import { encryptToken, decryptToken } from '../src/lib/crypto';
import { NOTE_LIMITS, remoteNoteRowSchema } from '../src/types/noteWire';
import { createNoteFileWith, ensureLibraryFolder } from '../src/lib/googleDrive';
import { assertProductionEnvironment, getEnvIssues } from '../src/lib/env';
import { isDriveNotFound, isDriveRetryable, withDriveRetry } from '../src/lib/googleDrive';
import { isInvalidGrant } from '../src/lib/googleOAuth';
import { httpError } from '../src/lib/httpError';
import { SUPPORT_URL, WELCOME_NOTIFICATIONS } from '../src/lib/welcomeNotifications';
import { retentionArguments } from '../src/db/syncRetention';
import * as provenanceInspection from '../src/db/ledgerProvenanceInspection';

test('automatic sync reopens at the next UTC hour, including at year rollover', () => {
  for (const boundary of ['2028-01-01T00:00:00Z', '2027-03-14T07:00:00Z', '2027-11-07T06:00:00Z']) {
    const reset = Date.parse(boundary);
    const wallet = { lastStandardSyncAt: new Date(reset - 60000) };
    for (const ms of [60000, 1001, 1000, 1]) {
      const now = new Date(reset - ms);
      assert.throws(() => assertSyncWindow('standard', wallet, now),
        (e: any) => e.message === 'sync_cooldown' && e.status === 429 &&
          e.details.retry_after_seconds === Math.ceil(ms / 1000));
      assert.doesNotThrow(() => assertSyncWindow('instant', wallet, now));
    }
    assert.doesNotThrow(() => assertSyncWindow('standard', wallet, new Date(reset)));
    assert.throws(() => assertSyncWindow('standard', { lastStandardSyncAt: new Date(reset) },
      new Date(reset + 3599999)), /sync_cooldown/);
  }
});

test('the worker bonus resets at the same Monday UTC instant worldwide', () => {
  for (const boundary of ['2027-01-04T00:00:00Z', '2027-07-05T00:00:00Z', '2029-01-01T00:00:00Z']) {
    const monday = new Date(boundary);
    const before = new Date(monday.getTime() - 1);
    assert.equal(workerWeekStart(before).getTime(), monday.getTime() - 7 * 86400000);
    assert.deepEqual(workerWeekStart(monday), monday);
    assert.deepEqual(workerWeekStart(new Date(monday.getTime() + 7 * 86400000 - 1)), monday);
  }
  for (const local of ['2027-01-03T16:00:00-08:00', '2027-01-04T01:00:00+01:00',
    '2027-01-04T08:00:00+08:00', '2027-01-04T09:00:00+09:00']) {
    const now = new Date(local);
    assert.deepEqual(workerWeekStart(now), new Date('2027-01-04T00:00:00Z'));
    const wallet = { energy: 0, energyCap: 120, lastDailyGrantAt: new Date(now.getTime() - 1) };
    assert.equal(openingGrant(wallet, now), 20);
  }
});

test('opening earns one capped grant per UTC date, even after missed days', () => {
  const now = new Date('2027-01-06T00:00:00Z');
  const check = (last: string | null, energy = 5) => openingGrant({
    lastDailyGrantAt: last === null ? null : new Date(last), energy, energyCap: 120,
  }, now);
  assert.equal(check(null), 20);
  assert.equal(check('2027-01-04T13:00:00Z'), 20);
  assert.equal(check('2027-01-05T23:59:59Z', 115), 5);
  assert.equal(check(null, 120), 0);
  assert.equal(check(now.toISOString()), null);
  assert.equal(check('2027-01-07T00:00:00Z'), null);
});

test('provenance classifies only explicit references and accepts no-op receipts', () => {
  const owner = randomUUID(), at = new Date();
  const wallet = { _id: owner, coins: 5, energy: 0, createdAt: at };
  const receipt = { _id: `${owner}:request`, userId: owner, requestId: 'request', fingerprint: 'private-fingerprint',
    allocations: [], result: wallet, createdAt: at };
  const empty = { total: 0, owned: 0 };
  assert.deepEqual(provenanceInspection.coinReceiptIssues(receipt, true, empty), []);
  assert.deepEqual(provenanceInspection.coinReceiptIssues({ ...receipt, allocations: [{ lotId: 'absent', amount: 1 }] }, true, empty),
    ['missing_allocation_lot']);
  assert.deepEqual(provenanceInspection.coinReceiptIssues({ ...receipt, allocations: [{ lotId: 'foreign', amount: 1 }] }, false, { total: 1, owned: 0 }),
    ['orphan_receipt_owner', 'foreign_allocation_lot']);
  assert.ok(provenanceInspection.coinReceiptIssues({ ...receipt, allocations: 'private-malformed' }, true, empty).includes('malformed_receipt'));
  assert.ok(provenanceInspection.coinReceiptIssues({ ...receipt, result: { ...wallet, _id: randomUUID() } }, true, empty).includes('malformed_receipt'));
  const ledger = { _id: randomUUID(), userId: owner, kind: 'admin_adjust', coinsDelta: 0, energyDelta: 0,
    resultingCoins: 5, resultingEnergy: 0, note: null, createdAt: at };
  assert.deepEqual(provenanceInspection.ledgerProvenanceIssues(ledger, empty, empty), ['no_explicit_references']);
  assert.deepEqual(provenanceInspection.ledgerProvenanceIssues({ ...ledger, coinOperationId: receipt._id, lotIds: ['lot'] },
    { total: 1, owned: 1 }, { total: 1, owned: 1 }), []);
  assert.deepEqual(provenanceInspection.ledgerProvenanceIssues({ ...ledger, coinOperationId: 'absent', lotIds: ['foreign'] },
    empty, { total: 1, owned: 0 }), ['missing_referenced_operation', 'foreign_referenced_lot']);
  assert.deepEqual(provenanceInspection.ledgerProvenanceIssues({ ...ledger, lotIds: ['lot', 'lot'] },
    empty, { total: 1, owned: 1 }), [], 'repeating a reference does not mean a record is missing');
  assert.deepEqual(provenanceInspection.coinReceiptIssues({ ...receipt,
    allocations: [{ lotId: 'lot', amount: 1 }, { lotId: 'lot', amount: 1 }] }, true, { total: 1, owned: 1 }), []);
  assert.deepEqual(provenanceInspection.ledgerProvenanceIssues({ ...ledger, lotIds: [null, {}] }, empty, empty),
    ['invalid_provenance_row', 'no_explicit_references']);
});

test('provenance preserves opening and unclassified sources without inventing receipt links', () => {
  const owner = randomUUID(), at = new Date(), empty = { total: 0, owned: 0 };
  const lot = { _id: 'lot', userId: owner, source: 'legacy', operationId: `${owner}:opening`,
    amount: 5, remaining: 5, creditedAt: at, expiresAt: null };
  assert.deepEqual(provenanceInspection.coinLotIssues(lot, true, empty), ['unclassified_source', 'opening_receipt_not_required']);
  assert.deepEqual(provenanceInspection.coinLotIssues({ ...lot, source: 'controller' }, true, empty),
    ['unclassified_source', 'missing_referenced_operation']);
  assert.deepEqual(provenanceInspection.coinLotIssues({ ...lot, source: 'welcome' }, true, empty), ['opening_receipt_not_required']);
  assert.deepEqual(provenanceInspection.coinLotIssues({ ...lot, source: 'welcome' }, true, { total: 1, owned: 0 }),
    ['foreign_referenced_operation'], 'an existing opening reference still needs the correct owner');
  assert.ok(provenanceInspection.coinLotIssues({ ...lot, remaining: 'private-value' }, true, empty).includes('malformed_lot'));
  assert.ok(provenanceInspection.coinLotIssues({ ...lot, remaining: 6 }, true, empty).includes('malformed_lot'));
  assert.ok(provenanceInspection.coinLotIssues({ ...lot, amount: 1.5 }, true, empty).includes('malformed_lot'));
});

test('malformed receipts still classify every valid allocation reference independently', () => {
  const owner = randomUUID(), at = new Date();
  const receipt = { _id: 'receipt', userId: owner, requestId: 'request', fingerprint: 'private-fingerprint',
    result: 'malformed-private-result', createdAt: at,
    allocations: [null, { lotId: 'missing', amount: 'invalid' }, { lotId: 'foreign', amount: 1 }, { lotId: 'missing', amount: 1 }] };
  assert.deepEqual(provenanceInspection.coinReceiptIssues(receipt, true, { total: 1, owned: 0 }),
    ['malformed_receipt', 'missing_allocation_lot', 'foreign_allocation_lot']);
  assert.deepEqual(provenanceInspection.coinReceiptIssues(receipt, true, { total: 2, owned: 2 }), ['malformed_receipt']);
  assert.deepEqual(provenanceInspection.coinReceiptIssues({ ...receipt, allocations: [null, { lotId: 1 }] }, true,
    { total: 0, owned: 0 }), ['malformed_receipt'], 'invalid reference values are not invented references');
});

test('malformed lots still classify valid operation references independently', () => {
  const owner = randomUUID(), at = new Date();
  const lot = { _id: 'lot', userId: owner, source: 'controller', operationId: 'operation',
    amount: 1, remaining: 2, creditedAt: at, expiresAt: null };
  assert.deepEqual(provenanceInspection.coinLotIssues(lot, true, { total: 0, owned: 0 }),
    ['malformed_lot', 'unclassified_source', 'missing_referenced_operation']);
  assert.deepEqual(provenanceInspection.coinLotIssues(lot, true, { total: 1, owned: 0 }),
    ['malformed_lot', 'unclassified_source', 'foreign_referenced_operation']);
  assert.deepEqual(provenanceInspection.coinLotIssues(lot, true, { total: 1, owned: 1 }),
    ['malformed_lot', 'unclassified_source']);
  assert.deepEqual(provenanceInspection.coinLotIssues({ ...lot, operationId: null }, true, { total: 0, owned: 0 }),
    ['malformed_lot', 'unclassified_source']);
  assert.deepEqual(provenanceInspection.coinLotIssues({ ...lot, source: 'welcome', operationId: `${owner}:opening` },
    true, { total: 0, owned: 0 }), ['malformed_lot', 'opening_receipt_not_required']);
});

test('monetary TTL readiness distinguishes the known sync transition from drift', () => {
  const index = { name: 'createdAt_1', key: { createdAt: 1 }, expireAfterSeconds: 30 * 86400 };
  assert.deepEqual(provenanceInspection.monetaryTtlCounts('sync_operations', [index]), { ttlIndexes: 1, legacySyncTtlIndexes: 1, unexpectedTtlIndexes: 0 });
  for (const override of [{ expireAfterSeconds: 1 }, { hidden: true }, { unique: true }, { sparse: true },
    { partialFilterExpression: {} }, { collation: {} }, { name: 'unexpected' }, { key: { other: 1 } }]) {
    assert.equal(provenanceInspection.monetaryTtlCounts('sync_operations', [{ ...index, ...override }]).unexpectedTtlIndexes, 1);
  }
  for (const name of ['energy_ledger', 'coin_operations', 'coin_lots']) {
    assert.equal(provenanceInspection.monetaryTtlCounts(name, [index]).unexpectedTtlIndexes, 1);
    assert.equal(provenanceInspection.monetaryTtlCounts(name, [{ key: { _id: 1 } }]).ttlIndexes, 0);
  }
});

test('retention tooling defaults to inspection and requires an explicit database for apply', () => {
  assert.deepEqual(retentionArguments([]), { apply: false });
  assert.deepEqual(retentionArguments(['--apply', '--database', 'disposable_test']), { apply: true, database: 'disposable_test' });
  for (const args of [['--apply'], ['--apply', '--database', ''], ['--apply', '--database', '--other'],
    ['--database', 'test'], ['--apply', '--database', 'test', '--force'], ['--force']]) {
    assert.throws(() => retentionArguments(args), /usage:/);
  }
});

test('current Flutter push payload omits updated_at and cannot choose its owner', () => {
  const row = remoteNoteRowSchema.parse({
    id: 'cfded5cb-1027-43a6-9f16-563a8132995e', user_id: 'untrusted-user-id',
    kind: 'text', title: 'App note', body: 'content', items: [], pinned: false,
    deleted: false, created_at: '2026-09-14T18:00:00.123456Z', enc_v: 0, payload: null,
  });
  assert.equal(row.updated_at, undefined);
  assert.equal('user_id' in row, false);
  assert.equal(row.body, 'content');
});

test('Drive scheduling is bounded and results keep their input order', async () => {
  let active = 0, peak = 0;
  const result = await mapConcurrent([4, 3, 2, 1, 0], 2, async (n) => {
    peak = Math.max(peak, ++active);
    await delay(n * 2);
    active--;
    return n;
  });
  assert.deepEqual(result, [4, 3, 2, 1, 0]);
  assert.equal(peak, 2);
});

test('failed Drive work settles in-flight operations before returning', async () => {
  let settled = false;
  await assert.rejects(mapConcurrent([0, 1, 2], 2, async (n) => {
    if (n === 0) { await delay(1); throw new Error('drive_failure'); }
    await delay(20); settled = true;
  }), /drive_failure/);
  assert.ok(settled);
});

test('email lookup treats regex characters literally', () => {
  const pattern = new RegExp(`^${escapeRegex('a+b@example.com')}$`, 'i');
  assert.ok(pattern.test('A+B@EXAMPLE.COM'));
  assert.equal(pattern.test('ab@exampleXcom'), false);
  assert.equal(new RegExp(`^${escapeRegex('.*')}$`).test('someone@example.com'), false);
});

test('invalid payloads and malformed JSON produce 400', async () => {
  const app = new Hono();
  registerErrorHandler(app);
  app.post('/validate', async (c) => c.json(z.object({ value: z.number() }).parse(await c.req.json())));
  assert.equal((await app.request('/validate', { method: 'POST', body: '{}' })).status, 400);
  assert.equal((await app.request('/validate', { method: 'POST', body: '{' })).status, 400);
});

test('admin key checks reject wrong byte lengths without throwing', async () => {
  process.env.ADMIN_API_KEY = 'aa';
  const app = new Hono();
  app.use('*', requireAdmin);
  app.get('/', (c) => c.json({ ok: true }));
  for (const key of ['', 'bb', 'éé']) {
    assert.equal((await app.request('/', { headers: { 'x-admin-api-key': key } })).status, 401);
  }
  assert.equal((await app.request('/', { headers: { 'x-admin-api-key': 'aa' } })).status, 200);
});

test('Google tokens round-trip encrypted and reject tampered ciphertext', () => {
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  const encrypted = encryptToken('test-refresh-token');
  assert.notEqual(encrypted, 'test-refresh-token');
  assert.equal(decryptToken(encrypted), 'test-refresh-token');
  const parts = encrypted.split('.');
  const cipher = Buffer.from(parts[2], 'base64'); cipher[0] ^= 1;
  parts[2] = cipher.toString('base64');
  assert.throws(() => decryptToken(parts.join('.')));
});

test('real Server entrypoint exposes health and rejects anonymous protected calls without MongoDB', async () => {
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017';
  const { default: app } = await import('../src/app');
  assert.equal((await app.request('/api/health')).status, 200);
  for (const [path, method] of [
    ['/notes/push', 'POST'], ['/notes/pull', 'GET'], ['/vault', 'GET'],
    ['/energy', 'GET'], ['/atomicuser', 'PATCH'], ['/auth/logout', 'POST'],
    ['/admin/notifications', 'GET'],
  ]) assert.equal((await app.request(`/api${path}`, { method })).status, 401, path);
  assert.equal((await app.request('/api/auth/google/mobile', { method: 'POST', body: '{}' })).status, 400);
});

test('fresh v0.3 library cannot replace a matching legacy note or adopt an unmarked folder', async () => {
  const production = 'atomic_notes_app_v03';
  const marked = { id: 'new-root', name: 'My-Atomic-Notes-Storage', appProperties: { atomicNotesLibrary: 'v03-production' } };
  const old = { id: 'old-root', name: 'My-Atomic-Notes' };
  const calls: string[] = [];
  let matches: object[] = [];
  let partial = {};
  const drive = { files: {
    async list({ q }: { q: string }) {
      if (q.includes("name = 'My-Atomic-Notes'")) return { data: { files: [old] } };
      if (q.includes('note.atomic')) {
        assert.ok(q.includes("'new-root' in parents"));
        return { data: { files: [] } };
      }
      assert.ok(!q.includes('name ='));
      assert.ok(q.includes("'root' in parents"));
      assert.ok(q.includes('trashed = false'));
      assert.ok(q.includes("mimeType = 'application/vnd.google-apps.folder'"));
      assert.ok(q.includes("appProperties has { key='atomicNotesLibrary' and value='v03-production' }"));
      return { data: { files: matches, ...partial } };
    },
    async create({ requestBody }: { requestBody: typeof marked & { parents?: string[] } }) {
      calls.push(requestBody.name);
      if (requestBody.parents) {
        assert.deepEqual(requestBody.parents, [marked.id]);
        return { data: { id: 'fresh-file' } };
      }
      assert.deepEqual(requestBody.appProperties, marked.appProperties);
      matches = [marked];
      return { data: { id: marked.id } };
    },
    async update() { assert.fail('legacy file touched'); },
  } } as unknown as Parameters<typeof createNoteFileWith>[0];
  assert.equal(await ensureLibraryFolder(drive, 'atomic_notes_app_staging'), old.id);
  const folder = await ensureLibraryFolder(drive, production);
  assert.equal(folder, marked.id);
  assert.equal(await ensureLibraryFolder(drive, production), marked.id);
  assert.equal((await createNoteFileWith(drive, folder, 'note.atomic', {})).id, 'fresh-file');
  for (const ambiguous of [[old], [{ ...marked, appProperties: {} }], [marked, marked],
    [{ ...marked, id: 'other', name: 'My-Atomic-Notes-v0.3' }, marked],
    [{ ...marked, appProperties: { atomicNotesLibrary: 'another-library' } }]]) {
    matches = ambiguous;
    await assert.rejects(ensureLibraryFolder(drive, production), /drive_library_ambiguous/);
  }
  matches = [];
  for (partial of [{ incompleteSearch: true }, { nextPageToken: 'more' }]) {
    await assert.rejects(ensureLibraryFolder(drive, production), /drive_library_ambiguous/);
  }
  assert.deepEqual(calls, [marked.name, 'note.atomic']);
});

test('production recovery renames only the old marked default in place, keeping the folder ID', async () => {
  const folder = { id: 'bound', name: 'My-Atomic-Notes-v0.3', appProperties: { atomicNotesLibrary: 'v03-production' } };
  let updates = 0;
  const drive = { files: {
    async list() { return { data: { files: [folder] } }; },
    async create() { assert.fail('must not split an existing library'); },
    async update({ fileId, requestBody }: { fileId: string; requestBody: { name: string } }) {
      assert.equal(fileId, folder.id);
      assert.deepEqual(requestBody, { name: 'My-Atomic-Notes-Storage' });
      updates++;
      if (updates === 1) throw new Error('rename failed');
      folder.name = requestBody.name;
      return { data: folder };
    },
  } } as unknown as Parameters<typeof ensureLibraryFolder>[0];
  const resolve = () => ensureLibraryFolder(drive, 'atomic_notes_app_v03');
  await assert.rejects(resolve(), /rename failed/);
  assert.equal(await resolve(), 'bound');
  assert.equal(folder.name, 'My-Atomic-Notes-Storage');
  assert.equal(await resolve(), 'bound');
  folder.name = 'My custom folder';
  assert.equal(await resolve(), 'bound');
  assert.equal(updates, 2);
});

test('Drive create reuses an existing file with the same name instead of leaving a second copy', async () => {
  const calls: string[] = [];
  const fakeDrive = (existingId: string | null) => ({ files: {
    async list(args: { q: string }) { calls.push(`list:${args.q}`); return { data: { files: existingId ? [{ id: existingId }] : [] } }; },
    async update(args: { fileId: string }) { calls.push(`update:${args.fileId}`); return { data: { id: args.fileId, headRevisionId: '2' } }; },
    async create(args: { requestBody: { name: string; parents: string[] } }) { calls.push(`create:${args.requestBody.name}:${args.requestBody.parents[0]}`); return { data: { id: 'new-file', headRevisionId: '1' } }; },
  } }) as unknown as Parameters<typeof createNoteFileWith>[0];

  const reused = await createNoteFileWith(fakeDrive('file-9'), 'folder-1', 'note.atomic', { a: 1 });
  assert.equal(reused.id, 'file-9');
  assert.deepEqual(calls.map((call) => call.split(':')[0]), ['list', 'update']);
  assert.match(calls[0], /name = 'note\.atomic' and 'folder-1' in parents and trashed = false/);

  calls.length = 0;
  const created = await createNoteFileWith(fakeDrive(null), "fold'er", 'note.atomic', { a: 1 });
  assert.equal(created.id, 'new-file');
  assert.deepEqual(calls.map((call) => call.split(':')[0]), ['list', 'create']);
  assert.ok(calls[0].includes("'fold\\'er' in parents"));
});

test('encrypted and plaintext note content cannot be mixed', () => {
  const base = { id: 'cfded5cb-1027-43a6-9f16-563a8132995e', kind: 'text', title: '', body: '', items: [], pinned: false,
    deleted: false, created_at: '2026-09-14T18:00:00Z' };
  assert.equal(remoteNoteRowSchema.safeParse({ ...base, enc_v: 1, payload: 'ciphertext' }).success, true);
  assert.equal(remoteNoteRowSchema.safeParse({ ...base, enc_v: 1, payload: null }).success, false);
  assert.equal(remoteNoteRowSchema.safeParse({ ...base, enc_v: 1, payload: 'ciphertext', body: 'leak' }).success, false);
  assert.equal(remoteNoteRowSchema.safeParse({ ...base, enc_v: 0, payload: 'ciphertext' }).success, false);
  assert.equal(remoteNoteRowSchema.safeParse({ ...base, enc_v: 0, payload: null, body: 'x'.repeat(NOTE_LIMITS.body + 1) }).success, false);
});

test('configuration issues name variables without exposing values', () => {
  const secret = 'super-secret-value-that-must-not-leak-into-output';
  const good = {
    MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.net', TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', ADMIN_API_KEY: 'k'.repeat(32),
    GOOGLE_REDIRECT_URI: 'https://atomic-notes-server-gde2e.vercel.app/api/auth/callback',
  } as NodeJS.ProcessEnv;
  assert.deepEqual(getEnvIssues(good), []);
  const bad = { ...good, TOKEN_ENCRYPTION_KEY: secret, ADMIN_API_KEY: 'short', GOOGLE_CLIENT_ID: '', GOOGLE_REDIRECT_URI: 'http://localhost/cb' } as NodeJS.ProcessEnv;
  const issues = getEnvIssues(bad);
  assert.deepEqual(issues.map((issue) => issue.name).sort(), ['ADMIN_API_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_REDIRECT_URI', 'TOKEN_ENCRYPTION_KEY']);
  assert.equal(JSON.stringify(issues).includes(secret), false);
  assert.doesNotThrow(() => assertProductionEnvironment({ ...bad, VERCEL_ENV: 'preview' } as NodeJS.ProcessEnv));
  assert.throws(() => assertProductionEnvironment({ ...bad, VERCEL_ENV: 'production' } as NodeJS.ProcessEnv), /TOKEN_ENCRYPTION_KEY/);
  assert.throws(() => assertProductionEnvironment({ ...bad, NODE_ENV: 'production' } as NodeJS.ProcessEnv), (error: Error) => !error.message.includes(secret));
});

test('Google error shapes are recognised: missing Drive file and revoked or expired grant', () => {
  for (const missing of [{ code: 404 }, { code: '404' }, { status: 404 }, { response: { status: 404 } }]) {
    assert.equal(isDriveNotFound(missing), true, JSON.stringify(missing));
  }
  for (const other of [{ code: 500 }, { status: 403 }, new Error('boom'), null, undefined, 'text']) {
    assert.equal(isDriveNotFound(other), false);
  }
  assert.equal(isInvalidGrant({ response: { data: { error: 'invalid_grant' } } }), true);
  assert.equal(isInvalidGrant(new Error('invalid_grant: Token has been expired or revoked.')), true);
  assert.equal(isInvalidGrant(new Error('socket hang up')), false);
  assert.equal(isInvalidGrant(null), false);
});

test('only our own errors show their code; Google errors with a status never leak', async () => {
  const app = new Hono();
  registerErrorHandler(app);
  app.get('/reauth', () => { throw httpError('google_reauth_required', 401); });
  app.get('/busy', () => { throw httpError('operation_in_progress', 409); });
  // A Google client error also has a numeric status and a message that may contain request details.
  app.get('/google', () => { throw Object.assign(new Error('Bearer ya29.secret-token in request'), { status: 401 }); });
  const reauth = await app.request('/reauth');
  assert.deepEqual([reauth.status, await reauth.json()], [401, { error: 'google_reauth_required' }]);
  const busy = await app.request('/busy');
  assert.deepEqual([busy.status, await busy.json()], [409, { error: 'operation_in_progress' }]);
  const google = await app.request('/google');
  assert.equal(google.status, 500);
  assert.deepEqual(await google.json(), { error: 'internal_error' });
});

test('a revoked Google grant answers 401 google_reauth_required and logs no request headers', async () => {
  const app = new Hono();
  registerErrorHandler(app);
  app.get('/revoked', () => {
    throw Object.assign(new Error('invalid_grant'), {
      response: { data: { error: 'invalid_grant' } },
      config: { headers: { Authorization: 'Bearer ya29.super-secret-token' } },
    });
  });
  app.get('/boom', () => {
    throw Object.assign(new Error('Request failed with status code 500'), { config: { headers: { Authorization: 'Bearer ya29.super-secret-token' } } });
  });
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    const revoked = await app.request('/revoked');
    assert.deepEqual([revoked.status, await revoked.json()], [401, { error: 'google_reauth_required' }]);
    assert.equal((await app.request('/boom')).status, 500);
  } finally { console.error = original; }
  assert.ok(logged.length >= 1);
  assert.equal(logged.join('\n').includes('ya29.super-secret-token'), false);
});

test('relative imports name .js files so the compiled output runs under plain Node ESM', () => {
  // tsx (used by these tests) forgives extensionless imports; the compiled output on Vercel does not.
  const offenders: string[] = [];
  const specifier = /(?:\bfrom\s+|^\s*import\s+|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]*)\1/gm;
  const scan = (file: string) => {
    for (const match of readFileSync(file, 'utf8').matchAll(specifier)) {
      if (!/\.(js|mjs|cjs|json)$/.test(match[2])) offenders.push(`${file}: ${match[2]}`);
    }
  };
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith('.ts') && !path.endsWith('.d.ts')) scan(path);
    }
  };
  walk('src'); walk('api');
  assert.deepEqual(offenders, []);
});

test('Drive rate limits and 5xx are retryable; not-found, auth and bad requests are not', () => {
  const rateLimited = (reason: string) => ({ response: { status: 403, data: { error: { errors: [{ reason }] } } } });
  assert.equal(isDriveRetryable({ response: { status: 429 } }), true);
  assert.equal(isDriveRetryable({ status: 503 }), true);
  assert.equal(isDriveRetryable({ code: 500 }), true);
  assert.equal(isDriveRetryable(rateLimited('userRateLimitExceeded')), true);
  assert.equal(isDriveRetryable({ status: 403, errors: [{ reason: 'rateLimitExceeded' }] }), true);
  assert.equal(isDriveRetryable(rateLimited('insufficientFilePermissions')), false);
  for (const status of [400, 401, 404]) assert.equal(isDriveRetryable({ response: { status } }), false);
  assert.equal(isDriveRetryable(new Error('simulated_drive_failure')), false);
  assert.equal(isDriveRetryable(null), false);
});

test('withDriveRetry backs off on rate limits, then gives up; final errors are not retried', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  let calls = 0;
  const flaky = async () => { if (++calls < 3) throw { response: { status: 429 } }; return 'written'; };
  assert.equal(await withDriveRetry(flaky, { sleep, baseMs: 100 }), 'written');
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 100 && waits[0] < 200 && waits[1] >= 200 && waits[1] < 300);

  calls = 0;
  await assert.rejects(withDriveRetry(async () => { calls++; throw { status: 503 }; }, { sleep, attempts: 3 }));
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(withDriveRetry(async () => { calls++; throw Object.assign(new Error('gone'), { code: 404 }); }, { sleep }), /gone/);
  assert.equal(calls, 1);
});

test('the welcome notifications have fixed, unique ids and point where the App can go', () => {
  const ids = WELCOME_NOTIFICATIONS.map((n) => n._id);
  assert.equal(new Set(ids).size, 3);
  for (const id of ids) assert.ok(z.string().uuid().safeParse(id).success, id);
  assert.deepEqual(WELCOME_NOTIFICATIONS.map((n) => n.actionUrl), [SUPPORT_URL, '/energypage', null]);
  assert.equal(new URL(SUPPORT_URL).protocol, 'https:');
  for (const n of WELCOME_NOTIFICATIONS) assert.equal(/[—;]/.test(n.description + n.subject), false, n.subject);
  // No payment platform by name: the website's support page says where to go.
  for (const n of WELCOME_NOTIFICATIONS) {
    assert.equal(/patreon|ko-?fi|paypal|buy ?me ?a ?coffee/i.test(`${n.subject} ${n.description} ${n.action ?? ''}`), false, n.subject);
  }
});

// New-policy contract tests; these are additions, not claims of a pre-existing bug fix.
import { coinExpiry, coinPolicyActivation, openingCoinLots, lotToWire } from '../src/lib/coinPolicy';
test('opening balance retains the welcome credit time after partial conversion', () => {
  const gift = new Date('2026-12-31T12:11:36.225Z');
  const activated = new Date('2027-01-01T08:00:00Z');
  const [batch] = openingCoinLots('owner', 3, activated, [
    { createdAt: new Date(+gift + 60000), coinsDelta: -2, resultingCoins: 3 },
    { createdAt: gift, coinsDelta: 5, resultingCoins: 5 },
  ]);
  assert.equal(batch.creditedAt, gift);
  assert.equal(batch.expiresAt?.toISOString(), '2027-12-31T12:11:36.225Z');
  assert.equal(lotToWire(batch, new Date(+batch.expiresAt! - 1)).remaining, 3);
  assert.equal(lotToWire(batch, batch.expiresAt!).remaining, 0);
});
test('migration preserves each credit deadline and never renews an older remainder', () => {
  const earlier = new Date('2026-01-01T00:00:00Z'), later = new Date('2026-12-01T00:00:00Z');
  const now = new Date('2027-01-03T00:00:00Z');
  const entries = [
    { createdAt: new Date(+later + 1), coinsDelta: -4, resultingCoins: 11 },
    { createdAt: later, coinsDelta: 10, resultingCoins: 15 },
    { createdAt: earlier, coinsDelta: 5, resultingCoins: 5 },
  ];
  const lots = openingCoinLots('owner', 11, now, entries);
  assert.deepEqual(lots.map(l => [l.remaining, l.expiresAt, lotToWire(l, now).remaining]),
    [[10, coinExpiry(later), 10], [1, coinExpiry(earlier), 0]]);
  assert.equal(new Set(lots.map(l => l._id)).size, 2);
  assert.throws(() => openingCoinLots('owner', 11, now, entries.slice(0, 2)), /history_incomplete/);
  assert.throws(() => openingCoinLots('owner', 12, now, entries), /history_inconsistent/);
});
import { effectiveNoteLimit, capacityExpiry } from '../src/lib/noteCapacity';
test('each new credit lasts exactly 365 days including across leap years', () => {
  for (const [start, end] of [
    ['2026-08-30T23:59:59.123Z', '2027-08-30T23:59:59.123Z'],
    ['2027-08-31T12:34:56.789Z', '2028-08-30T12:34:56.789Z'],
    ['2028-02-29T00:00:00.000Z', '2029-02-28T00:00:00.000Z'],
  ]) assert.equal(coinExpiry(new Date(start)).toISOString(), end);
});
test('capacity falls back exactly at expiry without touching notes or untimed wallets', () => {
  const start = new Date('2027-12-31T12:30:00Z');
  const end = capacityExpiry(start);
  assert.equal(+end - +start, 180 * 86_400_000);
  const wallet = { noteLimit: 200, noteLimitExpiresAt: end };
  assert.equal(effectiveNoteLimit(wallet, new Date(+end - 1)), 200);
  assert.equal(effectiveNoteLimit(wallet, end), 30);
  assert.equal(effectiveNoteLimit({ noteLimit: 100 }, end), 100);
  assert.equal(effectiveNoteLimit(null), 30);
});
test('only v0.3 production defaults to activating coin lots at the launch instant', () => {
  const previousDb = process.env.MONGODB_DB_NAME;
  const previous = process.env.COIN_EXPIRY_ACTIVATED_AT;
  try {
    delete process.env.COIN_EXPIRY_ACTIVATED_AT;
    process.env.MONGODB_DB_NAME = 'atomic_notes_app_v03';
    assert.equal(coinPolicyActivation(new Date('2026-12-31T18:29:59.999Z')), null);
    assert.equal(coinPolicyActivation(new Date('2026-12-31T18:30:00.000Z'))?.toISOString(), '2026-12-31T18:30:00.000Z');
    process.env.MONGODB_DB_NAME = 'atomic_notes_app_staging';
    assert.equal(coinPolicyActivation(), null);
    process.env.COIN_EXPIRY_ACTIVATED_AT = '2026-10-01T00:00:00.000Z';
    assert.equal(coinPolicyActivation(new Date('2026-09-30T23:59:59.999Z')), null);
    assert.equal(coinPolicyActivation(new Date('2026-10-01T00:00:00.000Z'))?.toISOString(), '2026-10-01T00:00:00.000Z');
    for (const bad of ['tomorrow', '2026-10-01', '2026-02-30T00:00:00.000Z']) {
      process.env.COIN_EXPIRY_ACTIVATED_AT = bad;
      assert.throws(() => coinPolicyActivation(), /Invalid COIN_EXPIRY_ACTIVATED_AT/);
    }
  } finally {
    if (previousDb === undefined) delete process.env.MONGODB_DB_NAME;
    else process.env.MONGODB_DB_NAME = previousDb;
    if (previous === undefined) delete process.env.COIN_EXPIRY_ACTIVATED_AT;
    else process.env.COIN_EXPIRY_ACTIVATED_AT = previous;
  }
});


// Independent full-ledger oracle for the proposed retention statistics projection.
import { projectArchivedStatistics, combineLedgerStatistics, LEDGER_WINDOW_MS } from '../src/lib/ledgerStatistics';
import type { EnergyLedgerDoc } from '../src/db/collections';
const statsTime = Date.parse('2026-10-03T12:00:00.000Z');
function statisticsFixture(count: number): EnergyLedgerDoc[] {
  const kinds: EnergyLedgerDoc['kind'][] = ['daily_grant', 'convert', 'spend', 'purchase', 'admin_adjust'];
  return Array.from({ length: count }, (_, i) => ({ _id: `fixture-${i}`, userId: 'fixture-owner',
    kind: kinds[i % kinds.length], coinsDelta: i % 3 === 0 ? 5 : -2, energyDelta: i % 2 ? -10 : 20,
    resultingCoins: 50, resultingEnergy: 100, note: 'Not retained in statistics',
    createdAt: new Date(statsTime - Math.floor(i / 3) * 1000) }));
}
function fullLedgerOracle(rows: EnergyLedgerDoc[], at: number) {
  const result = { tx_24h: 0, coins_granted_24h: 0, energy_spent_24h: 0,
    ledger_by_kind: {} as Record<string, number> };
  for (const row of rows) {
    result.ledger_by_kind[row.kind] = (result.ledger_by_kind[row.kind] ?? 0) + 1;
    if (row.createdAt.getTime() >= at - 86400000) {
      result.tx_24h++;
      if (row.coinsDelta > 0) result.coins_granted_24h += row.coinsDelta;
      if (row.energyDelta < 0) result.energy_spent_24h -= row.energyDelta;
    }
  }
  return result;
}
for (const size of [0, 49, 50, 51, 1000, 10000]) {
  test(`retention statistics equal full ledger after keeping 50 of ${size} entries`, () => {
    const rows = statisticsFixture(size), keep = rows.slice(0, 50), remove = rows.slice(50);
    const archived = projectArchivedStatistics('fixture-owner', remove, statsTime);
    for (const at of [statsTime, statsTime + 1000, statsTime + LEDGER_WINDOW_MS, statsTime + LEDGER_WINDOW_MS + 1]) {
      assert.deepEqual(combineLedgerStatistics(keep, archived, at), fullLedgerOracle(rows, at));
    }
    assert.equal(JSON.stringify(archived).includes('Not retained'), false);
    assert.equal(JSON.stringify(archived).includes('resultingCoins'), false);
  });
}
test('statistics preserve inclusive millisecond cutoff, ties and future legacy timestamps', () => {
  const rows = statisticsFixture(5);
  const times = [statsTime - LEDGER_WINDOW_MS - 1, statsTime - LEDGER_WINDOW_MS,
    statsTime - LEDGER_WINDOW_MS + 1, statsTime - LEDGER_WINDOW_MS, statsTime + 1000];
  rows.forEach((row, i) => { row.createdAt = new Date(times[i]); });
  const archived = projectArchivedStatistics('fixture-owner', rows, statsTime);
  assert.equal(archived.recent.length, 3);
  assert.deepEqual(combineLedgerStatistics([], archived, statsTime), fullLedgerOracle(rows, statsTime));
  assert.deepEqual(combineLedgerStatistics([], archived, statsTime + 1), fullLedgerOracle(rows, statsTime + 1));
});
test('statistics reject mixed owners, duplicate rows and invalid dates', () => {
  const rows = statisticsFixture(1);
  assert.throws(() => projectArchivedStatistics('different-owner', rows, statsTime), /owner_mismatch/);
  assert.throws(() => projectArchivedStatistics('fixture-owner', [rows[0], rows[0]], statsTime), /duplicate/);
  assert.throws(() => projectArchivedStatistics('fixture-owner', [{ ...rows[0], createdAt: new Date(NaN) }], statsTime), /invalid_statistics_time/);
});

test('statistics refuse historical queries older than their projection', () => {
  const archived = projectArchivedStatistics('fixture-owner', statisticsFixture(2), statsTime);
  assert.throws(() => combineLedgerStatistics([], archived, statsTime - 1), /statistics_time_regression/);
});

import { ledgerInspectionArguments, ledgerOrderingIndexReady } from '../src/db/ledgerRetentionInspection';
test('ledger history inspection has no apply mode and refuses every unknown argument', () => {
  assert.equal(ledgerInspectionArguments([]), undefined);
  for (const args of [['--apply'], ['--apply', '--database', 'fixture'], ['--force'], ['--limit', '100'], ['--database', 'fixture']]) {
    assert.throws(() => ledgerInspectionArguments(args), /inspection only/);
  }
});

test('ordering readiness requires full usable non-TTL indexes and legacy-compatible sequence uniqueness', () => {
  for (const mode of ['legacy', 'sequence'] as const) {
    const key = mode === 'legacy' ? { userId: 1, createdAt: -1, _id: -1 } : { userId: 1, historySequence: -1 };
    assert.equal(ledgerOrderingIndexReady([], mode), false);
    assert.equal(ledgerOrderingIndexReady([{ key }], mode), true);
    assert.equal(ledgerOrderingIndexReady([{ key: { ...key, extra: 1 } }], mode), false);
    assert.equal(ledgerOrderingIndexReady([{ key: Object.fromEntries(Object.entries(key).reverse()) }], mode), false);
    for (const options of [{ partialFilterExpression: { historySequence: { $exists: true } } },
      { sparse: true }, { hidden: true }, { collation: { locale: 'en' } }, { expireAfterSeconds: 0 }]) {
      assert.equal(ledgerOrderingIndexReady([{ key, ...options }], mode), false);
    }
    assert.equal(ledgerOrderingIndexReady([{ key, unique: true }], mode), mode === 'legacy');
  }
});

import { ledgerWalletIssues } from '../src/db/ledgerIntegrityInspection';
test('wallet diagnostics accept legacy and contiguous ordered histories without returning account values', () => {
  const id = randomUUID(), wallet = { _id: id };
  assert.deepEqual(ledgerWalletIssues(wallet, []), []);
  assert.deepEqual(ledgerWalletIssues({ ...wallet, historyRetentionVersion: 1, historySequence: 0 }, []), []);
  const rows = [5, 3, 4].map(historySequence => ({ userId: id, historySequence }));
  assert.deepEqual(ledgerWalletIssues({ ...wallet, historyRetentionVersion: 1, historySequence: 5 }, rows), []);
  assert.deepEqual(ledgerWalletIssues({ ...wallet, historyRetentionVersion: 1, historySequence: Number.MAX_SAFE_INTEGER },
    [{ userId: id, historySequence: Number.MAX_SAFE_INTEGER }]), []);
});

test('wallet diagnostics distinguish partial metadata, invalid tails and the active history bound', () => {
  const id = randomUUID(), wallet = { _id: id, historyRetentionVersion: 1, historySequence: 3 };
  for (const fields of [{ historySequence: 2 }, { historyRetentionVersion: 2 }, { historyRetentionVersion: null },
    { historySequence: null }]) {
    assert.deepEqual(ledgerWalletIssues({ _id: id, ...fields }, []), ['partial_wallet_metadata']);
  }
  for (const counter of [undefined, null, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '3']) {
    assert.ok(ledgerWalletIssues({ ...wallet, historySequence: counter }, []).includes('invalid_ordered_history'));
  }
  for (const sequences of [[], [3, 3], [3, 1], [4], [undefined], [0], [-1], [1.5], ['3']]) {
    assert.ok(ledgerWalletIssues(wallet, sequences.map(historySequence => ({ userId: id, historySequence })))
      .includes('invalid_ordered_history'));
  }
  assert.ok(ledgerWalletIssues(wallet, [{ userId: randomUUID(), historySequence: 3 }]).includes('invalid_ordered_history'));
  assert.deepEqual(ledgerWalletIssues({ _id: 'invalid-owner' }, []), ['invalid_wallet_identity']);
  const tooMany = Array.from({ length: 51 }, (_, index) => ({ userId: id, historySequence: index + 1 }));
  assert.deepEqual(ledgerWalletIssues({ ...wallet, historySequence: 51 }, tooMany), ['ordered_history_over_limit']);
  const printed = JSON.stringify(ledgerWalletIssues({ ...wallet, historySequence: -1 }, tooMany));
  assert.equal(printed.includes(id), false);
});
