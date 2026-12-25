import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAdminHealthReport,
  classifyDatabaseError,
  pingDatabaseWithDeadline,
  resolveDeployIdentity,
} from '../src/lib/serviceHealth.js';

test('resolveDeployIdentity accepts only valid hex SHAs and trusted environment tags', () => {
  assert.deepEqual(resolveDeployIdentity('atomic-notes-server', {}), {
    service: 'atomic-notes-server',
    version: 'unknown',
    environment: 'unknown',
  });
  assert.deepEqual(
    resolveDeployIdentity('atomic-notes-server', {
      VERCEL_GIT_COMMIT_SHA: 'A6A204D6468B1AB38327EDBC2AE4F16810DD097D',
      ATOMIC_ENVIRONMENT: 'staging',
    }),
    {
      service: 'atomic-notes-server',
      version: 'a6a204d6468b',
      environment: 'staging',
    },
  );
  // Must not infer staging from project nickname or arbitrary preview host.
  assert.deepEqual(
    resolveDeployIdentity('atomic-notes-server', {
      VERCEL_GIT_COMMIT_SHA: 'not-a-sha!!!',
      VERCEL_PROJECT_NAME: 'atomic-notes-staging',
      VERCEL_ENV: 'preview',
    }),
    {
      service: 'atomic-notes-server',
      version: 'unknown',
      environment: 'unknown',
    },
  );
  // A Vercel production slot does not identify the logical application environment.
  assert.deepEqual(
    resolveDeployIdentity('atomic-notes-server', {
      VERCEL_ENV: 'production',
      VERCEL_GIT_COMMIT_SHA: 'a6a204d6468b1ab38327edbc2ae4f16810dd097d',
    }),
    {
      service: 'atomic-notes-server',
      version: 'a6a204d6468b',
      environment: 'unknown',
    },
  );
  // Explicit ATOMIC_ENVIRONMENT wins even inside a Vercel production slot.
  assert.deepEqual(
    resolveDeployIdentity('atomic-notes-server', {
      VERCEL_ENV: 'production',
      ATOMIC_ENVIRONMENT: 'staging',
    }),
    {
      service: 'atomic-notes-server',
      version: 'unknown',
      environment: 'staging',
    },
  );
});

test('buildAdminHealthReport separates liveness from DB ping and redacts error text', async () => {
  let ticks = 100;
  const okReport = await buildAdminHealthReport({
    runPing: async () => { ticks = 114.6; },
    getEnvIssues: () => [{ name: 'GOOGLE_CLIENT_ID', problem: 'not set' }],
    env: { VERCEL_GIT_COMMIT_SHA: 'a6a204d6468b1ab38327edbc2ae4f16810dd097d', ATOMIC_ENVIRONMENT: 'local' },
    now: () => new Date('2026-12-25T00:00:00.000Z'),
    measureMs: () => ticks,
  });
  assert.equal(okReport.coin_request_replay, true);
  assert.equal(okReport.db, true);
  assert.equal(okReport.dbError, null);
  assert.deepEqual(okReport.liveness, { status: 'ok' });
  assert.deepEqual(okReport.database, {
    status: 'ok',
    check: 'ping',
    proves: 'connectivity_only',
    latency_ms: 15,
    reason: null,
  });
  assert.equal(okReport.time, '2026-12-25T00:00:00.000Z');
  assert.equal(okReport.observed_at, '2026-12-25T00:00:00.000Z');
  assert.deepEqual(okReport.identity, {
    service: 'atomic-notes-server',
    version: 'a6a204d6468b',
    environment: 'local',
  });

  const canary = 'mongodb+srv://secret_user:SUPER_SECRET_CANARY@cluster.example/db';
  const downReport = await buildAdminHealthReport({
    runPing: async () => {
      throw new Error(`connect failed: ${canary}`);
    },
    getEnvIssues: () => [],
    env: {},
    now: () => new Date('2026-12-25T00:01:00.000Z'),
  });
  assert.equal(downReport.liveness.status, 'ok');
  assert.equal(downReport.db, false);
  assert.equal(downReport.dbError, 'database_unavailable');
  assert.deepEqual(downReport.database, {
    status: 'unavailable',
    check: 'ping',
    proves: 'connectivity_only',
    latency_ms: null,
    reason: 'database_unavailable',
  });
  assert.equal(JSON.stringify(downReport).includes('SUPER_SECRET_CANARY'), false);
  assert.equal(JSON.stringify(downReport).includes('secret_user'), false);

  const timeoutErr = Object.assign(new Error('timed out'), { name: 'MongoNetworkTimeoutError' });
  assert.equal(classifyDatabaseError(timeoutErr), 'database_timeout');
  assert.equal(classifyDatabaseError(Object.assign(new Error('maxTimeMS'), { code: 50 })), 'database_timeout');
  assert.equal(classifyDatabaseError(new Error('generic')), 'database_unavailable');
});

test('pingDatabaseWithDeadline bounds cold connect, warm hang, and suppresses late pings', async () => {
  const fakeDb = {} as Parameters<typeof pingDatabaseWithDeadline>[0] extends () => Promise<infer R> ? R : never;

  // Healthy fast path receives remaining budget and resolves.
  let seenBudget = 0;
  await pingDatabaseWithDeadline(
    async () => fakeDb,
    200,
    async (_db, remaining) => {
      seenBudget = remaining;
    },
  );
  assert.ok(seenBudget > 0 && seenBudget <= 200);

  // Cold stall before acquireDb resolves rejects with TimeoutError and skips late ping.
  let resolveLateDb!: (db: typeof fakeDb) => void;
  let latePingCalled = false;
  const coldStart = performance.now();
  await assert.rejects(
    pingDatabaseWithDeadline(
      () => new Promise<typeof fakeDb>((resolve) => { resolveLateDb = resolve; }),
      60,
      async () => { latePingCalled = true; },
    ),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  );
  const coldElapsed = performance.now() - coldStart;
  assert.ok(coldElapsed < 500, `expected bounded cold timeout, got ${coldElapsed}ms`);
  resolveLateDb(fakeDb);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(latePingCalled, false, 'timed-out health call must not issue a late ping');

  // Warm outage: acquireDb resolves immediately, ping hangs past deadline -> TimeoutError.
  let rejectLatePing!: (err: Error) => void;
  const warmStart = performance.now();
  await assert.rejects(
    pingDatabaseWithDeadline(
      async () => fakeDb,
      60,
      () => new Promise<void>((_, reject) => { rejectLatePing = reject; }),
    ),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
  );
  const warmElapsed = performance.now() - warmStart;
  assert.ok(warmElapsed < 500, `expected bounded warm timeout, got ${warmElapsed}ms`);
  // Triggering a late rejection must not cause an unhandled rejection.
  rejectLatePing(new Error('late socket error'));
  await new Promise((r) => setTimeout(r, 20));

  // Warm immediate failure preserves redacted database_unavailable classification via report builder.
  const warmErrReport = await buildAdminHealthReport({
    runPing: () => pingDatabaseWithDeadline(
      async () => fakeDb,
      200,
      async () => { throw new Error('ECONNRESET secret_token_value'); },
    ),
    getEnvIssues: () => [],
    env: {},
  });
  assert.equal(warmErrReport.db, false);
  assert.equal(warmErrReport.dbError, 'database_unavailable');
  assert.equal(JSON.stringify(warmErrReport).includes('secret_token_value'), false);
});
