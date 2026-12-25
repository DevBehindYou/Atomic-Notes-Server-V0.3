import type { Db } from 'mongodb';
import type { EnvIssue } from './env.js';

export type DeployEnvironment = 'staging' | 'production' | 'preview' | 'local' | 'unknown';
export type DatabaseFailureReason = 'database_unavailable' | 'database_timeout';

export type AdminHealthReport = {
  coin_request_replay: true;
  db: boolean;
  dbError: DatabaseFailureReason | null;
  configuration: EnvIssue[];
  time: string;
  observed_at: string;
  liveness: { status: 'ok' };
  database: {
    status: 'ok' | 'unavailable';
    check: 'ping';
    proves: 'connectivity_only';
    latency_ms: number | null;
    reason: DatabaseFailureReason | null;
  };
  identity: {
    service: 'atomic-notes-server';
    version: string;
    environment: DeployEnvironment;
  };
};

export const HEALTH_PING_TIMEOUT_MS = 3000;

export function resolveDeployIdentity(
  service: 'atomic-notes-server',
  env: NodeJS.ProcessEnv = process.env,
): AdminHealthReport['identity'] {
  const rawSha = (env.VERCEL_GIT_COMMIT_SHA ?? '').trim();
  const version = /^[0-9a-f]{7,40}$/i.test(rawSha) ? rawSha.slice(0, 12).toLowerCase() : 'unknown';

  const explicitEnv = (env.ATOMIC_ENVIRONMENT ?? '').trim().toLowerCase();
  let environment: DeployEnvironment = 'unknown';
  if (
    explicitEnv === 'staging' ||
    explicitEnv === 'production' ||
    explicitEnv === 'preview' ||
    explicitEnv === 'local'
  ) {
    environment = explicitEnv;
  }
  return { service, version, environment };
}

export function classifyDatabaseError(error: unknown): DatabaseFailureReason {
  const name = error instanceof Error ? error.name : '';
  const code = typeof (error as { code?: unknown })?.code === 'number'
    ? (error as { code: number }).code
    : null;
  if (
    code === 50 ||
    name === 'MongoNetworkTimeoutError' ||
    name === 'MongoServerSelectionError' ||
    name === 'TimeoutError' ||
    name === 'AbortError'
  ) {
    return 'database_timeout';
  }
  return 'database_unavailable';
}

export async function buildAdminHealthReport(deps: {
  runPing: () => Promise<void>;
  getEnvIssues: () => EnvIssue[];
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  measureMs?: () => number;
}): Promise<AdminHealthReport> {
  const configuration = deps.getEnvIssues();
  const clock = deps.measureMs ?? (() => performance.now());
  const started = clock();
  let db = false;
  let latencyMs: number | null = null;
  let reason: DatabaseFailureReason | null = null;

  try {
    await deps.runPing();
    db = true;
    const elapsed = clock() - started;
    latencyMs = Number.isFinite(elapsed) && elapsed >= 0 ? Math.round(elapsed) : null;
  } catch (error) {
    reason = classifyDatabaseError(error);
  }

  const timestamp = (deps.now ?? (() => new Date()))().toISOString();
  return {
    coin_request_replay: true,
    db,
    dbError: reason,
    configuration,
    time: timestamp,
    observed_at: timestamp,
    liveness: { status: 'ok' },
    database: {
      status: db ? 'ok' : 'unavailable',
      check: 'ping',
      proves: 'connectivity_only',
      latency_ms: db ? latencyMs : null,
      reason,
    },
    identity: resolveDeployIdentity('atomic-notes-server', deps.env),
  };
}

export async function pingDatabase(db: Db, timeoutMS = HEALTH_PING_TIMEOUT_MS): Promise<void> {
  await db.command({ ping: 1 }, { timeoutMS });
}

/**
 * Bounds the entire database health check (cold connect/server selection + ping)
 * under one shared deadline while preserving a single module-level MongoClient.
 */
export async function pingDatabaseWithDeadline(
  acquireDb: () => Promise<Db>,
  timeoutMS = HEALTH_PING_TIMEOUT_MS,
  runPing: (db: Db, remainingMs: number) => Promise<void> = pingDatabase,
): Promise<void> {
  const safeBudget = Number.isFinite(timeoutMS) && timeoutMS > 0 ? Math.floor(timeoutMS) : HEALTH_PING_TIMEOUT_MS;
  const deadline = performance.now() + safeBudget;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const workPromise = (async () => {
    const db = await acquireDb();
    if (timedOut) return;
    const remaining = Math.max(1, Math.floor(deadline - performance.now()));
    await runPing(db, remaining);
  })();
  // Swallow late rejections after the caller has already returned a timeout result.
  workPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(Object.assign(new Error('health_deadline_exceeded'), { name: 'TimeoutError' }));
    }, safeBudget);
  });

  try {
    await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
