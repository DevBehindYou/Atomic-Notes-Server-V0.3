import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';

test('cold stalled GET /api/admin/health shares the 3s health deadline and returns redacted database_timeout', { timeout: 60000 }, async () => {
  const sockets = new Set<import('node:net').Socket>();
  const upstream = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');

  process.env.MONGODB_URI = `mongodb://127.0.0.1:${address.port}/?directConnection=true&serverSelectionTimeoutMS=6500&connectTimeoutMS=1000`;
  process.env.MONGODB_DB_NAME = 'atomic_health_cold_fixture';
  process.env.ADMIN_API_KEY = 'ct55-disposable-owner';
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  delete process.env.ATOMIC_BROWSER_ENABLED;
  delete process.env.ATOMIC_ENVIRONMENT;
  process.env.VERCEL_ENV = 'production';

  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { default: app } = await import('../src/app.js');
    ({ closeDb } = await import('../src/db/mongo.js'));

    const start = performance.now();
    const res = await app.request('/api/admin/health', {
      headers: { 'x-admin-api-key': process.env.ADMIN_API_KEY },
    });
    const elapsedMs = Math.round(performance.now() - start);
    const body = await res.json() as {
      db: boolean;
      dbError: string | null;
      liveness: { status: string };
      database: { status: string; check: string; proves: string; reason: string | null; latency_ms: number | null };
      identity: { service: string; version: string; environment: string };
    };

    assert.equal(res.status, 200);
    assert.equal(body.liveness.status, 'ok');
    assert.equal(body.db, false);
    assert.equal(body.dbError, 'database_timeout');
    assert.deepEqual(body.database, {
      status: 'unavailable',
      check: 'ping',
      proves: 'connectivity_only',
      latency_ms: null,
      reason: 'database_timeout',
    });
    assert.equal(body.identity.environment, 'unknown');
    // Allow one second of scheduling slack for the three-second health budget.
    assert.ok(elapsedMs < 4000, `cold connect and ping must share the 3s health deadline (got ${elapsedMs}ms)`);
  } finally {
    delete process.env.VERCEL_ENV;
    await closeDb?.();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
