import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { MongoClient, type AnyBulkWriteOperation, type ClientSession, type Db } from 'mongodb';
import type { NoteDoc } from '../src/db/collections.js';
import type { SyncOperation } from '../src/lib/syncOperation.js';
import type { BrowserStore } from '../src/db/browserStore.js';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/never_connect';
delete process.env.ATOMIC_BROWSER_ENABLED;
process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
const { encryptToken } = await import('../src/lib/crypto.js');
const { fingerprintOf } = await import('../src/lib/syncFingerprint.js');
const { noteContentHash } = await import('../src/lib/contentHash.js');
const { createBrowserIntegration } = await import('../src/routes/browser.js');
const { readBrowserConfig, MAX_API_BODY_BYTES, DELEGATION_WINDOW_MS } = await import('../src/lib/browserDelegation.js');
const { default: server } = await import('../src/app.js');
const { createNotesRoute } = await import('../src/routes/notes.js');
const { registerErrorHandler } = await import('../src/middleware/errorHandler.js');

const owner = randomUUID();
const otherOwner = randomUUID();
const binding = randomBytes(32).toString('base64url');
const otherBinding = randomBytes(32).toString('base64url');
const key = randomBytes(32);
const config = {
  key, origin: 'https://browser.example', clientId: 'synthetic-client',
  redirectUri: 'https://central.example/api/auth/callback',
  pilotEmailDigest: '1'.repeat(64),
};
const prefix = 'https://central.example/api/browser';
const emptyPush = JSON.stringify({ rows: [], requestId: randomUUID() });
const created = '2026-12-14T00:00:00.000Z';
const updated = '2026-12-15T00:00:00.000Z';
const plainRow = (id: string) => ({ id, kind: 'text', title: 'fixture', body: '', items: [], pinned: false,
  deleted: false, created_at: created, enc_v: 0, payload: null, base_version: 2 });

function fixture() {
  let clock = Date.now();
  let indexed = true;
  let challenge: string | null = null;
  const nonces = new Set<string>();
  const states = new Map<string, { bindingHash: string; origin: string; expiresAt: Date }>();
  const tickets = new Map<string, { bindingHash: string; origin: string; ownerId: string; expiresAt: Date }>();
  const sessions = new Map<string, string>();
  const exchanges: string[] = [];
  const dbCalls: string[] = [];
  const protectedId = randomUUID();
  const plainId = randomUUID();
  const dates = { createdAt: new Date(created), updatedAt: new Date(updated) };
  const protectedDoc = { _id: protectedId, userId: owner, encV: 1, localVersion: 4, kind: 'todo',
    pinned: true, important: true, deleted: true, syncSequence: 3, ...dates };
  const plainDoc: NoteDoc = { _id: plainId, userId: owner, encV: 0, localVersion: 2, kind: 'text',
    pinned: false, deleted: false, syncSequence: 4, driveFileId: 'synthetic-plain-file',
    contentHash: noteContentHash(plainRow(plainId)), folderId: null, syncStatus: 'synced',
    driveRevisionId: null, lastSyncedAt: null, ...dates };
  let plainDriveContent: Record<string, unknown> = {
    version: 1, id: plainId, kind: 'text', title: 'fixture', body: '', encV: 0,
    createdAt: created, updatedAt: updated,
  };
  const operations = new Map<string, SyncOperation>();
  let noteCount = 0;
  let lockHeld = false;
  let allowDriveWrites = false;
  let standardDebits = 0;
  let rejectRefusalWrite = false;
  let rejectNextMetadataWrite = false;
  const refusalCounters = new Map<string, number>();
  let sequence = 4;
  const savedNotes: NoteDoc[] = [];
  const driveWrites: string[] = [];
  let lastStandardSyncAt: Date | null = null;
  let includePlain = false;
  const driveReads: string[] = [];
  const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
  const store: BrowserStore = {
    async ready() { return indexed; },
    async claimNonce(nonce) {
      if (nonces.has(nonce)) return false;
      nonces.add(nonce);
      return true;
    },
    async saveState(state, binding, origin, expiresAt) {
      states.set(state, { bindingHash: digest(binding), origin, expiresAt });
    },
    async consumeState(state, origin, now) {
      const value = states.get(state);
      if (value?.origin !== origin || value.expiresAt <= now) return null;
      states.delete(state);
      return value;
    },
    async saveHandoff(ticket, bindingHash, origin, ownerId, expiresAt) {
      tickets.set(ticket, { bindingHash, origin, ownerId, expiresAt });
    },
    async consumeHandoff(ticket, binding, origin, now) {
      const value = tickets.get(ticket);
      if (value?.origin !== origin || value.expiresAt <= now || value.bindingHash !== digest(binding)) return null;
      tickets.delete(ticket);
      return value;
    },
    async createSession(token, ownerId) { sessions.set(token, ownerId); },
    async readOwner(token) { return sessions.get(token) ?? null; },
    async touchSession(token) { return sessions.get(token) ?? null; },
    async revokeSession(token, ownerId) {
      return sessions.get(token) === ownerId && sessions.delete(token);
    },
  };
  const app = new Hono().basePath('/api');
  registerErrorHandler(app);
  const inputs: Parameters<typeof createBrowserIntegration>[0] = {
    config, getStore: async () => store, now: () => new Date(clock),
    googleAuthUrl(state, codeChallenge) {
      challenge = codeChallenge;
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({ state, client_id: config.clientId, response_type: 'code',
        redirect_uri: config.redirectUri, code_challenge: codeChallenge, code_challenge_method: 'S256' }).toString();
      return url.toString();
    },
    async googleOwner(code, verifier) {
      assert.equal(digest(verifier), challenge);
      exchanges.push(code);
      if (code === 'synthetic-provider-failure') throw new Error('private provider details');
      return owner;
    },
    drive: {
      createNoteFile: async (_access, _refresh, _parent, name) => {
        assert.ok(allowDriveWrites && lockHeld);
        driveWrites.push(name);
        return { id: 'synthetic-drive-file-' + driveWrites.length };
      },
      updateNoteFile: async (_access, _refresh, id, content) => {
        assert.ok(allowDriveWrites && lockHeld);
        assert.equal(id, plainDoc.driveFileId);
        driveWrites.push(id);
        plainDriveContent = { ...content };
        return { id, headRevisionId: 'synthetic-revision-' + driveWrites.length };
      },
      deleteNoteFile: async () => { assert.fail('unexpected Drive delete'); },
      getNoteFileContent: async (_access, _refresh, id) => {
        driveReads.push(id);
        assert.equal(id, plainDoc.driveFileId);
        return plainDriveContent;
      },
    },
    notesDb: async () => ({
      collection(name: string) {
        dbCalls.push(name);
        if (name === 'vaults') return {findOne: async () => null};
        if (name === 'operation_locks') return {
          updateOne: async () => {
            assert.equal(lockHeld, false);
            lockHeld = true;
            return { upsertedCount: 1 };
          },
          deleteOne: async () => {
            assert.equal(lockHeld, true);
            lockHeld = false;
            return { deletedCount: 1 };
          },
        };
        if (name === 'sync_counters') return {
          findOne: async (filter: unknown) => {
            assert.deepEqual(filter, { _id: owner });
            return { value: sequence };
          },
          findOneAndUpdate: async (_filter: unknown, update: { $inc: { value: number } }) => {
            sequence += update.$inc.value;
            return { value: sequence };
          },
        };
        if (name === 'google_accounts') return {
          findOne: async (filter: unknown) => {
            assert.deepEqual(filter, { userId: owner });
            return { encryptedAccessToken: encryptToken('synthetic-access'),
              encryptedRefreshToken: encryptToken('synthetic-refresh'), tokenExpiry: new Date(Date.now() + 3_600_000),
              driveRootFolderId: 'synthetic-root' };
          },
        };
        if (name === 'atomic_users') return {
          findOne: async () => ({ _id: owner, lastStandardSyncAt, lastDailyGrantAt: new Date(), noteLimit: 2,
            energy: 10, coins: 0 }),
          updateOne: async () => { standardDebits++; },
        };
        if (name === 'energy_ledger') return { insertOne: async () => ({ acknowledged: true }) };
        if (name === 'logs') return { insertOne: async () => ({ acknowledged: true }) };
        if (name === 'browser_security') return {
          updateOne: async (filter: { _id: string; count: { $lt: number } }, _update: unknown,
            options: { upsert?: boolean }) => {
            assert.equal(lockHeld, true);
            const count = refusalCounters.get(filter._id) ?? 0;
            if (count < filter.count.$lt) {
              refusalCounters.set(filter._id, count + 1);
              return count === 0 ? { upsertedCount: 1 } : { matchedCount: 1 };
            }
            if (options.upsert) throw Object.assign(new Error('duplicate'), { code: 11000 });
            return { matchedCount: 0 };
          },
        };
        if (name === 'sync_operations') return {
          findOne: async (filter: { _id: string }, options?: { readConcern?: string }) => {
            if (options?.readConcern) assert.equal(options.readConcern, 'majority');
            return operations.has(filter._id) ? structuredClone(operations.get(filter._id)!) : null;
          },
          find: () => ({ toArray: async () => [] }),
          insertOne: async (operation: SyncOperation, options: unknown) => {
            assert.equal(lockHeld, true);
            if (operation.quotaRefusal) {
              assert.deepEqual(options, { writeConcern: { w: 'majority' } });
              if (rejectRefusalWrite) throw new Error('synthetic quota receipt write failure');
            }
            assert.equal(operations.has(operation._id), false);
            operations.set(operation._id, structuredClone(operation));
          },
          updateOne: async (filter: { _id: string }, update: { $push?: {
            results: SyncOperation['results'][number] | { $each: SyncOperation['results'] } };
            $set?: Pick<SyncOperation, 'results' | 'status' | 'refunded'> }) => {
            const operation = operations.get(filter._id);
            assert.ok(operation && operation.status === 'pending');
            if (update.$push) {
              const { results } = update.$push;
              operation.results.push(...('$each' in results ? results.$each : [results]));
            }
            if (update.$set) Object.assign(operation, update.$set);
            return { matchedCount: 1 };
          },
        };
        assert.equal(name, 'notes');
        return {
          bulkWrite: async (operations: AnyBulkWriteOperation<NoteDoc>[]) => {
            if (rejectNextMetadataWrite) {
              rejectNextMetadataWrite = false;
              sequence -= operations.length; // The failed transaction also rolls back sequence allocation.
              throw new Error('synthetic metadata rejection');
            }
            for (const operation of operations) {
              if ('updateOne' in operation) {
                const { filter, update } = operation.updateOne;
                assert.deepEqual(filter, { _id: plainId, userId: owner });
                assert.ok(!Array.isArray(update));
                Object.assign(plainDoc, update.$set);
                assert.deepEqual(update.$inc, { localVersion: 1 });
                plainDoc.localVersion++;
                continue;
              }
              assert.ok('insertOne' in operation);
              const document = operation.insertOne.document;
              assert.equal(typeof document._id, 'string');
              assert.ok(document._id);
              savedNotes.push({ ...document, _id: document._id });
              noteCount++;
            }
          },
          countDocuments: async (filter: unknown) => {
            assert.deepEqual(filter, { userId: owner, deleted: false });
            return noteCount;
          },
          find(filter: Record<string, unknown>) {
            if (filter._id) {
              const ids = (filter._id as { $in: string[] }).$in;
              return { toArray: async () => [protectedDoc, plainDoc, ...savedNotes].filter(doc => ids.includes(doc._id)) };
            }
            assert.equal(filter.userId, owner);
            assert.equal(filter.encV, undefined);
            const range = filter.syncSequence as { $gt?: number; $lte: number };
            const pullRows = includePlain ? [protectedDoc, plainDoc] : [protectedDoc];
            const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () =>
              pullRows.filter(doc => (doc.syncSequence ?? 0) > (range.$gt ?? -1) &&
                (doc.syncSequence ?? 0) <= range.$lte) };
            return cursor;
          },
        };
      },
    }) as unknown as Db,
  };
  const integration = createBrowserIntegration(inputs);
  app.route('/browser', integration.route);
  app.route('/notes', createNotesRoute(inputs.drive, {
    getDb: inputs.notesDb,
    auth: async (c, next) => { c.set('userId', owner); await next(); },
  }));
  app.get('/auth/callback', async c => await integration.callback(c) ?? c.json({ legacy: true }));
  function signed(path: string, method = 'GET', options: {
    token?: string; binding?: string; body?: string; timestamp?: number; nonce?: string;
  } = {}) {
    const { token = '', binding = '', body, timestamp = clock,
      nonce = randomBytes(16).toString('hex') } = options;
    const url = new URL(prefix + path);
    // Match browser-gateway/upstream.ts byte for byte, including the absence of browser-only headers.
    const hash = createHash('sha256').update(body ?? '').digest('hex');
    const message = [timestamp, nonce, method, url.pathname + url.search, hash, token, binding].join('\n');
    const headers = new Headers({
      'X-Atomic-Timestamp': String(timestamp), 'X-Atomic-Nonce': nonce,
      'X-Atomic-Signature': createHmac('sha256', key).update(message, 'utf8').digest('hex'),
    });
    if (token) headers.set('Authorization', 'Bearer ' + token);
    if (binding) headers.set('X-Atomic-Browser-Binding', binding);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return new Request(url, { method, headers, body });
  }
  async function login() {
    const response = await app.request(signed('/login', 'POST', { binding, body: '' }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return new URL((await response.json() as { url: string }).url);
  }
  function callback(state: string, code = 'synthetic-code', suffix = '') {
    return app.request(config.redirectUri + '?' + new URLSearchParams({ state, code }) + suffix);
  }
  async function establishSession() {
    const url = await login();
    const redirect = await callback(url.searchParams.get('state')!);
    const finish = new URL(redirect.headers.get('location')!);
    const response = await app.request(signed('/finish' + finish.search, 'GET', { binding }));
    assert.equal(response.status, 200);
    return (await response.json() as { token: string }).token;
  }
  function seedReceipt(requestId: string, rows: ReturnType<typeof plainRow>[], status: SyncOperation['status'],
    results: SyncOperation['results'] = []) {
    const _id = owner + ':' + requestId;
    operations.set(_id, { _id, userId: owner, fingerprint: fingerprintOf(rows, 'standard'), mode: 'standard',
      rowIds: rows.map(row => row.id), charged: 0, createdAt: new Date(),
      previousStandardAt: null, status, results, refunded: 0 });
  }
  return { app, signed, login, callback, establishSession, exchanges, dbCalls, protectedId, plainId, driveReads,
    seedReceipt, includePlain: () => { includePlain = true; }, useQuota: () => { noteCount = 2; },
    setNoteCount: (count: number) => { noteCount = count; },
    enableDriveWrites: () => { allowDriveWrites = true; },
    refuseWithoutStorage: () => { rejectRefusalWrite = true; },
    rejectMetadataOnce: () => { rejectNextMetadataWrite = true; },
    proof: (id: string) => ({ operation: operations.get(owner + ':' + id), driveWrites, savedNotes, standardDebits }),
    startCooldown: () => { lastStandardSyncAt = new Date(); },
    setClock: (time: number) => { clock = time; }, advance: (ms: number) => { clock += ms; }, removeIndexes: () => { indexed = false; } };
}

test('browser routes are absent by default and configuration accepts only the gateway origin and central callback', async () => {
  assert.equal((await server.request(prefix + '/ready')).status, 404);
  const env = {
    ATOMIC_BROWSER_ENABLED: 'true', ATOMIC_BROWSER_ORIGIN: config.origin,
    ATOMIC_BROWSER_DELEGATION_KEY: key.toString('hex'), MONGODB_URI: process.env.MONGODB_URI,
    ATOMIC_BROWSER_PILOT_EMAIL_SHA256: config.pilotEmailDigest,
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
    GOOGLE_CLIENT_ID: config.clientId, GOOGLE_CLIENT_SECRET: 'synthetic-client-secret',
    GOOGLE_REDIRECT_URI: config.redirectUri,
  };
  assert.deepEqual(readBrowserConfig(env), config);
  assert.equal(readBrowserConfig({ ...env, ATOMIC_BROWSER_PILOT_EMAIL_SHA256: 'invalid' }), null);
  assert.equal(readBrowserConfig({ ...env, ATOMIC_BROWSER_PILOT_EMAIL_SHA256: undefined }), null);
  assert.equal(readBrowserConfig({ ...env, ATOMIC_BROWSER_PILOT_EMAIL_SHA256: '1'.repeat(64) })?.pilotEmailDigest,
    '1'.repeat(64));
  for (const bad of [
    { ATOMIC_BROWSER_ENABLED: 'false' }, { ATOMIC_BROWSER_DELEGATION_KEY: 'bad' },
    { ATOMIC_BROWSER_ORIGIN: 'http://browser.example' }, { ATOMIC_BROWSER_ORIGIN: config.origin + '/' },
    { GOOGLE_REDIRECT_URI: config.redirectUri + '?next=x' },
  ]) assert.equal(readBrowserConfig({ ...env, ...bad }), null);
});

test('delegation enforces exact method, credentials, body, query, replay window and index readiness', async () => {
  const f = fixture();
  assert.equal((await f.app.request(prefix + '/ready')).status, 401);
  assert.equal((await f.app.request(f.signed('/ready'))).status, 200);
  const request = f.signed('/ready');
  const parallel = await Promise.all([f.app.request(request.clone()), f.app.request(request)]);
  assert.deepEqual(parallel.map(result => result.status).sort(), [200, 401]);
  const timestamp = Date.now();
  f.setClock(timestamp);
  for (const change of [-DELEGATION_WINDOW_MS, DELEGATION_WINDOW_MS]) {
    assert.equal((await f.app.request(f.signed('/ready', 'GET', { timestamp: timestamp + change }))).status, 401);
  }
  const signed = f.signed('/login', 'POST', { binding, body: '' });
  assert.equal((await f.app.request(new Request(signed.url, { method: 'POST', headers: signed.headers, body: 'x' }))).status, 401);
  assert.equal((await f.app.request(new Request(signed.url + '?extra=x', { method: 'POST', headers: signed.headers }))).status, 401);
  assert.equal((await f.app.request(f.signed('/ready', 'HEAD'))).status, 404);
  assert.equal((await f.app.request(f.signed('/login', 'POST', { binding, token: binding }))).status, 401);
  assert.equal((await f.app.request(f.signed('/notes/logout-attempt/complete', 'POST', { token: binding }))).status, 404);
  assert.equal((await f.app.request(f.signed('/notes/push', 'POST', { token: binding,
    body: 'x'.repeat(MAX_API_BODY_BYTES + 1) }))).status, 413);
  f.setClock(Date.now());
  f.removeIndexes();
  assert.equal((await f.app.request(f.signed('/ready'))).status, 503);
});

test('callback uses PKCE and single-use state; the ticket is origin- and cookie-bound and redeems once', async () => {
  const f = fixture();
  const login = await f.login();
  const state = login.searchParams.get('state')!;
  assert.match(login.searchParams.get('code_challenge')!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(login.searchParams.get('code_challenge_method'), 'S256');
  assert.equal((await f.callback(state, undefined, '&state=other')).status, 400);
  assert.equal((await f.callback(state, undefined, '&code=other')).status, 400);
  assert.equal((await f.callback(state, undefined, '&error=access_denied')).status, 400);
  assert.deepEqual(await (await f.callback('legacy-state')).json(), { legacy: true });

  const response = await f.callback(state);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const url = new URL(response.headers.get('location')!);
  assert.equal(url.origin, config.origin);
  assert.equal(url.pathname, '/api/browser/finish');
  assert.deepEqual([...url.searchParams.keys()], ['ticket']);
  assert.equal((await f.callback(state)).status, 400);
  assert.deepEqual(f.exchanges, ['synthetic-code']);
  const finish = '/finish' + url.search;
  assert.equal((await f.app.request(f.signed(finish, 'GET', { binding: otherBinding }))).status, 401);
  assert.equal((await f.app.request(f.signed(finish + '&ticket=' + binding, 'GET', { binding }))).status, 400);
  const responses = await Promise.all([1, 2].map(() => f.app.request(f.signed(finish, 'GET', { binding }))));
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 401]);
  const success = responses.find(result => result.ok)!;
  assert.equal(success.headers.get('set-cookie'), null);
  const { token } = await success.json() as { token: string };
  assert.deepEqual(await (await f.app.request(f.signed('/session', 'GET', { token }))).json(), { ownerId: owner });
});

test('expired state and handoff stay invalid before cleanup; provider failures are sanitized', async () => {
  const f = fixture();
  const expiredState = (await f.login()).searchParams.get('state')!;
  f.advance(10 * 60_000);
  assert.equal((await f.callback(expiredState)).status, 400);
  assert.equal(f.exchanges.length, 0);
  const failedState = (await f.login()).searchParams.get('state')!;
  const failure = await f.callback(failedState, 'synthetic-provider-failure');
  assert.equal(failure.status, 502);
  assert.deepEqual(await failure.json(), { error: 'google_login_failed' });
  const freshState = (await f.login()).searchParams.get('state')!;
  const redirect = await f.callback(freshState);
  f.advance(60_000);
  const finish = new URL(redirect.headers.get('location')!);
  assert.equal((await f.app.request(f.signed('/finish' + finish.search, 'GET', { binding }))).status, 401);
});

test('notes, rewards and logout require one signed expected owner and use the stored owner for scope', async () => {
  const f = fixture();
  const token = await f.establishSession();
  for (const [path, method, body] of [['/notes/pull', 'GET', undefined], ['/notes/push', 'POST', emptyPush],
    ['/rewards/redeem', 'POST', JSON.stringify({ code: 'c'.repeat(32) })],
    ['/rewards', 'GET', undefined], ['/rewards/claim', 'POST', JSON.stringify({ reward_id: randomUUID() })],
    ['/logout', 'POST', '']] as const) {
    for (const query of ['', '?owner=invalid', '?owner=' + owner + '&owner=' + owner]) {
      assert.equal((await f.app.request(f.signed(path + query, method, { token, body }))).status, 400);
    }
    const mismatch = await f.app.request(f.signed(path + '?owner=' + otherOwner, method, { token, body }));
    assert.equal(mismatch.status, 403);
    assert.deepEqual(await mismatch.json(), { error: 'owner_mismatch' });
  }
  assert.equal(f.dbCalls.length, 0);
  const query = '?owner=' + owner;
  const pull = await f.app.request(f.signed('/notes/pull' + query + '&after=1&encOnly=false', 'GET', { token }));
  assert.equal(pull.status, 200);
  const marker = { id: f.protectedId, version: 4, kind: 'todo', title: '', body: '', items: [],
    pinned: true, important: true, deleted: true, created_at: created, updated_at: updated,
    enc_v: 1, payload: null, protected: true };
  const { rows, nextCursor, hasMore } = await pull.json() as { rows: unknown[]; nextCursor: number; hasMore: boolean };
  assert.deepEqual({ rows, nextCursor, hasMore }, { rows: [marker], nextCursor: 4, hasMore: false });
  assert.deepEqual(f.driveReads, []);
  assert.equal(f.dbCalls.includes('google_accounts'), false);

  f.includePlain();
  const mixed = await f.app.request(f.signed('/notes/pull' + query + '&after=1&encOnly=true', 'GET', { token }));
  const mixedRows = (await mixed.json() as { rows: Record<string, unknown>[] }).rows;
  assert.deepEqual(mixedRows[0], marker);
  assert.equal(mixedRows[1].id, f.plainId);
  assert.equal(mixedRows[1].title, 'fixture');
  assert.deepEqual(f.driveReads, ['synthetic-plain-file']);

  const push = (body: object) => f.app.request(f.signed('/notes/push' + query, 'POST', {
    token, body: JSON.stringify({ requestId: randomUUID(), rows: [], ...body }),
  }));
  assert.deepEqual(await (await push({ userId: otherOwner })).json(), { ok: true, results: [] });
  assert.deepEqual(await (await push({ mode: 'instant' })).json(), { error: 'standard_mode_required' });
  assert.deepEqual(await (await push({ logoutAttemptId: randomUUID() })).json(), { error: 'standard_mode_required' });
  const authored = await push({ rows: [{ ...plainRow(f.protectedId), title: '', enc_v: 1,
    payload: 'synthetic-ciphertext' }] });
  assert.equal(authored.status, 403);
  assert.deepEqual(await authored.json(), { error: 'protected_note' });
  assert.deepEqual(await (await f.app.request(f.signed('/logout' + query, 'POST', { token, body: '' }))).json(),
    { ok: true });
  assert.equal((await f.app.request(f.signed('/session', 'GET', { token }))).status, 401);
});


test('processed receipts win after protection changes and pending mixed operations settle per row', async () => {
  const f = fixture();
  const token = await f.establishSession();
  const push = (requestId: string, rows: ReturnType<typeof plainRow>[]) => f.app.request(f.signed(
    '/notes/push?owner=' + owner, 'POST', { token, body: JSON.stringify({ requestId, rows }) },
  ));
  const protectedEdit = { ...plainRow(f.protectedId), base_version: 4, deleted: true };
  const completed = randomUUID();
  const success = { id: f.protectedId, ok: true, version: 3 };
  f.seedReceipt(completed, [protectedEdit], 'complete', [success]);
  const replay = await push(completed, [protectedEdit]);
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json() as { results: unknown[] }).results, [success]);
  assert.deepEqual(f.dbCalls, ['operation_locks', 'sync_operations']);
  const changed = await push(completed, [{ ...protectedEdit, title: 'different' }]);
  assert.equal(changed.status, 409);
  assert.deepEqual(await changed.json(), { error: 'sync_request_mismatch' });

  const pending = randomUUID();
  const batch = [protectedEdit, plainRow(f.plainId)];
  f.seedReceipt(pending, batch, 'pending');
  const mixed = await push(pending, batch);
  assert.equal(mixed.status, 502);
  const receipt = await mixed.json() as { results: unknown[] };
  assert.deepEqual(receipt.results, [
    { id: f.protectedId, ok: false, error: 'note_protected', version: 4 },
    { id: f.plainId, ok: true, version: 2, updated_at: updated, unchanged: true },
  ]);
  assert.deepEqual(await (await push(pending, batch)).json(), receipt);
  assert.deepEqual(f.driveReads, ['synthetic-plain-file']);
});

test('only a fresh quota refusal proves no rows committed; cooldown preserves the standard sync response', async () => {
  const f = fixture();
  const token = await f.establishSession();
  const row = plainRow(randomUUID());
  const push = (requestId: string, rows = [row]) => f.app.request(f.signed('/notes/push?owner=' + owner, 'POST', {
    token, body: JSON.stringify({ requestId, rows }),
  }));
  f.startCooldown();
  const cooldown = await push(randomUUID());
  assert.equal(cooldown.status, 429);
  const body = await cooldown.json() as { retry_after_seconds: number };
  assert.deepEqual(body, { error: 'sync_cooldown', retry_after_seconds: body.retry_after_seconds });
  assert.ok(body.retry_after_seconds > 0 && body.retry_after_seconds <= 3600);
  assert.equal(cooldown.headers.get('retry-after'), String(body.retry_after_seconds));

  f.useQuota();
  const refusal = await push(randomUUID());
  assert.equal(refusal.status, 409);
  assert.deepEqual(await refusal.json(), { error: 'note_limit_reached', limit: 2, noRowsCommitted: true, availableSlots: 0 });
  const pendingId = randomUUID();
  const committed = { id: f.plainId, ok: true, version: 2 };
  const rows = [plainRow(f.plainId), row];
  f.seedReceipt(pendingId, rows, 'pending', [committed]);
  const resumed = await push(pendingId, rows);
  assert.equal(resumed.status, 502);
  const settled = await resumed.json();
  assert.deepEqual(settled, { error: 'note_sync_failed', ok: false, results: [
    committed, { id: row.id, ok: false, error: 'note_write_failed' },
  ], charged: 0, refunded: 0 });
  assert.deepEqual(await (await push(pendingId, rows)).json(), settled);
  assert.deepEqual(f.driveReads, []);
  const mobile = await f.app.request('/api/notes/push', { method: 'POST',
    body: JSON.stringify({ requestId: randomUUID(), rows: [row] }) });
  assert.equal(mobile.status, 409);
  assert.deepEqual(await mobile.json(), { error: 'note_limit_reached', limit: 2 });
});

function mockMongoTransactions(t: TestContext) {
  t.mock.method(MongoClient.prototype, 'connect', async function (this: MongoClient) { return this; });
  t.mock.method(MongoClient.prototype, 'startSession', () => {
    const session = { withTransaction: async (run: (session: ClientSession) => Promise<unknown>) => run(session as ClientSession),
      inTransaction: () => true, endSession: async () => {} };
    return session;
  });
}

test('quota refusal creation is capped, but stored and frozen requests can still be retried', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(created) });
  mockMongoTransactions(t);
  const f = fixture();
  const token = await f.establishSession();
  const rows = [plainRow(randomUUID()), plainRow(randomUUID())];
  const refusedId = randomUUID();
  const push = (requestId: string, batch = rows) => f.app.request(f.signed('/notes/push?owner=' + owner, 'POST', {
    token, body: JSON.stringify({ requestId, rows: batch }),
  }));

  // Only one of two new drafts fits. The frozen ID must remain refused when both fit.
  f.setNoteCount(1);
  const first = await push(refusedId);
  const refusal = { error: 'note_limit_reached', limit: 2, availableSlots: 1, noRowsCommitted: true };
  assert.equal(first.status, 409);
  assert.deepEqual(await first.json(), refusal);
  const proof = f.proof(refusedId);
  assert.equal(proof.operation?.status, 'complete');
  assert.equal(proof.operation?.fingerprint, fingerprintOf(rows, 'standard'));
  assert.equal(proof.operation?.charged, 0);
  assert.deepEqual(proof.operation?.results, []);
  assert.equal(proof.standardDebits, 0);
  assert.equal(proof.driveWrites.length, 0);

  for (let i = 0; i < 3; i++) assert.equal((await push(randomUUID())).status, 409);
  const frozenId = randomUUID();
  const throttled = await push(frozenId);
  assert.equal(throttled.status, 429);
  const wait = Number(throttled.headers.get('retry-after'));
  assert.ok(wait > 0 && wait <= 900);
  assert.deepEqual(await throttled.json(), { error: 'quota_refusal_rate_limited', retry_after_seconds: wait });
  assert.deepEqual(f.proof(frozenId), { operation: undefined, driveWrites: [], savedNotes: [], standardDebits: 0 });

  f.dbCalls.length = 0;
  const replay = await push(refusedId);
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), refusal);
  assert.deepEqual(f.dbCalls, ['operation_locks', 'sync_operations']);
  const collision = await push(refusedId, rows.slice(0, 1));
  assert.equal(collision.status, 409);
  assert.deepEqual(await collision.json(), { error: 'sync_request_mismatch' });
  assert.equal(f.proof(refusedId).standardDebits, 0);
  assert.equal(f.proof(refusedId).driveWrites.length, 0);

  f.setNoteCount(0);
  f.enableDriveWrites();
  const admitted = await push(frozenId);
  assert.equal(admitted.status, 200);
  assert.deepEqual(f.proof(frozenId).savedNotes.map(note => note._id), rows.map(row => row.id));
  assert.equal(f.proof(frozenId).driveWrites.length, 2);
  assert.equal(f.proof(frozenId).standardDebits, 1);
  assert.equal(f.proof(frozenId).operation?.status, 'complete');
  assert.deepEqual(await (await push(refusedId)).json(), refusal);
});

test('a failed quota receipt write emits no terminal guarantee', async () => {
  const f = fixture();
  const token = await f.establishSession();
  const id = randomUUID();
  f.useQuota();
  f.refuseWithoutStorage();
  const response = await f.app.request(f.signed('/notes/push?owner=' + owner, 'POST', {
    token, body: JSON.stringify({ requestId: id, rows: [plainRow(randomUUID())] }),
  }));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'internal_error' });
  assert.equal(f.proof(id).operation, undefined);
  assert.equal(f.proof(id).standardDebits, 0);
  assert.deepEqual(f.proof(id).driveWrites, []);
});

for (const reverted of [false, true]) {
  const title = reverted ? 'a browser push repairs reverted content after an interrupted Drive overwrite'
    : 'a browser pull identifies an interrupted note without content and a fresh push repairs its existing revision';
  test(title, async t => {
    mockMongoTransactions(t);
    const f = fixture();
    const token = await f.establishSession();
    f.includePlain();
    f.enableDriveWrites();
    f.rejectMetadataOnce();
    const row = { ...plainRow(f.plainId), body: 'synthetic edit accepted by Drive' };
    const requestId = randomUUID();
    f.seedReceipt(requestId, [row], 'pending');
    const push = (id: string, draft = row) => f.app.request(f.signed('/notes/push?owner=' + owner, 'POST', {
      token, body: JSON.stringify({ requestId: id, rows: [draft] }),
    }));
    const pull = (expectedOwner = owner) =>
      f.app.request(f.signed('/notes/pull?owner=' + expectedOwner + '&after=3', 'GET', { token }));

    const failed = await push(requestId);
    assert.equal(failed.status, 502);
    const receipt = await failed.json();
    assert.deepEqual(receipt, { error: 'note_sync_failed', ok: false, results: [
      { id: f.plainId, ok: false, error: 'note_write_failed' },
    ], charged: 0, refunded: 0 });

    const mismatch = await pull();
    assert.equal(mismatch.status, 409);
    assert.deepEqual(await mismatch.json(), { error: 'note_content_mismatch', noteId: f.plainId, version: 2 });
    const foreign = await pull(otherOwner);
    assert.equal(foreign.status, 403);
    assert.deepEqual(await foreign.json(), { error: 'owner_mismatch' });
    const native = await f.app.request('/api/notes/pull?after=3');
    assert.equal(native.status, 409);
    assert.deepEqual(await native.json(), { error: 'note_content_mismatch' });

    assert.deepEqual(await (await push(requestId)).json(), receipt);
    assert.deepEqual(f.proof(requestId).driveWrites, ['synthetic-plain-file']);

    const repairRow = reverted ? plainRow(f.plainId) : row;
    if (reverted) {
      const nativeRequestId = randomUUID();
      f.seedReceipt(nativeRequestId, [repairRow], 'pending');
      const readsBeforeNative = f.driveReads.length;
      const nativeUnchanged = await f.app.request('/api/notes/push', {
        method: 'POST', body: JSON.stringify({ requestId: nativeRequestId, rows: [repairRow] }),
      });
      assert.equal(nativeUnchanged.status, 200);
      assert.deepEqual(await nativeUnchanged.json(), { ok: true, results: [
        { id: f.plainId, ok: true, version: 2, updated_at: updated, unchanged: true },
      ], charged: 0, refunded: 0 });
      assert.equal(f.driveReads.length, readsBeforeNative);
    }

    const repairId = randomUUID();
    const readsBeforeRepair = f.driveReads.length;
    const repaired = await push(repairId, repairRow);
    assert.equal(repaired.status, 200);
    assert.equal(f.driveReads.length - readsBeforeRepair, reverted ? 1 : 0);
    const page = await pull();
    assert.equal(page.status, 200);
    const { rows, nextCursor } = await page.json() as { rows: { id: string; body: string; version: number }[]; nextCursor: number };
    assert.equal(nextCursor, 5);
    assert.deepEqual(rows.map(({ id, body, version }) => ({ id, body, version })), [
      { id: f.plainId, body: repairRow.body, version: 3 },
    ]);
    assert.deepEqual(f.proof(repairId).driveWrites, ['synthetic-plain-file', 'synthetic-plain-file']);
    assert.deepEqual(f.proof(repairId).savedNotes, []);

    if (reverted) {
      const readsBeforeUnchanged = f.driveReads.length;
      const confirmed = await push(randomUUID(), { ...repairRow, base_version: 3 });
      assert.equal(confirmed.status, 200);
      const { results } = await confirmed.json() as { results: SyncOperation['results'] };
      assert.equal(results[0].version, 3);
      assert.equal(results[0].unchanged, true);
      assert.equal(f.driveReads.length - readsBeforeUnchanged, 1);
      assert.equal(f.proof(repairId).driveWrites.length, 2);
    }
  });
}
