import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';

const uri = process.env.MONGODB_URI;
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/\?replicaSet=rs0&directConnection=true$/.test(uri ?? '')) {
  throw new Error('Requires a disposable local rs0 replica set');
}

const dbName = 'atomic_test_' + randomUUID().replaceAll('-', '').slice(0, 20);
process.env.MONGODB_DB_NAME = dbName;
process.env.ADMIN_API_KEY = 'ct55-owner-fixture-key-' + 'x'.repeat(20);
process.env.ATOMIC_ENVIRONMENT = 'local';
process.env.VERCEL_GIT_COMMIT_SHA = 'a6a204d6468b1ab38327edbc2ae4f16810dd097d';
const readerKey = 'ct55-reader-' + 'r'.repeat(32);
process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify([
  { id: 'reader_one', role: 'read', key: readerKey },
]);

const { getDb, closeDb } = await import('../src/db/mongo.js');
const { registerErrorHandler } = await import('../src/middleware/errorHandler.js');
const { preventApiCaching } = await import('../src/middleware/preventApiCaching.js');
const { default: admin } = await import('../src/routes/admin.js');

const app = new Hono().basePath('/api');
app.use('*', preventApiCaching);
registerErrorHandler(app);
app.route('/admin', admin);

test('CT55 GET /api/admin/health reports bounded DB ping, identity, and redacted compatibility fields', { timeout: 60000 }, async (t) => {
  const db = await getDb();
  t.after(async () => {
    delete process.env.ATOMIC_ENVIRONMENT;
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    delete process.env.CONTROLLER_ACCESS_KEYS;
    try {
      assert.equal(db.databaseName, dbName);
      await db.dropDatabase();
    } finally {
      await closeDb();
    }
  });

  // Unauthorized requests rejected.
  assert.equal((await app.request('/api/admin/health')).status, 401);
  assert.equal((await app.request('/api/admin/health', { headers: { 'x-admin-api-key': 'wrong' } })).status, 401);

  // Authenticated read key receives full backward-compatible + CT55 health report with no-store.
  const res = await app.request('/api/admin/health', { headers: { 'x-admin-api-key': readerKey } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  const body = await res.json() as {
    coin_request_replay: boolean;
    db: boolean;
    dbError: string | null;
    configuration: Array<{ name: string; problem: string }>;
    time: string;
    observed_at: string;
    liveness: { status: string };
    database: { status: string; check: string; proves: string; latency_ms: number | null; reason: string | null };
    identity: { service: string; version: string; environment: string };
  };
  assert.equal(body.coin_request_replay, true);
  assert.equal(body.db, true);
  assert.equal(body.dbError, null);
  assert.equal(body.time, body.observed_at);
  assert.ok(Number.isFinite(Date.parse(body.observed_at)));
  assert.deepEqual(body.liveness, { status: 'ok' });
  assert.equal(body.database.status, 'ok');
  assert.equal(body.database.check, 'ping');
  assert.equal(body.database.proves, 'connectivity_only');
  assert.equal(typeof body.database.latency_ms, 'number');
  assert.ok((body.database.latency_ms ?? -1) >= 0);
  assert.equal(body.database.reason, null);
  assert.deepEqual(body.identity, {
    service: 'atomic-notes-server',
    version: 'a6a204d6468b',
    environment: 'local',
  });
  assert.ok(Array.isArray(body.configuration));
  // Configuration exposes names/problems only, never secret values.
  assert.equal(JSON.stringify(body).includes(process.env.ADMIN_API_KEY!), false);
});
