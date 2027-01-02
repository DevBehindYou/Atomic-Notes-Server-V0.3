import { preventApiCaching } from '../src/middleware/preventApiCaching.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { BSON, type Db } from 'mongodb';
import { applySyncRetention, inspectSyncRetention } from '../src/db/syncRetention';

// This suite creates and drops only its own database on a disposable local runner.
const uri = process.env.MONGODB_URI;
// Default: a disposable localhost replica set only. A developer may opt in to a temporary database inside an
// Atlas cluster: the suite still creates a uniquely named database and drops only that one at the end.
const localReplicaSet = /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+(?:[/?]|$)/.test(uri ?? '');
const atlasTempDb = process.env.INTEGRATION_ALLOW_ATLAS_TEMP_DB === 'yes' && /^mongodb\+srv:\/\//.test(uri ?? '');
if (!uri || !(localReplicaSet || atlasTempDb)) {
  throw new Error('Integration tests require a disposable localhost MongoDB replica set');
}
// Atlas limits database names to 38 bytes.
const databaseName = `atomic_test_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
process.env.MONGODB_DB_NAME = databaseName;
delete process.env.COIN_EXPIRY_ACTIVATED_AT; // Existing contract/budget fixtures exercise staged, inactive policy.
process.env.ADMIN_API_KEY = 'test-admin-key';
process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64');

const { appendLedger } = await import('../src/lib/ledger');
const { getDb, closeDb, withTransaction } = await import('../src/db/mongo');
const { collections, ensureIndexes } = await import('../src/db/collections');
const { createSession, verifySession } = await import('../src/lib/session');
const { energyEnsure, energyConvert, energyGrantDaily } = await import('../src/lib/energy');
const { encryptToken } = await import('../src/lib/crypto');
const { createNotesRoute } = await import('../src/routes/notes');
const { registerErrorHandler } = await import('../src/middleware/errorHandler');
const { default: admin } = await import('../src/routes/admin');
const { default: publicRoute } = await import('../src/routes/public');
const { default: notificationsRoute } = await import('../src/routes/notifications');
const { default: vault } = await import('../src/routes/vault');
const { default: energyRoute } = await import('../src/routes/energy');
const { default: profileRoute } = await import('../src/routes/atomicuser');
const { default: auth, completeGoogleLogin } = await import('../src/routes/auth');
const { beginSync, finishSync, recordSyncResult, syncOperations } = await import('../src/lib/syncOperation');
const { saveNoteMetadata } = await import('../src/lib/noteMetadata');
const { decryptToken } = await import('../src/lib/crypto');
const { remoteNoteRowSchema } = await import('../src/types/noteWire');
const { mongoCommands } = await import('../src/lib/perf');
// Upper bounds on MongoDB commands per one-note operation (set after measuring; lower them when optimizing).
const BUDGET: Record<string, number> = { firstPush: 29, instantPush: 29, cooldownPush: 10, pullOneRow: 4, pullNothing: 2, count: 2 };

test('Server contracts with a real MongoDB replica set and a fake Drive adapter', { timeout: Number(process.env.INTEGRATION_TIMEOUT_MS ?? 120000) }, async (t) => {
  const db = await getDb();
  t.after(async () => {
    try { assert.equal(db.databaseName, databaseName); await db.dropDatabase(); }
    finally { await closeDb(); }
  });
  assert.ok((await db.admin().command({ hello: 1 })).setName, 'Transactions require a replica set');
  await ensureIndexes(db);

  await t.test('R10 retention transition is scoped, preflighted, read-only by default and resumable', async () => {
    const unchangedNames = ['sessions', 'oauth_states', 'operation_locks', 'logs', 'controller_login_attempts'];
    const beforeOther = await Promise.all(unchangedNames.map((name) => db.collection(name).indexes()));
    const createOldIndexes = async (seconds = 30 * 24 * 60 * 60) => {
      await db.collection('notes').createIndex({ updatedAt: 1 }, { name: 'tombstone_ttl', expireAfterSeconds: 30 * 24 * 60 * 60, partialFilterExpression: { deleted: true } });
      await db.collection('sync_operations').createIndex({ createdAt: 1 }, { expireAfterSeconds: seconds });
    };
    // Current dates prevent the TTL monitor interfering with the index transition fixture.
    const fixtures = [
      { collection: 'notes', value: { _id: 'retention-index-sentinel', deleted: true, updatedAt: new Date() } },
      { collection: 'sync_operations', value: { _id: 'retention-index-sentinel', status: 'pending', createdAt: new Date() } },
    ];
    const fixtureCollection = (name: string) => db.collection<{ _id: string; [key: string]: unknown }>(name);
    for (const fixture of fixtures) await fixtureCollection(fixture.collection).insertOne(fixture.value);
    await createOldIndexes(86400); // Unexpected TTL duration must stop before either drop.
    await assert.rejects(() => applySyncRetention(db, databaseName), /sync_retention_index_drift/);
    assert.ok((await db.collection('notes').indexes()).some((i) => i.name === 'tombstone_ttl'));
    await db.collection('sync_operations').dropIndex('createdAt_1');
    await createOldIndexes();
    const plan = await inspectSyncRetention(db);
    assert.deepEqual(plan, { database: databaseName, drops: [
      { collection: 'notes', name: 'tombstone_ttl' }, { collection: 'sync_operations', name: 'createdAt_1' },
    ] });
    assert.deepEqual(await inspectSyncRetention(db), plan, 'inspection must not remove indexes');
    await assert.rejects(() => applySyncRetention(db, 'different_database'), /sync_retention_database_mismatch/);
    assert.deepEqual(await inspectSyncRetention(db), plan, 'wrong database leaves both indexes intact');
    const failingDb = {
      databaseName: db.databaseName,
      listCollections: db.listCollections.bind(db),
      collection(name: string) {
        const collection = db.collection(name);
        return {
          indexes: collection.indexes.bind(collection),
          dropIndex: name === 'sync_operations'
            ? async () => { throw new Error('fixture_index_drop_failure'); }
            : collection.dropIndex.bind(collection),
        };
      },
    } as unknown as typeof db;
    await assert.rejects(() => applySyncRetention(failingDb, databaseName), /fixture_index_drop_failure/);
    assert.deepEqual((await inspectSyncRetention(db)).drops, [{ collection: 'sync_operations', name: 'createdAt_1' }]);
    await applySyncRetention(db, databaseName);
    assert.deepEqual((await applySyncRetention(db, databaseName)).drops, [], 'repeated application is a no-op');
    await ensureIndexes(db);
    assert.deepEqual((await inspectSyncRetention(db)).drops, [], 'general index setup must not restore expiry');
    for (const fixture of fixtures) {
      assert.deepEqual(await fixtureCollection(fixture.collection).findOne({ _id: fixture.value._id }), fixture.value);
      await fixtureCollection(fixture.collection).deleteOne({ _id: fixture.value._id });
    }
    assert.deepEqual(await Promise.all(unchangedNames.map((name) => db.collection(name).indexes())), beforeOther);
  });

  const files = new Map<string, any>();
  let afterUpdateWrite: (() => Promise<void>) | null = null;
  let writes = 0, failDelete = false, failTitle = '', activeReads = 0, peakReads = 0, activeWrites = 0, peakWrites = 0;
  // Simulates what a user can do in Drive outside the app.
  const missingFiles = new Set<string>(); let missingFolder = '', foldersEnsured = 0;
  const notFound = () => Object.assign(new Error('File not found'), { code: 404 });
  // The user revoked the app in their Google account: every Drive call fails as Google reports it.
  let revoked = false;
  const revokedError = () => Object.assign(new Error('invalid_grant'), { response: { data: { error: 'invalid_grant' } } });
  const drive = {
    async createNoteFile(_a: string, _r: string, parent: string, _n: string, content: object) {
      if (revoked) throw revokedError();
      if (missingFolder && parent === missingFolder) throw notFound();
      if ((content as any).title === failTitle && failTitle) throw new Error('simulated_drive_failure');
      peakWrites = Math.max(peakWrites, ++activeWrites); await delay(5); activeWrites--;
      writes++; const id = randomUUID(); files.set(id, structuredClone(content)); return { id, headRevisionId: '1' };
    },
    async updateNoteFile(_a: string, _r: string, id: string, content: object) {
      if (revoked) throw revokedError();
      if (missingFiles.has(id)) throw notFound();
      if ((content as any).title === failTitle && failTitle) throw new Error('simulated_drive_failure');
      peakWrites = Math.max(peakWrites, ++activeWrites); await delay(5); activeWrites--;
      writes++; files.set(id, structuredClone(content)); await afterUpdateWrite?.(); return { id, headRevisionId: '2' };
    },
    async deleteNoteFile(_a: string, _r: string, id: string) {
      if (missingFiles.has(id)) throw notFound();
      if (failDelete) throw new Error('simulated_delete_failure');
      writes++;
    },
    async getNoteFileContent(_a: string, _r: string, id: string) {
      if (revoked) throw revokedError();
      if (missingFiles.has(id)) throw notFound();
      peakReads = Math.max(peakReads, ++activeReads); await delay(5); activeReads--;
      return structuredClone(files.get(id));
    },
    async ensureAppFolders() { foldersEnsured++; missingFolder = ''; return { notesId: 'recreated-folder' }; },
  };
  const app = new Hono(); registerErrorHandler(app);
  app.use('*', preventApiCaching);
  app.route('/api/notes', createNotesRoute(drive));
  app.route('/api/admin', admin); app.route('/api/public', publicRoute); app.route('/api/notifications', notificationsRoute);
  app.route('/api/energy', energyRoute); app.route('/api/atomicuser', profileRoute);
  app.route('/api/vault', vault); app.route('/api/auth', auth);
  const request = (path: string, method = 'GET', body?: object, token?: string, adminKey?: string) => app.request(`/api${path}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(adminKey ? { 'x-admin-api-key': adminKey } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  async function user(email = `${randomUUID()}@example.com`) {
    const id = randomUUID(), now = new Date();
    await collections.users(db).insertOne({ _id: id, email, displayName: null, createdAt: now, updatedAt: now });
    await collections.googleAccounts(db).insertOne({ _id: randomUUID(), userId: id, googleAccountId: randomUUID(),
      encryptedAccessToken: encryptToken('test-access'), encryptedRefreshToken: encryptToken('test-refresh'),
      tokenExpiry: new Date(Date.now() + 3600000), driveRootFolderId: 'test-folder', createdAt: now });
    await energyEnsure(db, id);
    return { id, token: await createSession(db, id) };
  }
  // Paid sync fixtures model a user opening Home before uploading.
  async function openedUser() {
    const account = await user();
    const opened = await request('/energy/open', 'POST', {}, account.token);
    assert.equal(opened.status, 200);
    return account;
  }
  const owner = await user(), other = await user();
  // Matches Note.toRemote + _sealRemote: updated_at is omitted by the App.
  const row = (overrides = {}) => ({ id: randomUUID(), kind: 'text', title: 'Keep title', body: 'Keep body', items: [],
    pinned: false, deleted: false, created_at: new Date().toISOString(),
    enc_v: 0, payload: null, ...overrides });
  // Opens the hourly standard sync again and tops up energy, for tests about something other than billing.
  const refill = (id: string) => collections.atomicUsers(db).updateOne({ _id: id }, { $set: { lastStandardSyncAt: null, energy: 100 } });
  // The owner is used for many pushes in a row, so its cooldown is reset each time; billing tests use their own accounts.
  const push = async (rows: object[], token = owner.token, requestId = randomUUID(), mode = 'standard') => {
    if (token === owner.token && mode === 'standard') await refill(owner.id);
    return request('/notes/push', 'POST', { rows, requestId, mode }, token);
  };

  await t.test('ledger boundary rejects detached writes and rolls back with wallet mutations', async () => {
    const account = await user();
    const wallet = await collections.atomicUsers(db).findOne({ _id: account.id });
    const before = await collections.energyLedger(db).countDocuments({ userId: account.id });
    const entry = { _id: randomUUID(), userId: account.id, kind: 'admin_adjust' as const,
      coinsDelta: 1, energyDelta: 0, resultingCoins: wallet!.coins + 1,
      resultingEnergy: wallet!.energy, note: 'Synthetic rollback', createdAt: new Date() };
    await withTransaction(async (session) => {
      await session.abortTransaction();
      await assert.rejects(() => appendLedger(db, session, entry), /ledger_transaction_required/);
    });
    await assert.rejects(() => withTransaction(async (session) => {
      await collections.atomicUsers(db).updateOne({ _id: account.id }, { $inc: { coins: 1 } }, { session });
      await appendLedger(db, session, entry);
      throw new Error('fixture_abort_after_ledger');
    }), /fixture_abort_after_ledger/);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), wallet);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), before);
    assert.equal(await collections.energyLedger(db).findOne({ _id: entry._id }), null);
  });

  await t.test('concurrent transactional ledger writes preserve each wallet mutation exactly once', async () => {
    const account = await user();
    const before = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    const count = await collections.energyLedger(db).countDocuments({ userId: account.id });
    await Promise.all(Array.from({ length: 10 }, () => withTransaction(async (session) => {
      const wallet = await collections.atomicUsers(db).findOneAndUpdate({ _id: account.id },
        { $inc: { coins: 1 } }, { returnDocument: 'after', session });
      await appendLedger(db, session, { _id: randomUUID(), userId: account.id, kind: 'admin_adjust',
        coinsDelta: 1, energyDelta: 0, resultingCoins: wallet!.coins, resultingEnergy: wallet!.energy,
        note: 'Synthetic concurrent credit', createdAt: new Date() });
    })));
    assert.equal((await collections.atomicUsers(db).findOne({ _id: account.id }))!.coins, before.coins + 10);
    const entries = await collections.energyLedger(db).find({ userId: account.id, note: 'Synthetic concurrent credit' }).toArray();
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), count + 10);
    assert.deepEqual(entries.map(e => e.resultingCoins).sort((a, b) => a - b),
      Array.from({ length: 10 }, (_, i) => before.coins + i + 1));
  });

  await t.test('transaction history returns the newest 50 deterministically without deleting financial records', async () => {
    const account = await user(), neighbour = await user();
    // Freeze grant eligibility for the fixture.
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { lastDailyGrantAt: new Date() } });
    await collections.energyLedger(db).deleteMany({ userId: account.id });
    const walletBefore = await collections.atomicUsers(db).findOne({ _id: account.id });
    const neighbourBefore = await collections.energyLedger(db).find({ userId: neighbour.id }).toArray();
    for (const size of [0, 49, 50, 51, 205]) {
      await collections.energyLedger(db).deleteMany({ userId: account.id });
      const entries = Array.from({ length: size }, (_, i) => ({
        _id: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
        userId: account.id, kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 1,
        resultingCoins: 0, resultingEnergy: i, note: 'Synthetic history fixture',
        // Ties deliberately cross the page boundary; insertion order is the opposite of ID order.
        createdAt: new Date(1700000000000 + Math.floor(i / 3)),
      }));
      if (entries.length) await collections.energyLedger(db).insertMany(entries);
      const response = await request('/energy', 'GET', undefined, account.token);
      assert.equal(response.status, 200);
      const body = await response.json() as { history: { id: string }[] };
      assert.deepEqual(body.history.map((entry) => entry.id), entries.slice().reverse().slice(0, 50).map((entry) => entry._id));
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), size,
        'read limit must not perform retention cleanup');
      assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), walletBefore);
      assert.deepEqual(await collections.energyLedger(db).find({ userId: neighbour.id }).toArray(), neighbourBefore);
    }
  });

  await t.test('inactive ledger cleanup preserves totals, rolls back and survives repeated concurrent batches', async () => {
    const { archiveLedgerBatch, ledgerArchives, ledgerRecent } = await import('../src/lib/ledgerRetention');
    const { combineLedgerStatistics, projectArchivedStatistics } = await import('../src/lib/ledgerStatistics');
    const account = await user(), neighbour = await user(), at = Date.now();
    await collections.energyLedger(db).deleteMany({ userId: account.id });
    const rows = Array.from({ length: 255 }, (_, i) => ({ _id: randomUUID(), userId: account.id,
      kind: 'admin_adjust' as const, coinsDelta: i % 2 ? -2 : 5, energyDelta: i % 3 ? -10 : 20,
      resultingCoins: 5, resultingEnergy: 0, note: 'Retention fixture', createdAt: new Date(at - Math.floor(i / 3)) }));
    await collections.energyLedger(db).insertMany(rows);
    const wallet = await collections.atomicUsers(db).findOne({ _id: account.id });
    const neighbourRows = await collections.energyLedger(db).find({ userId: neighbour.id }).toArray();
    const expected = combineLedgerStatistics(rows, projectArchivedStatistics(account.id, [], at), at);
    await assert.rejects(() => withTransaction(async session => {
      assert.equal(await archiveLedgerBatch(db, account.id, session, at), 100);
      throw new Error('fixture_abort_after_pruning');
    }), /fixture_abort_after_pruning/);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 255);
    assert.equal(await ledgerArchives(db).findOne({ _id: account.id }), null);
    assert.equal(await ledgerRecent(db).countDocuments({ userId: account.id }), 0);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), wallet);
    const removed = await Promise.all(Array.from({ length: 4 }, () => withTransaction(session => archiveLedgerBatch(db, account.id, session, at))));
    assert.equal(removed.reduce((sum, n) => sum + n, 0), 205);
    assert.equal(await withTransaction(session => archiveLedgerBatch(db, account.id, session, at)), 0);
    const retained = await collections.energyLedger(db).find({ userId: account.id }).sort({ createdAt: -1, _id: -1 }).toArray();
    assert.equal(retained.length, 50);
    const archive = (await ledgerArchives(db).findOne({ _id: account.id }))!;
    const recent = await ledgerRecent(db).find({ userId: account.id }).toArray();
    assert.deepEqual(combineLedgerStatistics(retained, { userId: account.id, projectedAt: archive.projectedAt,
      byKind: archive.byKind, recent }, at), expected);
    assert.deepEqual(await collections.energyLedger(db).find({ userId: neighbour.id }).toArray(), neighbourRows);
    const after = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    assert.equal(after.coins, wallet!.coins); assert.equal(after.energy, wallet!.energy);
    await assert.rejects(() => withTransaction(session => archiveLedgerBatch(db, account.id, session, at - 1)), /statistics_time_regression/);
    await withTransaction(session => archiveLedgerBatch(db, account.id, session, at + 86400001));
    assert.equal(await ledgerRecent(db).countDocuments({ userId: account.id }), 0);
    assert.deepEqual((await ledgerArchives(db).findOne({ _id: account.id }))!.byKind, archive.byKind);
    // Remove this clock-advanced fixture so later real-time Controller tests remain isolated.
    await ledgerArchives(db).deleteOne({ _id: account.id });
    await collections.energyLedger(db).deleteMany({ userId: account.id });
  });

  await t.test('cleanup racing Controller credits preserves balances and snapshot statistics', async () => {
    const { archiveLedgerBatch, readRetainedLedgerStatistics } = await import('../src/lib/ledgerRetention');
    const account = await user(), now = Date.now();
    await collections.energyLedger(db).insertMany(Array.from({ length: 100 }, () => ({
      _id: randomUUID(), userId: account.id, kind: 'spend' as const, coinsDelta: 0, energyDelta: -5,
      resultingCoins: 5, resultingEnergy: 0, note: 'Synthetic earlier spend', createdAt: new Date(now - 1000),
    })));
    const before = await readRetainedLedgerStatistics(db, account.id, now);
    const wallet = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    const observations: Awaited<ReturnType<typeof readRetainedLedgerStatistics>>[] = [];
    await Promise.all([
      ...Array.from({ length: 5 }, async () => { const response = await request('/admin/energy', 'POST', {
        user_id: account.id, coins_delta: 1, energy_delta: 0, request_id: randomUUID(),
      }, undefined, 'test-admin-key'); assert.equal(response.status, 200); }),
      ...Array.from({ length: 3 }, () => withTransaction(session => archiveLedgerBatch(db, account.id, session, now))),
      (async () => { for (let i = 0; i < 8; i++) observations.push(await readRetainedLedgerStatistics(db, account.id, now)); })(),
    ]);
    await withTransaction(session => archiveLedgerBatch(db, account.id, session, now));
    const after = await readRetainedLedgerStatistics(db, account.id, now);
    assert.equal((await collections.atomicUsers(db).findOne({ _id: account.id }))!.coins, wallet.coins + 5);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 50);
    assert.equal(after.tx_24h, before.tx_24h + 5);
    assert.equal(after.coins_granted_24h, before.coins_granted_24h + 5);
    assert.equal(after.energy_spent_24h, before.energy_spent_24h);
    assert.equal(after.ledger_by_kind.admin_adjust, (before.ledger_by_kind.admin_adjust ?? 0) + 5);
    for (const view of observations) {
      const credits = view.tx_24h - before.tx_24h;
      assert.ok(credits >= 0 && credits <= 5);
      assert.equal(view.coins_granted_24h - before.coins_granted_24h, credits);
      assert.equal(view.energy_spent_24h, before.energy_spent_24h);
    }
  });

  await t.test('retention inspection reports over-limit and orphan rows without changing data or indexes', async () => {
    const { inspectLedgerRetention } = await import('../src/db/ledgerRetentionInspection');
    const baseline = await inspectLedgerRetention(db);
    const account = await user(), orphanId = randomUUID();
    await collections.energyLedger(db).deleteMany({ userId: account.id });
    const entry = (userId: string) => ({ _id: randomUUID(), userId, kind: 'admin_adjust' as const,
      coinsDelta: 0, energyDelta: 0, resultingCoins: 0, resultingEnergy: 0, note: 'Private fixture text', createdAt: new Date() });
    await collections.energyLedger(db).insertMany([...Array.from({ length: 51 }, () => entry(account.id)), ...Array.from({ length: 3 }, () => entry(orphanId))]);
    const before = await collections.energyLedger(db).find({}).sort({ _id: 1 }).toArray();
    const names = await db.listCollections({}, { nameOnly: true }).toArray();
    const indexes = await collections.energyLedger(db).indexes();
    const wallet = await collections.atomicUsers(db).findOne({ _id: account.id });
    const result = await inspectLedgerRetention(db);
    assert.equal(result.rows, baseline.rows + 54);
    assert.equal(result.accounts, baseline.accounts + 2);
    assert.equal(result.removableRows, baseline.removableRows + 1);
    assert.equal(result.overLimitAccounts, baseline.overLimitAccounts + 1);
    assert.equal(result.orphanRows, baseline.orphanRows + 3);
    assert.equal(result.activationReady, false);
    assert.equal(result.orderingIndexReady, false);
    assert.equal(result.sequenceOrderingIndexReady, false);
    assert.ok(result.blockers.includes('orphan_history_requires_review'));
    const printed = JSON.stringify(result);
    for (const value of [account.id, orphanId, 'Private fixture text', db.databaseName]) assert.equal(printed.includes(value), false);
    assert.deepEqual(await collections.energyLedger(db).find({}).sort({ _id: 1 }).toArray(), before);
    assert.deepEqual(await collections.energyLedger(db).indexes(), indexes);
    assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), names);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), wallet);
    const fixtureNames = ['fixture_preflight_legacy_order', 'fixture_preflight_sequence_order'];
    await collections.energyLedger(db).createIndex({ userId: 1, createdAt: -1, _id: -1 }, { name: fixtureNames[0] });
    try {
      await collections.energyLedger(db).createIndex({ userId: 1, historySequence: -1 }, { name: fixtureNames[1] });
      try {
        const readyIndexes = await collections.energyLedger(db).indexes();
        const ready = await inspectLedgerRetention(db);
        assert.equal(ready.orderingIndexReady, true); assert.equal(ready.sequenceOrderingIndexReady, true);
        assert.equal(ready.activationReady, false, 'usable indexes do not authorize activation');
        assert.equal(ready.rows, result.rows); assert.equal(ready.orphanRows, result.orphanRows);
        assert.deepEqual(ready.blockers, result.blockers.filter(blocker =>
          blocker !== 'ordering_index_requires_separate_review' && blocker !== 'sequence_ordering_index_requires_separate_review'),
        'creating ordering indexes removes only their blockers, preserving prior provenance findings');
        assert.deepEqual(await collections.energyLedger(db).indexes(), readyIndexes);
        assert.deepEqual(await collections.energyLedger(db).find({}).sort({ _id: 1 }).toArray(), before);
        assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), wallet);
      } finally { await collections.energyLedger(db).dropIndex(fixtureNames[1]); }
    } finally { await collections.energyLedger(db).dropIndex(fixtureNames[0]); }
    assert.deepEqual(await collections.energyLedger(db).indexes(), indexes);
    await collections.energyLedger(db).deleteMany({ userId: { $in: [account.id, orphanId] } });
  });

  await t.test('integrity preflight counts anomalies without exposing or changing their records', async () => {
    const { inspectLedgerRetention } = await import('../src/db/ledgerRetentionInspection');
    const { inspectLedgerIntegrity } = await import('../src/db/ledgerIntegrityInspection');
    const baseline = await inspectLedgerRetention(db);
    const accounts = await Promise.all(Array.from({ length: 9 }, () => user()));
    const [valid, excess, duplicate, gap, missingCounter, partial, unsupported, deepLegacy, empty] = accounts;
    const rawWallets = db.collection<{ _id: string; [key: string]: unknown }>('atomic_users');
    const rawRows = db.collection<{ _id: string; [key: string]: unknown }>('energy_ledger');
    const invalidOwner = 'private-invalid-wallet-id';
    await rawWallets.insertOne({ _id: invalidOwner } as any);
    const entry = (userId: string, historySequence?: number) => ({ _id: randomUUID(), userId,
      kind: 'admin_adjust', coinsDelta: 0, energyDelta: 0, resultingCoins: 5, resultingEnergy: 0,
      note: 'Private integrity fixture', createdAt: new Date(), ...(historySequence === undefined ? {} : { historySequence }) });
    for (const [account, sequences, counter] of [[valid, Array.from({ length: 50 }, (_, i) => 51 + i), 100],
      [excess, Array.from({ length: 51 }, (_, i) => i + 1), 51], [duplicate, [2, 2], 2], [gap, [1, 3], 3],
      [empty, [], 0]] as const) {
      await rawRows.deleteMany({ userId: account.id });
      if (sequences.length) await rawRows.insertMany(sequences.map(sequence => entry(account.id, sequence)));
      await rawWallets.updateOne({ _id: account.id } as any, { $set: { historyRetentionVersion: 1, historySequence: counter } });
    }
    await rawWallets.updateOne({ _id: missingCounter.id } as any, { $set: { historyRetentionVersion: 1 } });
    await rawWallets.updateOne({ _id: partial.id } as any, { $set: { historySequence: 7 } });
    await rawWallets.updateOne({ _id: unsupported.id } as any, { $set: { historyRetentionVersion: 2 } });
    await rawRows.insertMany([...Array.from({ length: 60 }, () => entry(deepLegacy.id)), entry(deepLegacy.id, 20)]);
    const orphanId = randomUUID();
    await rawRows.insertMany([{ ...entry(partial.id), energyDelta: 'malformed-private-value' },
      { ...entry(orphanId), createdAt: 'invalid-private-date' }, entry(orphanId)]);
    const beforeRows = await rawRows.find({}).sort({ _id: 1 }).toArray();
    const beforeWallets = await rawWallets.find({}).sort({ _id: 1 }).toArray();
    const beforeCatalog = await db.listCollections({}, { nameOnly: true }).toArray();
    const beforeIndexes = await rawRows.indexes();
    const result = await inspectLedgerRetention(db);
    assert.equal(result.walletAccounts, baseline.walletAccounts + 10);
    assert.equal(result.invalidWalletIdentities, baseline.invalidWalletIdentities + 1);
    assert.equal(result.orderedAccounts, baseline.orderedAccounts + 6);
    assert.equal(result.partialWalletAccounts, baseline.partialWalletAccounts + 2);
    assert.equal(result.invalidOrderedAccounts, baseline.invalidOrderedAccounts + 3);
    assert.equal(result.overLimitOrderedAccounts, baseline.overLimitOrderedAccounts + 1);
    assert.equal(result.malformedRows, baseline.malformedRows + 2);
    assert.equal(result.orphanRows, baseline.orphanRows + 2);
    assert.equal(result.sequencedUnmarkedRows, baseline.sequencedUnmarkedRows + 1);
    assert.equal(result.activationReady, false);
    for (const blocker of ['malformed_history_requires_review', 'wallet_metadata_requires_review',
      'ordered_history_requires_review', 'unmarked_sequence_rows_require_review', 'orphan_history_requires_review']) {
      assert.ok(result.blockers.includes(blocker));
    }
    const printed = JSON.stringify(result);
    for (const value of [...accounts.map(account => account.id), orphanId, invalidOwner, db.databaseName,
      'Private integrity fixture', 'malformed-private-value', 'invalid-private-date']) assert.equal(printed.includes(value), false);
    assert.deepEqual(await rawRows.find({}).sort({ _id: 1 }).toArray(), beforeRows);
    assert.deepEqual(await rawWallets.find({}).sort({ _id: 1 }).toArray(), beforeWallets);
    assert.deepEqual(await rawRows.indexes(), beforeIndexes);
    assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), beforeCatalog);
    await withTransaction(async session => {
      await session.abortTransaction();
      await assert.rejects(() => inspectLedgerIntegrity(db, session), /transaction_required/);
    });
    await rawRows.deleteMany({ userId: { $in: [...accounts.map(account => account.id), orphanId] } });
    await rawWallets.deleteMany({ _id: { $in: [...accounts.map(account => account.id), invalidOwner] } } as any);
  });

  await t.test('preflight counts and integrity use one snapshot while a credit and metadata change commit', async () => {
    const { inspectLedgerRetention } = await import('../src/db/ledgerRetentionInspection');
    const account = await user(), before = await inspectLedgerRetention(db);
    let signal!: () => void, release!: () => void, anchored = false;
    const reached = new Promise<void>(resolve => { signal = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const pausedDb = new Proxy(db, {
      get(target, property) {
        if (property === 'collection') return (name: string) => {
          const collection = target.collection(name);
          return new Proxy(collection, {
            get(current, method) {
              if (name === 'energy_ledger' && method === 'aggregate' && !anchored) return (...args: any[]) => {
                anchored = true;
                const cursor = (current.aggregate as any)(...args);
                return new Proxy(cursor, {
                  get(currentCursor, cursorMethod) {
                    if (cursorMethod === 'toArray') return async () => {
                      const result = await currentCursor.toArray(); signal(); await resume; return result;
                    };
                    const value = Reflect.get(currentCursor, cursorMethod);
                    return typeof value === 'function' ? value.bind(currentCursor) : value;
                  },
                });
              };
              const value = Reflect.get(current, method);
              return typeof value === 'function' ? value.bind(current) : value;
            },
          });
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Db;
    const reading = inspectLedgerRetention(pausedDb);
    let snapshot: Awaited<ReturnType<typeof inspectLedgerRetention>> | undefined;
    let readError: unknown;
    void reading.catch(error => { readError = error; signal(); });
    try {
      await reached;
      if (readError) throw readError;
      assert.equal((await request('/admin/energy', 'POST', { user_id: account.id, coins_delta: 0,
        energy_delta: 1, request_id: randomUUID() }, undefined, 'test-admin-key')).status, 200);
      await db.collection('atomic_users').updateOne({ _id: account.id } as any,
        { $set: { historyRetentionVersion: 1, historySequence: 2 } }); // Deliberately damaged fixture after the credit.
    } finally { release(); snapshot = await reading; }
    assert.deepEqual(snapshot, before, 'every data section must retain the earlier snapshot');
    const current = await inspectLedgerRetention(db);
    assert.equal(current.rows, before.rows + 1);
    assert.equal(current.orderedAccounts, before.orderedAccounts + 1);
    assert.equal(current.invalidOrderedAccounts, before.invalidOrderedAccounts + 1);
    await db.collection('atomic_users').updateOne({ _id: account.id } as any,
      { $unset: { historyRetentionVersion: '', historySequence: '' } });
  });

  await t.test('global Controller financial totals stay identical after account history cleanup', async () => {
    const { archiveLedgerBatch, ledgerArchives, ledgerRecent } = await import('../src/lib/ledgerRetention');
    const { controllerLedgerStatistics } = await import('../src/lib/controllerLedgerStatistics');
    // A preceding fixture advanced projection time to prove contribution expiry.
    const at = Date.now() + 2 * 86400000;
    const account = await user();
    await collections.energyLedger(db).insertMany(Array.from({ length: 151 }, (_, i) => ({
      _id: randomUUID(), userId: account.id, kind: 'admin_adjust' as const, coinsDelta: i % 2 ? -3 : 7,
      energyDelta: i % 3 ? -5 : 20, resultingCoins: 5, resultingEnergy: 0, note: 'Global stats fixture',
      createdAt: new Date(at - 86400000 + (i % 3) - 1),
    })));
    const before = await controllerLedgerStatistics(db, at);
    await withTransaction(session => archiveLedgerBatch(db, account.id, session, at));
    assert.deepEqual(await controllerLedgerStatistics(db, at), before);
    await withTransaction(session => archiveLedgerBatch(db, account.id, session, at));
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 50);
    assert.deepEqual(await controllerLedgerStatistics(db, at), before);
    const later = await controllerLedgerStatistics(db, at + 2);
    assert.deepEqual(later.ledger_by_kind, before.ledger_by_kind);
    assert.ok(later.tx_24h < before.tx_24h);
    await ledgerArchives(db).deleteOne({ _id: account.id });
    await ledgerRecent(db).deleteMany({ userId: account.id });
    await collections.energyLedger(db).deleteMany({ userId: account.id });
  });

  await t.test('sync refund and replay survive eviction of the original charge history', async () => {
    const { archiveLedgerBatch } = await import('../src/lib/ledgerRetention');
    const account = await user(), requestId = randomUUID(), rows = [row()];
    await refill(account.id);
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { lastDailyGrantAt: new Date() } });
    const operation = await beginSync(db, account.id, requestId, rows.map(value => remoteNoteRowSchema.parse(value)), 'instant');
    const charge = await collections.energyLedger(db).findOne({ userId: account.id, kind: 'spend' });
    assert.ok(charge);
    const at = Date.now();
    await collections.energyLedger(db).insertMany(Array.from({ length: 60 }, () => ({
      _id: randomUUID(), userId: account.id, kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0,
      resultingCoins: 5, resultingEnergy: 90, note: 'Synthetic newer history', createdAt: new Date(at + 1000),
    })));
    await withTransaction(session => archiveLedgerBatch(db, account.id, session, at));
    assert.equal(await collections.energyLedger(db).findOne({ _id: charge._id }), null);
    const [first, repeated] = await Promise.all([finishSync(db, operation), finishSync(db, operation)]);
    assert.equal(first.refunded, 10); assert.equal(repeated.refunded, 10);
    const balance = (await collections.atomicUsers(db).findOne({ _id: account.id }))!.energy;
    assert.equal(balance, 100);
    const writesBefore = writes;
    for (let i = 0; i < 2; i++) {
      const response = await push(rows, account.token, requestId, 'instant');
      assert.equal(response.status, 502); // Replay preserves the failed operation outcome.
      const body = await response.json() as { charged: number; refunded: number; error: string };
      assert.equal(body.error, 'note_sync_failed');
      assert.equal(body.charged, 10); assert.equal(body.refunded, 10);
    }
    assert.equal(writes, writesBefore);
    assert.equal((await collections.atomicUsers(db).findOne({ _id: account.id }))!.energy, balance);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, note: 'Refund: sync failed before any note succeeded' }), 1);
  });

  await t.test('owner isolation, partial updates and failed pushes', async () => {
    const original = row(); assert.equal((await push([original])).status, 200);
    const before = writes;
    assert.equal((await push([original], other.token)).status, 409);
    assert.equal(writes, before);
    assert.equal((await collections.notes(db).findOne({ _id: original.id }))!.userId, owner.id);
    assert.equal((await push([original, original])).status, 400);
    assert.equal((await push([{ ...original, pinned: true, base_version: 1 }])).status, 200);
    const metadata = (await collections.notes(db).findOne({ _id: original.id }))!;
    assert.equal(files.get(metadata.driveFileId).body, 'Keep body');
    assert.equal(files.get(metadata.driveFileId).title, 'Keep title');
    assert.equal(files.get(metadata.driveFileId).pinned, true);
    failTitle = 'FAIL';
    const response = await push([row({ title: 'Success' }), row({ title: 'FAIL' })]);
    assert.equal(response.status, 502);
    const result = await response.json() as { error: string; results: { ok: boolean }[] }; assert.equal(result.error, 'note_sync_failed');
    assert.deepEqual(result.results.map((r: any) => r.ok), [true, false]);
    failTitle = '';
  });

  await t.test('reviving a tombstone respects quota before Drive writes', async () => {
    const deleted = row({ deleted: true }); assert.equal((await push([deleted])).status, 200);
    const count = await collections.notes(db).countDocuments({ userId: owner.id, deleted: false });
    await collections.atomicUsers(db).updateOne({ _id: owner.id }, { $set: { noteLimit: count } });
    const before = writes;
    assert.equal((await push([{ ...deleted, deleted: false }])).status, 409); assert.equal(writes, before);
    await collections.atomicUsers(db).updateOne({ _id: owner.id }, { $set: { noteLimit: 20 } });
  });

  await t.test('pull bounds Drive requests and failed wipe retains metadata', async () => {
    assert.equal((await push(Array.from({ length: 7 }, () => row()))).status, 200);
    const response = await request('/notes/pull', 'GET', undefined, owner.token);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.status, 200); assert.ok(((await response.json()) as { cursor: string }).cursor);
    // A page's reads run together (one Drive round trip per page), never more than a page.
    assert.ok(peakReads <= 10); assert.ok(peakReads > 4, `peak reads in flight: ${peakReads}`);
    const count = await collections.notes(db).countDocuments({ userId: owner.id });
    failDelete = true;
    assert.equal((await request('/notes', 'DELETE', undefined, owner.token)).status, 500);
    assert.equal(await collections.notes(db).countDocuments({ userId: owner.id }), count);
    failDelete = false;
  });

  await t.test('client time zones cannot change the daily or weekly reset', async () => {
    const account = await user();
    const second = await createSession(db, account.id);
    const post = async (path: string, token: string, zone: string) => {
      const r = await app.request('/api/energy/' + path, {
        method: 'POST', body: '{}',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-Atomic-Time-Zone': zone },
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    const wallet = async () => (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    await post('open', account.token, 'invalid/example');
    assert.deepEqual(await post('open', account.token, 'Asia/Tokyo'), { grant: null });
    await post('worker', second, 'America/New_York');
    assert.deepEqual(await post('worker', account.token, 'Europe/Paris'), { status: 'claimed' });
    assert.deepEqual(await post('open', second, 'Pacific/Honolulu'), { grant: null });
    assert.equal((await wallet()).energy, 40);
  });

  await t.test('weekly worker bonus is account-wide, independent of daily energy and uses a Monday boundary', async () => {
    const account = await user();
    const secondDevice = await createSession(db, account.id);
    const claim = (token = account.token) => request('/energy/worker', 'POST', {}, token);
    assert.equal((await request('/energy/worker', 'POST', {})).status, 401);
    assert.equal((await request('/energy/worker', 'POST', { added: 99, week: 2080 }, account.token)).status, 400);
    const replies = await Promise.all([claim(), claim(secondDevice), claim(), claim(secondDevice)]);
    for (const r of replies) assert.equal(r.status, 200);
    const receipts = await Promise.all(replies.map(r => r.json() as Promise<{ status: string }>));
    assert.deepEqual(receipts.filter(r => r.status === 'credited'), [
      { status: 'credited', grant: { added: 20, energy: 20, cap: 120 } },
    ]);
    assert.equal(receipts.filter(r => r.status === 'claimed').length, 3);
    const filter = { _id: account.id };
    const wallet = () => collections.atomicUsers(db).findOne(filter).then(w => w!);
    const rows = () => collections.energyLedger(db).find({ userId: account.id, reason: 'worker_grant' }).toArray();
    assert.equal((await wallet()).lastDailyGrantAt, null);
    assert.equal((await rows()).length, 1);
    assert.equal((await rows())[0].energyDelta, 20);
    assert.equal((await rows())[0].coinsDelta, 0);
    assert.deepEqual(await energyGrantDaily(db, account.id), { added: 20, energy: 40, cap: 120 });
    assert.deepEqual(await (await claim()).json(), { status: 'claimed' });
    assert.equal((await wallet()).energy, 40);
    const lastWeek = new Date(Date.now() - 7 * 86400000);
    await collections.atomicUsers(db).updateOne(filter, { $set: { lastWorkerGrantAt: lastWeek, energy: 110 } });
    assert.deepEqual(await (await claim()).json(), { status: 'no_room' });
    assert.equal((await wallet()).lastWorkerGrantAt!.getTime(), lastWeek.getTime());
    await collections.atomicUsers(db).updateOne(filter, { $set: { energy: 100 } });
    assert.deepEqual(await (await claim()).json(), { status: 'credited', grant: { added: 20, energy: 120, cap: 120 } });
    assert.deepEqual(await (await claim(secondDevice)).json(), { status: 'claimed' });
    assert.equal((await rows()).length, 2);
    assert.equal((await wallet()).coins, 5);
    assert.deepEqual(await (await claim((await user()).token)).json(),
      { status: 'credited', grant: { added: 20, energy: 20, cap: 120 } });
  });

  await t.test('a full wallet consumes the week once without any credit, even after spending', async () => {
    const account = await user();
    const device = await createSession(db, account.id);
    const col = collections.atomicUsers(db);
    const filter = { _id: account.id };
    const claim = async (token: string) => {
      const response = await request('/energy/worker', 'POST', {}, token);
      assert.equal(response.status, 200);
      return response.json();
    };
    await col.updateOne(filter, { $set: { energy: 120 } });
    const results = await Promise.all([claim(account.token), claim(device)]);
    assert.deepEqual(results.map(r => (r as {status:string}).status).sort(), ['claimed', 'full']);
    const wallet = (await col.findOne(filter))!;
    assert.equal(wallet.energy, 120);
    assert.ok(wallet.lastWorkerGrantAt instanceof Date);
    assert.equal(wallet.lastDailyGrantAt, null);
    await col.updateOne(filter, { $inc: { energy: -40 } });
    assert.deepEqual(await claim(account.token), { status: 'claimed' });
    assert.deepEqual(await claim(device), { status: 'claimed' });
    assert.equal((await col.findOne(filter))!.energy, 80);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, reason: 'worker_grant' }), 0);
    const lastWeek = new Date(Date.now() - 7 * 86400000);
    await col.updateOne(filter, { $set: { lastWorkerGrantAt: lastWeek } });
    assert.deepEqual(await claim(device), { status: 'credited', grant: { added: 20, energy: 100, cap: 120 } });
  });

  await t.test('wallet transactions roll back and concurrent daily grants apply once', async () => {
    const walletUser = await user();
    await energyEnsure(db, walletUser.id);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: walletUser.id }), 1);
    await energyConvert(db, walletUser.id, 1);
    await Promise.all([energyGrantDaily(db, walletUser.id), energyGrantDaily(db, walletUser.id)]);
    assert.equal((await collections.atomicUsers(db).findOne({ _id: walletUser.id }))!.energy, 60);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: walletUser.id, kind: 'daily_grant' }), 1);
    await assert.rejects(withTransaction(async (session) => {
      await collections.atomicUsers(db).updateOne({ _id: walletUser.id }, { $inc: { energy: 9 } }, { session });
      throw new Error('rollback_fixture');
    }), /rollback_fixture/);
    assert.equal((await collections.atomicUsers(db).findOne({ _id: walletUser.id }))!.energy, 60);
  });

  await t.test('only opening earns daily energy, skips missed days and stops at the cap', async () => {
    const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR;
    const walletUser = await user();
    await energyEnsure(db, walletUser.id);
    const wallet = () => collections.atomicUsers(db).findOne({ _id: walletUser.id }).then((w) => w!);
    const set = (fields: object) => collections.atomicUsers(db).updateOne({ _id: walletUser.id }, { $set: fields });

    // Reopening within the same server day does nothing.
    const recent = new Date();
    await set({ energy: 10, lastDailyGrantAt: recent });
    await energyGrantDaily(db, walletUser.id);
    assert.equal((await wallet()).energy, 10);
    assert.equal((await wallet()).lastDailyGrantAt!.getTime(), recent.getTime());

    // A wallet refresh never collects a missed grant.
    const anchor = new Date(Date.now() - 3 * DAY - 5 * HOUR);
    await set({ energy: 0, lastDailyGrantAt: anchor });
    assert.equal((await request('/energy', 'GET', undefined, walletUser.token)).status, 200);
    assert.equal((await wallet()).energy, 0);
    const opened = Date.now();
    const response = await request('/energy/open', 'POST', {}, walletUser.token);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { grant: { added: 20, energy: 20, cap: 120 } });
    let w = await wallet();
    assert.equal(w.energy, 20);
    assert.ok(w.lastDailyGrantAt!.getTime() >= opened);
    const row = await collections.energyLedger(db).find({ userId: walletUser.id, kind: 'daily_grant' }).sort({ createdAt: -1 }).next();
    assert.equal(row!.energyDelta, 20);
    assert.equal(row!.note, 'Daily energy grant');

    // Days owed are still limited by the cap.
    await set({ energy: 110, lastDailyGrantAt: new Date(Date.now() - 2 * DAY - HOUR) });
    assert.deepEqual(await energyGrantDaily(db, walletUser.id), { added: 10, energy: 120, cap: 120 });
    w = await wallet();
    assert.equal(w.energy, 120);

    // A second call right after pays nothing more.
    await energyGrantDaily(db, walletUser.id);
    assert.equal((await wallet()).energy, 120);
  });

  await t.test('Community notification CRUD hides targeted and expired messages', async () => {
    assert.equal((await request('/admin/notifications')).status, 401);
    const adminRequest = (method: string, body?: object, query = '') => request(`/admin/notifications${query}`, method, body, undefined, 'test-admin-key');
    const publicId = randomUUID();
    const privateId = randomUUID();
    const notice = { type: 'info', subject: 'test', description: 'message' };
    const destination = 'https://atomic-notes.devbehindyou.com/updates';
    const publicNotice = { ...notice, target_audience: 'all' };
    type NoticeRow = { id: string; action: string | null; action_url: string | null };
    const rows = async (response: Response) => (await response.json() as { rows: NoticeRow[] }).rows;
    const publicRows = async () => rows(await request('/public/notifications/active'));
    assert.equal((await adminRequest('POST', notice)).status, 400, 'An audience is required');
    for (const fields of [
      { id: publicId, target_audience: 'all', action: 'Updates', action_url: destination },
      { id: privateId, target_user_id: owner.id, subject: 'Private account notice', action: 'Open Energy', action_url: '/energy' },
      { target_audience: 'active' },
      { target_audience: 'all', expires_at: '2020-01-01T00:00:00Z' },
    ]) {
      assert.equal((await adminRequest('POST', { ...notice, ...fields })).status, 200);
    }
    assert.deepEqual((await publicRows()).map(n => [n.id, n.action_url]), [[publicId, destination]]);
    assert.equal((await adminRequest('PATCH', { id: privateId, target_user_id: null })).status, 409);
    assert.equal(await collections.notifications(db).findOne({ _id: privateId }).then(n => n?.targetUserId), owner.id);
    for (const action of [
      { action: 'Outside', action_url: 'https://example.test/outside' },
      { action: 'App-only', action_url: '/energy' },
      { action: 'Missing destination' },
      { action_url: destination },
    ]) {
      assert.equal((await adminRequest('POST', { ...publicNotice, ...action })).status, 400);
    }
    assert.equal((await adminRequest('PATCH', { id: publicId, action_url: 'https://example.test/outside' })).status, 400);
    assert.equal((await publicRows())[0].action_url, destination);
    const support = 'https://atomic-notes.devbehindyou.com/support-atomic-notes';
    assert.equal((await adminRequest('PATCH', { id: publicId, action: 'Support', action_url: support })).status, 200);
    assert.equal((await publicRows())[0].action_url, support);
    const legacyHome = 'https://atomic-notes.devbehindyou.com';
    assert.equal((await adminRequest('PATCH', { id: publicId, action: 'Home', action_url: legacyHome })).status, 200);
    assert.equal((await publicRows())[0].action_url, legacyHome);
    const native = await rows(await request('/notifications', 'GET', undefined, owner.token));
    assert.equal(native.find(n => n.id === privateId)?.action_url, '/energy');
    // Read compatibility for an old stored record. Keep the notice and redact its unapproved action.
    await collections.notifications(db).updateOne({ _id: publicId }, { $set: { actionUrl: 'https://example.test/legacy' } });
    assert.deepEqual((await publicRows()).map(n => [n.id, n.action, n.action_url]), [[publicId, null, null]]);
    const after = await rows(await request('/notifications', 'GET', undefined, owner.token));
    assert.equal(after.find(n => n.id === publicId)?.action_url, null);
    assert.equal((await adminRequest('PATCH', { id: publicId, status: 'resolved' })).status, 200);
    assert.deepEqual(await publicRows(), []);
    assert.equal((await adminRequest('DELETE', undefined, `?id=${publicId}`)).status, 200);
    assert.equal(await collections.notifications(db).findOne({ _id: publicId }), null);
  });

  await t.test('daily grant wire values, ledger and policy agree through a staged change and rollback', async () => {
    if (!localReplicaSet) return;
    const account = await user();
    const name = 'ATOMIC_STAGING_DAILY_ENERGY_GRANT';
    const oldGrant = process.env[name];
    const oldCallback = process.env.GOOGLE_REDIRECT_URI;
    const { policy } = await import('../src/lib/controllerPolicy');
    // The client is already bound to this suite's disposable database. The
    // environment simulates the dedicated deployment fence without connecting to it.
    assert.equal(db.databaseName, databaseName);
    process.env.MONGODB_DB_NAME = 'atomic_notes_app_staging_fixture';
    process.env.GOOGLE_REDIRECT_URI = 'https://atomic-notes-app-server-staging.vercel.app/api/auth/callback';
    try {
      let baselineVersion: string | undefined;
      for (const amount of [20, 21, 20]) {
        if (amount === 20) delete process.env[name];
        else process.env[name] = String(amount);
        await energyEnsure(db, account.id);
        const wallets = collections.atomicUsers(db);
        await wallets.updateOne({ _id: account.id }, {
          $set: { energy: 0, lastDailyGrantAt: new Date(Date.now() - 86_401_000) },
        });
        const opened = await request('/energy/open', 'POST', {}, account.token);
        assert.equal(opened.status, 200);
        assert.deepEqual(await opened.json(), { grant: { added: amount, energy: amount, cap: 120 } });
        const response = await request('/energy', 'GET', undefined, account.token);
        assert.equal(response.status, 200);
        const state = await response.json() as {
          wallet: { energy: number; energy_cap: number };
          limits: { daily_grant_energy: number; daily_grant_interval_seconds: number; sync_standard_cost: number };
          history: { kind: string; energy_delta: number }[];
        };
        assert.equal(state.wallet.energy, amount);
        assert.equal(state.wallet.energy_cap, 120);
        assert.equal(state.limits.daily_grant_energy, amount);
        assert.equal(state.limits.daily_grant_interval_seconds, 86400);
        assert.equal(state.limits.sync_standard_cost, 5);
        assert.equal(state.history[0].kind, 'daily_grant');
        assert.equal(state.history[0].energy_delta, amount);
        const active = policy();
        assert.equal(active.energy.dailyGrant, amount);
        baselineVersion ??= active.version;
        assert.equal(active.version === baselineVersion, amount === 20);
        const again = await request('/energy', 'GET', undefined, account.token);
        assert.equal((await again.json() as typeof state).wallet.energy, amount);
      }
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'daily_grant' }), 3);
    } finally {
      process.env.MONGODB_DB_NAME = databaseName;
      if (oldGrant === undefined) delete process.env[name];
      else process.env[name] = oldGrant;
      if (oldCallback === undefined) delete process.env.GOOGLE_REDIRECT_URI;
      else process.env.GOOGLE_REDIRECT_URI = oldCallback;
    }
  });

  await t.test('literal email lookup, vault insert-only contract and session revocation', async () => {
    const account = await user('a+b@example.com');
    const energyResponse = await request('/energy', 'GET', undefined, account.token);
    assert.equal(energyResponse.status, 200);
    const state = await energyResponse.json() as { wallet: { energy_cap: number }; history: { coins_delta: number }[] };
    assert.equal(state.wallet.energy_cap, 120);
    assert.ok(state.history.some((entry) => entry.coins_delta === 5));
    assert.equal((await request('/atomicuser', 'PATCH', { username: 'test-user' }, account.token)).status, 200);
    for (const path of ['/admin/health', '/admin/stats']) {
      assert.equal((await request(path, 'GET', undefined, undefined, 'test-admin-key')).status, 200);
    }
    const lookup = await request('/admin/user?email=A%2BB%40EXAMPLE.COM', 'GET', undefined, undefined, 'test-admin-key');
    assert.equal(lookup.status, 200); assert.equal(((await lookup.json()) as { user_id: string }).user_id, account.id);
    // Adjustments are whole numbers within bounds, and a refused one changes nothing.
    const coinsBefore = (await collections.atomicUsers(db).findOne({ _id: account.id }))!.coins;
    for (const bad of [{ coins_delta: 0.5 }, { energy_delta: -1.25 }, { coins_delta: 1e9 }]) {
      const refused = await request('/admin/energy', 'POST', { user_id: account.id, ...bad }, undefined, 'test-admin-key');
      assert.equal(refused.status, 400, JSON.stringify(bad));
    }
    assert.equal((await collections.atomicUsers(db).findOne({ _id: account.id }))!.coins, coinsBefore);
    const granted = await request('/admin/energy', 'POST', { user_id: account.id, coins_delta: 2 }, undefined, 'test-admin-key');
    assert.equal(granted.status, 200); assert.equal(((await granted.json()) as { coins: number }).coins, coinsBefore + 2);
    // The App shows the note in the user's Activity: the default is written for them, not for the operator.
    const [lastEntry] = await collections.energyLedger(db).find({ userId: account.id }).sort({ createdAt: -1 }).limit(1).toArray();
    assert.equal(lastEntry.note, 'Balance adjusted by Atomic Notes');
    const vaultBody = { verifier: 'test-verifier', kdfMemory: 65536, kdfIterations: 3, kdfParallelism: 1 };
    assert.equal((await request('/vault', 'POST', vaultBody, account.token)).status, 201);
    assert.equal((await request('/vault', 'POST', vaultBody, account.token)).status, 409);
    const session = await collections.sessions(db).findOne({ _id: createHash('sha256').update(account.token).digest('hex') });
    assert.ok(session); assert.notEqual(session._id, account.token);
    assert.equal((await request('/auth/logout', 'POST', undefined, account.token)).status, 200);
    assert.equal(await verifySession(db, account.token), null);
    assert.equal((await request('/vault', 'GET', undefined, account.token)).status, 401);
  });

  const wallet = async (id: string) => (await collections.atomicUsers(db).findOne({ _id: id }))!;
  const json = async (response: Response) => await response.json() as any;
  await t.test('CT46 publishes isolated versioned release notes with safe retry and withdrawal', async () => {
    const manage = (data: object, key = 'test-admin-key') => request('/admin/release-notes', 'POST', data, undefined, key);
    const list = (platform: string, before?: string) => request('/public/release-notes?platform=' + platform +
      (before ? '&before=' + before : ''));
    const publish = {
      action: 'publish', platform: 'android', version: '3.10.0', minimum_version: '2.03.5',
      title: 'Synthetic release', notes: 'Only release metadata.',
      download_url: 'https://github.com/DevBehindYou/Atomic-Notes-App-V0.3/releases/tag/v3.10.0',
    };
    const inboxCount = await collections.notifications(db).countDocuments();
    assert.equal((await request('/admin/release-notes', 'POST', publish)).status, 401);
    process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify([{ id: 'campaign', key: 's'.repeat(32), role: 'campaign' }]);
    try {
      assert.equal((await manage(publish, 's'.repeat(32))).status, 403);
    } finally { delete process.env.CONTROLLER_ACCESS_KEYS; }
    assert.equal((await list('linux')).status, 400);
    for (const [change, code] of [
      [{ minimum_version: '3.11.0' }, 'minimum_exceeds_release'],
      [{ download_url: 'https://example.test/releases/tag/v3.10.0' }, 'invalid_release_destination'],
      [{ download_url: publish.download_url + '?redirect=https://example.test' }, 'invalid_release_destination'],
      [{ download_url: publish.download_url.replace('v3.10.0', 'v3.9.0') }, 'invalid_release_destination'],
      [{ platform: 'ios' }, 'invalid_release_destination'],
    ] as const) {
      const refused = await manage({ ...publish, ...change });
      assert.equal(refused.status, 409);
      assert.equal((await json(refused)).error, code);
    }
    assert.deepEqual(await json(await list('android')), { releases: [], next_before: null });
    const parallel = await Promise.all([manage(publish), manage(publish)]);
    assert.ok(parallel.every(r => r.status === 200));
    const [created, replay] = await Promise.all(parallel.map(json));
    assert.deepEqual(replay, created);
    assert.equal((await manage({ ...publish, version: '3.010.0', download_url: null })).status, 409);
    assert.equal((await manage({ ...publish, title: 'Conflict' })).status, 409);
    assert.equal((await manage({ ...publish, version: '3.9.0', download_url: null })).status, 200);
    assert.equal((await manage({ ...publish, platform: 'ios', download_url: null })).status, 200);
    assert.equal((await manage({ ...publish, platform: 'web', download_url: 'https://atomic-notes-webapp-staging.vercel.app/' })).status, 200);
    assert.deepEqual((await json(await list('android'))).releases.map((r: { version: string }) => r.version), ['3.10.0','3.9.0']);
    assert.deepEqual((await json(await list('android', '3.10.0'))).releases.map((r: { version: string }) => r.version), ['3.9.0']);
    assert.deepEqual((await json(await list('ios'))).releases.map((r: { download_url: string | null }) => r.download_url), [null]);
    assert.equal((await json(await list('web'))).releases.length, 1);
    assert.deepEqual(Object.keys(created.release).sort(), [
      'download_url', 'minimum_version', 'notes', 'platform', 'published_at', 'title', 'version', 'withdrawn_at',
    ]);
    const withdraw = { action: 'withdraw', platform: 'android', version: '3.10.0' };
    process.env.CONTROLLER_PAUSE_PUBLISHING = 'true';
    try {
      assert.equal((await manage({ ...publish, version: '3.11.0', download_url: null })).status, 403);
      const withdrawn = await json(await manage(withdraw));
      assert.ok(withdrawn.release.withdrawn_at);
      assert.deepEqual(await json(await manage(withdraw)), withdrawn);
    } finally { delete process.env.CONTROLLER_PAUSE_PUBLISHING; }
    assert.equal((await manage(publish)).status, 409);
    assert.deepEqual((await json(await list('android'))).releases.map((r: { version: string }) => r.version), ['3.9.0']);
    assert.equal((await json(await manage({ action: 'list', platform: 'android' }))).releases.length, 2);
    assert.equal(await collections.notifications(db).countDocuments(), inboxCount);
  });

  await t.test('CT47 phases version rules without restricting note retries or reading the saved note', async () => {
    const manage = (body: object, key = 'test-admin-key') =>
      request('/admin/update-policy', 'POST', body, undefined, key);
    const check = (clientVersion: string, bucket: number, platform = 'android') =>
      request(`/public/update-policy?platform=${platform}&client_version=${clientVersion}&bucket=${bucket}`);
    const android = {
      platform: 'android', release_version: '4.10.0', from_version: '3.0.0',
      mode: 'required', rollout_percent: 25,
    };
    const destination = 'https://github.com/DevBehindYou/Atomic-Notes-App-V0.3/releases/tag/v4.10.0';
    const publish = {
      action: 'publish', platform: 'android', version: android.release_version, minimum_version: '4.2.0',
      title: 'Synthetic update', notes: 'Policy fixture only.', download_url: destination,
    };
    const release = (body: object) => request('/admin/release-notes', 'POST', body, undefined, 'test-admin-key');
    const set = { action: 'set', expected_revision: 0, rule: android };
    const read = { action: 'read', platform: 'android' };
    assert.equal((await request('/admin/update-policy', 'POST', set)).status, 401);
    assert.equal((await manage(read, 'invalid-test-key')).status, 401);
    assert.equal((await manage(set)).status, 409);
    assert.deepEqual(await json(await check('3.1.0', 0)), { status: 'current' });
    assert.equal((await check('3.1.0', 100)).status, 400);
    assert.equal((await release(publish)).status, 200);
    assert.equal((await release({ ...publish, platform: 'ios', download_url: null })).status, 200);
    assert.equal((await json(await manage({ ...set, rule: { ...android, platform: 'ios' } }))).error, 'release_destination_required');
    assert.equal((await json(await manage({ ...set, rule: { ...android, from_version: '4.2.0' } }))).error, 'invalid_update_range');
    const required = { status: 'required', release_version: '4.10.0', download_url: destination };
    assert.deepEqual(await json(await manage({
      action: 'preview', rule: android, client_version: '3.1.0', bucket: 24,
    })), required);
    assert.deepEqual(await json(await manage(read)), { revision: 0, rule: null });
    const parallel = await Promise.all([manage(set), manage(set)]);
    assert.deepEqual(parallel.map(r => r.status).sort(), [200, 409]);
    const response = await check('3.1.0', 24);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    assert.deepEqual(await json(response), required);
    assert.equal((await json(await check('3.1.0', 25))).status, 'current');
    assert.equal((await json(await check('2.99.99', 0))).status, 'current');
    assert.equal((await json(await check('4.9.0', 0))).status, 'optional');
    assert.equal((await json(await check('4.010.0', 0))).status, 'current');
    assert.equal((await json(await check('3.1.0', 0, 'web'))).status, 'current');

    const account = await user();
    const note = row({ title: 'CT47 pending edit', body: 'An unsynced edit stays recoverable.' });
    const failedRequest = randomUUID();
    await refill(account.id);
    failTitle = note.title;
    try {
      assert.equal((await push([note], account.token, failedRequest, 'instant')).status, 502);
      assert.equal((await push([note], account.token, failedRequest, 'instant')).status, 502);
    } finally { failTitle = ''; }
    await refill(account.id);
    assert.equal((await push([note], account.token)).status, 200);
    const saved = await json(await request('/notes/pull', 'GET', undefined, account.token));
    assert.equal(saved.rows.find((value: { id: string }) => value.id === note.id)?.body, note.body);

    const optional = { ...android, mode: 'optional', rollout_percent: 100 };
    assert.deepEqual(await json(await manage({ ...set, rule: optional, expected_revision: 1 })), { revision: 2, rule: optional });
    assert.equal((await json(await check('3.1.0', 99))).status, 'optional');
    assert.equal((await release({ action: 'withdraw', platform: 'android', version: publish.version })).status, 200);
    assert.equal((await json(await check('3.1.0', 0))).status, 'current');
    process.env.CONTROLLER_PAUSE_PUBLISHING = 'true';
    try {
      assert.equal((await manage({ ...set, expected_revision: 2 })).status, 403);
      assert.equal((await manage({ action: 'clear', platform: 'android', expected_revision: 1 })).status, 409);
      assert.deepEqual(await json(await manage({ action: 'clear', platform: 'android', expected_revision: 2 })), {
        revision: 3, rule: null,
      });
    } finally { delete process.env.CONTROLLER_PAUSE_PUBLISHING; }
  });

  await t.test('CT36 code campaigns reserve digests atomically and redact them from every response', async () => {
    const a = await user(), b = await user();
    const manage = (data: object) => request('/admin/rewards', 'POST', data, undefined, 'test-admin-key');
    const codes = Array.from({ length: 3 }, () => randomUUID().replaceAll('-', ''));
    const hashes = codes.map(x => createHash('sha256').update(x).digest('hex'));
    const offer = { action: 'create', request_id: randomUUID(), kind: 'promotion', title: 'Invitation', coins: 9,
      starts_at: new Date(Date.now() - 60000).toISOString(), ends_at: new Date(Date.now() + 3600000).toISOString(),
      recipients: [a.id, b.id], code_hashes: hashes.slice(0, 2) };
    for (const code_hashes of [[], hashes, [''], [codes[0]], [hashes[0], hashes[0]], ['F'.repeat(64)], null]) {
      assert.equal((await manage({ ...offer, code_hashes })).status, 400);
    }
    const created = await json(await manage(offer));
    assert.equal(created.reward.code_quota, 2);
    assert.deepEqual(await json(await manage({ ...offer, code_hashes: [...offer.code_hashes].reverse() })), created);
    assert.equal((await manage({ ...offer, code_hashes: [hashes[0]] })).status, 409);
    const retry = { ...offer, request_id: randomUUID(), code_hashes: [hashes[2], hashes[0]] };
    assert.equal((await json(await manage(retry))).error, 'code_conflict');
    // Both the second campaign and its previously unused digest rolled back.
    assert.equal((await manage({ ...retry, code_hashes: [hashes[2]] })).status, 200);
    const history = await json(await manage({ action: 'list' }));
    for (const secret of [...codes, ...hashes]) assert.ok(!JSON.stringify([history, created]).includes(secret));
    const stored = await db.collection<{ _id: string; command: typeof offer }>('controller_rewards')
      .findOne({ _id: offer.request_id });
    assert.deepEqual(stored?.command.recipients, [], 'pre-code clients cannot see coded offers');
    assert.ok(!codes.some(c => JSON.stringify(stored).includes(c)));
    const list = await request('/energy/rewards', 'GET', undefined, a.token);
    assert.deepEqual(await json(list), { rewards: [] });
    assert.equal((await request('/energy/rewards/claim', 'POST', { reward_id: offer.request_id }, a.token)).status, 409);
    assert.equal((await request('/energy/rewards/redeem', 'POST', { code: codes[0] })).status, 401);
    for (const body of [{ code: codes[0], coins: 100 }, { code: codes[0], owner: b.id }, { code: 123 },
      { code: 'x'.repeat(32) }, { code: 'a'.repeat(31) }, { code: 'B'.repeat(32) }]) {
      assert.equal((await request('/energy/rewards/redeem', 'POST', body, a.token)).status, 400);
    }
    const duplicate = await app.request('/api/energy/rewards/redeem', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + a.token },
      body: '{"code":"' + codes[0] + '","code":"' + codes[1] + '"}' });
    assert.equal(duplicate.status, 400);
    const redeem = (token: string, code: string) => request('/energy/rewards/redeem', 'POST', { code }, token);
    const denied = { error: 'reward_unavailable' };
    assert.deepEqual(await json(await redeem(other.token, codes[0]!)), denied);
    assert.deepEqual(await json(await redeem(a.token, '0'.repeat(32))), denied);
    const wallets = collections.atomicUsers(db);
    await wallets.updateOne({ _id: a.id }, { $set: { coins: Number.MAX_SAFE_INTEGER } });
    assert.equal((await redeem(a.token, codes[0]!)).status, 409);
    await wallets.updateOne({ _id: a.id }, { $set: { coins: 5 } });
    const race = await Promise.all([redeem(a.token, codes[0]!), redeem(b.token, codes[0]!)]);
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    const index = race.findIndex(r => r.status === 200);
    const winner = index ? b : a, loser = index ? a : b;
    const receipt = await json(race[index]!);
    assert.equal(receipt.reward_id, offer.request_id);
    assert.equal(receipt.coins, 9);
    assert.deepEqual(Object.keys(receipt).sort(), ['claimed_at', 'coins', 'receipt_id', 'reward_id']);
    assert.deepEqual(await json(await redeem(winner.token, codes[1]!)), denied);
    assert.deepEqual(await json(await redeem(loser.token, codes[0]!)), denied);
    assert.equal((await wallet(winner.id)).coins, 14);
    assert.equal((await wallet(loser.id)).coins, 5);
    process.env.CONTROLLER_PAUSE_FINANCE = 'true';
    try {
      assert.deepEqual(await json(await redeem(winner.token, codes[0]!)), receipt);
      assert.equal((await redeem(loser.token, codes[1]!)).status, 403);
      const cancel = await json(await manage({ action: 'cancel', reward_id: offer.request_id }));
      assert.equal(cancel.reward.claimed_count, 1);
      assert.equal(cancel.reward.status, 'cancelled');
    } finally { delete process.env.CONTROLLER_PAUSE_FINANCE; }
    assert.deepEqual(await json(await redeem(winner.token, codes[0]!)), receipt);
    assert.deepEqual(await json(await redeem(loser.token, codes[1]!)), denied);
    assert.equal((await json(await manage({ ...offer, request_id: randomUUID() }))).error, 'code_conflict');
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: winner.id, coinsDelta: 9 }), 1);
    const notice = await collections.notifications(db).findOne({ _id: receipt.receipt_id });
    assert.equal(notice?.targetUserId, winner.id);
    assert.equal(notice?.targetAudience, 'reward');
    assert.ok(!JSON.stringify(notice).includes(codes[0]!));
  });

  await t.test('CT45 retries a failed inbox insert without touching the settled wallet', async () => {
    const account = await user(), outside = await user();
    const dbNotices = collections.notifications(db);
    const manage = (body: object) => request('/admin/rewards', 'POST', body, undefined, 'test-admin-key');
    const rewardId = randomUUID();
    const key = { reward_id: rewardId };
    const retry = { action: 'retry_notices', ...key };
    const claim = () => request('/energy/rewards/claim', 'POST', key, account.token);
    const balance = (await wallet(account.id)).coins;
    assert.equal((await manage({
      action: 'create', request_id: rewardId, kind: 'promotion', title: 'Synthetic reward', coins: 7,
      starts_at: new Date(Date.now() - 60000).toISOString(), ends_at: new Date(Date.now() + 3600000).toISOString(),
      recipients: [account.id],
    })).status, 200);
    assert.equal((await request('/admin/rewards', 'POST', retry, account.token)).status, 401);
    assert.equal((await manage({ ...retry, coins: 100 })).status, 400);
    assert.equal((await manage({ ...retry, reward_id: randomUUID() })).status, 409);
    await db.command({ collMod: dbNotices.collectionName, validator: { targetAudience: { $ne: 'reward' } } });
    let receipt;
    try {
      const settled = await claim();
      assert.equal(settled.status, 200);
      receipt = await json(settled);
      assert.equal(receipt.coins, 7);
      assert.equal((await wallet(account.id)).coins, balance + 7);
      assert.equal(await dbNotices.countDocuments({ _id: receipt.receipt_id }), 0);
      assert.deepEqual((await json(await manage(retry))).reward.notice_delivery, { pending: 1, delivered: 0, untracked: 0 });
      assert.deepEqual(await json(await claim()), receipt);
    } finally {
      await db.command({ collMod: dbNotices.collectionName, validator: {} });
    }
    const settledWallet = await wallet(account.id);
    const ledger = await collections.energyLedger(db).find({ userId: account.id }).toArray();
    const lots = await collections.coinLots(db).find({ userId: account.id }).toArray();
    assert.equal(ledger.filter(e => e._id === receipt.receipt_id).length, 1);
    assert.deepEqual(await json(await claim()), receipt);
    assert.equal(await dbNotices.countDocuments({ _id: receipt.receipt_id }), 0, 'Receipt replay returns without a delivery attempt');
    assert.equal((await manage({ action: 'cancel', ...key })).status, 200);
    process.env.CONTROLLER_PAUSE_FINANCE = 'true';
    process.env.CONTROLLER_PAUSE_PUBLISHING = 'true';
    try {
      assert.deepEqual((await json(await manage(retry))).reward.notice_delivery, { pending: 1, delivered: 0, untracked: 0 });
      delete process.env.CONTROLLER_PAUSE_PUBLISHING;
      const results = await Promise.all([manage(retry), claim(), manage(retry), claim()]);
      assert.ok(results.every(r => r.status === 200));
      const [first, replay, second, replay2] = await Promise.all(results.map(json));
      for (const result of [first, second]) {
        assert.deepEqual(result.reward.notice_delivery, { pending: 0, delivered: 1, untracked: 0 });
      }
      assert.deepEqual(replay, receipt);
      assert.deepEqual(replay2, receipt);
    } finally {
      delete process.env.CONTROLLER_PAUSE_FINANCE;
      delete process.env.CONTROLLER_PAUSE_PUBLISHING;
    }
    assert.deepEqual(await wallet(account.id), settledWallet);
    assert.deepEqual(await collections.energyLedger(db).find({ userId: account.id }).toArray(), ledger);
    assert.deepEqual(await collections.coinLots(db).find({ userId: account.id }).toArray(), lots);
    assert.equal(await dbNotices.countDocuments({ _id: receipt.receipt_id }), 1);
    const rows = async (token?: string) => (await json(await request(
      token ? '/notifications' : '/public/notifications/active', 'GET', undefined, token,
    ))).rows as { id: string; action_url: string }[];
    assert.equal((await rows(account.token)).find(n => n.id === receipt.receipt_id)?.action_url, '/energypage');
    assert.ok(!(await rows(outside.token)).some(n => n.id === receipt.receipt_id));
    assert.ok(!(await rows()).some(n => n.id === receipt.receipt_id));
    const dismissed = await request('/notifications/' + receipt.receipt_id + '/dismiss', 'POST', undefined, account.token);
    assert.equal(dismissed.status, 200);
    assert.equal((await manage(retry)).status, 200);
    assert.ok(!(await rows(account.token)).some(n => n.id === receipt.receipt_id), 'Retry must not restore dismissed receipts');
  });

  await t.test('CT45 preserves older receipt replay without inferring notice work', async () => {
    const account = await user();
    const rewardId = randomUUID();
    const since = Date.now();
    const receipt = { reward_id: rewardId, coins: 8, receipt_id: randomUUID(), claimed_at: new Date(since).toISOString() };
    const previous = {
      _id: rewardId, createdAt: new Date(since), createdBy: 'synthetic-owner',
      command: { request_id: rewardId, action: 'create', kind: 'promotion', title: 'Older reward', coins: 8,
        starts_at: new Date(since - 60000).toISOString(), ends_at: new Date(since + 60000).toISOString(),
        recipients: [account.id] },
      claims: [{ userId: account.id, receipt }],
    };
    await db.collection<typeof previous>('controller_rewards').insertOne(previous);
    const before = await wallet(account.id);
    const replay = await request('/energy/rewards/claim', 'POST', { reward_id: rewardId }, account.token);
    assert.equal(replay.status, 200);
    assert.deepEqual(await json(replay), receipt);
    const retry = await request('/admin/rewards', 'POST', { action: 'retry_notices', reward_id: rewardId }, undefined, 'test-admin-key');
    assert.equal(retry.status, 200);
    assert.deepEqual((await json(retry)).reward.notice_delivery, { pending: 0, delivered: 0, untracked: 1 });
    assert.equal(await collections.notifications(db).countDocuments({ _id: receipt.receipt_id }), 0);
    assert.deepEqual(await wallet(account.id), before);
  });

  await t.test('CT35 named offers pay once across races, cancellation, pause and lost responses', async () => {
    const a = await user(), b = await user();
    const manage = (data: object) => request('/admin/rewards', 'POST', data, undefined, 'test-admin-key');
    const offer = { action: 'create', request_id: randomUUID(), kind: 'welcome', title: 'Bonus', coins: 12,
      starts_at: new Date(Date.now() - 60000).toISOString(), ends_at: new Date(Date.now() + 3600000).toISOString(),
      recipients: [a.id, b.id] };
    const key = { reward_id: offer.request_id };
    const claim = (token: string, data: object = key) => request('/energy/rewards/claim', 'POST', data, token);
    const list = async (token: string) => json(await request('/energy/rewards', 'GET', undefined, token));
    assert.equal((await request('/admin/rewards', 'POST', offer)).status, 401);
    assert.equal((await request('/energy/rewards')).status, 401);
    for (const change of [{ coins: 0 }, { coins: 101 }, { coins: 1.5 }, { recipients: [] },
      { recipients: [a.id, a.id] }, { recipients: Array.from({ length: 11 }, () => randomUUID()) },
      { starts_at: offer.ends_at }, { ends_at: new Date(Date.now() + 31 * 86400000).toISOString() }, { all: true }]) {
      assert.equal((await manage({ ...offer, ...change })).status, 400);
    }
    assert.equal((await manage({ ...offer, recipients: [randomUUID()] })).status, 409);
    const created = await json(await manage(offer));
    assert.equal(created.reward.status, 'active');
    assert.deepEqual(await json(await manage({ ...offer, recipients: [b.id, a.id] })), created);
    assert.equal((await manage({ ...offer, coins: 13 })).status, 409);
    assert.deepEqual(await list(a.token), { rewards: [{ id: offer.request_id, kind: 'welcome', coins: 12,
      title: 'Bonus', ends_at: offer.ends_at }] });
    assert.deepEqual(await list(other.token), { rewards: [] });
    assert.equal((await claim(other.token)).status, 409);
    assert.equal((await claim(a.token, { ...key, coins: 20 })).status, 400);
    const before = await collections.atomicUsers(db).findOne({ _id: a.id });
    process.env.COIN_EXPIRY_ACTIVATED_AT = '2020-01-01T00:00:00.000Z';
    try {
      const responses = await Promise.all(Array.from({ length: 6 }, () => claim(a.token)));
      const receipt = await json(responses[0]!);
      assert.equal(receipt.coins, 12);
      assert.equal(receipt.reward_id, offer.request_id);
      for (const response of responses.slice(1)) assert.deepEqual(await json(response), receipt);
      const wallet = await collections.atomicUsers(db).findOne({ _id: a.id });
      assert.equal(wallet!.coins, before!.coins + 12);
      assert.equal(await collections.coinLots(db).countDocuments({ userId: a.id, amount: 12 }), 1);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: a.id, coinsDelta: 12 }), 1);
      assert.deepEqual(await list(a.token), { rewards: [] });
      process.env.CONTROLLER_PAUSE_FINANCE = 'true';
      assert.equal((await manage({ ...offer, request_id: randomUUID() })).status, 403);
      assert.equal((await claim(b.token)).status, 403);
      const cancelled = await json(await manage({ action: 'cancel', ...key }));
      assert.equal(cancelled.reward.claimed_count, 1);
      assert.equal(cancelled.reward.status, 'cancelled');
      assert.deepEqual(await json(await claim(a.token)), receipt);
      delete process.env.CONTROLLER_PAUSE_FINANCE;
      assert.deepEqual(await json(await manage(offer)), cancelled);
      assert.equal((await claim(b.token)).status, 409);
      assert.deepEqual(await json(await claim(a.token)), receipt);
    } finally {
      delete process.env.CONTROLLER_PAUSE_FINANCE;
      delete process.env.COIN_EXPIRY_ACTIVATED_AT;
    }
  });

  await t.test('CT35 time gates, account age, active notes, missing wallet and transaction rollback', async () => {
    const a = await user(), at = Date.now();
    const manage = (data: object) => request('/admin/rewards', 'POST', data, undefined, 'test-admin-key');
    const make = async (kind: string, start = -60000) => {
      const request_id = randomUUID();
      assert.equal((await manage({ action: 'create', request_id, kind, title: 'Test', coins: 10, recipients: [a.id],
        starts_at: new Date(at + start).toISOString(), ends_at: new Date(at + 3600000).toISOString() })).status, 200);
      return () => request('/energy/rewards/claim', 'POST', { reward_id: request_id }, a.token);
    };
    assert.equal((await (await make('promotion', 36000))()).status, 409);
    const retention = await make('retention'), welcome = await make('welcome'), milestone = await make('milestone');
    assert.equal((await retention()).status, 409);
    await collections.users(db).updateOne({ _id: a.id }, { $set: { createdAt: new Date(at - 31 * 86400000) } });
    assert.equal((await welcome()).status, 409);
    assert.equal((await retention()).status, 200);
    const sample = Array.from({ length: 10 }, (_, i) => ({ _id: randomUUID(), userId: a.id, deleted: i === 9 }));
    await db.collection<(typeof sample)[number]>('notes').insertMany(sample);
    assert.equal((await milestone()).status, 409);
    await collections.notes(db).updateOne({ userId: a.id, deleted: true }, { $set: { deleted: false } });
    assert.equal((await milestone()).status, 200);
    await collections.notes(db).deleteMany({ userId: a.id });
    const compensation = await make('compensation');
    const wallet = collections.atomicUsers(db);
    await wallet.updateOne({ _id: a.id }, { $set: { coins: Number.MAX_SAFE_INTEGER } });
    assert.equal((await compensation()).status, 409);
    assert.equal((await json(await manage({ action: 'list' }))).rewards[0].claimed_count, 0);
    await wallet.deleteOne({ _id: a.id });
    assert.equal((await compensation()).status, 200);
    assert.equal((await wallet.findOne({ _id: a.id }))!.coins, 15);
  });
  const refundCount = (id: string) => collections.energyLedger(db).countDocuments({ userId: id, note: /^Refund/ });

  await t.test('R27 admin notification pages are bounded and keep equal-time rows', async () => {
    const { notificationSchema } = await import('../src/db/collections');
    const original = await collections.notifications(db).find({}).toArray();
    const fixtures = Array.from({ length: 131 }, (_, i) => notificationSchema.parse({
      _id: randomUUID(), type: 'general', subject: `page ${i}`, description: 'fixture',
      status: (['active', 'resolved', 'expired'] as const)[i % 3],
      createdAt: new Date(i < 67 ? '2050-01-02T00:00:00.000Z' : '2050-01-01T00:00:00.000Z'),
    }));
    await collections.notifications(db).insertMany(fixtures);
    const list = async (query = '') => {
      const response = await request(`/admin/notifications${query}`, 'GET', undefined, undefined, 'test-admin-key');
      assert.equal(response.status, 200);
      return json(response) as Promise<{ rows: { id: string; reads: number; recipients: number | null }[]; next_cursor: string | null }>;
    };
    try {
      const first = await list();
      assert.equal(first.rows.length, 50, 'default page must not materialize all notification history');
      assert.equal(typeof first.next_cursor, 'string');
      assert.ok(first.rows.every((n) => n.reads === 0 && n.recipients === null));
      const expected = [...original, ...fixtures].sort((a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || (a._id < b._id ? 1 : a._id > b._id ? -1 : 0));
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await list(`?limit=17${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        assert.ok(page.rows.length <= 17);
        seen.push(...page.rows.map((n) => n.id));
        cursor = page.next_cursor;
        assert.ok(seen.length <= expected.length, 'cursor must make forward progress');
      } while (cursor);
      assert.deepEqual(seen, expected.map((n) => n._id));
      assert.equal(new Set(seen).size, seen.length);
    } finally {
      await collections.notifications(db).deleteMany({ _id: { $in: fixtures.map((n) => n._id) } });
    }
  });

  await t.test('R27 admin pagination validates input after authorization', async () => {
    assert.equal((await request('/admin/notifications?cursor=not-json')).status, 401);
    for (const query of ['?limit=0', '?limit=51', '?limit=-1', '?limit=1.5', '?limit=abc',
      '?cursor=not-json', `?cursor=${'x'.repeat(513)}`,
      `?cursor=${Buffer.from(JSON.stringify({ created_at: 'invalid', id: randomUUID() })).toString('base64url')}`]) {
      assert.equal((await request(`/admin/notifications${query}`, 'GET', undefined, undefined, 'test-admin-key')).status, 400, query);
    }
  });

  await t.test('R27 admin cursor survives deletion of the page boundary', async () => {
    const { notificationSchema } = await import('../src/db/collections');
    const fixtures = Array.from({ length: 3 }, (_, i) => notificationSchema.parse({
      _id: randomUUID(), type: 'general', subject: `boundary ${i}`, description: 'fixture',
      createdAt: new Date('2051-01-01T00:00:00.000Z'),
    }));
    fixtures.sort((a, b) => a._id < b._id ? 1 : -1);
    await collections.notifications(db).insertMany(fixtures);
    try {
      const first = await json(await request('/admin/notifications?limit=1', 'GET', undefined, undefined, 'test-admin-key'));
      assert.equal(first.rows[0].id, fixtures[0]._id);
      assert.equal(typeof first.next_cursor, 'string');
      await collections.notifications(db).deleteOne({ _id: first.rows[0].id });
      const next = await json(await request(`/admin/notifications?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`, 'GET', undefined, undefined, 'test-admin-key'));
      assert.equal(next.rows[0].id, fixtures[1]._id);
    } finally {
      await collections.notifications(db).deleteMany({ _id: { $in: fixtures.map((n) => n._id) } });
    }
  });

  await t.test('sync alone cannot earn energy or consume a future opening', async () => {
    const account = await user();
    assert.equal((await push([row()], account.token)).status, 409);
    const before = await wallet(account.id);
    assert.equal(before.energy, 0);
    assert.equal(before.lastDailyGrantAt, null);
    const opens = await Promise.all([1, 2].map(() => request('/energy/open', 'POST', {}, account.token)));
    const grants = await Promise.all(opens.map(async response => (await json(response)).grant));
    assert.equal(grants.filter(Boolean).length, 1);
    assert.equal((await wallet(account.id)).energy, 20);
    assert.equal((await push([row()], account.token)).status, 200);
    assert.equal((await wallet(account.id)).energy, 15);
  });

  await t.test('a finished request is replayed from its record even when quota and Google state changed', async () => {
    const account = await openedUser(), requestId = randomUUID(), rows = [row()];
    const first = await push(rows, account.token, requestId);
    assert.equal(first.status, 200);
    const firstBody = await json(first);
    assert.equal(firstBody.charged, 5);
    const energy = (await wallet(account.id)).energy, before = writes;
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { noteLimit: 0 } });
    await collections.googleAccounts(db).deleteOne({ userId: account.id });
    const second = await push(rows, account.token, requestId);
    assert.equal(second.status, 200);
    assert.deepEqual(await json(second), firstBody);
    assert.equal(writes, before);
    assert.equal((await wallet(account.id)).energy, energy);
    assert.equal((await push([{ ...rows[0], title: 'changed' }], account.token, requestId)).status, 409);
  });

  await t.test('concurrent duplicates of one request charge and write once', async () => {
    const account = await openedUser(), requestId = randomUUID(), rows = [row()], before = writes;
    const [a, b] = await Promise.all([push(rows, account.token, requestId), push(rows, account.token, requestId)]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.deepEqual(await json(a), await json(b));
    assert.equal(writes, before + 1);
    assert.equal((await wallet(account.id)).energy, 15);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'spend' }), 1);
  });

  await t.test('a batch where every note fails is refunded once and restores the free window', async () => {
    const account = await openedUser(), requestId = randomUUID(), rows = [row({ title: 'FAIL' }), row({ title: 'FAIL' })];
    failTitle = 'FAIL';
    try {
      const first = await push(rows, account.token, requestId);
      assert.equal(first.status, 502);
      const body = await json(first);
      assert.deepEqual(body.results.map((r: any) => r.ok), [false, false]);
      assert.deepEqual([body.charged, body.refunded], [5, 5]);
      const after = await wallet(account.id);
      assert.equal(after.energy, 20);
      assert.equal(after.lastStandardSyncAt, null);
      assert.equal(await refundCount(account.id), 1);
      const again = await push(rows, account.token, requestId);
      assert.equal(again.status, 502);
      assert.deepEqual(await json(again), body);
      assert.equal((await wallet(account.id)).energy, 20);
      assert.equal(await refundCount(account.id), 1);
    } finally { failTitle = ''; }
  });

  for (const mode of ['standard', 'instant'] as const) {
    for (const room of [0, 3]) {
      await t.test(`refund receipt: ${mode} with ${room} energy room settles once and stays historical on replay`, async () => {
        const account = await openedUser(), requestId = randomUUID(), rows = [row()];
        // Model a request that charged but died before committing a row. The
        // Controller can credit the wallet while that operation is pending.
        const operation = await beginSync(db, account.id, requestId,
          rows.map((value) => remoteNoteRowSchema.parse(value)), mode);
        const charged = mode === 'instant' ? 10 : 5;
        assert.equal(operation.charged, charged);
        const beforeGrant = await wallet(account.id);
        const grant = await request('/admin/energy', 'POST', {
          user_id: account.id, request_id: randomUUID(),
          energy_delta: beforeGrant.energyCap - room - beforeGrant.energy,
        }, undefined, 'test-admin-key');
        assert.equal(grant.status, 200);
        assert.equal((await wallet(account.id)).energy, beforeGrant.energyCap - room);

        const [first, concurrent] = await Promise.all([
          finishSync(db, operation), finishSync(db, operation),
        ]);
        assert.deepEqual(first, concurrent);
        assert.equal(first.status, 'complete');
        assert.deepEqual([first.charged, first.refunded], [charged, room]);
        assert.equal(first.results[0].error, 'note_write_interrupted');
        assert.equal((await wallet(account.id)).energy, beforeGrant.energyCap);
        assert.equal((await wallet(account.id)).lastStandardSyncAt, null);
        const refunds = await collections.energyLedger(db).find({ userId: account.id, note: /^Refund/ }).toArray();
        assert.equal(refunds.length, room > 0 ? 1 : 0);
        assert.equal(refunds.reduce((total, item) => total + item.energyDelta, 0), room);
        assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'spend' }), 1);
        assert.equal(await collections.notes(db).countDocuments({ userId: account.id }), 0);

        // Room appearing later must not cause another refund or a larger
        // historical receipt. Exercise replay through the actual HTTP route.
        const lowered = await request('/admin/energy', 'POST', {
          user_id: account.id, request_id: randomUUID(), energy_delta: -20,
        }, undefined, 'test-admin-key');
        assert.equal(lowered.status, 200);
        const beforeReplay = await wallet(account.id), beforeWrites = writes;
        for (let attempt = 0; attempt < 2; attempt++) {
          const replay = await push(rows, account.token, requestId, mode);
          assert.equal(replay.status, 502);
          const body = await json(replay);
          assert.deepEqual([body.charged, body.refunded], [charged, room]);
          assert.deepEqual(body.results, first.results);
          assert.equal((await wallet(account.id)).energy, beforeReplay.energy);
          assert.equal(await refundCount(account.id), room > 0 ? 1 : 0);
        }
        assert.equal(writes, beforeWrites);
        assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'spend' }), 1);
      });
    }
  }

  await t.test('a partly successful batch keeps its charge', async () => {
    const account = await openedUser();
    failTitle = 'FAIL';
    try {
      const response = await push([row({ title: 'fine' }), row({ title: 'FAIL' })], account.token);
      assert.equal(response.status, 502);
      const body = await json(response);
      assert.deepEqual([body.charged, body.refunded], [5, 0]);
      assert.equal((await wallet(account.id)).energy, 15);
      assert.equal(await refundCount(account.id), 0);
    } finally { failTitle = ''; }
  });

  await t.test('version conflicts are reported per note, not overwritten, and resolve with the current version', async () => {
    const account = await openedUser(), note = row();
    const created = await json(await push([note], account.token));
    assert.equal(created.results[0].version, 1);
    await refill(account.id);
    const stale = await push([{ ...note, title: 'stale', base_version: 0 }], account.token);
    assert.equal(stale.status, 502);
    const staleBody = await json(stale);
    assert.equal(staleBody.results[0].error, 'note_conflict');
    assert.equal(staleBody.results[0].version, 1);
    const stored = (await collections.notes(db).findOne({ _id: note.id }))!;
    assert.equal(files.get(stored.driveFileId).title, 'Keep title');
    await refill(account.id);
    const fresh = await json(await push([{ ...note, title: 'fresh', base_version: 1 }], account.token));
    assert.equal(fresh.results[0].version, 2);
    assert.equal(files.get(stored.driveFileId).title, 'fresh');
  });

  await t.test('single-note REST writes are closed: notes are written through push, where sync is charged', async () => {
    const account = await openedUser(), note = row();
    assert.equal((await push([note], account.token)).status, 200);
    const before = writes;
    for (const [path, method, body] of [['/notes', 'POST', row()], [`/notes/${note.id}`, 'PATCH', { pinned: true, base_version: 1 }]] as const) {
      const closed = await request(path, method, body, account.token);
      assert.equal(closed.status, 410);
      assert.equal((await json(closed)).error, 'use_push');
    }
    assert.equal(writes, before);
    assert.equal((await collections.notes(db).findOne({ _id: note.id }))!.pinned, false);
  });

  await t.test('pull pages by sequence cursor and reports deletions after the cursor', async () => {
    const account = await openedUser(), notes = Array.from({ length: 12 }, () => row());
    const pushed = await push(notes, account.token);
    assert.equal(pushed.status, 200);
    // Each written row reports its sequence, consecutive within one push: the App uses this to skip its own echo.
    assert.deepEqual((await json(pushed)).results.map((r: any) => r.seq), Array.from({ length: 12 }, (_, i) => i + 1));
    const pull = async (query = '') => json(await request(`/notes/pull${query}`, 'GET', undefined, account.token));
    const first = await pull();
    assert.equal(first.rows.length, 10); assert.equal(first.hasMore, true);
    const second = await pull(`?after=${first.nextCursor}`);
    assert.equal(second.rows.length, 2); assert.equal(second.hasMore, false);
    assert.deepEqual([...first.rows, ...second.rows].map((r: any) => r.id), notes.map((n) => n.id));
    const third = await pull(`?after=${second.nextCursor}`);
    assert.deepEqual([third.rows.length, third.hasMore, third.nextCursor], [0, false, second.nextCursor]);
    await refill(account.id);
    assert.equal((await push([{ ...notes[0], deleted: true, base_version: 1 }], account.token)).status, 200);
    const fourth = await pull(`?after=${third.nextCursor}`);
    assert.deepEqual(fourth.rows.map((r: any) => [r.id, r.deleted]), [[notes[0].id, true]]);
    // A deleted note keeps its content (its Drive file is only in the trash) so a Recycle Bin can restore it.
    assert.equal(fourth.rows[0].title, 'Keep title');
    assert.equal(fourth.rows[0].body, 'Keep body');
  });

  await t.test('R5 recreated notes advance beyond pre-wipe versions and reject stale edits', async () => {
    const account = await openedUser(), note = row();
    let version = 0;
    for (let edit = 1; edit <= 5; edit++) {
      await refill(account.id);
      const response = await push([{ ...note, title: `before wipe ${edit}`, base_version: version }], account.token);
      assert.equal(response.status, 200);
      version = (await json(response)).results[0].version;
    }
    const heldByOtherDevice = version;
    const before = await json(await request('/notes/pull', 'GET', undefined, account.token));
    for (let cycle = 1; cycle <= 2; cycle++) {
      assert.equal((await request('/notes', 'DELETE', undefined, account.token)).status, 200);
      assert.equal(await collections.notes(db).countDocuments({ userId: account.id }), 0, 'wipe must not create local-deletion tombstones');
      const empty = await json(await request(`/notes/pull?after=${before.nextCursor}`, 'GET', undefined, account.token));
      assert.deepEqual(empty.rows, []);
      await refill(account.id);
      const recreated = await push([{ ...note, title: `after wipe ${cycle}`, base_version: 0 }], account.token);
      assert.equal(recreated.status, 200);
      const result = (await json(recreated)).results[0];
      assert.ok(result.version > version, `recreated version ${result.version} must exceed cached version ${version}`);
      const pulled = await json(await request(`/notes/pull?after=${empty.nextCursor}`, 'GET', undefined, account.token));
      assert.equal(pulled.rows[0].version, result.version);
      assert.equal(pulled.rows[0].title, `after wipe ${cycle}`);
      assert.ok(pulled.nextCursor > empty.nextCursor);
      version = result.version;
      await refill(account.id);
      const beforeWrites = writes;
      const stale = await push([{ ...note, title: 'stale device', base_version: heldByOtherDevice }], account.token);
      assert.equal(stale.status, 502);
      assert.equal((await json(stale)).results[0].error, 'note_conflict');
      assert.equal(writes, beforeWrites);
    }
  });

  await t.test('R11 pull rejects Drive content written ahead of its metadata commit', async () => {
    const account = await openedUser(), note = row({ title: 'committed title' });
    assert.equal((await push([note], account.token)).status, 200);
    await refill(account.id);
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const stored = new Promise<void>((resolve) => { entered = resolve; });
    afterUpdateWrite = async () => { entered(); await blocked; };
    const pushing = push([{ ...note, title: 'uncommitted title', base_version: 1 }], account.token);
    let completed: Response;
    try {
      await stored;
      const response = await request('/notes/pull?after=0', 'GET', undefined, account.token);
      assert.equal(response.status, 409);
      const body = await json(response);
      assert.deepEqual(body, { error: 'note_content_mismatch' });
      assert.ok(!JSON.stringify(body).includes('uncommitted title'));
      assert.equal((await collections.notes(db).findOne({ _id: note.id }))!.localVersion, 1);
    } finally { afterUpdateWrite = null; release(); completed = await pushing; }
    assert.equal(completed.status, 200);
    const retry = await request('/notes/pull?after=0', 'GET', undefined, account.token);
    assert.equal(retry.status, 200);
    const rows = (await json(retry)).rows;
    assert.deepEqual(rows.map((r: any) => [r.version, r.title]), [[2, 'uncommitted title']]);
  });

  await t.test('R11 pull rejects persistent ciphertext mismatch without returning content or advancing a cursor', async () => {
    const account = await openedUser(), note = row({ enc_v: 1, payload: 'fixture-cipher-a', title: '', body: '', items: [] });
    assert.equal((await push([note], account.token)).status, 200);
    const metadata = (await collections.notes(db).findOne({ _id: note.id }))!;
    const committed = structuredClone(files.get(metadata.driveFileId));
    files.set(metadata.driveFileId, { ...committed, payload: 'fixture-cipher-b' });
    try {
      for (let retry = 0; retry < 2; retry++) {
        const response = await request('/notes/pull?after=0', 'GET', undefined, account.token);
        assert.equal(response.status, 409);
        assert.deepEqual(await json(response), { error: 'note_content_mismatch' });
      }
      assert.equal((await collections.notes(db).findOne({ _id: note.id }))!.contentHash, metadata.contentHash);
      assert.equal(files.get(metadata.driveFileId).payload, 'fixture-cipher-b', 'pull must not rewrite Drive');
    } finally { files.set(metadata.driveFileId, committed); }
    const retry = await request('/notes/pull?after=0', 'GET', undefined, account.token);
    assert.equal(retry.status, 200);
    assert.equal((await json(retry)).rows[0].payload, 'fixture-cipher-a');
  });

  await t.test('R11 pull rejects a different note ID even when the content fingerprint matches', async () => {
    const account = await openedUser(), note = row();
    assert.equal((await push([note], account.token)).status, 200);
    const metadata = (await collections.notes(db).findOne({ _id: note.id }))!;
    const committed = structuredClone(files.get(metadata.driveFileId));
    files.set(metadata.driveFileId, { ...committed, id: randomUUID() });
    try {
      const response = await request('/notes/pull?after=0', 'GET', undefined, account.token);
      assert.equal(response.status, 409);
      assert.deepEqual(await json(response), { error: 'note_content_mismatch' });
    } finally { files.set(metadata.driveFileId, committed); }
  });

  await t.test('pull fingerprint compatibility covers normalized checklists and legacy rows without hashes', async () => {
    const account = await openedUser(), note = row({ kind: 'todo', items: [{ t: 'fixture item', d: true }] });
    assert.equal((await push([note], account.token)).status, 200);
    const pull = async () => {
      const response = await request('/notes/pull?after=0', 'GET', undefined, account.token);
      assert.equal(response.status, 200);
      assert.deepEqual((await json(response)).rows[0].items, [{ text: 'fixture item', done: true }]);
    };
    await pull();
    await collections.notes(db).updateOne({ _id: note.id }, { $unset: { contentHash: '' } });
    await pull();
  });

  await t.test('concurrent creates cannot exceed the note quota', async () => {
    const account = await openedUser();
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { noteLimit: 1 } });
    const responses = await Promise.all([push([row()], account.token), push([row()], account.token)]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
    assert.equal(await collections.notes(db).countDocuments({ userId: account.id, deleted: false }), 1);
  });

  await t.test('concurrent vault creation returns one 201 and one 409', async () => {
    const account = await openedUser(), body = { verifier: 'v', kdfMemory: 65536, kdfIterations: 3, kdfParallelism: 1 };
    const statuses = (await Promise.all([request('/vault', 'POST', body, account.token), request('/vault', 'POST', body, account.token)])).map((r) => r.status);
    assert.deepEqual(statuses.sort(), [201, 409]);
  });

  await t.test('operations abandoned by a dead request are settled from stored results, never guessed', async () => {
    const account = await openedUser();
    // 1) Nothing committed: the charge is refunded and the next request proceeds.
    const lost = [row(), row()], lostId = randomUUID();
    // The route fingerprints zod-parsed rows, so a later retry through HTTP must match these.
    const parse = (rows: object[]) => rows.map((r) => remoteNoteRowSchema.parse(r));
    const lostOp = await beginSync(db, account.id, lostId, parse(lost), 'standard');
    assert.equal(lostOp.charged, 5); assert.equal((await wallet(account.id)).energy, 15);
    const next = await push([row()], account.token);
    assert.equal(next.status, 200);
    const settled = (await syncOperations(db).findOne({ _id: lostOp._id }))!;
    assert.equal(settled.status, 'complete');
    assert.deepEqual(settled.results.map((r) => r.error), ['note_write_interrupted', 'note_write_interrupted']);
    assert.equal(settled.refunded, 5);
    assert.equal(await refundCount(account.id), 1);
    assert.equal((await wallet(account.id)).energy, 15); // refunded 5, charged 5 for the new request
    assert.equal((await push(lost, account.token, lostId)).status, 502); // a late retry sees the recorded outcome

    // 2) One note committed before the crash: no refund, and a recorded failure cannot override the stored success.
    const committed = row(), missing = row(), partialId = randomUUID();
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { energy: 100 } });
    const partial = await beginSync(db, account.id, partialId, parse([committed, missing]), 'instant');
    const fields = { userId: account.id, kind: 'text' as const, pinned: false, deleted: false, encV: 0 as const, driveFileId: 'file-x', driveRevisionId: null,
      updatedAt: new Date(), lastSyncedAt: new Date(), syncStatus: 'synced' as const };
    await saveNoteMetadata(db, account.id, committed.id, fields, { _id: committed.id, ...fields, folderId: null, createdAt: new Date(), localVersion: 1 }, partial._id);
    await recordSyncResult(db, partial, { id: committed.id, ok: false, error: 'note_write_failed' });
    const energyBefore = (await wallet(account.id)).energy;
    assert.equal((await request('/notes/count', 'GET', undefined, account.token)).status, 200); // GET does not settle
    assert.equal((await syncOperations(db).findOne({ _id: partial._id }))!.status, 'pending');
    assert.equal((await push([row()], account.token, randomUUID(), 'instant')).status, 200); // a new push does
    const outcome = (await syncOperations(db).findOne({ _id: partial._id }))!;
    assert.deepEqual(outcome.results.map((r) => [r.id, r.ok]), [[committed.id, true], [missing.id, false]]);
    assert.equal(outcome.refunded, 0);
    assert.equal((await wallet(account.id)).energy, energyBefore - 10); // only the new instant push was charged

    // 3) A closed operation refuses further commits, so a late request cannot write unaccounted metadata.
    const late = row();
    await assert.rejects(saveNoteMetadata(db, account.id, late.id, fields, { _id: late.id, ...fields, folderId: null, createdAt: new Date(), localVersion: 1 }, partial._id), /sync_operation_closed/);
    assert.equal(await collections.notes(db).findOne({ _id: late.id }), null);
  });

  for (const failure of ['missing', 'corrupt'] as const) {
    await t.test(`R16 ${failure} live file refuses its page and a repaired file returns at the same cursor`, async () => {
      const account = await openedUser();
      const notes = Array.from({ length: 12 }, (_, i) => row({ title: `fixture ${i}` }));
      assert.equal((await push(notes, account.token)).status, 200);
      const metadata = await collections.notes(db).find({ userId: account.id }).sort({ syncSequence: 1 }).toArray();
      const broken = metadata[10];
      const original = structuredClone(files.get(broken.driveFileId));
      const counter = await db.collection('sync_counters').findOne({ _id: account.id } as any);
      const beforeWrites = writes;
      if (failure === 'missing') missingFiles.add(broken.driveFileId);
      else files.set(broken.driveFileId, { version: 999 });
      let cursor: number;
      try {
        const first = await request('/notes/pull?after=0', 'GET', undefined, account.token);
        assert.equal(first.status, 200);
        const page = await json(first);
        assert.equal(page.rows.length, 10);
        assert.equal(page.hasMore, true);
        cursor = page.nextCursor;
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await request(`/notes/pull?after=${cursor}`, 'GET', undefined, account.token);
          assert.equal(response.status, 409, 'unreadable live content must not advance the cursor');
          assert.deepEqual(await json(response), { error: 'note_content_unavailable' });
        }
        assert.deepEqual(await collections.notes(db).find({ userId: account.id }).sort({ syncSequence: 1 }).toArray(), metadata);
        assert.deepEqual(await db.collection('sync_counters').findOne({ _id: account.id } as any), counter);
        assert.equal(writes, beforeWrites, 'pull must not modify Drive');
      } finally {
        missingFiles.delete(broken.driveFileId);
        files.set(broken.driveFileId, original);
      }
      // Restore only the fixture file, without editing the note or allocating a new sequence.
      const retry = await request(`/notes/pull?after=${cursor!}`, 'GET', undefined, account.token);
      assert.equal(retry.status, 200);
      const recovered = await json(retry);
      assert.deepEqual(recovered.rows.map((r: any) => r.id), metadata.slice(10).map((m) => m._id));
      assert.equal(recovered.nextCursor, counter!.value);
      assert.equal(recovered.hasMore, false);
      assert.equal(recovered.skipped, 0);
      assert.equal(writes, beforeWrites);
    });

    await t.test(`R16 ${failure} tombstone still delivers a deletion without content`, async () => {
      const account = await openedUser(), note = row();
      assert.equal((await push([note], account.token)).status, 200);
      await refill(account.id);
      assert.equal((await push([{ ...note, deleted: true, base_version: 1 }], account.token)).status, 200);
      const metadata = (await collections.notes(db).findOne({ _id: note.id }))!;
      const original = structuredClone(files.get(metadata.driveFileId));
      if (failure === 'missing') missingFiles.add(metadata.driveFileId);
      else files.set(metadata.driveFileId, { version: 999 });
      try {
        const response = await request('/notes/pull?after=1', 'GET', undefined, account.token);
        assert.equal(response.status, 200);
        const page = await json(response);
        assert.equal(page.rows.length, 1);
        assert.equal(page.rows[0].id, note.id);
        assert.equal(page.rows[0].deleted, true);
        assert.equal(page.rows[0].title, '');
        assert.equal(page.rows[0].body, '');
        assert.equal(page.rows[0].payload, null);
        assert.equal(page.nextCursor, metadata.syncSequence);
        assert.equal(page.skipped, 0);
      } finally {
        missingFiles.delete(metadata.driveFileId);
        files.set(metadata.driveFileId, original);
      }
    });
  }

  await t.test('files and folders deleted in Drive: pull refuses live omissions, push recreates them, wipe tolerates them', async () => {
    const account = await openedUser(), a = row({ title: 'A' }), b = row({ title: 'B' });
    assert.equal((await push([a, b], account.token)).status, 200);
    const meta = async (id: string) => (await collections.notes(db).findOne({ _id: id }))!;
    const oldFileOfA = (await meta(a.id)).driveFileId;
    missingFiles.add(oldFileOfA);

    // Pull refuses an incomplete page; a later push can still recreate the missing file.
    const pulled = await request('/notes/pull', 'GET', undefined, account.token);
    assert.equal(pulled.status, 409);
    assert.deepEqual(await json(pulled), { error: 'note_content_unavailable' });
    assert.equal(await collections.logs(db).countDocuments({ userId: account.id, event: 'notes_unreadable' }), 1);

    // The next edit writes the note to a new file and records it.
    await refill(account.id);
    const edited = await push([{ ...a, title: 'A edited', base_version: 1 }], account.token);
    assert.equal(edited.status, 200);
    const repaired = await meta(a.id);
    assert.notEqual(repaired.driveFileId, oldFileOfA);
    assert.equal(files.get(repaired.driveFileId).title, 'A edited');
    const again = await json(await request('/notes/pull', 'GET', undefined, account.token));
    assert.deepEqual(again.rows.map((r: any) => r.id).sort(), [a.id, b.id].sort());
    assert.equal(again.skipped, 0);

    // Deleting a note whose file is already gone needs no new file.
    missingFiles.add(repaired.driveFileId);
    const before = writes;
    await refill(account.id);
    assert.equal((await push([{ ...a, deleted: true, base_version: 2 }], account.token)).status, 200);
    assert.equal(writes, before);
    assert.equal((await meta(a.id)).deleted, true);

    // The app folder itself is gone: it is recreated once and the note lands in the new folder.
    missingFolder = 'test-folder';
    const c = row({ title: 'C' });
    await refill(account.id);
    assert.equal((await push([c], account.token)).status, 200);
    assert.equal(foldersEnsured, 1);
    assert.equal((await collections.googleAccounts(db).findOne({ userId: account.id }))!.driveRootFolderId, 'recreated-folder');
    assert.equal(await collections.logs(db).countDocuments({ userId: account.id, event: 'drive_folder_recreated' }), 1);

    const preWipeVersion = (await meta(c.id)).localVersion;
    // Wiping an account must not fail because some files are already gone.
    missingFiles.add((await meta(b.id)).driveFileId);
    const wiped = await request('/notes', 'DELETE', undefined, account.token);
    assert.equal(wiped.status, 200);
    assert.ok((await json(wiped)).deleted >= 3);
    // A cloud wipe leaves no tombstones: a pull must not tell any device to delete its own local notes.
    assert.equal(await collections.notes(db).countDocuments({ userId: account.id }), 0);
    const afterWipe = await json(await request('/notes/pull?after=0', 'GET', undefined, account.token));
    assert.deepEqual(afterWipe.rows, []);
    // The account keeps working: a device that still holds a note writes it again with its old version.
    await refill(account.id);
    const restored = await push([{ ...c, base_version: preWipeVersion }], account.token);
    assert.equal(restored.status, 200);
    const restoredVersion = (await json(restored)).results[0].version;
    assert.ok(restoredVersion > preWipeVersion);
    assert.equal((await meta(c.id)).localVersion, restoredVersion);
  });

  await t.test('round trips: one-note sync operations stay within a small database command budget', async () => {
    // Each command is a network round trip in production; a function far from Atlas pays ~200 ms for each.
    const commands = async (work: () => Response | Promise<Response>) => {
      const before = mongoCommands.started;
      const response = await work();
      assert.ok(response.status < 300, `status ${response.status}`);
      return mongoCommands.started - before;
    };
    const account = await openedUser();
    const counts = {
      firstPush: await commands(() => push([row()], account.token)),         // charges and creates a note after the explicit open
      instantPush: await commands(() => push([row()], account.token, randomUUID(), 'instant')), // charges 10
      pullOneRow: await commands(() => request('/notes/pull?after=1', 'GET', undefined, account.token)),  // one note to read from Drive
      pullNothing: await commands(() => request('/notes/pull?after=99', 'GET', undefined, account.token)),
      count: await commands(() => request('/notes/count', 'GET', undefined, account.token)),
    };
    const refusedFrom = mongoCommands.started;
    assert.equal((await push([row()], account.token)).status, 429); // inside the hour: refused before any charge
    (counts as Record<string, number>).cooldownPush = mongoCommands.started - refusedFrom;
    console.log('MONGO COMMANDS PER OPERATION', JSON.stringify(counts));
    for (const [name, limit] of Object.entries(BUDGET)) assert.ok((counts as Record<string, number>)[name] <= limit, `${name}: ${(counts as Record<string, number>)[name]} commands, budget ${limit}`);
  });

  await t.test('a revoked Google grant answers 401 google_reauth_required; the same request resumes after sign-in without a second charge', async () => {
    const account = await openedUser(), first = row({ title: 'Before revoke' });
    assert.equal((await push([first], account.token)).status, 200);
    assert.equal((await wallet(account.id)).energy, 15);

    revoked = true;
    try {
      const pull = await request('/notes/pull', 'GET', undefined, account.token);
      assert.equal(pull.status, 401);
      assert.equal((await json(pull)).error, 'google_reauth_required');

      const requestId = randomUUID(), rows = [row({ title: 'During revoke' })];
      const denied = await push(rows, account.token, requestId, 'instant');
      assert.equal(denied.status, 401);
      assert.equal((await json(denied)).error, 'google_reauth_required');
      assert.equal(await collections.notes(db).countDocuments({ userId: account.id }), 1); // only the first note exists
      assert.equal((await wallet(account.id)).energy, 5); // the instant sync was accepted and charged, and is still open
      assert.equal((await syncOperations(db).findOne({ _id: `${account.id}:${requestId}` }))!.status, 'pending');

      revoked = false; // the user signed in again
      const resumed = await push(rows, account.token, requestId, 'instant');
      assert.equal(resumed.status, 200);
      const body = await json(resumed);
      assert.deepEqual([body.charged, body.refunded], [10, 0]);
      assert.equal((await wallet(account.id)).energy, 5); // no second charge
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'spend' }), 2);
      assert.equal((await syncOperations(db).findOne({ _id: `${account.id}:${requestId}` }))!.status, 'complete');
    } finally { revoked = false; }
  });

  await t.test('a standard sync starts once per hour; instant sync is always open; a refused sync costs nothing', async () => {
    const account = await openedUser(), first = row(), second = row(), third = row(), requestId = randomUUID();
    const paid = await push([first], account.token, requestId);
    assert.equal(paid.status, 200); assert.equal((await json(paid)).charged, 5);
    const energy = (await wallet(account.id)).energy, before = writes;
    const operations = await syncOperations(db).countDocuments({ userId: account.id });

    const refused = await push([second], account.token);
    assert.equal(refused.status, 429);
    const body = await json(refused);
    assert.equal(body.error, 'sync_cooldown');
    const admitted = (await wallet(account.id)).lastStandardSyncAt!.getTime();
    const reset = (Math.floor(admitted / 3600000) + 1) * 3600000;
    assert.ok(body.retry_after_seconds >= Math.ceil((reset - Date.now()) / 1000));
    assert.ok(body.retry_after_seconds <= Math.ceil((reset - admitted) / 1000));
    assert.equal(refused.headers.get('retry-after'), String(body.retry_after_seconds));
    assert.equal(writes, before);
    assert.equal((await wallet(account.id)).energy, energy);
    assert.equal(await syncOperations(db).countDocuments({ userId: account.id }), operations);
    assert.equal(await collections.notes(db).countDocuments({ _id: second.id }), 0);
    // A retry of the request that already finished is answered from its record, not refused.
    assert.equal((await push([first], account.token, requestId)).status, 200);

    // Instant sync is open at any time, costs 10, and leaves the standard clock alone.
    const standardAt = (await wallet(account.id)).lastStandardSyncAt;
    const instant = await push([second], account.token, randomUUID(), 'instant');
    assert.equal(instant.status, 200); assert.equal((await json(instant)).charged, 10);
    assert.equal((await wallet(account.id)).energy, energy - 10);
    assert.deepEqual((await wallet(account.id)).lastStandardSyncAt, standardAt);

    // The hour is counted by the Server's clock: after it, a standard sync is charged again.
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { lastStandardSyncAt: new Date(Date.now() - 61 * 60 * 1000), energy: 50 } });
    const later = await push([third], account.token);
    assert.equal(later.status, 200); assert.equal((await json(later)).charged, 5);
  });

  await t.test('a note that already holds exactly what a push sends is not written to Drive again', async () => {
    const account = await openedUser(), note = row();
    const created = await json(await push([note], account.token));
    assert.equal(created.results[0].unchanged, undefined);
    assert.ok((await collections.notes(db).findOne({ _id: note.id }))!.contentHash);

    await refill(account.id);
    const before = writes;
    const same = await push([{ ...note, base_version: 1 }], account.token);
    assert.equal(same.status, 200);
    const [result] = (await json(same)).results;
    assert.deepEqual([result.ok, result.unchanged, result.version], [true, true, 1]);
    assert.equal(writes, before);
    assert.equal((await collections.notes(db).findOne({ _id: note.id }))!.localVersion, 1);

    // A real edit, and a batch that mixes an unchanged note, an edit and a new note.
    await refill(account.id);
    const edited = await json(await push([{ ...note, title: 'changed', base_version: 1 }], account.token));
    assert.equal(edited.results[0].version, 2); assert.equal(writes, before + 1);
    const fresh = row();
    await refill(account.id);
    const mixed = await json(await push([{ ...note, title: 'changed', base_version: 2 }, fresh], account.token));
    assert.deepEqual(mixed.results.map((r: any) => [r.ok, r.unchanged ?? false]), [[true, true], [true, false]]);
    assert.equal(writes, before + 2);
    // Pinning is content too, and deleting an already deleted note changes nothing.
    await refill(account.id);
    assert.equal((await json(await push([{ ...note, title: 'changed', pinned: true, base_version: 2 }], account.token))).results[0].version, 3);
    await refill(account.id);
    assert.equal((await push([{ ...note, title: 'changed', pinned: true, deleted: true, base_version: 3 }], account.token)).status, 200);
    await refill(account.id);
    const gone = (await json(await push([{ ...note, title: 'changed', pinned: true, deleted: true, base_version: 4 }], account.token))).results[0];
    assert.deepEqual([gone.ok, gone.unchanged], [true, true]);
  });

  await t.test('a batch is written to Drive in parallel and committed in the order it was sent', async () => {
    const account = await openedUser(), notes = Array.from({ length: 12 }, (_, i) => row({ title: `n${i}` }));
    peakWrites = 0;
    const response = await push(notes, account.token);
    assert.equal(response.status, 200);
    const body = await json(response);
    assert.deepEqual(body.results.map((r: any) => r.id), notes.map((n) => n.id));
    assert.deepEqual(body.results.map((r: any) => r.seq), Array.from({ length: 12 }, (_, i) => i + 1));
    // Bounded at 8 in flight: 12 notes take two rounds.
    assert.ok(peakWrites > 4 && peakWrites <= 8, `peak writes in flight: ${peakWrites}`);
  });

  await t.test('one push carries up to 100 notes', async () => {
    const account = await openedUser();
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { noteLimit: 100, energy: 100 } });
    assert.equal((await push(Array.from({ length: 101 }, () => row()), account.token)).status, 400);
    const response = await push(Array.from({ length: 100 }, () => row()), account.token);
    assert.equal(response.status, 200);
    assert.equal(await collections.notes(db).countDocuments({ userId: account.id, deleted: false }), 100);
  });

  await t.test('a batch may delete a note and add one at the limit, but a stale delete frees no room', async () => {
    const account = await openedUser(), a = row(), b = row(), c = row(), d = row();
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { noteLimit: 2 } });
    assert.equal((await push([a, b], account.token)).status, 200);
    await refill(account.id);
    const full = await push([c], account.token);
    assert.equal(full.status, 409); assert.equal((await json(full)).error, 'note_limit_reached');
    await refill(account.id);
    assert.equal((await push([{ ...a, deleted: true, base_version: 1 }, c], account.token)).status, 200);
    assert.equal(await collections.notes(db).countDocuments({ userId: account.id, deleted: false }), 2);
    // The delete of b names an old version, so it conflicts and removes nothing: adding d must not fit.
    await refill(account.id);
    assert.equal((await push([{ ...b, deleted: true, base_version: 0 }, d], account.token)).status, 409);
    assert.equal(await collections.notes(db).countDocuments({ userId: account.id, deleted: false }), 2);
  });

  await t.test('R12 a failed deletion cannot fund a new note and failed replay refunds only once', async () => {
    const account = await openedUser(), original = row(), replacement = row();
    assert.equal((await push([original], account.token)).status, 200);
    await refill(account.id);
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { noteLimit: 1 } });
    const rows = [replacement, { ...original, deleted: true, base_version: 1 }], requestId = randomUUID();
    failDelete = true;
    try {
      const response = await push(rows, account.token, requestId);
      assert.equal(response.status, 502);
      const body = await json(response);
      assert.equal(await collections.notes(db).countDocuments({ userId: account.id, deleted: false }), 1);
      assert.equal(await collections.notes(db).findOne({ _id: replacement.id }), null);
      assert.ok(![...files.values()].some((file) => file.id === replacement.id), 'blocked insert must not write Drive');
      assert.ok(body.results.every((r: any) => !r.ok));
      assert.deepEqual([body.charged, body.refunded], [5, 5]);
      assert.equal((await wallet(account.id)).energy, 100);
      const afterWrites = writes;
      assert.deepEqual(await json(await push(rows, account.token, requestId)), body);
      assert.equal(writes, afterWrites);
      assert.equal(await refundCount(account.id), 1);
    } finally { failDelete = false; }
  });

  await t.test('R12 only successful deletions supply capacity in a partially failing replacement batch', async () => {
    const account = await openedUser(), a = row({ title: 'DELETE_FAIL' }), b = row();
    const initial = await push([a, b], account.token);
    assert.equal(initial.status, 200);
    const versions = new Map<string, number>((await json(initial)).results.map((r: any) => [r.id, r.version]));
    await refill(account.id);
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { noteLimit: 2 } });
    const c = row(), d = row();
    failTitle = 'DELETE_FAIL';
    try {
      const response = await push([c, d, { ...a, deleted: true, base_version: versions.get(a.id) }, { ...b, deleted: true, base_version: versions.get(b.id) }], account.token);
      assert.equal(response.status, 502);
      const body = await json(response);
      assert.equal(await collections.notes(db).countDocuments({ userId: account.id, deleted: false }), 2);
      assert.equal(body.results.find((r: any) => r.id === b.id).ok, true);
      assert.equal(body.results.find((r: any) => r.id === c.id).ok, true);
      assert.equal(body.results.find((r: any) => r.id === d.id).ok, false);
      assert.ok(![...files.values()].some((file) => file.id === d.id));
      assert.deepEqual([body.charged, body.refunded], [5, 0]);
    } finally { failTitle = ''; }
  });

  await t.test('R12 a failed deletion cannot fund restoration of a tombstone', async () => {
    const account = await openedUser(), active = row(), deleted = row({ deleted: true });
    assert.equal((await push([active, deleted], account.token)).status, 200);
    const tombstone = (await collections.notes(db).findOne({ _id: deleted.id }))!;
    const priorFile = structuredClone(files.get(tombstone.driveFileId));
    await refill(account.id);
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { noteLimit: 1 } });
    failDelete = true;
    try {
      const response = await push([{ ...deleted, title: 'RESTORED', deleted: false, base_version: tombstone.localVersion }, { ...active, deleted: true, base_version: 1 }], account.token);
      assert.equal(response.status, 502);
      assert.equal(await collections.notes(db).countDocuments({ userId: account.id, deleted: false }), 1);
      assert.equal((await collections.notes(db).findOne({ _id: deleted.id }))!.deleted, true);
      assert.deepEqual(files.get(tombstone.driveFileId), priorFile, 'blocked restore must not alter Drive');
    } finally { failDelete = false; }
  });

  await t.test('configured pricing protects prior capacity, rejects stale spend and replays after rollback', async () => {
    if (!localReplicaSet) return;
    const { policy } = await import('../src/lib/controllerPolicy');
    const { assertSyncWindow } = await import('../src/lib/syncOperation');
    const original = policy();
    const prior = await user();
    await energyEnsure(db, prior.id);
    const wallets = collections.atomicUsers(db);
    await wallets.updateOne({ _id: prior.id }, { $set: { noteLimit: 200 } });
    const oldEnv = { ...process.env };
    const name = 'ATOMIC_STAGING_ECONOMY_POLICY';
    try {
      assert.equal(db.databaseName, databaseName);
      process.env.MONGODB_DB_NAME = 'atomic_notes_app_staging_fixture';
      process.env.GOOGLE_REDIRECT_URI = 'https://atomic-notes-app-server-staging.vercel.app/api/auth/callback';
      const configuration = {
        energy: { ...original.energy, dailyGrant: 7, defaultEnergyCap: 90, coinToEnergy: 12,
          syncStandardCost: 3, syncInstantCost: 6, dailyGrantWindowMs: 1800000, standardSyncIntervalMs: 600000 },
        tiers: [original.tiers[0], { limit: 65, name: 'New capacity', costCoins: 2 },
          { limit: 150, name: 'Extended', costCoins: 3 }],
      };
      process.env[name] = JSON.stringify(configuration);
      const active = policy();
      assert.notEqual(active.version, original.version);
      const account = await openedUser();
      const read = async (token: string) => json(await request('/energy', 'GET', undefined, token));
      const initial = await read(account.token);
      assert.deepEqual([initial.wallet.energy, initial.wallet.energy_cap, initial.wallet.note_limit], [7, 90, 30]);
      assert.deepEqual([initial.limits.policy_version, initial.limits.coin_to_energy, initial.limits.sync_standard_cost,
        initial.limits.sync_instant_cost, initial.limits.sync_standard_interval_seconds, initial.limits.daily_grant_interval_seconds,
        initial.limits.note_limit_ceiling], [active.version, 12, 3, 6, 600, 1800, 150]);
      const legacy = await read(prior.token);
      assert.deepEqual([legacy.wallet.note_limit, legacy.wallet.energy_cap], [200, 120]);
      await wallets.updateOne({ _id: account.id }, { $set: { noteLimit: 40, lastDailyGrantAt: new Date(Date.now() - 1801000) } });
      assert.equal((await read(account.token)).wallet.energy, 7);
      assert.equal((await request('/energy/open', 'POST', {}, account.token)).status, 200);
      assert.equal((await read(account.token)).wallet.energy, 14);
      const at = new Date();
      assert.throws(() => assertSyncWindow('standard', { lastStandardSyncAt: at }, new Date(+at + 599999)), /sync_cooldown/);
      assert.doesNotThrow(() => assertSyncWindow('standard', { lastStandardSyncAt: at }, new Date(+at + 600000)));
      const buy = (body: object) => request('/energy/note-limit', 'POST', body, account.token);
      const convert = (body: object) => request('/energy/convert', 'POST', body, account.token);
      for (const quote of [{}, { policy_version: original.version }]) {
        for (const response of [await convert({ coins: 1, ...quote }), await buy({ from_limit: 40, ...quote })]) {
          assert.equal(response.status, 409);
          assert.equal((await json(response)).error, 'policy_version_changed');
        }
      }
      assert.equal((await wallet(account.id)).coins, 5);
      const debit = { request_id: randomUUID(), policy_version: active.version, coins: 1 };
      const upgrade = { request_id: randomUUID(), policy_version: active.version, from_limit: 40 };
      assert.equal((await json(await convert(debit))).wallet.energy, 26);
      assert.equal((await json(await buy(upgrade))).wallet.note_limit, 65);
      assert.equal((await wallet(account.id)).coins, 2);
      delete process.env[name];
      assert.deepEqual(policy(), original);
      assert.equal((await convert(debit)).status, 200);
      assert.equal((await buy(upgrade)).status, 200);
      const restored = (await read(account.token)).wallet;
      assert.deepEqual([restored.coins, restored.energy, restored.note_limit, restored.energy_cap], [2, 26, 65, 90]);
      assert.equal((await read(prior.token)).wallet.note_limit, 200);
    } finally {
      for (const key of [name, 'MONGODB_DB_NAME', 'GOOGLE_REDIRECT_URI']) {
        if (oldEnv[key] === undefined) delete process.env[key];
        else process.env[key] = oldEnv[key];
      }
    }
  });

  await t.test('each sequential upgrade starts 180 days and a repeated call charges once', async () => {
    const account = await user();
    const upgrade = (from: number) => request('/energy/note-limit', 'POST', { from_limit: from }, account.token);
    const poor = await upgrade(30);
    assert.equal(poor.status, 409); assert.equal((await json(poor)).error, 'insufficient_coins');
    assert.equal((await wallet(account.id)).noteLimit, 30);

    // 10 + 20 + 30 buys every tier through Strangelet.
    await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { coins: 60 } });
    const first = await json(await upgrade(30));
    const assertTerm = (expiry: string) => assert.ok(Math.abs(Date.parse(expiry) - Date.now() - 180 * 86400000) < 60000);
    assertTerm(first.note_limit_expires_at);
    assert.deepEqual([first.wallet.note_limit, first.wallet.coins], [40, 50]);
    // The same call again, as after a lost response: the purchase went through, so nothing more is charged.
    const repeat = await upgrade(30);
    assert.equal(repeat.status, 200);
    assert.deepEqual([(await json(repeat)).wallet.coins, (await wallet(account.id)).noteLimit], [50, 40]);
    // A caller that is ahead of the Server is refused.
    assert.equal((await json(await upgrade(50))).error, 'invalid_amount');

    const second = await json(await upgrade(40));
    assert.equal(second.wallet.note_limit, 50);
    assertTerm(second.note_limit_expires_at);
    // Strangelet: 50 -> 100 costs 30 coins, not the earlier tiers' cheaper prices.
    const strangelet = await json(await upgrade(50));
    assertTerm(strangelet.note_limit_expires_at);
    assert.deepEqual([strangelet.wallet.note_limit, strangelet.wallet.coins], [100, 0]);
    const capped = await upgrade(100);
    assert.equal(capped.status, 409); assert.equal((await json(capped)).error, 'insufficient_coins');
    assert.deepEqual([(await wallet(account.id)).coins, (await wallet(account.id)).noteLimit], [0, 100]);
    const purchases = await collections.energyLedger(db)
      .find({ userId: account.id, kind: 'purchase' })
      .sort({ createdAt: 1 })
      .toArray();
    assert.deepEqual(purchases.map((p) => p.coinsDelta), [-10, -20, -30]);

    // The Server publishes the tiers it enforces, and a pushed batch obeys the new limit.
    const state = await json(await request('/energy', 'GET', undefined, account.token));
    assert.equal(state.wallet.note_limit, 100);
    assert.equal(state.limits.note_limit_ceiling, 200);
    assert.deepEqual(
      state.limits.note_limit_tiers.map((t: any) => [t.limit, t.name, t.cost_coins]),
      [[30, 'Tachyon', 0], [40, 'Antimatter', 10], [50, 'Monopole', 20], [100, 'Strangelet', 30], [200, 'God', 50]],
    );
    await refill(account.id);
    assert.equal((await push(Array.from({ length: 60 }, () => row()), account.token)).status, 200);
  });

  await t.test('automatic conversion is opt-in and spends one coin per settled downward crossing', async () => {
    const a = await user();
    const state = async () => json(await request('/energy','GET',undefined,a.token));
    const {limits, auto_convert} = await state();
    assert.equal(auto_convert.threshold,null);
    const set = (threshold: number | null, revision: string | null = null) => request('/energy/auto-convert',
      'POST',{ threshold, revision, policy_version:limits.policy_version }, a.token);
    const setBalance = (energy: number) => collections.atomicUsers(db).updateOne({_id:a.id},{$set:{energy}});
    const debit = async () => {
      const item = remoteNoteRowSchema.parse(row());
      return beginSync(db,a.id,randomUUID(),[item],'instant');
    };
    const close = async (op: Awaited<ReturnType<typeof debit>>, ok = true) => {
      await recordSyncResult(db,op,{id:op.rowIds[0],ok});
      await finishSync(db,op);
      await finishSync(db,op);
    };
    const expectWallet = async (energy: number, coins: number) => {
      const w = (await state()).wallet;
      assert.deepEqual([w.energy,w.coins],[energy,coins]);
    };
    await setBalance(45);
    await close(await debit());
    await expectWallet(35,5);
    for (const value of [39,41,41.5,60,80,81]) assert.ok((await set(value)).status >= 400);
    assert.equal((await set(40)).status,200);
    assert.equal((await set(40)).status,409);
    await close(await debit()); // Already low, no crossing.
    await expectWallet(25,5);
    // Existing opt-ins cannot use a stale custom threshold.
    await collections.atomicUsers(db).updateOne({_id:a.id},{$set:{energy:60,autoConvertThreshold:60}});
    assert.equal((await state()).auto_convert.threshold,40);
    await close(await debit());
    await expectWallet(50,5);
    await close(await debit());
    await expectWallet(40,5); // Exactly equal is not below.
    await close(await debit(),false);
    await expectWallet(40,5); // Full refund.
    await close(await debit());
    await expectWallet(70,4);
    await close(await debit());
    await expectWallet(60,4);
    await setBalance(45);
    await close(await debit());
    await expectWallet(75,3);
    await setBalance(40);
    const pending = await debit();
    const rev = (await state()).auto_convert.revision;
    assert.equal((await set(null,rev)).status,200);
    await close(pending);
    await expectWallet(30,3);
    assert.equal((await state()).auto_convert.threshold,null);
    assert.equal((await set(40, (await state()).auto_convert.revision)).status,200);
    await collections.atomicUsers(db).updateOne({_id:a.id},{$set:{energy:41,coins:0}});
    await close(await debit());
    await expectWallet(31,0);
    assert.equal(await collections.energyLedger(db).countDocuments({userId:a.id,kind:'convert'}),2);
  });

  await t.test('direct prices, single charge, existing quotas and uniform 25-note expiry', async () => {
    const wallets = collections.atomicUsers(db);
    const existing = await user(), oldA = await user(), oldM = await user();
    const expiry = new Date(Date.now() + 86400000);
    for (const [account, limit] of [[oldA,40],[oldM,50]] as const) {
      await wallets.updateOne({ _id: account.id }, { $set: { noteLimit:limit, noteLimitExpiresAt:expiry } });
    }
    await refill(existing.id);
    const notes = Array.from({length:30}, () => row());
    assert.equal((await push(notes, existing.token)).status,200);
    const prior = process.env.ATOMIC_CAPACITY_V2_AT;
    process.env.ATOMIC_CAPACITY_V2_AT = new Date().toISOString();
    try {
      const state = async (token: string) => json(await request('/energy', 'GET', undefined, token));
      for (const [account, expected] of [[oldA,50],[oldM,75]] as const) {
        const read = await state(account.token);
        assert.deepEqual([read.wallet.note_limit, read.note_limit_expires_at], [expected,expiry.toISOString()]);
      }
      assert.equal((await state(existing.token)).wallet.note_limit,25);
      await refill(existing.id);
      assert.equal((await push([row()],existing.token)).status,409);
      assert.equal((await push([{...notes[0],base_version:1,body:'still editable'}],existing.token)).status,200);
      assert.equal(await collections.notes(db).countDocuments({userId:existing.id,deleted:false}),30);
      const paid = [[50,10],[75,20],[100,30],[200,50]] as const;
      for (const from of [25,50,75,100]) {
        for (const [target,price] of paid) {
          if (target <= from) continue;
          const a = await user();
          assert.equal((await state(a.token)).wallet.note_limit,25);
          await wallets.updateOne({ _id:a.id }, { $set:{coins:60,noteLimit:from,capacityVersion:2} });
          const { limits } = await state(a.token);
          assert.equal(limits.note_limit_free,25);
          assert.deepEqual(limits.note_limit_tiers.map((t: any)=>[t.limit,t.cost_coins]), [[25,0], ...paid]);
          assert.deepEqual(limits.note_limit_direct_targets, [50,75,100,200]);
          const buy = (body: object) => request('/energy/note-limit', 'POST',body,a.token);
          const quote = { from_limit:from, target_limit:target, request_id:randomUUID(), policy_version:limits.policy_version };
          for (const bad of [{target_limit:from},{target_limit:76},{policy_version:'ffffffffffffffff'},{request_id:undefined}]) {
            assert.ok((await buy({...quote,...bad})).status >= 400);
          }
          const before = Date.now();
          assert.equal((await buy(quote)).status,200);
          const first = await state(a.token);
          const ends = Date.parse(first.note_limit_expires_at);
          assert.ok(ends >= before+180*86400000 && ends <= Date.now()+180*86400000);
          assert.equal((await buy(quote)).status,200);
          const again = await state(a.token);
          assert.deepEqual([again.wallet.note_limit,again.wallet.coins,again.note_limit_expires_at],
            [target,60-price,first.note_limit_expires_at]);
          await wallets.updateOne({ _id:a.id },{ $set:{ noteLimitExpiresAt:new Date(0) } });
          assert.equal((await state(a.token)).wallet.note_limit,25);
        }
      }
    } finally {
      if (prior === undefined) delete process.env.ATOMIC_CAPACITY_V2_AT;
      else process.env.ATOMIC_CAPACITY_V2_AT = prior;
    }
  });

  await t.test('direct God costs 50 once from every lower tier and expiry preserves over-limit edits', async () => {
    for (const from of [30, 40, 50, 100]) {
      const account = await user();
      const wallets = collections.atomicUsers(db);
      await wallets.updateOne({ _id: account.id }, { $set: {
        coins: 60, noteLimit: from, noteLimitExpiresAt: new Date(Date.now() + 60_000),
      } });
      const state = async () => json(await request('/energy', 'GET', undefined, account.token));
      const { limits } = await state();
      assert.deepEqual(limits.note_limit_direct_targets, [40, 50, 100, 200]);
      assert.equal(limits.note_limit_duration_days, 180);
      const buy = (body: object) => request('/energy/note-limit', 'POST', body, account.token);
      const order = { from_limit: from, target_limit: 200, request_id: randomUUID(), policy_version: limits.policy_version };
      const before = Date.now();
      assert.equal((await buy(order)).status, 200);
      const result = await state();
      const expiry = Date.parse(result.note_limit_expires_at);
      assert.ok(expiry >= before + 180 * 86400000 && expiry <= Date.now() + 180 * 86400000);
      assert.deepEqual([result.wallet.note_limit, result.wallet.coins], [200, 10]);
      assert.equal((await buy(order)).status, 200);
      assert.equal((await buy({ from_limit: from, request_id: order.request_id })).status, 409);
      assert.equal((await state()).note_limit_expires_at, result.note_limit_expires_at);
      if (from !== 30) continue;
      await refill(account.id);
      const notes = Array.from({ length: 31 }, () => row());
      assert.equal((await push(notes, account.token)).status, 200);
      await wallets.updateOne({ _id: account.id }, { $set: { noteLimitExpiresAt: new Date(0) } });
      const expired = await state();
      assert.deepEqual([expired.wallet.note_limit, expired.note_limit_expires_at], [30, null]);
      await buy(order);
      assert.equal((await buy({ from_limit: 30 })).status, 409);
      assert.equal((await state()).wallet.coins, 10);
      await refill(account.id);
      assert.equal((await push([row()], account.token)).status, 409);
      const edit = { ...notes[0], base_version: 1, body: 'retained after expiry' };
      assert.equal((await push([edit], account.token)).status, 200);
      assert.equal(await collections.notes(db).countDocuments({ userId: account.id, deleted: false }), 31);
      const renewed = await json(await buy({ from_limit: 30, request_id: randomUUID(), policy_version: limits.policy_version }));
      assert.deepEqual([renewed.wallet.note_limit, renewed.wallet.coins], [40, 0]);
      assert.ok(Math.abs(Date.parse(renewed.note_limit_expires_at) - Date.now() - 180 * 86400000) < 60000);
    }
  });

  await t.test('a client can neither spend nor refund energy itself', async () => {
    const account = await user();
    for (const path of ['/energy/spend', '/energy/spend-standard', '/energy/refund']) {
      const response = await request(path, 'POST', { amount: 1, reason: 'x' }, account.token);
      assert.equal(response.status, 410, path);
    }
  });

  await t.test('disposable ordering index bounds cleanup selection for a 10000-row history', async () => {
    const { archiveLedgerBatch } = await import('../src/lib/ledgerRetention');
    const account = await user(), at = new Date(), col = collections.energyLedger(db);
    await col.deleteMany({ userId: account.id });
    const fixtures = Array.from({ length: 10000 }, () => ({ _id: randomUUID(), userId: account.id,
      kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0, resultingCoins: 5, resultingEnergy: 0,
      note: 'Synthetic index fixture', createdAt: at }));
    await col.insertMany(fixtures);
    const selection = () => col.find({ userId: account.id }).sort({ createdAt: -1, _id: -1 }).skip(50).limit(100);
    const before = await selection().explain('executionStats');
    assert.ok(before.executionStats.totalDocsExamined >= 10000, 'timestamp ties require scanning the old owner/time index');
    assert.ok(JSON.stringify(before.queryPlanner.winningPlan).includes('"stage":"SORT"'));
    const indexName = 'fixture_ledger_history_order';
    // Only this suite's uniquely named disposable DB. General production index setup stays unchanged.
    await col.createIndex({ userId: 1, createdAt: -1, _id: -1 }, { name: indexName });
    try {
      const after = await selection().explain('executionStats');
      assert.equal(after.executionStats.nReturned, 100);
      assert.ok(after.executionStats.totalKeysExamined <= 155);
      assert.ok(after.executionStats.totalDocsExamined <= 150);
      assert.equal(JSON.stringify(after.queryPlanner.winningPlan).includes('"stage":"SORT"'), false);
      const expected = fixtures.map(row => row._id).sort().reverse();
      const selected = await selection().toArray();
      assert.deepEqual(selected.map(row => row._id), expected.slice(50, 150));
      assert.equal(await withTransaction(session => archiveLedgerBatch(db, account.id, session, at.getTime())), 100);
      assert.deepEqual((await col.find({ userId: account.id }).sort({ createdAt: -1, _id: -1 }).limit(50).toArray()).map(row => row._id), expected.slice(0, 50));
      assert.equal(await col.countDocuments({ userId: account.id }), 9900);
    } finally {
      await col.dropIndex(indexName);
    }
  });

  await t.test('R10 deleted-note history has no automatic expiry, and only the newest 5 sessions stay valid', async () => {
    const ttl = (await collections.notes(db).indexes()).filter((index) => index.expireAfterSeconds !== undefined);
    assert.deepEqual(ttl, [], 'deletion history must remain available to long-offline clients');

    const account = await user(), tokens = [account.token];
    for (let i = 0; i < 7; i++) { await delay(3); tokens.push(await createSession(db, account.id)); }
    assert.equal(await collections.sessions(db).countDocuments({ userId: account.id, revoked: false }), 5);
    assert.ok(await verifySession(db, tokens[tokens.length - 1]));
    assert.equal(await verifySession(db, tokens[0]), null);
  });

  await t.test('Google login falls back to the profile endpoint when the token response has no ID token', async () => {
    const verifier = { async verifyIdToken() { throw new Error('must not be called without an ID token'); } } as any;
    const sub = randomUUID(), setup = async () => ({ notesId: 'folder-p' });
    const tokens = { access_token: 'access', refresh_token: 'refresh', expiry_date: Date.now() + 3600000 };
    const viaProfile = await completeGoogleLogin(db, verifier, tokens, 'agent', setup as any,
      async () => ({ sub, email: 'Profile@Example.com', email_verified: true, name: 'P' })) as { user: { id: string; email: string } };
    assert.equal(viaProfile.user.email, 'profile@example.com');
    assert.equal((await collections.googleAccounts(db).findOne({ googleAccountId: sub }))!.userId, viaProfile.user.id);
    assert.deepEqual(await completeGoogleLogin(db, verifier, tokens, 'agent', setup as any, async () => null), { error: 'incomplete_token_response' });
    assert.deepEqual(await completeGoogleLogin(db, verifier, { ...tokens, access_token: undefined }, 'agent', setup as any, async () => ({})), { error: 'incomplete_token_response' });
    assert.deepEqual(await completeGoogleLogin(db, verifier, tokens, 'agent', setup as any,
      async () => ({ sub: randomUUID(), email: 'unverified@example.com', email_verified: false })), { error: 'invalid_id_token' });
  });

  await t.test('R10 sync operation receipts have no automatic expiry', async () => {
    const indexes = await db.collection('sync_operations').indexes();
    assert.deepEqual(indexes.filter((index) => index.expireAfterSeconds !== undefined), [],
      'pending charges and completed replay outcomes must not expire');
  });

  // R10 characterization, not desired guarantees. Remove only an expired fixture row
  // to model TTL cleanup deterministically, without waiting for Mongo's TTL monitor.
  // The suite's existing index tests verify the configured 30-day TTL separately.
  const expiredAt = () => new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  const expireFixtureOperation = async (userId: string, requestId: string) => {
    const _id = `${userId}:${requestId}`;
    assert.ok(await syncOperations(db).findOne({ _id, userId }));
    const createdAt = expiredAt();
    await syncOperations(db).updateOne({ _id, userId }, { $set: { createdAt } });
    // The real TTL monitor may also remove it between these two statements.
    await syncOperations(db).deleteOne({ _id, userId, createdAt });
    assert.equal(await syncOperations(db).findOne({ _id, userId }), null);
  };

  await t.test('R10 expired tombstone hides deletion from an old cursor and permits a stale edit to recreate it', async () => {
    const account = await openedUser(), note = row();
    const created = await json(await push([note], account.token));
    const oldVersion = created.results[0].version, oldCursor = created.results[0].seq;
    await refill(account.id);
    const deletedResponse = await push([{ ...note, deleted: true, base_version: oldVersion }], account.token);
    assert.equal(deletedResponse.status, 200);
    const deleted = await json(deletedResponse);
    const beforeExpiry = await json(await request(`/notes/pull?after=${oldCursor}`, 'GET', undefined, account.token));
    assert.equal(beforeExpiry.rows.length, 1);
    assert.equal(beforeExpiry.rows[0].id, note.id);
    assert.equal(beforeExpiry.rows[0].deleted, true, 'retained tombstone delivers the deletion');

    const staleEdit = { ...note, title: 'Offline edit from before deletion', base_version: oldVersion };
    await refill(account.id);
    const beforeWrites = writes;
    const rejected = await push([staleEdit], account.token);
    assert.equal(rejected.status, 502);
    assert.equal((await json(rejected)).results[0].error, 'note_conflict');
    assert.equal(writes, beforeWrites, 'retained tombstone prevents stale Drive writes');

    const updatedAt = expiredAt();
    await collections.notes(db).updateOne({ _id: note.id, userId: account.id, deleted: true }, { $set: { updatedAt } });
    await collections.notes(db).deleteOne({ _id: note.id, userId: account.id, deleted: true, updatedAt });
    assert.equal(await collections.notes(db).findOne({ _id: note.id }), null);
    const afterExpiry = await json(await request(`/notes/pull?after=${oldCursor}`, 'GET', undefined, account.token));
    assert.deepEqual(afterExpiry.rows, [], 'absence does not carry a deletion instruction');
    assert.equal(afterExpiry.nextCursor, deleted.results[0].seq, 'cursor advances past the missing tombstone');
    assert.equal(afterExpiry.hasMore, false);

    await refill(account.id);
    const restoredResponse = await push([staleEdit], account.token);
    assert.equal(restoredResponse.status, 200, 'current behavior accepts a stale base when metadata is absent');
    const restored = await json(restoredResponse);
    const metadata = (await collections.notes(db).findOne({ _id: note.id, userId: account.id }))!;
    assert.equal(metadata.deleted, false);
    assert.ok(restored.results[0].version > deleted.results[0].version, 'R5 monotonic versions do not prevent resurrection');
    assert.equal(files.get(metadata.driveFileId).title, staleEdit.title);
    assert.equal(writes, beforeWrites + 1);
  });

  await t.test('R10 pending request expiry loses its prepaid charge while a retained pending request resumes once', async () => {
    for (const expired of [false, true]) {
      const account = await user(), requestId = randomUUID(), rows = [row()];
      await energyGrantDaily(db, account.id); // Isolate receipt charges from the account's first daily grant.
      await refill(account.id);
      // Fixture represents a crash after beginSync committed its charge, before any Drive write.
      // Normalize rows exactly as the route does before fingerprinting them.
      await beginSync(db, account.id, requestId, rows.map((r) => remoteNoteRowSchema.parse(r)), 'instant');
      assert.equal((await wallet(account.id)).energy, 90);
      if (expired) await expireFixtureOperation(account.id, requestId);
      const beforeWrites = writes;
      const resumed = await push(rows, account.token, requestId, 'instant');
      assert.equal(resumed.status, 200);
      assert.equal(writes, beforeWrites + 1);
      assert.equal((await wallet(account.id)).energy, expired ? 80 : 90);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'spend' }), expired ? 2 : 1);
      assert.equal(await refundCount(account.id), 0, 'deleted pending operation is unavailable for abandoned-operation refund');
    }
  });

  await t.test('R10 expired completed unchanged request can charge again without another Drive write', async () => {
    const account = await openedUser(), note = row();
    const created = await json(await push([note], account.token));
    await refill(account.id);
    const rows = [{ ...note, base_version: created.results[0].version }], requestId = randomUUID();
    const beforeWrites = writes;
    const first = await push(rows, account.token, requestId, 'instant');
    assert.equal(first.status, 200);
    const result = await json(first);
    assert.equal(result.results[0].unchanged, true);
    assert.equal(result.charged, 10);
    assert.equal((await wallet(account.id)).energy, 90);
    assert.deepEqual(await json(await push(rows, account.token, requestId, 'instant')), result);
    assert.equal((await wallet(account.id)).energy, 90, 'retained record replays without charging');
    const spends = await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'spend' });

    await expireFixtureOperation(account.id, requestId);
    const repeated = await push(rows, account.token, requestId, 'instant');
    assert.equal(repeated.status, 200);
    assert.deepEqual(await json(repeated), result, 'identical response does not prove no second charge');
    assert.equal(writes, beforeWrites);
    assert.equal((await wallet(account.id)).energy, 80);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'spend' }), spends + 1);
  });

  await t.test('R10 expired completed changed request conflicts and refunds instead of replaying its success', async () => {
    const account = await user(), requestId = randomUUID(), rows = [row()];
    await energyGrantDaily(db, account.id); // Isolate receipt charges from the account's first daily grant.
    await refill(account.id);
    const first = await push(rows, account.token, requestId, 'instant');
    assert.equal(first.status, 200);
    const firstBody = await json(first), beforeWrites = writes;
    assert.deepEqual(await json(await push(rows, account.token, requestId, 'instant')), firstBody);
    assert.equal((await wallet(account.id)).energy, 90);

    await expireFixtureOperation(account.id, requestId);
    const repeated = await push(rows, account.token, requestId, 'instant');
    assert.equal(repeated.status, 502);
    const result = await json(repeated);
    assert.equal(result.results[0].error, 'note_conflict');
    assert.deepEqual([result.charged, result.refunded], [10, 10]);
    assert.equal(writes, beforeWrites);
    assert.equal((await wallet(account.id)).energy, 90, 'not every expired replay causes a net second charge');
    assert.equal(await refundCount(account.id), 1);
    assert.deepEqual(await json(await push(rows, account.token, requestId, 'instant')), result);
    assert.equal(await refundCount(account.id), 1, 'newly recorded failure is itself replay-safe');
  });

  await t.test('log rows expire after 30 days and the energy ledger is kept', async () => {
    const logTtl = (await collections.logs(db).indexes()).find((index) => index.name === 'logs_ttl');
    assert.deepEqual(logTtl?.key, { createdAt: 1 });
    assert.equal(logTtl?.expireAfterSeconds, 30 * 24 * 60 * 60);
    const ledger = await collections.energyLedger(db).indexes();
    assert.equal(ledger.some((index) => index.expireAfterSeconds !== undefined), false);
  });

  await t.test('R10 year-old tombstone still delivers deletion and rejects stale edits, while explicit wipe preserves receipts', async () => {
    const account = await openedUser(), note = row();
    const created = await json(await push([note], account.token));
    await refill(account.id);
    const requestId = randomUUID();
    const removed = await push([{ ...note, deleted: true, base_version: created.results[0].version }], account.token, requestId);
    assert.equal(removed.status, 200);
    const old = new Date(Date.now() - 366 * 24 * 60 * 60 * 1000);
    await collections.notes(db).updateOne({ _id: note.id }, { $set: { updatedAt: old } });
    const pulled = await json(await request(`/notes/pull?after=${created.results[0].seq}`, 'GET', undefined, account.token));
    assert.equal(pulled.rows[0].id, note.id);
    assert.equal(pulled.rows[0].deleted, true);
    await refill(account.id);
    const beforeWrites = writes;
    const rejected = await push([{ ...note, title: 'Old offline edit', base_version: created.results[0].version }], account.token);
    assert.equal(rejected.status, 502);
    assert.equal((await json(rejected)).results[0].error, 'note_conflict');
    assert.equal(writes, beforeWrites);
    const receipt = await syncOperations(db).findOne({ _id: `${account.id}:${requestId}` });
    assert.equal((await request('/notes', 'DELETE', undefined, account.token)).status, 200);
    assert.equal(await collections.notes(db).countDocuments({ userId: account.id }), 0);
    assert.deepEqual(await syncOperations(db).findOne({ _id: `${account.id}:${requestId}` }), receipt);
    assert.deepEqual((await json(await request('/notes/pull?after=0', 'GET', undefined, account.token))).rows, [],
      'explicit cloud wipe still does not instruct clients to delete local notes');
  });

  for (const mode of ['standard', 'instant'] as const) {
    await t.test(`R10 year-old ${mode} receipts preserve pending charges, completed replay and abandoned refunds`, async () => {
      const account = await user(), requestId = randomUUID(), rows = [row()];
      await energyGrantDaily(db, account.id);
      await refill(account.id);
      const pending = await beginSync(db, account.id, requestId, rows.map((r) => remoteNoteRowSchema.parse(r)), mode);
      const old = new Date(Date.now() - 366 * 24 * 60 * 60 * 1000);
      await syncOperations(db).updateOne({ _id: pending._id }, { $set: { createdAt: old } });
      if (mode === 'standard') await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { lastStandardSyncAt: old } });
      const beforeEnergy = (await wallet(account.id)).energy, beforeWrites = writes;
      const resumed = await push(rows, account.token, requestId, mode);
      assert.equal(resumed.status, 200);
      const completed = await json(resumed);
      assert.equal((await wallet(account.id)).energy, beforeEnergy);
      assert.equal(writes, beforeWrites + 1);
      assert.deepEqual(await json(await push(rows, account.token, requestId, mode)), completed);
      assert.equal((await wallet(account.id)).energy, beforeEnergy);
      assert.equal(writes, beforeWrites + 1);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: 'spend' }), 1);

      await refill(account.id);
      const abandoned = await beginSync(db, account.id, randomUUID(), [row()], mode);
      await syncOperations(db).updateOne({ _id: abandoned._id }, { $set: { createdAt: old } });
      if (mode === 'standard') await collections.atomicUsers(db).updateOne({ _id: account.id }, { $set: { lastStandardSyncAt: old } });
      const later = await push([row()], account.token, randomUUID(), mode);
      assert.equal(later.status, 200);
      assert.equal((await syncOperations(db).findOne({ _id: abandoned._id }))!.refunded, pending.charged);
      assert.equal(await refundCount(account.id), 1);
      assert.equal((await wallet(account.id)).energy, 100 - pending.charged);
    });
  }

  await t.test('R10 reports raw BSON receipt size at fixed fixture batch sizes without storing note text', async () => {
    const account = await openedUser(), note = row();
    await push([note], account.token);
    const receipt = (await syncOperations(db).findOne({ userId: account.id }))!;
    const tombstoneShape = { ...(await collections.notes(db).findOne({ _id: note.id }))!, deleted: true };
    for (const count of [1, 50, 100]) {
      const results = Array.from({ length: count }, () => ({ ...receipt.results[0], id: randomUUID() }));
      const sample = { ...receipt, rowIds: results.map((r) => r.id), results };
      assert.equal(JSON.stringify(sample).includes(note.body), false);
      console.log(`RETENTION_BSON rows=${count} receiptBytes=${BSON.calculateObjectSize(sample)} tombstoneBytes=${BSON.calculateObjectSize(tombstoneShape)}`);
    }
  });

  await t.test('returning Google login links by subject, reuses the refresh token and repairs missing Drive setup', async () => {
    const sub = randomUUID();
    const verifier = { async verifyIdToken({ idToken }: { idToken: string }) { return { getPayload: () => JSON.parse(idToken) }; } } as any;
    const login = (claims: object, tokens: object = {}, setup: any = async () => ({ notesId: 'folder-1' })) => completeGoogleLogin(db, verifier, {
      access_token: 'access', refresh_token: 'refresh-1', expiry_date: Date.now() + 3600000,
      id_token: JSON.stringify({ sub, email: 'Person@Example.com', email_verified: true, name: 'Person', ...claims }), ...tokens }, 'test-agent', setup);

    await assert.rejects(login({}, {}, async () => { throw new Error('drive_setup_failed'); }), /drive_setup_failed/);
    let account = (await collections.googleAccounts(db).findOne({ googleAccountId: sub }))!;
    assert.equal(account.driveRootFolderId, null);

    const returning = await login({ email: 'Moved@Example.com' }, { refresh_token: undefined, access_token: 'access-2' }, async () => ({ notesId: 'folder-2' })) as { user: { id: string; email: string } };
    assert.equal(returning.user.id, account.userId);
    assert.equal(returning.user.email, 'moved@example.com');
    account = (await collections.googleAccounts(db).findOne({ googleAccountId: sub }))!;
    assert.equal(account.driveRootFolderId, 'folder-2');
    assert.equal(decryptToken(account.encryptedRefreshToken), 'refresh-1');
    assert.equal(decryptToken(account.encryptedAccessToken), 'access-2');
    assert.equal(await collections.users(db).countDocuments({ _id: account.userId }), 1);

    assert.deepEqual(await login({ sub: randomUUID(), email: 'unverified@example.com', email_verified: false }), { error: 'invalid_id_token' });
    const noRefresh = await login({ sub: randomUUID(), email: 'norefresh@example.com' }, { refresh_token: undefined });
    assert.equal((noRefresh as { error: string }).error, 'refresh_token_required');
    assert.equal(await collections.users(db).findOne({ email: 'norefresh@example.com' }), null);
  });

  await t.test('a verified email still held by another account is a bounded refusal that links, changes and logs nothing', async () => {
    // users.email is unique; accounts link by Google subject only. A different subject can present an
    // address another account still holds (a reassigned Workspace address, a recreated Google account),
    // and a returning subject's Google email can move onto one. Neither may merge accounts or answer 500.
    const verifier = { async verifyIdToken({ idToken }: { idToken: string }) { return { getPayload: () => JSON.parse(idToken) }; } } as any;
    const login = (sub: string, email: string, tokens: object = {}) => completeGoogleLogin(db, verifier, {
      access_token: 'access-1', refresh_token: 'refresh-1', expiry_date: Date.now() + 3600000,
      id_token: JSON.stringify({ sub, email, email_verified: true, name: 'Conflict Person' }), ...tokens },
    'test-agent', async () => ({ notesId: 'folder-conflict' }));
    const conflict = { error: 'account_email_conflict',
      hint: 'This Google account\'s email address is already used by another Atomic Notes account.' };
    const heldEmail = `held-${randomUUID()}@example.com`;
    const holder = await user(heldEmail);
    const holderUser = await collections.users(db).findOne({ _id: holder.id });
    const holderAccount = await collections.googleAccounts(db).findOne({ userId: holder.id });
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      const newcomer = randomUUID(), sessionsBefore = await collections.sessions(db).countDocuments({});
      assert.deepEqual(await login(newcomer, heldEmail.toUpperCase()), conflict);
      assert.equal(await collections.googleAccounts(db).findOne({ googleAccountId: newcomer }), null);
      assert.equal(await collections.users(db).countDocuments({ email: heldEmail }), 1);
      assert.deepEqual(await collections.users(db).findOne({ _id: holder.id }), holderUser);
      assert.deepEqual(await collections.googleAccounts(db).findOne({ userId: holder.id }), holderAccount);
      assert.equal(await collections.sessions(db).countDocuments({}), sessionsBefore);
      assert.equal(await db.collection<{ _id: string }>('operation_locks').findOne({ _id: `google:${newcomer}` }), null);
      assert.equal((await request('/notes/count', 'GET', undefined, holder.token)).status, 200);

      const returning = randomUUID(), ownEmail = `own-${randomUUID()}@example.com`;
      const first = await login(returning, ownEmail) as { token: string; user: { id: string; email: string } };
      assert.equal(first.user.email, ownEmail);
      const accountBefore = await collections.googleAccounts(db).findOne({ googleAccountId: returning });
      const userBefore = await collections.users(db).findOne({ _id: first.user.id });
      const sessionsMid = await collections.sessions(db).countDocuments({});
      assert.deepEqual(await login(returning, heldEmail, { access_token: 'access-2', refresh_token: 'refresh-2' }), conflict);
      assert.deepEqual(await collections.googleAccounts(db).findOne({ googleAccountId: returning }), accountBefore);
      assert.deepEqual(await collections.users(db).findOne({ _id: first.user.id }), userBefore);
      assert.deepEqual(await collections.users(db).findOne({ _id: holder.id }), holderUser);
      assert.equal(await collections.sessions(db).countDocuments({}), sessionsMid);
      assert.equal((await request('/notes/count', 'GET', undefined, first.token)).status, 200);
      // The refusal released the subject lock: the same subject signs in again under its own address.
      const again = await login(returning, ownEmail) as { user: { id: string } };
      assert.equal(again.user.id, first.user.id);
    } finally { console.error = original; }
    assert.equal(logged.some((line) => line.includes(heldEmail)), false);
  });

  await t.test('OAuth state is stored hashed, bound to a cookie, and rejected when the binding or lifetime is wrong', async () => {
    const start = await app.request('/api/auth/google');
    assert.equal(start.headers.get('cache-control'), 'no-store');
    assert.equal(start.status, 302);
    const cookie = start.headers.get('set-cookie')!;
    assert.match(cookie, /atomic_oauth_state=/); assert.match(cookie, /HttpOnly/i); assert.match(cookie, /SameSite=Lax/i);
    const binding = /atomic_oauth_state=([^;]+)/.exec(cookie)![1];
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const states = db.collection<{ _id: string; binding: string; expiresAt: Date }>('oauth_states');
    const stored = (await states.findOne({ _id: hash(state) }))!;
    assert.equal(stored.binding, hash(binding));
    assert.equal(await states.findOne({ _id: state }), null);

    const callback = (query: string, cookieHeader?: string) => app.request(`/api/auth/callback?${query}`, { headers: cookieHeader ? { cookie: cookieHeader } : {} });
    assert.equal((await callback(`code=x&state=${state}`)).status, 400);
    assert.equal((await callback(`code=x&state=${state}`, 'atomic_oauth_state=wrong')).status, 400);
    assert.equal((await callback('code=x&state=unknown', `atomic_oauth_state=${binding}`)).status, 400);
    assert.ok(await states.findOne({ _id: hash(state) }), 'a rejected callback must not consume the state');
    await states.updateOne({ _id: hash(state) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await callback(`code=x&state=${state}`, `atomic_oauth_state=${binding}`)).status, 400);
  });

  await t.test('the App feed delivers what the Controller published, with per-user read and dismiss state', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const publish = async (fields: object) => {
      const response = await request('/admin/notifications', 'POST', { type: 'general', subject: 'feed test', description: 'hello', target_audience: 'all', ...fields }, undefined, 'test-admin-key');
      assert.equal(response.status, 200, JSON.stringify(fields));
      const body = await json(response);
      return { id: body.row.id as string, size: body.audience_size as number };
    };
    const reader = await user(), bystander = await user(), dormant = await user();
    await collections.atomicUsers(db).updateOne({ _id: reader.id }, { $set: { lastDailyGrantAt: new Date() } });
    await collections.atomicUsers(db).updateOne({ _id: dormant.id }, { $set: { lastDailyGrantAt: new Date(Date.now() - 10 * DAY) } });
    await collections.sessions(db).updateMany({ userId: dormant.id }, { $set: { createdAt: new Date(Date.now() - 10 * DAY) } });

    const everyone = await publish({});
    const toReader = await publish({ target_user_id: reader.id });
    const toBystander = await publish({ target_user_id: bystander.id });
    const active = await publish({ target_audience: 'active' });
    const inactive = await publish({ target_audience: 'inactive' });
    const welcome = await publish({ target_audience: 'new' });
    assert.equal(welcome.size, 0, 'nobody yet: it reaches accounts created from now on');
    const pinned = await publish({ priority: 'critical', dismissible: false });
    const expired = await publish({ expires_at: new Date(Date.now() - 1000).toISOString() });
    const resolved = await publish({ status: 'resolved' });
    const newAppsOnly = await publish({ min_app_version: '2.0.0' });
    const oldAppsOnly = await publish({ max_app_version: '1.9.9' });
    assert.equal(toReader.size, 1);
    assert.ok(everyone.size >= 3);
    assert.equal((await request('/admin/notifications', 'POST', { type: 'general', subject: 's', description: 'd', target_audience: 'user' }, undefined, 'test-admin-key')).status, 400);

    const feed = async (account: { token: string }, version?: string) => {
      const response = await request(`/notifications${version ? `?app_version=${version}` : ''}`, 'GET', undefined, account.token);
      assert.equal(response.status, 200);
      return (await json(response)).rows as { id: string; is_read: boolean; dismissible: boolean; created_at: string }[];
    };
    const ids = async (account: { token: string }, version?: string) => new Set((await feed(account, version)).map((n) => n.id));
    const readerSees = await ids(reader, '1.18.2');
    for (const n of [everyone, toReader, active, pinned]) assert.ok(readerSees.has(n.id));
    for (const n of [toBystander, inactive, expired, resolved, newAppsOnly, oldAppsOnly]) assert.ok(!readerSees.has(n.id));
    const dormantSees = await ids(dormant, '1.18.2');
    for (const n of [everyone, inactive, pinned]) assert.ok(dormantSees.has(n.id));
    for (const n of [active, toReader]) assert.ok(!dormantSees.has(n.id));
    // A welcome for new accounts: not for accounts made before it, yes for one made after.
    assert.ok(!readerSees.has(welcome.id) && !dormantSees.has(welcome.id));
    const newcomer = await user();
    const newcomerSees = await ids(newcomer, '1.18.2');
    for (const n of [welcome, everyone, pinned]) assert.ok(newcomerSees.has(n.id));
    assert.ok(!newcomerSees.has(active.id), 'active was decided before the account existed');
    assert.equal(((await json(await request('/public/notifications/active'))).rows as { id: string }[]).some((n) => n.id === welcome.id), false,
      'welcome messages stay off the public website');
    // An App that does not send its version sees every range.
    const anyVersion = await ids(reader);
    assert.ok(anyVersion.has(newAppsOnly.id) && anyVersion.has(oldAppsOnly.id));
    const ordered = (await feed(reader)).map((n) => n.created_at);
    assert.deepEqual(ordered, [...ordered].sort().reverse(), 'newest first');

    const post = (path: string, account = reader) => request(`/notifications${path}`, 'POST', undefined, account.token);
    assert.equal((await feed(reader)).find((n) => n.id === everyone.id)!.is_read, false);
    assert.equal((await post(`/${everyone.id}/read`)).status, 200);
    assert.equal((await post(`/${everyone.id}/read`)).status, 200, 'repeatable');
    assert.equal((await feed(reader)).find((n) => n.id === everyone.id)!.is_read, true);
    assert.equal((await feed(bystander)).find((n) => n.id === everyone.id)!.is_read, false, 'read state is per user');
    assert.equal((await post(`/${toBystander.id}/read`)).status, 404, "another user's message");
    assert.equal((await post('/not-a-uuid/read')).status, 400);
    assert.equal((await post(`/${pinned.id}/dismiss`)).status, 409);
    assert.equal((await post(`/${toReader.id}/dismiss`)).status, 200);
    assert.ok(!(await ids(reader)).has(toReader.id), 'dismissed');
    // Reading all in this App version must not pre-read an excluded-version
    // announcement. The no-version request remains compatible with old Apps.
    assert.equal((await post('/read-all?app_version=2.03.5')).status, 200);
    assert.ok((await feed(reader, '2.03.5')).every((n) => n.is_read));
    assert.equal((await feed(reader)).find((n) => n.id === oldAppsOnly.id)!.is_read, false);
    assert.equal((await post('/read-all?app_version=bad')).status, 400);
    const all = await json(await post('/read-all'));
    assert.ok(all.marked >= 1);
    assert.ok((await feed(reader)).every((n) => n.is_read));
    assert.equal((await request('/notifications')).status, 401);

    const listed = (await json(await request('/admin/notifications', 'GET', undefined, undefined, 'test-admin-key'))).rows as { id: string; reads: number; recipients: number | null }[];
    assert.ok(listed.find((n) => n.id === everyone.id)!.reads >= 1);
    assert.equal(listed.find((n) => n.id === active.id)!.recipients, active.size);
    assert.equal(listed.find((n) => n.id === everyone.id)!.recipients, null);
    assert.equal((await request(`/admin/notifications?id=${active.id}`, 'DELETE', undefined, undefined, 'test-admin-key')).status, 200);
    assert.equal(await collections.notificationRecipients(db).countDocuments({ notificationId: active.id }), 0);
    assert.equal(await collections.notificationStates(db).countDocuments({ notificationId: active.id }), 0);
  });

  for (const traffic of [60, 120]) {
    await t.test(`R15 pinned notices survive ${traffic} newer ordinary notices`, async () => {
      const reader = await user();
      const { notificationSchema } = await import('../src/db/collections');
      const now = Date.now();
      const pinned = notificationSchema.parse({
        _id: randomUUID(), type: 'general', subject: 'Required update', description: 'fixture',
        targetUserId: reader.id, dismissible: false, createdAt: new Date(now - 86400000),
      });
      const ordinary = Array.from({ length: traffic }, (_, index) => notificationSchema.parse({
        _id: randomUUID(), type: 'general', subject: `ordinary ${index}`, description: 'fixture',
        targetUserId: reader.id, createdAt: new Date(now + 60000 + index),
      }));
      const fixtures = [pinned, ...ordinary];
      await collections.notifications(db).insertMany(fixtures);
      try {
        const start = mongoCommands.started;
        const response = await request('/notifications?app_version=2.03.9', 'GET', undefined, reader.token);
        const commands = mongoCommands.started - start;
        assert.equal(response.status, 200);
        const rows = (await json(response)).rows as { id: string; is_read: boolean; created_at: string }[];
        console.log('NOTIFICATION_BUDGET', JSON.stringify({ traffic, commands, rows: rows.length }));
        assert.equal(rows.length, 50, 'response stays bounded');
        assert.ok(rows.some((n) => n.id === pinned._id), 'new ordinary traffic cannot evict an active pin');
        assert.ok(rows.some((n) => n.id === ordinary.at(-1)!._id), 'newest ordinary notice remains visible');
        assert.deepEqual(rows.map((n) => n.created_at), rows.map((n) => n.created_at).sort().reverse());
        assert.ok(commands <= 6, `notification feed command budget: ${commands}`);
        const readAll = await request('/notifications/read-all?app_version=2.03.9', 'POST', undefined, reader.token);
        assert.equal(readAll.status, 200);
        assert.ok((await collections.notificationStates(db).findOne({ userId: reader.id, notificationId: pinned._id }))?.readAt);
        assert.equal((await request(`/notifications/${pinned._id}/dismiss`, 'POST', undefined, reader.token)).status, 409);
        await collections.notifications(db).updateOne({ _id: pinned._id }, { $set: { status: 'resolved' } });
        const resolvedFeed = (await json(await request('/notifications', 'GET', undefined, reader.token))).rows as { id: string }[];
        assert.ok(!resolvedFeed.some((n) => n.id === pinned._id), 'resolved pin leaves the feed');
      } finally {
        await collections.notifications(db).deleteMany({ _id: { $in: fixtures.map((n) => n._id) } });
        await collections.notificationStates(db).deleteMany({ userId: reader.id });
      }
    });
  }

  await t.test('private notice acknowledgment is explicit, owner scoped and retained after withdrawal', async () => {
    const reader = await user(), second = await user(), outside = await user();
    const hours = 24;
    const end = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const draft = {
      id: randomUUID(), audience: { scope: 'selected', ids: [reader.id,second.id] },
      subject: 'Synthetic acknowledgment', description: 'Read and explicitly acknowledge',
      type: 'general', priority: 'normal', dismissible: false, requires_acknowledgment: true,
      hours, ends_at: end.toISOString(),
    };
    const adminCall = (path: string, method: string, body?: object) =>
      request('/admin/' + path, method, body, undefined, 'test-admin-key');
    const preview = (value: object) => adminCall('campaigns', 'POST', { action: 'preview', draft: value });
    const publish = (value: object, review: { proof: string; issued: number }) =>
      adminCall('campaigns', 'POST', { action:'publish', draft:value, issued:review.issued, proof:review.proof });
    const path = '/notifications/' + draft.id;
    const post = (action: string, token?: string) => request(path + '/' + action, 'POST', undefined, token);
    const open = (token?: string) => post('read?opened=1&app_version=1.18.2', token);
    const report = async () => {
      const response = await adminCall('notifications', 'GET');
      assert.equal(response.status, 200);
      const { rows } = await json(response);
      return rows.find((r: { id: string }) => r.id === draft.id);
    };
    const row = async (token: string, id = draft.id) => {
      const r = await request('/notifications', 'GET', undefined, token);
      assert.equal(r.status, 200);
      return ((await json(r)).rows as {id: string; is_read: boolean; dismissible: boolean; acknowledged_at: string | null; requires_acknowledgment: boolean}[])
        .find(x => x.id === id);
    };
    assert.equal((await preview({ ...draft, dismissible: true })).status,400);
    assert.equal((await preview({ ...draft, ends_at:new Date(Date.now()-1000).toISOString() })).status,409);
    const response = await preview(draft);
    assert.equal(response.status,200);
    const { expires_at, proof, issued } = await json(response);
    const review = { proof, issued };
    assert.equal(expires_at, end.toISOString());
    assert.equal((await publish({ ...draft, ends_at:new Date(+end+1000).toISOString() },review)).status,409);
    assert.equal((await publish({ ...draft, requires_acknowledgment: undefined },review)).status,409);
    const published = await publish(draft,review);
    assert.equal(published.status,200);
    assert.equal((await json(published)).expires_at,end.toISOString());
    await collections.notifications(db).updateOne({ _id: draft.id }, { $set: { minAppVersion: '1.18.2' } });
    assert.equal((await post('acknowledge')).status,401);
    assert.equal((await post('acknowledge',outside.token)).status,404);
    assert.equal((await open()).status, 401);
    assert.equal((await open(outside.token)).status, 404);
    assert.equal((await post('read?opened=1&app_version=1.17.0', second.token)).status, 404);
    assert.equal((await post('dismiss',reader.token)).status,409);
    assert.equal((await request('/notifications/read-all','POST',undefined,reader.token)).status,200);
    const seen = await row(reader.token);
    assert.deepEqual([seen?.is_read,seen?.dismissible,seen?.requires_acknowledgment,seen?.acknowledged_at],[true,false,true,null]);

    const acks = await Promise.all([post('acknowledge',reader.token),post('acknowledge',reader.token)]);
    assert.ok(acks.every(r => r.status === 200));
    const results = await Promise.all(acks.map(json));
    assert.deepEqual(results[0],results[1]);
    const receipt = results[0].acknowledged_at;
    assert.ok(Number.isFinite(Date.parse(receipt)));
    const confirmed = await row(reader.token);
    assert.deepEqual([confirmed?.acknowledged_at,confirmed?.dismissible],[receipt,true]);
    assert.deepEqual((await row(second.token))?.acknowledged_at,null);
    assert.equal((await post('dismiss',second.token)).status,409);
    const unreadOpen = {
      queued: 0, accepted: 2, opened: 0, read: 1, dismissed: 0, acknowledged: 1,
      failed: null, provider_accepted: null,
    };
    const before = await report();
    assert.deepEqual(before.in_app_reporting, unreadOpen);
    assert.deepEqual([before.reads, before.acknowledgments], [1, 1]);
    const otherSession = await createSession(db, second.id);
    const opens = await Promise.all([open(second.token), open(otherSession)]);
    assert.ok(opens.every(r => r.status === 200));
    const secondState = await collections.notificationStates(db).findOne({ _id: second.id + ':' + draft.id });
    assert.ok(secondState?.openedAt instanceof Date);
    assert.equal((await open(otherSession)).status, 200);
    assert.deepEqual(
      (await collections.notificationStates(db).findOne({ _id: second.id + ':' + draft.id }))?.openedAt,
      secondState.openedAt,
    );
    assert.equal((await post('dismiss',reader.token)).status,200);
    assert.equal(await row(reader.token),undefined);
    // Dismissal did not record an open. A separate, delayed tap is still recorded.
    assert.deepEqual((await report()).in_app_reporting, { ...unreadOpen, opened: 1, read: 2, dismissed: 1 });
    assert.equal((await open(reader.token)).status, 200);
    // Only published members belong in reporting, even if an old unrelated row exists.
    await collections.notificationStates(db).insertOne({
      _id: outside.id + ':' + draft.id, userId: outside.id, notificationId: draft.id,
      readAt: new Date(), openedAt: new Date(), dismissedAt: null,
    });
    const expectedReport = { ...unreadOpen, opened: 2, read: 2, dismissed: 1 };
    assert.deepEqual((await report()).in_app_reporting, expectedReport);

    const { feedFor } = await import('../src/lib/notificationFeed');
    assert.ok((await feedFor(db,second.id,null,new Date(+end-1))).some(x=>x.notification._id===draft.id));
    assert.ok(!(await feedFor(db,second.id,null,end)).some(x=>x.notification._id===draft.id));
    assert.equal((await adminCall('notifications?id='+draft.id,'DELETE')).status,409);
    assert.equal((await adminCall('notifications','PATCH',{id:draft.id,status:'resolved'})).status,200);
    assert.equal(await row(second.token),undefined);
    assert.equal((await post('acknowledge',second.token)).status,404);
    assert.equal((await open(second.token)).status, 404);
    const state = await collections.notificationStates(db).findOne({_id:reader.id+':'+draft.id});
    assert.equal(state?.acknowledgedAt?.toISOString(),receipt);
    assert.ok(state?.openedAt instanceof Date);
    assert.equal(await collections.notificationRecipients(db).countDocuments({notificationId:draft.id}),2);
    const refreshed = await report();
    assert.deepEqual([refreshed.acknowledgments, refreshed.status], [1, 'resolved']);
    assert.deepEqual(refreshed.in_app_reporting, expectedReport);
  });

  await t.test('failed republication cannot extend an existing notification audience', async () => {
    const recipient = await user();
    const id = randomUUID();
    const publish = (target_audience: string) => request('/admin/notifications', 'POST', {
      id, type: 'general', subject: 'publication rollback', description: 'fixture', target_audience,
    }, undefined, 'test-admin-key');
    // A currently active account must not receive a notice published to inactive accounts.
    assert.equal((await publish('inactive')).status, 200);
    const before = await collections.notificationRecipients(db).find({ notificationId: id }).sort({ _id: 1 }).toArray();
    const { reachableNotification } = await import('../src/lib/notificationFeed');
    assert.equal(await reachableNotification(db, recipient.id, id), null);
    // The accepted optional ID can collide with an existing notification. A refused
    // request must not attach its newly resolved audience to the existing document.
    assert.equal((await publish('active')).status, 500);
    assert.equal(await reachableNotification(db, recipient.id, id), null, 'failed publication must not grant access');
    assert.deepEqual(await collections.notificationRecipients(db).find({ notificationId: id }).sort({ _id: 1 }).toArray(), before);
    assert.equal((await collections.notifications(db).findOne({ _id: id }))!.targetAudience, 'inactive');
  });

  await t.test('recipient insertion failure leaves no partial publication', async () => {
    const recipient = await user();
    const id = randomUUID();
    // Simulate a leftover recipient from an earlier failed attempt. A duplicate
    // can fail midway through insertMany while other recipient inserts succeed.
    const existing = { _id: `${id}:${recipient.id}`, notificationId: id, userId: recipient.id };
    await collections.notificationRecipients(db).insertOne(existing);
    const response = await request('/admin/notifications', 'POST', {
      id, type: 'general', subject: 'recipient rollback', description: 'fixture', target_audience: 'active',
    }, undefined, 'test-admin-key');
    assert.equal(response.status, 500);
    assert.equal(await collections.notifications(db).findOne({ _id: id }), null, 'failed recipient write must roll back the notice');
    assert.deepEqual(await collections.notificationRecipients(db).find({ notificationId: id }).toArray(), [existing],
      'failed publication must leave pre-existing recipients unchanged');
  });

  await t.test('Controller sign-in is throttled per client and "log out everywhere" only moves forward', async () => {
    const attempt = async (client: string, result: string) => json(await request('/admin/controller/login-attempts', 'POST', { client, result }, undefined, 'test-admin-key'));
    const ip = '203.0.113.9';
    assert.deepEqual(await attempt(ip, 'check'), { allowed: true, retry_after_seconds: 0 });
    for (let i = 1; i < 5; i++) assert.equal((await attempt(ip, 'failure')).allowed, true, `failure ${i}`);
    const locked = await attempt(ip, 'failure');
    assert.equal(locked.allowed, false);
    assert.ok(locked.retry_after_seconds > 800 && locked.retry_after_seconds <= 900);
    assert.equal((await attempt(ip, 'check')).allowed, false);
    assert.equal((await attempt('198.51.100.7', 'check')).allowed, true, 'another client is not locked');
    assert.equal(await collections.controllerLoginAttempts(db).countDocuments({ _id: ip }), 0, 'the address is stored hashed');
    // Once the lock and the window have passed, the count starts again.
    await collections.controllerLoginAttempts(db).updateMany({}, { $set: { windowStart: new Date(Date.now() - 16 * 60 * 1000), lockedUntil: new Date(Date.now() - 1000) } });
    assert.equal((await attempt(ip, 'check')).allowed, true);
    assert.equal((await attempt(ip, 'failure')).allowed, true);
    assert.equal((await collections.controllerLoginAttempts(db).findOne({}))!.failures, 1);
    await attempt(ip, 'success');
    assert.equal(await collections.controllerLoginAttempts(db).countDocuments({}), 0);
    // Guesses sent at the same time all count.
    await Promise.all(Array.from({ length: 5 }, () => attempt('burst-client', 'failure')));
    assert.equal((await attempt('burst-client', 'check')).allowed, false);
    assert.equal((await request('/admin/controller/login-attempts', 'POST', { client: ip, result: 'check' })).status, 401);

    const epoch = async (revokedBefore?: number) => request('/admin/controller/session-epoch', revokedBefore === undefined ? 'GET' : 'POST',
      revokedBefore === undefined ? undefined : { revoked_before: revokedBefore }, undefined, 'test-admin-key');
    assert.deepEqual(await json(await epoch()), { revoked_before: null });
    const first = Date.now();
    assert.equal((await json(await epoch(first))).revoked_before, first);
    assert.equal((await json(await epoch(first - 60000))).revoked_before, first, 'never moves back');
    assert.equal((await epoch(Date.now() + 60 * 60 * 1000)).status, 400);
    assert.equal((await json(await epoch())).revoked_before, first);
    assert.equal((await request('/admin/controller/session-epoch')).status, 401);
  });
  await t.test('coin batches: migration, new grants, FEFO, replay, expiry and concurrent spending', async (ct) => {
    const { readCoinWallet, prepareCoinWallet, coinDetails } = await import('../src/lib/coinLots');
    const { coinExpiry } = await import('../src/lib/coinPolicy');
    const { energyUpgradeNoteLimit } = await import('../src/lib/energy');
    const legacy = await user();
    await collections.atomicUsers(db).updateOne({ _id: legacy.id }, { $set: { coins: 40 } });
    const zero = await user();
    await collections.atomicUsers(db).updateOne({ _id: zero.id }, { $set: { coins: 0 } });
    const evictionAccount = await user(); // Before activation: opening coins remain non-expiring.
    const priorLedger = await collections.energyLedger(db).countDocuments({ userId: legacy.id });
    process.env.COIN_EXPIRY_ACTIVATED_AT = '2026-01-01T00:00:00.000Z';
    ct.after(() => { delete process.env.COIN_EXPIRY_ACTIVATED_AT; });
    const lots = (id: string) => collections.coinLots(db).find({ userId: id }).sort({ creditedAt: 1, _id: 1 }).toArray();
    const wallet = (id: string) => collections.atomicUsers(db).findOne({ _id: id }).then((w) => w!);
    const adjust = (id: string, coins: number, requestId = randomUUID(), energy = 0) => request('/admin/energy', 'POST',
      { user_id: id, coins_delta: coins, energy_delta: energy, request_id: requestId }, undefined, 'test-admin-key');
    const reconcile = async (id: string) => {
      const records = await lots(id);
      assert.equal((await wallet(id)).coins, records.reduce((n, l) => n + l.remaining, 0));
      assert.ok(records.every((l) => l.remaining >= 0 && l.remaining <= l.amount));
    };
    await ct.test('concurrent first access preserves exact legacy balance without a fabricated credit', async () => {
      await Promise.all([readCoinWallet(db, legacy.id), readCoinWallet(db, legacy.id)]);
      assert.equal((await lots(legacy.id)).length, 1);
      assert.equal((await lots(legacy.id))[0].source, 'legacy');
      assert.equal((await lots(legacy.id))[0].expiresAt, null);
      assert.equal((await lots(legacy.id))[0].remaining, 40);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: legacy.id }), priorLedger);
      await readCoinWallet(db, zero.id);
      assert.equal((await lots(zero.id)).length, 0);
      assert.equal((await wallet(zero.id)).coinLotsVersion, 1);
      await reconcile(legacy.id);
    });
    await ct.test('new welcome coins expire, while duplicate grants have only one batch', async () => {
      const fresh = await user();
      const gift = (await lots(fresh.id))[0];
      assert.equal(gift.source, 'welcome');
      assert.equal(gift.remaining, 5);
      assert.equal(gift.expiresAt!.toISOString(), coinExpiry(gift.creditedAt).toISOString());
      const id = randomUUID();
      const results = await Promise.all([adjust(legacy.id, 50, id), adjust(legacy.id, 50, id)]);
      assert.deepEqual(results.map((r) => r.status), [200, 200]);
      assert.equal((await wallet(legacy.id)).coins, 90);
      assert.equal((await lots(legacy.id)).length, 2);
      assert.equal(await collections.coinOperations(db).countDocuments({ userId: legacy.id, requestId: id }), 1);
      assert.equal((await adjust(legacy.id, 49, id)).status, 409);
      const first = (await lots(legacy.id)).find((l) => l.source === 'controller')!;
      assert.equal(first.expiresAt!.toISOString(), coinExpiry(first.creditedAt).toISOString());
      assert.equal((await adjust(legacy.id, 50)).status, 200);
      assert.equal((await collections.coinLots(db).findOne({ _id: first._id }))!.expiresAt!.getTime(), first.expiresAt!.getTime());
      await reconcile(legacy.id);
    });
    await ct.test('spending consumes earliest expiry then legacy; conversion replay cannot charge again', async () => {
      const grants = (await lots(legacy.id)).filter((l) => l.source === 'controller');
      // Fixture-only dates: keep both unexpired and make the second credit expire first.
      await collections.coinLots(db).updateOne({ _id: grants[0]._id }, { $set: { expiresAt: new Date(Date.now() + 86400000 * 60) } });
      await collections.coinLots(db).updateOne({ _id: grants[1]._id }, { $set: { expiresAt: new Date(Date.now() + 86400000 * 30) } });
      const id = randomUUID();
      await Promise.all([energyConvert(db, legacy.id, 1, id), energyConvert(db, legacy.id, 1, id)]);
      assert.equal((await wallet(legacy.id)).energy, 40);
      assert.equal((await collections.coinLots(db).findOne({ _id: grants[1]._id }))!.remaining, 49);
      assert.equal((await collections.coinLots(db).findOne({ _id: grants[0]._id }))!.remaining, 50);
      assert.equal((await collections.coinLots(db).findOne({ _id: `${legacy.id}:opening` }))!.remaining, 40);
      await assert.rejects(energyConvert(db, legacy.id, 2, id), /coin_request_mismatch/);
      await assert.rejects(energyConvert(db, legacy.id, 1), /coin_request_id_required/);
      const count = await collections.coinOperations(db).countDocuments({ userId: legacy.id });
      await assert.rejects(energyConvert(db, legacy.id, 3, randomUUID()), /energy_cap_exceeded/);
      assert.equal(await collections.coinOperations(db).countDocuments({ userId: legacy.id }), count);
      // Capacity's existing from_limit guard remains safe even across different request IDs.
      await Promise.all([energyUpgradeNoteLimit(db, legacy.id, 30, randomUUID()), energyUpgradeNoteLimit(db, legacy.id, 30, randomUUID())]);
      assert.equal((await wallet(legacy.id)).noteLimit, 40);
      assert.equal((await collections.coinLots(db).findOne({ _id: grants[1]._id }))!.remaining, 39);
      assert.equal((await adjust(legacy.id, -100)).status, 200);
      assert.equal((await collections.coinLots(db).findOne({ _id: `${legacy.id}:opening` }))!.remaining, 29);
      await reconcile(legacy.id);
    });
    await ct.test('exact expiry expires only unspent remainder once; energy and capacity stay intact', async () => {
      const account = await user();
      const gift = (await lots(account.id))[0];
      await energyConvert(db, account.id, 1, randomUUID());
      const at = gift.expiresAt!;
      await withTransaction(async (session) => {
        const current = (await collections.atomicUsers(db).findOne({ _id: account.id }, { session }))!;
        const before = await prepareCoinWallet(db, current, session, new Date(at.getTime() - 1));
        assert.equal(before.coins, 4);
        const expired = await prepareCoinWallet(db, before, session, at);
        assert.equal(expired.coins, 0);
      });
      await withTransaction(async (session) => {
        const current = (await collections.atomicUsers(db).findOne({ _id: account.id }, { session }))!;
        await prepareCoinWallet(db, current, session, at);
      });
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, reason: 'coin_expired' }), 1);
      assert.equal((await wallet(account.id)).energy, 40);
      assert.equal((await wallet(account.id)).noteLimit, 30);
      await reconcile(account.id);
    });
    await ct.test('credit and conversion replay plus expiry survive eviction of their history rows', async () => {
      const { archiveLedgerBatch } = await import('../src/lib/ledgerRetention');
      const id = evictionAccount.id, creditId = randomUUID(), conversionId = randomUUID();
      assert.equal((await adjust(id, 50, creditId)).status, 200);
      await energyConvert(db, id, 1, conversionId);
      const beforeWallet = await wallet(id), beforeLots = await lots(id);
      const beforeOperations = await collections.coinOperations(db).find({ userId: id }).sort({ _id: 1 }).toArray();
      const originalHistory = await collections.energyLedger(db).find({ userId: id }).toArray();
      const credit = beforeLots.find(lot => lot.source === 'controller')!;
      const legacyLot = beforeLots.find(lot => lot.source === 'legacy')!;
      assert.equal(credit.remaining, 49); assert.equal(legacyLot.remaining, 5);
      assert.equal(legacyLot.expiresAt, null);
      assert.equal(credit.expiresAt!.toISOString(), coinExpiry(credit.creditedAt).toISOString());
      const evict = async (newerThan: number) => {
        await collections.energyLedger(db).insertMany(Array.from({ length: 60 }, () => ({
          _id: randomUUID(), userId: id, kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0,
          resultingCoins: 0, resultingEnergy: 0, note: 'Synthetic newer history', createdAt: new Date(newerThan + 1000),
        })));
        while (await withTransaction(session => archiveLedgerBatch(db, id, session, Date.now()))) { /* bounded batches */ }
      };
      await evict(Date.now());
      assert.equal(await collections.energyLedger(db).countDocuments({ _id: { $in: originalHistory.map(row => row._id) } }), 0);
      assert.deepEqual(await lots(id), beforeLots);
      assert.deepEqual(await collections.coinOperations(db).find({ userId: id }).sort({ _id: 1 }).toArray(), beforeOperations);
      const replays = await Promise.all([adjust(id, 50, creditId), adjust(id, 50, creditId)]);
      assert.ok(replays.every(response => response.status === 200));
      await Promise.all([energyConvert(db, id, 1, conversionId), energyConvert(db, id, 1, conversionId)]);
      assert.equal((await adjust(id, 51, creditId)).status, 409);
      await assert.rejects(energyConvert(db, id, 2, conversionId), /coin_request_mismatch/);
      assert.deepEqual(await lots(id), beforeLots);
      assert.equal((await wallet(id)).coins, beforeWallet.coins);
      assert.equal((await wallet(id)).energy, beforeWallet.energy);
      assert.equal((await wallet(id)).noteLimit, beforeWallet.noteLimit);
      assert.deepEqual(await collections.coinOperations(db).find({ userId: id }).sort({ _id: 1 }).toArray(), beforeOperations);
      const expire = () => withTransaction(async session => {
        const current = (await collections.atomicUsers(db).findOne({ _id: id }, { session }))!;
        await prepareCoinWallet(db, current, session, credit.expiresAt!);
      });
      await Promise.all([expire(), expire()]);
      assert.equal((await wallet(id)).coins, 5);
      assert.equal((await wallet(id)).energy, beforeWallet.energy);
      assert.equal((await lots(id)).find(lot => lot._id === legacyLot._id)!.remaining, 5);
      assert.equal((await lots(id)).find(lot => lot._id === credit._id)!.remaining, 0);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: id, reason: 'coin_expired' }), 1);
      await evict(credit.expiresAt!.getTime());
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: id, reason: 'coin_expired' }), 0);
      await Promise.all([expire(), expire()]);
      assert.equal((await wallet(id)).coins, 5);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: id, reason: 'coin_expired' }), 0);
      assert.equal((await lots(id)).find(lot => lot._id === credit._id)!.expiresAt!.getTime(), credit.expiresAt!.getTime());
      await reconcile(id);
    });

    await ct.test('parallel spends cannot use one coin twice; expired balances never authorize spending', async () => {
      assert.equal((await adjust(zero.id, 1)).status, 200);
      const outcomes = await Promise.allSettled([energyConvert(db, zero.id, 1, randomUUID()), energyConvert(db, zero.id, 1, randomUUID())]);
      assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal((await wallet(zero.id)).coins, 0);
      assert.equal((await wallet(zero.id)).energy, 40);
      assert.equal((await adjust(zero.id, 7)).status, 200);
      await collections.coinLots(db).updateMany({ userId: zero.id, remaining: { $gt: 0 } }, { $set: { expiresAt: new Date(Date.now() - 1) } });
      await assert.rejects(energyConvert(db, zero.id, 1, randomUUID()), /insufficient_coins/);
      assert.equal((await wallet(zero.id)).coins, 0, 'read-time expiry commits even when the later spend fails');
      const missingId = await request('/admin/energy', 'POST', { user_id: zero.id, coins_delta: 2 }, undefined, 'test-admin-key');
      assert.equal(missingId.status, 409);
      const clampedId = randomUUID();
      const clamped = await Promise.all([adjust(zero.id, -100, clampedId), adjust(zero.id, -100, clampedId)]);
      assert.deepEqual(clamped.map((r) => r.status), [200, 200], 'zero-effect adjustments are also replay-safe');
      assert.equal(await collections.coinOperations(db).countDocuments({ userId: zero.id, requestId: clampedId }), 1);
      await reconcile(zero.id);
    });
    await ct.test('batch pagination is stable across timestamp ties and reconciliation is read-only', async () => {
      const account = await user();
      const at = new Date();
      await withTransaction(async (session) => {
        await collections.coinLots(db).insertMany(Array.from({ length: 55 }, () => {
          const id = randomUUID(); return { _id: id, userId: account.id, source: 'controller' as const,
            creditedAt: at, expiresAt: coinExpiry(at), amount: 1, remaining: 1, operationId: id };
        }), { session });
        await collections.atomicUsers(db).updateOne({ _id: account.id }, { $inc: { coins: 55 } }, { session });
      });
      const first = await json(await request('/energy/coins', 'GET', undefined, account.token));
      assert.equal(first.rows.length, 50); assert.ok(first.next_cursor);
      const second = await json(await request(`/energy/coins?cursor=${first.next_cursor}`, 'GET', undefined, account.token));
      assert.equal(second.rows.length, 6); assert.equal(second.next_cursor, null);
      assert.equal(new Set([...first.rows, ...second.rows].map((row: { id: string }) => row.id)).size, 56);
      const { auditCoinBalances } = await import('../src/lib/coinLots');
      const before = await collections.energyLedger(db).countDocuments({});
      const report = await auditCoinBalances(db);
      assert.equal(report.mismatchedWallets, 0); assert.equal(report.invalidLots, 0);
      assert.equal(await collections.energyLedger(db).countDocuments({}), before);
      const index = await collections.coinLots(db).find({ userId: account.id }).sort({ creditedAt: -1, _id: -1 }).limit(51).explain('executionStats');
      assert.ok(index.executionStats.totalDocsExamined <= 51);
      assert.equal((await request(`/admin/coins?user_id=${account.id}`)).status, 401);
      const adminPage = await json(await request(`/admin/coins?user_id=${account.id}`, 'GET', undefined, undefined, 'test-admin-key'));
      assert.equal(adminPage.rows.length, 50);
    });
    await ct.test('grant racing expiry, current reads, and rollback of configuration preserve batch authority', async () => {
      const account = await user();
      await collections.coinLots(db).updateMany({ userId: account.id }, { $set: { expiresAt: new Date(Date.now() - 1) } });
      const outcomes = await Promise.all([readCoinWallet(db, account.id), adjust(account.id, 9)]);
      assert.equal((outcomes[1] as Response).status, 200);
      assert.equal((await wallet(account.id)).coins, 9);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, reason: 'coin_expired' }), 1);
      const details = await json(await request('/energy/coins', 'GET', undefined, account.token));
      assert.equal(details.coins, 9); assert.equal(details.non_expiring_coins, 0); assert.equal(details.next_expiry_coins, 9);
      assert.equal(details.rows.length, 2);
      const accountEmail = (await collections.users(db).findOne({ _id: account.id }))!.email;
      const lookup = await json(await request(`/admin/user?email=${encodeURIComponent(accountEmail)}`, 'GET', undefined, undefined, 'test-admin-key'));
      assert.equal(lookup.coins, lookup.coin_details.coins);
      assert.equal(lookup.coins, 9);
      assert.equal((await request('/energy/coins')).status, 401);
      assert.equal((await request('/energy/coins?cursor=bad', 'GET', undefined, account.token)).status, 400);
      const other = await user();
      const isolated = await coinDetails(db, other.id);
      assert.equal(isolated!.rows.length, 1);
      assert.notEqual(isolated!.rows[0].id, details.rows[0].id);
      delete process.env.COIN_EXPIRY_ACTIVATED_AT;
      assert.equal((await adjust(account.id, 2)).status, 200);
      assert.equal((await lots(account.id)).filter((l) => l.source === 'controller').length, 2);
      assert.equal((await wallet(account.id)).coins, 11);
      await reconcile(account.id);
    });
    for (const collection of [collections.coinLots(db), collections.coinOperations(db)]) {
      assert.ok((await collection.listIndexes().toArray()).every((index) => index.expireAfterSeconds === undefined));
    }
  });

  await t.test('disposable migration resumes from an atomic checkpoint after a lost response', async () => {
    const { rehearseLedgerMigration } = await import('./ledgerMigrationHarness');
    const { readRetainedLedgerStatistics } = await import('../src/lib/ledgerRetention');
    const a = await user(), b = await user(), untouched = await user(), at = Date.now();
    for (const [account, size] of [[a, 355], [b, 151]] as const) {
      await collections.energyLedger(db).deleteMany({ userId: account.id });
      await collections.energyLedger(db).insertMany(Array.from({ length: size }, (_, i) => ({
        _id: randomUUID(), userId: account.id, kind: 'admin_adjust' as const,
        coinsDelta: i % 2 ? -1 : 2, energyDelta: i % 3 ? -5 : 10,
        resultingCoins: 5, resultingEnergy: 0, note: 'Migration fixture', createdAt: new Date(at - i),
      })));
    }
    const totals = await Promise.all([a, b].map(account => readRetainedLedgerStatistics(db, account.id, at)));
    const balances = await Promise.all([a, b].map(account => collections.atomicUsers(db).findOne({ _id: account.id })));
    const sentinel = await collections.energyLedger(db).find({ userId: untouched.id }).toArray();
    const options = { expectedDatabase: databaseName, runId: randomUUID(), users: [a.id, b.id], asOf: at, batchBudget: 1 };
    await assert.rejects(() => rehearseLedgerMigration(db, { ...options, expectedDatabase: 'atomic_notes' }), /database_mismatch/);
    await assert.rejects(() => rehearseLedgerMigration(db, { ...options, users: [a.id, a.id] }), /invalid_migration/);
    await assert.rejects(() => rehearseLedgerMigration(db, { ...options, afterCommit: async () => { throw new Error('fixture_lost_checkpoint_response'); } }), /lost_checkpoint_response/);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: a.id }), 255);
    await assert.rejects(() => rehearseLedgerMigration(db, { ...options, users: [b.id, a.id] }), /plan_mismatch/);
    await assert.rejects(() => rehearseLedgerMigration(db, { ...options, asOf: at + 1 }), /plan_mismatch/);
    // Independent workers resume the same fixed plan; checkpoint and pruning contend atomically.
    await Promise.all([rehearseLedgerMigration(db, { ...options, batchBudget: 2 }), rehearseLedgerMigration(db, { ...options, batchBudget: 2 })]);
    const done = await rehearseLedgerMigration(db, { ...options, batchBudget: 10 });
    assert.equal(done.completed, true); assert.equal(done.removed, 406);
    const repeated = await rehearseLedgerMigration(db, { ...options, batchBudget: 10 });
    assert.deepEqual(repeated, done);
    for (const [i, account] of [a, b].entries()) {
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 50);
      assert.deepEqual(await readRetainedLedgerStatistics(db, account.id, at), totals[i]);
      const current = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
      assert.equal(current.coins, balances[i]!.coins); assert.equal(current.energy, balances[i]!.energy);
    }
    assert.deepEqual(await collections.energyLedger(db).find({ userId: untouched.id }).toArray(), sentinel);
  });

  await t.test('cleanup refuses malformed selected records and rolls back every financial effect', async () => {
    const { archiveLedgerBatch, ledgerArchives, ledgerRecent } = await import('../src/lib/ledgerRetention');
    const account = await user(), col = db.collection<{ _id: string; [key: string]: unknown }>('energy_ledger');
    const at = Date.now();
    const entry = () => ({ _id: randomUUID(), userId: account.id, kind: 'admin_adjust', coinsDelta: 0,
      energyDelta: 0, resultingCoins: 5, resultingEnergy: 0, note: 'Synthetic guarded history', createdAt: new Date(at) });
    for (const fields of [{ coinsDelta: '7' }, { kind: 'unexpected_kind' }, { note: { private: 'fixture text' } },
      { _id: 'private-invalid-event' }, { createdAt: 'invalid-private-date' }]) {
      await col.deleteMany({ userId: account.id });
      await col.insertMany([...Array.from({ length: 50 }, entry), { ...entry(), createdAt: new Date(at - 1000), ...fields }]);
      const wallet = await collections.atomicUsers(db).findOne({ _id: account.id });
      const history = await col.find({ userId: account.id }).sort({ _id: 1 }).toArray();
      const archive = await ledgerArchives(db).findOne({ _id: account.id });
      const recent = await ledgerRecent(db).find({ userId: account.id }).toArray();
      await assert.rejects(() => withTransaction(async session => {
        await collections.atomicUsers(db).updateOne({ _id: account.id }, { $inc: { energy: 1 } }, { session });
        await archiveLedgerBatch(db, account.id, session, at);
      }), /malformed_ledger_history/);
      assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), wallet);
      assert.deepEqual(await col.find({ userId: account.id }).sort({ _id: 1 }).toArray(), history);
      assert.deepEqual(await ledgerArchives(db).findOne({ _id: account.id }), archive);
      assert.deepEqual(await ledgerRecent(db).find({ userId: account.id }).toArray(), recent);
    }
    await col.deleteMany({ userId: account.id });
    await col.insertMany(Array.from({ length: 51 }, entry));
    assert.equal(await withTransaction(session => archiveLedgerBatch(db, account.id, session, at)), 1,
      'a valid boundary batch still archives exactly one record');
    assert.equal(await col.countDocuments({ userId: account.id }), 50);
  });

  await t.test('opt-in ordered history backfill, automatic trimming, rollback and concurrent writes', async () => {
    const { initializeLedgerSequence } = await import('../src/lib/ledgerSequence');
    const { archiveLedgerBatch, readRetainedLedgerStatistics, ledgerArchives } = await import('../src/lib/ledgerRetention');
    const { energyHistory } = await import('../src/lib/energy');
    const account = await user(), legacy = await user(), at = Date.now();
    await collections.energyLedger(db).deleteMany({ userId: account.id });
    const originals = Array.from({ length: 51 }, () => ({ _id: randomUUID(), userId: account.id,
      kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0, resultingCoins: 5, resultingEnergy: 0,
      note: 'Sequence fixture', createdAt: new Date(at) }));
    await collections.energyLedger(db).insertMany(originals);
    const beforeWallet = await collections.atomicUsers(db).findOne({ _id: account.id });
    await assert.rejects(() => withTransaction(session => initializeLedgerSequence(db, account.id, session)), /migration_required/);
    await assert.rejects(() => withTransaction(async session => {
      await archiveLedgerBatch(db, account.id, session, at);
      await initializeLedgerSequence(db, account.id, session);
      throw new Error('fixture_abort_sequence_migration');
    }), /abort_sequence_migration/);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 51);
    assert.equal(await ledgerArchives(db).findOne({ _id: account.id }), null);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), beforeWallet);
    await withTransaction(async session => {
      await archiveLedgerBatch(db, account.id, session, at);
      await initializeLedgerSequence(db, account.id, session);
    });
    const assigned = await collections.energyLedger(db).find({ userId: account.id }).sort({ historySequence: 1 }).toArray();
    assert.deepEqual(assigned.map(row => row._id), originals.map(row => row._id).sort().slice(1));
    assert.deepEqual(assigned.map(row => row.historySequence), Array.from({ length: 50 }, (_, i) => i + 1));
    const newIds: string[] = [];
    for (let i = 0; i < 55; i++) {
      const id = randomUUID(); newIds.push(id);
      await withTransaction(async session => {
        const wallet = (await collections.atomicUsers(db).findOneAndUpdate({ _id: account.id },
          { $inc: { coins: 1 } }, { session, returnDocument: 'after' }))!;
        await appendLedger(db, session, { _id: id, userId: account.id, kind: 'admin_adjust', coinsDelta: 1,
          energyDelta: 0, resultingCoins: wallet.coins, resultingEnergy: wallet.energy,
          note: 'Synthetic ordered credit', createdAt: new Date(at - (i + 1) * 1000) });
      });
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 50);
    }
    assert.deepEqual((await energyHistory(db, account.id)).map(row => row._id), newIds.slice(-50).reverse());
    const orderedWallet = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    assert.equal(orderedWallet.historySequence, 105); assert.equal(orderedWallet.coins, beforeWallet!.coins + 55);
    const totals = await readRetainedLedgerStatistics(db, account.id, Date.now());
    assert.equal(totals.ledger_by_kind.admin_adjust, 106); assert.equal(totals.coins_granted_24h, 55);
    await withTransaction(session => initializeLedgerSequence(db, account.id, session));
    assert.equal((await collections.atomicUsers(db).findOne({ _id: account.id }))!.historySequence, 105);
    const snapshotWallet = await collections.atomicUsers(db).findOne({ _id: account.id });
    const snapshotRows = await energyHistory(db, account.id);
    await assert.rejects(() => withTransaction(async session => {
      await collections.atomicUsers(db).updateOne({ _id: account.id }, { $inc: { coins: 1 } }, { session });
      await appendLedger(db, session, { _id: randomUUID(), userId: account.id, kind: 'admin_adjust', coinsDelta: 1,
        energyDelta: 0, resultingCoins: 0, resultingEnergy: 0, note: 'Synthetic abort', createdAt: new Date() });
      throw new Error('fixture_abort_after_automatic_trim');
    }), /abort_after_automatic_trim/);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), snapshotWallet);
    assert.deepEqual(await energyHistory(db, account.id), snapshotRows);
    assert.deepEqual(await readRetainedLedgerStatistics(db, account.id, Date.now()), totals);
    await Promise.all(Array.from({ length: 10 }, async () => {
      const response = await request('/admin/energy', 'POST', { user_id: account.id, coins_delta: 1,
        energy_delta: 0, request_id: randomUUID() }, undefined, 'test-admin-key');
      assert.equal(response.status, 200);
    }));
    const concurrent = await energyHistory(db, account.id);
    assert.equal(concurrent.length, 50);
    assert.deepEqual(concurrent.map(row => row.historySequence), Array.from({ length: 50 }, (_, i) => 115 - i));
    assert.equal((await collections.atomicUsers(db).findOne({ _id: account.id }))!.coins, beforeWallet!.coins + 65);
    // An unmigrated account keeps all its history even through the same writer.
    for (let i = 0; i < 55; i++) await withTransaction(session => appendLedger(db, session, {
      _id: randomUUID(), userId: legacy.id, kind: 'admin_adjust', coinsDelta: 0, energyDelta: 0,
      resultingCoins: 5, resultingEnergy: 0, note: 'Unmigrated fixture', createdAt: new Date() }));
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: legacy.id }), 56);
    assert.equal((await collections.atomicUsers(db).findOne({ _id: legacy.id }))!.historyRetentionVersion, undefined);
    // Unsequenced old-writer/corrupt data causes a rollback, never silent eviction.
    const damaged = concurrent[0];
    await collections.energyLedger(db).updateOne({ _id: damaged._id }, { $unset: { historySequence: '' } });
    const unchangedCoins = (await collections.atomicUsers(db).findOne({ _id: account.id }))!.coins;
    const rejected = await request('/admin/energy', 'POST', { user_id: account.id, coins_delta: 1,
      energy_delta: 0, request_id: randomUUID() }, undefined, 'test-admin-key');
    assert.equal(rejected.status, 500);
    assert.equal((await collections.atomicUsers(db).findOne({ _id: account.id }))!.coins, unchangedCoins);
    await assert.rejects(energyHistory(db, account.id), /sequence_invariant/);
    await collections.energyLedger(db).updateOne({ _id: damaged._id }, { $set: { historySequence: damaged.historySequence } });
  });

  await t.test('Controller financial snapshots stay coherent across controlled credit interleavings', async () => {
    const { controllerLedgerStatistics } = await import('../src/lib/controllerLedgerStatistics');
    const { archiveLedgerBatch } = await import('../src/lib/ledgerRetention');
    const { initializeLedgerSequence } = await import('../src/lib/ledgerSequence');
    const account = await user();
    await collections.energyLedger(db).insertMany(Array.from({ length: 50 }, () => ({ _id: randomUUID(),
      userId: account.id, kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0,
      resultingCoins: 5, resultingEnergy: 0, note: 'Snapshot fixture', createdAt: new Date() })));
    await withTransaction(async session => {
      await archiveLedgerBatch(db, account.id, session, Date.now());
      await initializeLedgerSequence(db, account.id, session);
    });
    for (const when of ['before', 'after'] as const) {
      const before = await controllerLedgerStatistics(db);
      let signal!: () => void, release!: () => void;
      const reached = new Promise<void>(resolve => { signal = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      let paused = false;
      const delayed = new Proxy(db, {
        get(target, key) {
          if (key !== 'collection') { const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; }
          return (name: string) => {
            const collection = target.collection(name);
            if (name !== 'ledger_history_archives') return collection;
            return new Proxy(collection, {
              get(object, property) {
                const value = Reflect.get(object, property);
                if (property !== 'findOne' || paused) return typeof value === 'function' ? value.bind(object) : value;
                return async (...args: Parameters<typeof collection.findOne>) => {
                  paused = true;
                  if (when === 'before') { signal(); await released; }
                  const result = await collection.findOne(...args);
                  if (when === 'after') { signal(); await released; }
                  return result;
                };
              },
            });
          };
        },
      }) as Db;
      const reading = controllerLedgerStatistics(delayed);
      await reached;
      try {
        await delay(5); // Ensure commit's timestamp is later than the read's entry time.
        const credit = await request('/admin/energy', 'POST', { user_id: account.id, coins_delta: 1,
          energy_delta: 0, request_id: randomUUID() }, undefined, 'test-admin-key');
        assert.equal(credit.status, 200);
      } finally { release(); }
      const result = await reading, added = when === 'before' ? 1 : 0;
      assert.equal(result.tx_24h, before.tx_24h + added);
      assert.equal(result.coins_granted_24h, before.coins_granted_24h + added);
      assert.equal(result.energy_spent_24h, before.energy_spent_24h);
      assert.equal(result.ledger_by_kind.admin_adjust, before.ledger_by_kind.admin_adjust + added);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 50);
    }
  });

  await t.test('active retention preserves every economy path and replay after automatic eviction', async (et) => {
    const { initializeLedgerSequence } = await import('../src/lib/ledgerSequence');
    const { archiveLedgerBatch, readRetainedLedgerStatistics } = await import('../src/lib/ledgerRetention');
    const { energyUpgradeNoteLimit } = await import('../src/lib/energy');
    const { prepareCoinWallet } = await import('../src/lib/coinLots');
    const account = await user(); // Before activation: five opening coins are grandfathered.
    const previousPolicy = process.env.COIN_EXPIRY_ACTIVATED_AT;
    et.after(() => { if (previousPolicy === undefined) delete process.env.COIN_EXPIRY_ACTIVATED_AT; else process.env.COIN_EXPIRY_ACTIVATED_AT = previousPolicy; });
    await collections.energyLedger(db).insertMany(Array.from({ length: 50 }, () => ({ _id: randomUUID(),
      userId: account.id, kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0,
      resultingCoins: 5, resultingEnergy: 0, note: 'Active retention fixture', createdAt: new Date() })));
    await withTransaction(async session => {
      await archiveLedgerBatch(db, account.id, session, Date.now());
      await initializeLedgerSequence(db, account.id, session);
    });
    process.env.COIN_EXPIRY_ACTIVATED_AT = '2026-01-01T00:00:00.000Z';
    const adjust = (coins: number, requestId: string, energy = 0) => request('/admin/energy', 'POST', {
      user_id: account.id, coins_delta: coins, energy_delta: energy, request_id: requestId,
    }, undefined, 'test-admin-key');
    const creditIds = [randomUUID(), randomUUID()], convertId = randomUUID(), capacityId = randomUUID();
    for (const id of creditIds) assert.equal((await adjust(100, id)).status, 200);
    await energyUpgradeNoteLimit(db, account.id, 30, capacityId);
    await energyGrantDaily(db, account.id);
    await energyConvert(db, account.id, 1, convertId);
    const successfulRows = [row()], failedRows = [row({ title: 'FAIL' })];
    const successId = randomUUID(), failureId = randomUUID();
    assert.equal((await push(successfulRows, account.token, successId, 'instant')).status, 200);
    let failure: Response;
    const previousFailTitle = failTitle;
    failTitle = 'FAIL';
    try { failure = await push(failedRows, account.token, failureId, 'instant'); }
    finally { failTitle = previousFailTitle; }
    assert.equal(failure.status, 502);
    const failedReceipt = await failure.json() as { charged: number; refunded: number };
    assert.deepEqual([failedReceipt.charged, failedReceipt.refunded], [10, 10]);
    let wallet = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    assert.equal(wallet.coins, 194); assert.equal(wallet.energy, 50); assert.equal(wallet.noteLimit, 40);
    assert.equal(wallet.historySequence, 58);
    const lotsBefore = await collections.coinLots(db).find({ userId: account.id }).toArray();
    const expiring = lotsBefore.filter(lot => lot.source === 'controller');
    assert.equal(expiring.length, 2); assert.equal(expiring.reduce((sum, lot) => sum + lot.remaining, 0), 189);
    const expiryAt = new Date(Math.max(...expiring.map(lot => lot.expiresAt!.getTime())));
    const expire = () => withTransaction(async session => {
      const current = (await collections.atomicUsers(db).findOne({ _id: account.id }, { session }))!;
      await prepareCoinWallet(db, current, session, expiryAt);
    });
    await Promise.all([expire(), expire()]);
    wallet = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    assert.equal(wallet.coins, 5); assert.equal(wallet.energy, 50); assert.equal(wallet.historySequence, 60);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 50);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, reason: 'coin_expired' }), 2);
    const originalOperations = await collections.coinOperations(db).find({ userId: account.id }).sort({ _id: 1 }).toArray();
    // Valid one-energy grants use the real Controller route; sequences evict even future-dated expiry events.
    for (let i = 0; i < 60; i++) assert.equal((await adjust(0, randomUUID(), 1)).status, 200);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 50);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, reason: 'coin_expired' }), 0);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id, kind: { $in: ['spend', 'convert', 'purchase', 'daily_grant'] } }), 0);
    const beforeReplay = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    assert.equal(beforeReplay.energy, 110);
    const lotsAtReplay = await collections.coinLots(db).find({ userId: account.id }).sort({ _id: 1 }).toArray();
    const commands = writes;
    for (const id of creditIds) assert.equal((await adjust(100, id)).status, 200);
    await Promise.all([energyConvert(db, account.id, 1, convertId), energyConvert(db, account.id, 1, convertId)]);
    await energyUpgradeNoteLimit(db, account.id, 30, capacityId);
    for (let i = 0; i < 2; i++) {
      assert.equal((await push(successfulRows, account.token, successId, 'instant')).status, 200);
      const replay = await push(failedRows, account.token, failureId, 'instant');
      assert.equal(replay.status, 502);
      assert.deepEqual(await replay.json(), failedReceipt);
    }
    await Promise.all([expire(), expire()]);
    await energyGrantDaily(db, account.id); // No new grant is due.
    const afterReplay = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    assert.deepEqual(afterReplay, beforeReplay);
    assert.equal(writes, commands);
    assert.deepEqual(await collections.coinLots(db).find({ userId: account.id }).sort({ _id: 1 }).toArray(), lotsAtReplay);
    for (const operation of originalOperations) assert.deepEqual(await collections.coinOperations(db).findOne({ _id: operation._id }), operation);
    const totals = await readRetainedLedgerStatistics(db, account.id, Date.now());
    assert.equal(totals.ledger_by_kind.spend, 2); assert.equal(totals.ledger_by_kind.convert, 1);
    assert.equal(totals.ledger_by_kind.purchase, 1); assert.equal(totals.ledger_by_kind.daily_grant, 1);
    assert.equal(totals.energy_spent_24h, 20); assert.equal(totals.coins_granted_24h, 205);
    assert.equal(afterReplay.historySequence, 120);
    assert.equal((await collections.coinLots(db).findOne({ userId: account.id, source: 'legacy' }))!.remaining, 5);
    const state = await request('/energy', 'GET', undefined, account.token);
    assert.equal(state.status, 200);
    const body = await state.json() as { history: unknown[] };
    assert.equal(body.history.length, 50);
  });

  await t.test('migration racing a legacy wallet snapshot retries before appending and preserves the credit', async () => {
    const { initializeLedgerSequence } = await import('../src/lib/ledgerSequence');
    const { archiveLedgerBatch, readRetainedLedgerStatistics } = await import('../src/lib/ledgerRetention');
    const { energyHistory } = await import('../src/lib/energy');
    const fixture = async () => {
      const account = await user();
      await collections.energyLedger(db).deleteMany({ userId: account.id });
      await collections.energyLedger(db).insertMany(Array.from({ length: 50 }, () => ({ _id: randomUUID(),
        userId: account.id, kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0,
        resultingCoins: 5, resultingEnergy: 0, note: 'Migration race fixture', createdAt: new Date(Date.now() - 1000) })));
      return account;
    };
    const account = await fixture();
    let attempts = 0, signalRead!: () => void, releaseWrite!: () => void;
    const reachedRead = new Promise<void>(resolve => { signalRead = resolve; });
    const canWrite = new Promise<void>(resolve => { releaseWrite = resolve; });
    const markers: (number | undefined)[] = [];
    const writeId = randomUUID();
    const writing = withTransaction(async session => {
      attempts++;
      const snapshot = (await collections.atomicUsers(db).findOne({ _id: account.id }, { session }))!;
      markers.push(snapshot.historyRetentionVersion);
      if (attempts === 1) { signalRead(); await canWrite; }
      const changed = (await collections.atomicUsers(db).findOneAndUpdate({ _id: account.id },
        { $inc: { coins: 1 } }, { session, returnDocument: 'after' }))!;
      await appendLedger(db, session, { _id: writeId, userId: account.id, kind: 'admin_adjust', coinsDelta: 1,
        energyDelta: 0, resultingCoins: changed.coins, resultingEnergy: changed.energy,
        note: 'Credit crossing migration', createdAt: new Date() }, snapshot);
    });
    // Attach a handler immediately, so a setup failure cannot leave the read gate waiting indefinitely.
    let writeError: unknown;
    void writing.catch(error => { writeError = error; signalRead(); });
    try {
      await reachedRead;
      if (writeError) throw writeError;
      await withTransaction(session => initializeLedgerSequence(db, account.id, session));
    } finally { releaseWrite(); await writing; }
    assert.ok(attempts >= 2, 'stale wallet transaction must retry');
    assert.equal(markers[0], undefined);
    assert.ok(markers.slice(1).every(marker => marker === 1));
    const wallet = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
    assert.equal(wallet.coins, 6); assert.equal(wallet.historySequence, 51);
    const history = await energyHistory(db, account.id);
    assert.equal(history.length, 50); assert.equal(history[0]._id, writeId);
    const totals = await readRetainedLedgerStatistics(db, account.id, Date.now());
    assert.equal(totals.ledger_by_kind.admin_adjust, 51); assert.equal(totals.coins_granted_24h, 1);

    // Opposite ordering: the legacy writer commits first. Migration refuses 51 rows and requires final cleanup.
    const earlier = await fixture(), earlierId = randomUUID();
    await withTransaction(async session => {
      const snapshot = (await collections.atomicUsers(db).findOne({ _id: earlier.id }, { session }))!;
      await collections.atomicUsers(db).updateOne({ _id: earlier.id }, { $inc: { coins: 1 } }, { session });
      await appendLedger(db, session, { _id: earlierId, userId: earlier.id, kind: 'admin_adjust', coinsDelta: 1,
        energyDelta: 0, resultingCoins: 6, resultingEnergy: 0, note: 'Credit before migration', createdAt: new Date() }, snapshot);
    });
    const beforeMigration = await collections.atomicUsers(db).findOne({ _id: earlier.id });
    await assert.rejects(() => withTransaction(session => initializeLedgerSequence(db, earlier.id, session)), /migration_required/);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: earlier.id }), beforeMigration);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: earlier.id }), 51);
    await withTransaction(async session => {
      await archiveLedgerBatch(db, earlier.id, session, Date.now());
      await initializeLedgerSequence(db, earlier.id, session);
    });
    const migrated = (await collections.atomicUsers(db).findOne({ _id: earlier.id }))!;
    assert.equal(migrated.coins, 6); assert.equal(migrated.historySequence, 50);
    const laterHistory = await energyHistory(db, earlier.id);
    assert.equal(laterHistory.length, 50); assert.equal(laterHistory[0]._id, earlierId);
    const laterTotals = await readRetainedLedgerStatistics(db, earlier.id, Date.now());
    assert.equal(laterTotals.ledger_by_kind.admin_adjust, 51); assert.equal(laterTotals.coins_granted_24h, 1);
  });

  await t.test('initialization refuses partial wallet sequence metadata without resetting it', async () => {
    const { initializeLedgerSequence } = await import('../src/lib/ledgerSequence');
    for (const fields of [{ historySequence: 12 }, { historyRetentionVersion: 2 }]) {
      const account = await user();
      // Deliberately bypass the type contract to model interrupted/manual historical metadata.
      await db.collection('atomic_users').updateOne({ _id: account.id } as any, { $set: fields });
      const beforeWallet = await collections.atomicUsers(db).findOne({ _id: account.id });
      const beforeRows = await collections.energyLedger(db).find({ userId: account.id }).toArray();
      await assert.rejects(() => withTransaction(session => initializeLedgerSequence(db, account.id, session)), /partial_sequence_migration/);
      assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: account.id }), beforeWallet);
      assert.deepEqual(await collections.energyLedger(db).find({ userId: account.id }).toArray(), beforeRows);
      // Restore only the deliberately injected fixture metadata after proving refusal and rollback.
      await db.collection('atomic_users').updateOne({ _id: account.id } as any,
        { $unset: { historySequence: '', historyRetentionVersion: '' } });
    }
  });

  await t.test('disposable sequence index removes sorting and preserves legacy and active history', async () => {
    const { archiveLedgerBatch } = await import('../src/lib/ledgerRetention');
    const account = await user(), legacy = await user(), col = collections.energyLedger(db), at = new Date();
    await col.deleteMany({ userId: account.id });
    const activeRows = Array.from({ length: 51 }, (_, index) => ({ _id: randomUUID(), userId: account.id,
      kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0, resultingCoins: 5, resultingEnergy: 0,
      historySequence: index + 1, note: 'Synthetic sequence index fixture', createdAt: at }));
    await col.insertMany(activeRows);
    await collections.atomicUsers(db).updateOne({ _id: account.id },
      { $set: { historyRetentionVersion: 1, historySequence: 51 } });
    const legacyRows = Array.from({ length: 2000 }, () => ({ _id: randomUUID(), userId: legacy.id,
      kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0, resultingCoins: 5, resultingEnergy: 0,
      note: 'Unsequenced index compatibility fixture', createdAt: at }));
    await col.insertMany(legacyRows);
    const legacyBefore = await col.countDocuments({ userId: legacy.id });
    const visible = () => col.find({ userId: account.id }).sort({ historySequence: -1 }).limit(50);
    const eviction = () => col.find({ userId: account.id }).sort({ historySequence: -1 }).skip(50).limit(100);
    const before = await visible().explain('executionStats');
    assert.ok(JSON.stringify(before.queryPlanner.winningPlan).includes('"stage":"SORT"'));
    const indexName = 'fixture_ledger_sequence_order';
    // Non-unique full index keeps unsequenced legacy rows valid and supports the integrity-checking owner query.
    // Wallet serialization and contiguous-tail validation enforce sequence uniqueness for supported writers.
    await col.createIndex({ userId: 1, historySequence: -1 }, { name: indexName });
    try {
      const after = await visible().explain('executionStats');
      assert.equal(after.executionStats.nReturned, 50);
      assert.ok(after.executionStats.totalKeysExamined <= 51);
      assert.ok(after.executionStats.totalDocsExamined <= 50);
      assert.equal(JSON.stringify(after.queryPlanner.winningPlan).includes('"stage":"SORT"'), false);
      const cleanup = await eviction().explain('executionStats');
      assert.equal(cleanup.executionStats.nReturned, 1);
      assert.ok(cleanup.executionStats.totalKeysExamined <= 52);
      assert.ok(cleanup.executionStats.totalDocsExamined <= 51);
      assert.equal(JSON.stringify(cleanup.queryPlanner.winningPlan).includes('"stage":"SORT"'), false);
      assert.deepEqual((await visible().toArray()).map(row => row.historySequence),
        Array.from({ length: 50 }, (_, index) => 51 - index));
      assert.equal(await withTransaction(session => archiveLedgerBatch(db, account.id, session, Date.now())), 1);
      assert.equal(await col.countDocuments({ userId: account.id }), 50);
      assert.equal(await col.findOne({ _id: activeRows[0]._id }), null);
      assert.equal(await col.countDocuments({ userId: legacy.id }), legacyBefore);
      const commandsBefore = mongoCommands.started;
      const response = await request('/admin/energy', 'POST', { user_id: account.id, coins_delta: 0,
        energy_delta: 1, request_id: randomUUID() }, undefined, 'test-admin-key');
      const commands = mongoCommands.started - commandsBefore;
      assert.equal(response.status, 200);
      assert.ok(commands <= 40, 'active grant command guard; this is not a latency target');
      console.log(`ordered-retention fixture commands: ${commands}`);
      assert.equal(await col.countDocuments({ userId: account.id }), 50);
      const wallet = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
      assert.equal(wallet.historySequence, 52); assert.equal(wallet.energy, 1);
      assert.deepEqual((await visible().toArray()).map(row => row.historySequence),
        Array.from({ length: 50 }, (_, index) => 52 - index));
      assert.equal(await col.countDocuments({ userId: legacy.id }), legacyBefore);
    } finally { await col.dropIndex(indexName); }
  });

  await t.test('ordered migration commits final cleanup, backfill and checkpoint together across failures', async () => {
    const { rehearseLedgerMigration } = await import('./ledgerMigrationHarness');
    const { readRetainedLedgerStatistics } = await import('../src/lib/ledgerRetention');
    const accounts = [await user(), await user()], at = Date.now();
    for (const [index, account] of accounts.entries()) {
      await collections.energyLedger(db).deleteMany({ userId: account.id });
      await collections.energyLedger(db).insertMany(Array.from({ length: index === 0 ? 151 : 150 }, () => ({
        _id: randomUUID(), userId: account.id, kind: 'admin_adjust' as const, coinsDelta: 0, energyDelta: 0,
        resultingCoins: 5, resultingEnergy: 0, note: 'Ordered migration fixture', createdAt: new Date(at - 1000),
      })));
    }
    const options = { expectedDatabase: databaseName, runId: randomUUID(), users: accounts.map(account => account.id),
      asOf: at, batchBudget: 1, initializeSequences: true };
    await assert.rejects(() => rehearseLedgerMigration(db, { ...options,
      afterCommit: async () => { throw new Error('fixture_lost_cleanup_response'); } }), /lost_cleanup_response/);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: accounts[0].id }), 51);
    assert.equal((await collections.atomicUsers(db).findOne({ _id: accounts[0].id }))!.historyRetentionVersion, undefined);
    assert.equal((await request('/admin/energy', 'POST', { user_id: accounts[0].id, coins_delta: 0,
      energy_delta: 1, request_id: randomUUID() }, undefined, 'test-admin-key')).status, 200);
    const totals = await Promise.all(accounts.map(account => readRetainedLedgerStatistics(db, account.id, at)));
    const checkpoint = await db.collection('test_ledger_migration_progress').findOne({ _id: options.runId } as any);
    const wallet = await collections.atomicUsers(db).findOne({ _id: accounts[0].id });
    const rows = await collections.energyLedger(db).find({ userId: accounts[0].id }).sort({ _id: 1 }).toArray();
    assert.equal(rows.length, 52);
    await assert.rejects(() => rehearseLedgerMigration(db, { ...options, initializeSequences: false }), /plan_mismatch/);
    const failingDb = new Proxy(db, {
      get(target, property) {
        if (property === 'collection') return (name: string) => {
          const collection = target.collection(name);
          return new Proxy(collection, {
            get(current, method) {
              if (name === 'energy_ledger' && method === 'updateOne') return async (...args: any[]) => {
                const result = await (current.updateOne as any)(...args);
                if (args[0].userId === accounts[0].id && args[1].$set?.historySequence) {
                  throw new Error('fixture_abort_during_backfill');
                }
                return result;
              };
              const value = Reflect.get(current, method);
              return typeof value === 'function' ? value.bind(current) : value;
            },
          });
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Db;
    await assert.rejects(() => rehearseLedgerMigration(failingDb, options), /abort_during_backfill/);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: accounts[0].id }), wallet);
    assert.deepEqual(await collections.energyLedger(db).find({ userId: accounts[0].id }).sort({ _id: 1 }).toArray(), rows);
    assert.deepEqual(await db.collection('test_ledger_migration_progress').findOne({ _id: options.runId } as any), checkpoint);
    assert.deepEqual(await readRetainedLedgerStatistics(db, accounts[0].id, at), totals[0]);
    await assert.rejects(() => rehearseLedgerMigration(db, { ...options,
      afterCommit: async () => { throw new Error('fixture_lost_activation_response'); } }), /lost_activation_response/);
    assert.equal((await collections.atomicUsers(db).findOne({ _id: accounts[0].id }))!.historyRetentionVersion, 1);
    assert.equal((await db.collection('test_ledger_migration_progress').findOne({ _id: options.runId } as any))!.accountOffset, 1);
    await Promise.all([rehearseLedgerMigration(db, { ...options, batchBudget: 3 }),
      rehearseLedgerMigration(db, { ...options, batchBudget: 3 })]);
    const completed = await rehearseLedgerMigration(db, options);
    assert.equal(completed.completed, true); assert.equal(completed.removed, 202);
    for (const [index, account] of accounts.entries()) {
      const current = (await collections.atomicUsers(db).findOne({ _id: account.id }))!;
      assert.equal(current.historyRetentionVersion, 1); assert.equal(current.historySequence, 50);
      assert.equal(current.coins, 5); assert.equal(current.energy, index === 0 ? 1 : 0);
      assert.equal(await collections.energyLedger(db).countDocuments({ userId: account.id }), 50);
      assert.deepEqual(await readRetainedLedgerStatistics(db, account.id, at), totals[index]);
    }
    const doneWallet = await collections.atomicUsers(db).findOne({ _id: accounts[0].id });
    assert.deepEqual(await rehearseLedgerMigration(db, options), completed);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: accounts[0].id }), doneWallet);
    assert.equal((await request('/admin/energy', 'POST', { user_id: accounts[0].id, coins_delta: 0,
      energy_delta: 1, request_id: randomUUID() }, undefined, 'test-admin-key')).status, 200);
    const next = (await collections.atomicUsers(db).findOne({ _id: accounts[0].id }))!;
    assert.equal(next.energy, 2); assert.equal(next.historySequence, 51);
    assert.equal(await collections.energyLedger(db).countDocuments({ userId: accounts[0].id }), 50);
    assert.deepEqual(await rehearseLedgerMigration(db, options), completed);
    assert.deepEqual(await collections.atomicUsers(db).findOne({ _id: accounts[0].id }), next);
  });


});
