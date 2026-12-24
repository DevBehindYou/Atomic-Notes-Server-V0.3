import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import type { DriveAdapter } from '../src/routes/notes.js';

const uri = process.env.MONGODB_URI;
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/\?replicaSet=rs0&directConnection=true$/.test(uri ?? '')) {
  throw new Error('Requires a disposable local rs0 replica set');
}

const dbName = 'atomic_test_' + randomUUID().replaceAll('-', '').slice(0, 20);
process.env.MONGODB_DB_NAME = dbName;
process.env.ADMIN_API_KEY = 'owner-fixture-key';
process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
const staffKeys = {
  read: 'read-' + 'a'.repeat(32),
  support: 'supp-' + 'b'.repeat(32),
  campaign: 'camp-' + 'c'.repeat(32),
  finance: 'fina-' + 'd'.repeat(32),
};
process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify([
  { id: 'reader_one', role: 'read', key: staffKeys.read },
  { id: 'support_one', role: 'support', key: staffKeys.support },
  { id: 'campaign_one', role: 'campaign', key: staffKeys.campaign },
  { id: 'finance_one', role: 'finance', key: staffKeys.finance, dailyCoins: 100 },
]);
delete process.env.CONTROLLER_PAUSE_PUBLISHING;

const { getDb, closeDb } = await import('../src/db/mongo.js');
const { collections, ensureIndexes } = await import('../src/db/collections.js');
const { registerErrorHandler } = await import('../src/middleware/errorHandler.js');
const { preventApiCaching } = await import('../src/middleware/preventApiCaching.js');
const { default: admin } = await import('../src/routes/admin.js');
const { default: publicRoute } = await import('../src/routes/public.js');
const { default: notificationsRoute } = await import('../src/routes/notifications.js');
const { default: authRoute } = await import('../src/routes/auth.js');
const { createNotesRoute } = await import('../src/routes/notes.js');
const { encryptToken } = await import('../src/lib/crypto.js');
const { createSession } = await import('../src/lib/session.js');
const { energyEnsure } = await import('../src/lib/energy.js');
const { manageOperationalNotices } = await import('../src/lib/operationalNotices.js');
const { owner: ownerActor } = await import('../src/lib/operatorPolicy.js');

const files = new Map<string, Record<string, unknown>>();
let failNextPush = false;
const fakeDrive: DriveAdapter = {
  async ensureAppFolders() {
    return { notesId: 'folder-notes' };
  },
  async createNoteFile(_a, _r, _f, _fileName, content) {
    if (failNextPush) throw new Error('synthetic_transient_drive_failure');
    const id = 'drive-' + randomUUID();
    files.set(id, structuredClone(content) as Record<string, unknown>);
    return { id, headRevisionId: '1' };
  },
  async updateNoteFile(_a, _r, fileId, content) {
    if (failNextPush) throw new Error('synthetic_transient_drive_failure');
    files.set(fileId, structuredClone(content) as Record<string, unknown>);
    return { id: fileId, headRevisionId: '2' };
  },
  async deleteNoteFile(_a, _r, fileId) {
    files.delete(fileId);
  },
  async getNoteFileContent(_a, _r, fileId) {
    return structuredClone(files.get(fileId) ?? {});
  },
};

const app = new Hono().basePath('/api');
app.use('*', preventApiCaching);
registerErrorHandler(app);
app.route('/admin', admin);
app.route('/public', publicRoute);
app.route('/notifications', notificationsRoute);
app.route('/auth', authRoute);
app.route('/notes', createNotesRoute(fakeDrive));

async function req(path: string, init: RequestInit = {}) {
  return app.request('/api' + path, init);
}

async function adminCall(body: object, key?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key !== undefined) headers['x-admin-api-key'] = key;
  return req('/admin/operational-notices', { method: 'POST', headers, body: JSON.stringify(body) });
}

test('CT48 operational notices enforce lifecycle, auth, replay, pause, separation, and non-blocking note paths', { timeout: 90000 }, async (t) => {
  const db = await getDb();
  t.after(async () => {
    delete process.env.CONTROLLER_PAUSE_PUBLISHING;
    try {
      assert.equal(db.databaseName, dbName);
      await db.dropDatabase();
    } finally {
      await closeDb();
    }
  });

  assert.deepEqual(await db.listCollections().toArray(), []);
  await ensureIndexes(db);

  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

  await t.test('owner-only authorization denies anonymous and staff roles', async () => {
    assert.equal((await adminCall({ action: 'read', surface: 'sync' })).status, 401);
    assert.equal((await adminCall({ action: 'read', surface: 'sync' }, 'wrong-key')).status, 401);
    for (const key of Object.values(staffKeys)) {
      assert.equal((await adminCall({ action: 'read', surface: 'sync' }, key)).status, 403);
    }
    const ok = await adminCall({ action: 'read', surface: 'sync' }, process.env.ADMIN_API_KEY);
    assert.equal(ok.status, 200);
    const body = await ok.json() as { revision: number; current: { kind: string }; revisions: unknown[] };
    assert.equal(body.revision, 0);
    assert.equal(body.current.kind, 'none');
    assert.deepEqual(body.revisions, []);
  });

  await t.test('preview evaluates UTC visibility without writing any records', async () => {
    const start = iso(3_600_000);
    const end = iso(7_200_000);
    const announce = iso(600_000);
    const beforeRes = await adminCall({
      action: 'preview', surface: 'sync', kind: 'maintenance',
      title: 'Planned sync window', message: 'Local notes remain editable.',
      announce_at: announce, starts_at: start, ends_at: end, at: iso(300_000),
    }, process.env.ADMIN_API_KEY);
    assert.equal(beforeRes.status, 200);
    assert.deepEqual((await beforeRes.json() as { visibility: object }).visibility, { visible: false, phase: 'before_window' });

    const schedRes = await adminCall({
      action: 'preview', surface: 'sync', kind: 'maintenance',
      title: 'Planned sync window', message: 'Local notes remain editable.',
      announce_at: announce, starts_at: start, ends_at: end, at: iso(1_800_000),
    }, process.env.ADMIN_API_KEY);
    assert.deepEqual((await schedRes.json() as { visibility: object }).visibility, { visible: true, phase: 'scheduled' });

    const activeRes = await adminCall({
      action: 'preview', surface: 'sync', kind: 'maintenance',
      title: 'Planned sync window', message: 'Local notes remain editable.',
      announce_at: announce, starts_at: start, ends_at: end, at: iso(3_600_000),
    }, process.env.ADMIN_API_KEY);
    assert.deepEqual((await activeRes.json() as { visibility: object }).visibility, { visible: true, phase: 'active' });

    const expiredRes = await adminCall({
      action: 'preview', surface: 'sync', kind: 'maintenance',
      title: 'Planned sync window', message: 'Local notes remain editable.',
      announce_at: announce, starts_at: start, ends_at: end, at: iso(7_200_000),
    }, process.env.ADMIN_API_KEY);
    assert.deepEqual((await expiredRes.json() as { visibility: object }).visibility, { visible: false, phase: 'expired' });

    assert.equal(await db.collection('operational_notices').countDocuments({}), 0);
    assert.equal(await db.collection('operational_notice_revisions').countDocuments({}), 0);
  });

  await t.test('schedule -> active -> resolved -> rollback preserves audit trail, replay, and concurrency', async () => {
    const key = process.env.ADMIN_API_KEY!;
    const reqSchedule = randomUUID();
    const schedulePayload = {
      action: 'schedule',
      request_id: reqSchedule,
      surface: 'sync',
      expected_revision: 0,
      title: 'CANARY_PRIVATE_TITLE maintenance',
      message: 'CANARY_PRIVATE_MESSAGE edits stay saved on device.',
      announce_at: iso(-60_000),
      starts_at: iso(1_800_000),
      ends_at: iso(5_400_000),
      reason: 'Scheduled DB maintenance',
    };
    const [raceA, raceB] = await Promise.all([
      adminCall(schedulePayload, key),
      adminCall({ ...schedulePayload, request_id: randomUUID() }, key),
    ]);
    assert.deepEqual([raceA.status, raceB.status].sort(), [200, 409]);

    const winnerBody = await (raceA.status === 200 ? raceA : raceB).json() as {
      revision: number; current: { kind: string }; visibility: { phase: string; visible: boolean };
    };
    assert.equal(winnerBody.revision, 1);
    assert.equal(winnerBody.current.kind, 'maintenance');
    assert.deepEqual(winnerBody.visibility, { visible: true, phase: 'scheduled' });

    const pubSched = await req('/public/operational-notices?surface=sync');
    assert.equal(pubSched.status, 200);
    assert.match(pubSched.headers.get('cache-control') ?? '', /no-store/);
    const pubSchedJson = await pubSched.json() as {
      server_time: string;
      notices: Array<{ surface: string; phase: string; informational: boolean; channel: string }>;
    };
    assert.ok(Number.isFinite(Date.parse(pubSchedJson.server_time)));
    assert.equal(pubSchedJson.notices.length, 1);
    assert.equal(pubSchedJson.notices[0].phase, 'scheduled');
    assert.equal(pubSchedJson.notices[0].informational, true);
    assert.equal(pubSchedJson.notices[0].channel, 'in_app_operational');

    const pubWeb = await (await req('/public/operational-notices?surface=web')).json() as { notices: unknown[] };
    assert.equal(pubWeb.notices.length, 0);

    // Replay same request_id + payload if raceA won, otherwise test fresh idempotent replay on incident.
    const incReqId = randomUUID();
    const incBody = {
      action: 'publish_incident',
      request_id: incReqId,
      surface: 'sync',
      expected_revision: 1,
      title: 'Delayed cloud sync',
      message: 'Keep writing offline; queued sync retries remain safe.',
      severity: 'critical',
    };
    const incRes = await adminCall(incBody, key);
    assert.equal(incRes.status, 200);
    assert.equal((await incRes.json() as { revision: number }).revision, 2);

    const replayRes = await adminCall(incBody, key);
    assert.equal(replayRes.status, 200);
    const replayJson = await replayRes.json() as { revision: number; replayed?: boolean };
    assert.equal(replayJson.revision, 2);
    assert.equal(replayJson.replayed, true);

    const conflictReplay = await adminCall({ ...incBody, title: 'Different payload' }, key);
    assert.equal(conflictReplay.status, 409);
    assert.equal((await conflictReplay.json() as { error: string }).error, 'request_id_conflict');

    const staleRes = await adminCall({
      action: 'resolve',
      request_id: randomUUID(),
      surface: 'sync',
      expected_revision: 1,
      title: 'Stale resolve',
      message: 'Should fail conflict check.',
    }, key);
    assert.equal(staleRes.status, 409);
    assert.equal((await staleRes.json() as { error: string }).error, 'operational_notice_revision_conflict');

    const resolveRes = await adminCall({
      action: 'resolve',
      request_id: randomUUID(),
      surface: 'sync',
      expected_revision: 2,
      title: 'Sync restored',
      message: 'Queued edits are syncing again.',
    }, key);
    assert.equal(resolveRes.status, 200);
    assert.equal((await resolveRes.json() as { revision: number; visibility: { phase: string } }).visibility.phase, 'resolved');

    const rollbackReqId = randomUUID();
    const rollbackBody = {
      action: 'rollback',
      request_id: rollbackReqId,
      surface: 'sync',
      expected_revision: 3,
      target_revision: 1,
      reason: 'Restore scheduled window notice',
    };
    const rollbackRes = await adminCall(rollbackBody, key);
    assert.equal(rollbackRes.status, 200);
    const rbJson = await rollbackRes.json() as { revision: number; restored_from_revision: number; current: { kind: string } };
    assert.equal(rbJson.revision, 4);
    assert.equal(rbJson.restored_from_revision, 1);
    assert.equal(rbJson.current.kind, 'maintenance');

    const rollbackReplay = await adminCall(rollbackBody, key);
    assert.equal(rollbackReplay.status, 200);
    assert.equal((await rollbackReplay.json() as { replayed?: boolean }).replayed, true);

    const badRollback = await adminCall({
      action: 'rollback',
      request_id: randomUUID(),
      surface: 'sync',
      expected_revision: 4,
      target_revision: 4,
    }, key);
    assert.equal(badRollback.status, 409);

    // Pause publishing blocks new windows/incidents and rollback to maintenance/incident,
    // while permitting read, preview, resolve, clear, and rollback to resolved/none.
    process.env.CONTROLLER_PAUSE_PUBLISHING = 'true';
    try {
      assert.equal((await adminCall({
        action: 'schedule', request_id: randomUUID(), surface: 'android', expected_revision: 0,
        title: 'Blocked', message: 'Paused', starts_at: iso(60_000), ends_at: iso(3_600_000),
      }, key)).status, 403);
      assert.equal((await adminCall({
        action: 'publish_incident', request_id: randomUUID(), surface: 'android', expected_revision: 0,
        title: 'Blocked', message: 'Paused',
      }, key)).status, 403);
      assert.equal((await adminCall({
        action: 'rollback', request_id: randomUUID(), surface: 'sync', expected_revision: 4, target_revision: 2,
      }, key)).status, 403);
      assert.equal((await adminCall({
        action: 'rollback', request_id: randomUUID(), surface: 'sync', expected_revision: 4, target_revision: 3,
      }, key)).status, 200);
      assert.equal((await adminCall({
        action: 'clear', request_id: randomUUID(), surface: 'sync', expected_revision: 5,
      }, key)).status, 200);
    } finally {
      delete process.env.CONTROLLER_PAUSE_PUBLISHING;
    }

    const auditDocs = await db.collection('controller_operator_audit').find({ kind: 'notification' }).toArray();
    assert.equal(auditDocs.length, 6);
    const auditBlob = JSON.stringify(auditDocs);
    assert.equal(auditBlob.includes('CANARY_PRIVATE_TITLE'), false);
    assert.equal(auditBlob.includes('CANARY_PRIVATE_MESSAGE'), false);

    // Strict separation: zero legacy announcements or inbox campaign documents created.
    assert.equal(await collections.notifications(db).countDocuments({}), 0);
    assert.equal(await collections.notificationRecipients(db).countDocuments({}), 0);

    // Active global incident does not leak into /public/notifications/active or user inbox.
    const allInc = await adminCall({
      action: 'publish_incident',
      request_id: randomUUID(),
      surface: 'all',
      expected_revision: 0,
      title: 'All-surface incident',
      message: 'Local editing, sync retries, and sign-out keep working.',
      severity: 'critical',
    }, key);
    assert.equal(allInc.status, 200);

    const legacyPublic = await (await req('/public/notifications/active')).json() as { rows: unknown[] };
    assert.equal(legacyPublic.rows.length, 0);

    // Create disposable user and verify local push/retry/pull/inbox/logout all still succeed.
    const userId = randomUUID();
    const t0 = new Date();
    await collections.users(db).insertOne({
      _id: userId,
      email: 'ct48-user@example.test',
      displayName: null,
      createdAt: t0,
      updatedAt: t0,
    });
    await collections.googleAccounts(db).insertOne({
      _id: randomUUID(),
      userId,
      googleAccountId: randomUUID(),
      encryptedAccessToken: encryptToken('access-fixture'),
      encryptedRefreshToken: encryptToken('refresh-fixture'),
      tokenExpiry: new Date(Date.now() + 3_600_000),
      driveRootFolderId: 'folder-notes',
      createdAt: t0,
    });
    await energyEnsure(db, userId);
    const token = await createSession(db, userId, 'ct48-test-agent');

    const inbox = await (await req('/notifications', { headers: { authorization: `Bearer ${token}` } })).json() as { rows: unknown[] };
    assert.equal(inbox.rows.length, 0);

    const noteId = randomUUID();
    const reqPushId = randomUUID();
    const noteRow = {
      id: noteId,
      kind: 'text' as const,
      title: 'Saved during critical incident',
      body: 'Offline edits remain durable.',
      items: [],
      pinned: false,
      deleted: false,
      enc_v: 0 as const,
      payload: null,
      base_version: 0,
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };
    const pushHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    await collections.atomicUsers(db).updateOne({ _id: userId }, { $set: { lastStandardSyncAt: null, energy: 100 } });
    failNextPush = true;
    const failedPush = await req('/notes/push', {
      method: 'POST', headers: pushHeaders,
      body: JSON.stringify({ requestId: reqPushId, mode: 'instant', rows: [noteRow] }),
    });
    assert.equal(failedPush.status, 502);
    failNextPush = false;

    const replayFailed = await req('/notes/push', {
      method: 'POST', headers: pushHeaders,
      body: JSON.stringify({ requestId: reqPushId, mode: 'instant', rows: [noteRow] }),
    });
    assert.equal(replayFailed.status, 502);

    await collections.atomicUsers(db).updateOne({ _id: userId }, { $set: { lastStandardSyncAt: null, energy: 100 } });
    const retryPush = await req('/notes/push', {
      method: 'POST', headers: pushHeaders,
      body: JSON.stringify({ requestId: randomUUID(), mode: 'instant', rows: [noteRow] }),
    });
    assert.equal(retryPush.status, 200);

    const pulled = await (await req('/notes/pull', { headers: { authorization: `Bearer ${token}` } })).json() as {
      rows: Array<{ id: string; body: string }>;
    };
    assert.equal(pulled.rows.find((r) => r.id === noteId)?.body, noteRow.body);

    // Sign-out remains available during an active critical incident.
    const logoutRes = await req('/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    assert.equal(logoutRes.status, 200);
    assert.equal((await logoutRes.json() as { ok: boolean }).ok, true);
  });

  await t.test('future maintenance rejects resolve before start boundary and allows resolve at start', async () => {
    const key = process.env.ADMIN_API_KEY!;
    const startMs = Date.now() + 3_600_000;
    const endMs = startMs + 3_600_000;
    const scheduled = await adminCall({
      action: 'schedule',
      request_id: randomUUID(),
      surface: 'web',
      expected_revision: 0,
      title: 'Future web maintenance',
      message: 'Not started yet.',
      announce_at: new Date(startMs - 7_200_000).toISOString(),
      starts_at: new Date(startMs).toISOString(),
      ends_at: new Date(endMs).toISOString(),
    }, key);
    assert.equal(scheduled.status, 200);

    // Public HTTP resolve before starts_at must return 409 maintenance_not_started and leave maintenance visible.
    const earlyResolve = await adminCall({
      action: 'resolve',
      request_id: randomUUID(),
      surface: 'web',
      expected_revision: 1,
      title: 'Premature resolution',
      message: 'Should be rejected.',
    }, key);
    assert.equal(earlyResolve.status, 409);
    assert.equal((await earlyResolve.json() as { error: string }).error, 'maintenance_not_started');

    const publicView = await (await req('/public/operational-notices?surface=web')).json() as {
      notices: Array<{ surface: string; kind: string; phase: string }>;
    };
    const webNotice = publicView.notices.find((n) => n.surface === 'web');
    assert.equal(webNotice?.kind, 'maintenance');
    assert.equal(webNotice?.phase, 'scheduled');

    // Explicit clock boundary: starts_at - 1ms rejects, exact starts_at succeeds.
    await assert.rejects(
      () => manageOperationalNotices(db, {
        action: 'resolve',
        request_id: randomUUID(),
        surface: 'web',
        expected_revision: 1,
        title: 'Boundary minus 1ms',
        message: 'Still before start.',
      }, ownerActor, false, new Date(startMs - 1)),
      /maintenance_not_started/,
    );
    const atStart = await manageOperationalNotices(db, {
      action: 'resolve',
      request_id: randomUUID(),
      surface: 'web',
      expected_revision: 1,
      title: 'Web restored',
      message: 'Resolved at exact start boundary.',
    }, ownerActor, false, new Date(startMs)) as { revision: number; current: { kind: string } };
    assert.equal(atStart.revision, 2);
    assert.equal(atStart.current.kind, 'resolved');

    // Future maintenance can still be cancelled cleanly with clear.
    const communitySched = await adminCall({
      action: 'schedule',
      request_id: randomUUID(),
      surface: 'community',
      expected_revision: 0,
      title: 'Future community maintenance',
      message: 'Will be cancelled.',
      starts_at: new Date(startMs).toISOString(),
      ends_at: new Date(endMs).toISOString(),
    }, key);
    assert.equal(communitySched.status, 200);
    const cancelled = await adminCall({
      action: 'clear',
      request_id: randomUUID(),
      surface: 'community',
      expected_revision: 1,
    }, key);
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json() as { current: { kind: string } }).current.kind, 'none');
  });

  await t.test('publishing pause permits exact read-only receipt replay while blocking new writes and conflicts', async () => {
    const key = process.env.ADMIN_API_KEY!;
    const reqId = randomUUID();
    const incidentInput = {
      action: 'publish_incident',
      request_id: reqId,
      surface: 'android',
      expected_revision: 0,
      title: 'Synthetic Android incident',
      message: 'No account or data changes.',
      severity: 'critical',
    };
    const committed = await adminCall(incidentInput, key);
    assert.equal(committed.status, 200);
    const committedBody = await committed.json() as { revision: number; current: { title: string } };
    assert.equal(committedBody.revision, 1);

    const revBefore = await db.collection('operational_notice_revisions').countDocuments({ surface: 'android' });
    const auditBefore = await db.collection('controller_operator_audit').countDocuments({ kind: 'notification', scope: 'android' });
    assert.equal(revBefore, 1);
    assert.equal(auditBefore, 1);

    process.env.CONTROLLER_PAUSE_PUBLISHING = 'true';
    try {
      const replay = await adminCall(incidentInput, key);
      assert.equal(replay.status, 200);
      const replayBody = await replay.json() as { revision: number; replayed?: boolean; current: { title: string } };
      assert.equal(replayBody.replayed, true);
      assert.equal(replayBody.revision, 1);
      assert.equal(replayBody.current.title, committedBody.current.title);

      const tampered = await adminCall({ ...incidentInput, title: 'Changed title' }, key);
      assert.equal(tampered.status, 409);
      assert.equal((await tampered.json() as { error: string }).error, 'request_id_conflict');

      const newPublish = await adminCall({ ...incidentInput, request_id: randomUUID(), expected_revision: 1 }, key);
      assert.equal(newPublish.status, 403);
      assert.equal((await newPublish.json() as { error: string }).error, 'publishing_paused');

      const newSchedule = await adminCall({
        action: 'schedule',
        request_id: randomUUID(),
        surface: 'gateway',
        expected_revision: 0,
        title: 'Blocked while paused',
        message: 'Must fail 403.',
        starts_at: new Date(Date.now() + 60_000).toISOString(),
        ends_at: new Date(Date.now() + 3_600_000).toISOString(),
      }, key);
      assert.equal(newSchedule.status, 403);
      assert.equal((await newSchedule.json() as { error: string }).error, 'publishing_paused');

      assert.equal(await db.collection('operational_notice_revisions').countDocuments({ surface: 'android' }), revBefore);
      assert.equal(await db.collection('controller_operator_audit').countDocuments({ kind: 'notification', scope: 'android' }), auditBefore);
    } finally {
      delete process.env.CONTROLLER_PAUSE_PUBLISHING;
    }
  });
});
