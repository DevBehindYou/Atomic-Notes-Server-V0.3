import { appendLedger } from './ledger.js';
import { createHash, randomUUID } from 'node:crypto';
import { fingerprintOf } from './syncFingerprint.js';
export { fingerprintOf } from './syncFingerprint.js';
import type { Db, ClientSession, FindOptions } from 'mongodb';
import { collections, type AtomicUserDoc } from '../db/collections.js';
import { withTransaction } from '../db/mongo.js';
import { ENERGY, EnergyError, energyWallet, convertOnCrossing } from './energy.js';
import { httpError } from './httpError.js';

/** [unchanged]: the note already held exactly this content, so nothing was written to Drive. */
export type SyncResult = { id: string; ok: boolean; updated_at?: string; error?: string; version?: number; seq?: number; unchanged?: boolean };
type QuotaRefusal = { limit: number; availableSlots: number };

export type SyncOperation = {
  _id: string; userId: string; fingerprint: string; mode: 'standard' | 'instant'; rowIds: string[];
  /** Admitted mode price before exemptions. Absent on pre-CT31 operations. */
  policyCost?: number;
  charged: number; createdAt: Date; previousStandardAt: Date | null;
  status: 'pending' | 'complete'; results: SyncResult[]; refunded: number;
  quotaRefusal?: QuotaRefusal;
  manualRoot?: string;
  autoConvertRevision?: string;
  manualPlan?: { digest: string; session: string; remaining: string[]; payer?: string };
  manualFree?: 'no-write' | 'covered';
};
export const syncOperations = (db: Db) => db.collection<SyncOperation>('sync_operations');

const operationId = (userId: string, requestId: string) => `${userId}:${requestId}`;
const mismatch = () => Object.assign(new Error('sync_request_mismatch'), { status: 409 });

/** Refuse tagged pending work, including an unsupported future format. The
 * legacy path cannot reconcile its generations or close its journal safely.
 * This does not activate the recovery writer or read any new collection.
 */
const needsRecovery = (operation: SyncOperation) =>
  operation.status === 'pending' && (operation as SyncOperation & { recoveryFormat?: unknown }).recoveryFormat !== undefined;
const recoveryRequired = () => httpError('sync_recovery_required', 409);
const needsLogout = (operation: SyncOperation) => operation.status === 'pending' &&
  (operation as SyncOperation & { logoutAttemptId?: unknown }).logoutAttemptId !== undefined;
const logoutRequired = () => httpError('sync_logout_required', 409);

/**
 * Returns the recorded operation for a request ID, if any. A completed
 * operation is the authoritative answer to a retry, so callers use this
 * before any quota, token or ownership check that could block recovery.
 */
export async function findSync(db: Db, userId: string, requestId: string, rows: unknown[], mode: 'standard' | 'instant',
  options?: Pick<FindOptions, 'readPreference' | 'readConcern'>) {
  const previous = await syncOperations(db).findOne({ _id: operationId(userId, requestId) }, options ?? {});
  if (!previous) return null;
  if (previous.fingerprint !== fingerprintOf(rows, mode)) throw mismatch();
  if (needsRecovery(previous)) throw recoveryRequired();
  if (needsLogout(previous)) throw logoutRequired();
  return previous;
}

/** The caller holds the notes lock and has confirmed that this request ID is unused. */
export async function recordSyncQuotaRefusal(db: Db, userId: string, requestId: string, rows: { id: string }[],
  quotaRefusal: QuotaRefusal) {
  const operation: SyncOperation = {
    _id: operationId(userId, requestId), userId, mode: 'standard', fingerprint: fingerprintOf(rows, 'standard'),
    rowIds: rows.map(row => row.id), status: 'complete', createdAt: new Date(), previousStandardAt: null,
    results: [], policyCost: ENERGY.syncStandardCost, charged: 0, refunded: 0, quotaRefusal,
  };
  await syncOperations(db).insertOne(operation, { writeConcern: { w: 'majority' } });
  return operation;
}

/**
 * Charges and records a new operation, or returns the recorded one for a retry.
 *
 * Precondition: the caller holds this user's notes lock. While it is held no
 * other request of this user is running, so any *other* pending operation
 * belongs to a request that died. Those are settled here from their stored
 * results (see [finishSync]) instead of blocking the user forever.
 */
export async function beginSync(db: Db, userId: string, requestId: string, rows: { id: string }[], mode: 'standard' | 'instant') {
  const previous = await findSync(db, userId, requestId, rows, mode);
  return previous ?? openSync(db, userId, requestId, rows, mode);
}

/** [beginSync] for a caller that already looked the request up and found nothing. */
export async function openSync(db: Db, userId: string, requestId: string, rows: { id: string }[], mode: 'standard' | 'instant') {
  await settleAbandonedSyncs(db, userId);
  const wallet = await energyWallet(db, userId);
  const fingerprint = fingerprintOf(rows, mode);
  const now = new Date();
  // A standard sync may start once per interval, by the Server's clock. Nothing is recorded or charged when it
  // is refused; instant sync is the way to send changes sooner.
  assertSyncWindow(mode, wallet, now);
  if (rows.length === 0) {
    // Nothing to charge, so there is nothing to keep atomic with the operation record.
    const operation: SyncOperation = { _id: operationId(userId, requestId), userId, fingerprint, mode, rowIds: rows.map((row) => row.id),
      policyCost: mode === 'instant' ? ENERGY.syncInstantCost : ENERGY.syncStandardCost,
      charged: 0, createdAt: now, previousStandardAt: wallet.lastStandardSyncAt, status: 'pending', results: [], refunded: 0 };
    await syncOperations(db).insertOne(operation);
    return operation;
  }
  return withTransaction((session) => debitSyncInSession(db, userId, requestId, rows, mode, fingerprint, now, session));
}

/** One bounded manual sync. The first request fixes the owner, session and
 * eligible IDs. A later batch can only consume unused IDs from that plan.
 * Claiming IDs, booking the payer and writing a receipt are one transaction.
 * Exact retries return the stored operation before reaching this function. */
export async function openManualSync(db: Db, userId: string, requestId: string, rows: { id: string }[],
  root: string, plan: string[] | undefined, sessionHash: string, willWrite: boolean) {
  await settleAbandonedSyncs(db, userId);
  if (willWrite) await energyWallet(db, userId);
  const now = new Date();
  const fingerprint = fingerprintOf(rows, 'instant');
  const rowIds = rows.map(r => r.id);
  const invalid = () => httpError('manual_plan_invalid', 409);
  return withTransaction(async session => {
    const ops = syncOperations(db);
    const first = root === requestId;
    const key = operationId(userId, root);
    const previous = first ? null : await ops.findOne({ _id: key }, { session });
    if (first !== !!plan || (previous && (previous.status !== 'complete' ||
        previous.createdAt.getTime() + 15 * 60000 < now.getTime()))) throw invalid();
    const current: SyncOperation['manualPlan'] = plan ? { digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex'), session: sessionHash, remaining: plan } : previous?.manualPlan;
    if (!current || current.session !== sessionHash) throw invalid();
    const remaining = new Set(current.remaining);
    if (remaining.size !== current.remaining.length || !rowIds.every(id => remaining.delete(id))) throw invalid();
    const payer = current.payer;
    if (payer) {
      const paid = await ops.findOne({ _id: operationId(userId, payer) }, { session });
      if (!paid || paid.manualRoot !== root || paid.status !== 'complete' || paid.charged <= 0 ||
          paid.refunded !== 0 || !paid.results.some(r => r.ok && !r.unchanged)) throw invalid();
    }
    const price = previous?.policyCost ?? Math.min(10, ENERGY.syncInstantCost);
    let op: SyncOperation;
    if (!payer && willWrite) {
      op = await debitSyncInSession(db, userId, requestId, rows, 'instant', fingerprint, now, session, price, root);
      current.payer = requestId;
    } else {
      op = { _id: operationId(userId, requestId), userId, fingerprint, mode: 'instant', rowIds,
        manualRoot: root, manualFree: payer ? 'covered' : 'no-write', policyCost: price, charged: 0,
        createdAt: now, previousStandardAt: null, status: 'pending', results: [], refunded: 0 };
      await ops.insertOne(op, { session });
    }
    await ops.updateOne({ _id: key }, { $set: { manualPlan: { ...current, remaining: [...remaining] } } }, { session });
    return op;
  });
}

/** Shared standard interval evaluated with the caller's wallet/time. */
export function assertSyncWindow(mode: 'standard' | 'instant', wallet: Pick<AtomicUserDoc, 'lastStandardSyncAt'>, now: Date) {
  if (mode === 'standard' && wallet.lastStandardSyncAt !== null) {
    const waitMs = wallet.lastStandardSyncAt.getTime() + ENERGY.standardSyncIntervalMs - now.getTime();
    if (waitMs > 0) throw httpError('sync_cooldown', 429, { retry_after_seconds: Math.ceil(waitMs / 1000) });
  }
}

/** Manual sync and logout can pin a price across batches. */
export async function debitSyncInSession(db: Db, userId: string, requestId: string, rows: { id: string }[],
  mode: 'standard' | 'instant', fingerprint: string, now: Date, session: ClientSession,
  admittedInstantCost?: number, manualRoot?: string): Promise<SyncOperation> {
  const current = (await collections.atomicUsers(db).findOne({ _id: userId }, { session }))!;
  const charged = mode === 'instant' ? admittedInstantCost ?? ENERGY.syncInstantCost : ENERGY.syncStandardCost;
  if (!Number.isSafeInteger(charged) || charged < 1 || charged > 120) throw new Error('invalid_sync_cost');
  if (current.energy < charged) throw new EnergyError('insufficient_energy');
  const operation: SyncOperation = { _id: operationId(userId, requestId), userId, fingerprint, mode, rowIds: rows.map((row) => row.id),
    ...(current.autoConvertRevision && current.autoConvertThreshold &&
      current.energy >= current.autoConvertThreshold && current.energy - charged < current.autoConvertThreshold
      ? { autoConvertRevision: current.autoConvertRevision } : {}),
    ...(manualRoot ? { manualRoot } : {}), policyCost: charged, charged, createdAt: now, previousStandardAt: current.lastStandardSyncAt, status: 'pending', results: [], refunded: 0 };
  await collections.atomicUsers(db).updateOne({ _id: userId }, {
    $inc: { energy: -charged }, ...(mode === 'standard' ? { $set: { lastStandardSyncAt: now } } : {}),
  }, { session });
  await appendLedger(db, session, { _id: randomUUID(), userId, kind: 'spend', coinsDelta: 0,
    energyDelta: -charged, resultingCoins: current.coins, resultingEnergy: current.energy - charged,
    note: `${mode === 'instant' ? 'Instant' : 'Standard'} sync`, createdAt: now }, current);
  await syncOperations(db).insertOne(operation, { session });
  return operation;
}

/** Settle untagged pending work only; recovery work requires its coordinator.
 * Same lock precondition as [beginSync].
 */
export async function settleAbandonedSyncs(db: Db, userId: string) {
  const pending = await syncOperations(db).find({ userId, status: 'pending' }).toArray();
  // Check the entire existing result before closing any legacy operation.
  if (pending.some(needsRecovery)) throw recoveryRequired();
  if (pending.some(needsLogout)) throw logoutRequired();
  for (const operation of pending) {
    await finishSync(db, operation);
  }
}

/**
 * Records a failed row. A row that already has a stored result is left alone:
 * a commit whose response was lost may have stored its success already, and
 * the stored success wins.
 */
export async function recordSyncResult(db: Db, operation: SyncOperation, result: SyncResult) {
  await syncOperations(db).updateOne(
    { _id: operation._id, status: 'pending', 'results.id': { $ne: result.id } },
    { $push: { results: result } },
  );
}

/** One result per requested row: a stored success wins over a stored failure, an unstored row did not commit. */
function settledResults(operation: SyncOperation): SyncResult[] {
  const stored = new Map<string, SyncResult>();
  for (const result of operation.results) {
    const known = stored.get(result.id);
    if (!known || (result.ok && !known.ok)) stored.set(result.id, result);
  }
  return operation.rowIds.map((id) => stored.get(id) ?? { id, ok: false, error: 'note_write_interrupted' });
}

/**
 * Closes an operation. The stored results are authoritative: a success is
 * stored in the same transaction as the note metadata it describes, so a stored
 * success means the commit happened, whatever the request observed. A row with
 * no stored result never committed. Only the Server decides refunds, once, and
 * only when no row was delivered. Closed operations return their recorded outcome.
 */
export async function finishSync(db: Db, operation: SyncOperation) {
  const seen = (await syncOperations(db).findOne({ _id: operation._id }))!;
  if (seen.status === 'complete') return seen;
  const results = settledResults(seen);
  if (!seen.autoConvertRevision && !(seen.charged > 0 && results.every((r) => !r.ok || (!!seen.manualRoot && r.unchanged)))) {
    // No refund to make, so no transaction is needed. The filter proves no result was added since the read.
    const closed = await syncOperations(db).updateOne(
      { _id: seen._id, status: 'pending', results: { $size: seen.results.length } },
      { $set: { results, refunded: 0, status: 'complete' } },
    );
    if (closed.matchedCount === 1) return { ...seen, results, refunded: 0, status: 'complete' as const };
  }
  return finishSyncAtomically(db, operation);
}

/** The refund path, and the fallback when the operation changed under the fast path. */
async function finishSyncAtomically(db: Db, operation: SyncOperation) {
  return withTransaction((session) => finishSyncInSession(db, operation, session));
}

/** Existing atomic settlement inside a caller-owned session. Caller owns the
 * transaction/fence; charge, capped refund, ledger and cooldown policy unchanged.
 */
export async function finishSyncInSession(db: Db, operation: SyncOperation, session: ClientSession) {
  const current = (await syncOperations(db).findOne({ _id: operation._id }, { session }))!;
  if (current.status === 'complete') return current;
  const results = settledResults(current);
  let refunded = 0;
  if (current.charged > 0 && results.every((r) => !r.ok || (!!current.manualRoot && r.unchanged))) {
    const wallet = (await collections.atomicUsers(db).findOne({ _id: current.userId }, { session }))!;
    refunded = Math.max(0, Math.min(current.charged, wallet.energyCap - wallet.energy));
    const restoreWindow = current.mode === 'standard' && wallet.lastStandardSyncAt?.getTime() === current.createdAt.getTime();
    if (refunded > 0 || restoreWindow) {
      await collections.atomicUsers(db).updateOne({ _id: current.userId }, {
        ...(refunded > 0 ? { $inc: { energy: refunded } } : {}),
        ...(restoreWindow ? { $set: { lastStandardSyncAt: current.previousStandardAt } } : {}),
      }, { session });
    }
    if (refunded > 0) {
      await appendLedger(db, session, { _id: randomUUID(), userId: current.userId, kind: 'admin_adjust',
        reason: 'sync_refund',
        coinsDelta: 0, energyDelta: refunded, resultingCoins: wallet.coins, resultingEnergy: wallet.energy + refunded,
        note: 'Refund: sync failed before any note succeeded', createdAt: new Date() }, wallet);
    }
  }
  if (current.autoConvertRevision && current.charged > 0 && refunded === 0 &&
      results.some(r => r.ok && !r.unchanged)) {
    await convertOnCrossing(db, session, current.userId, current.autoConvertRevision);
  }
  await syncOperations(db).updateOne({ _id: current._id }, { $set: { results, refunded, status: 'complete' } }, { session });
  return { ...current, results, refunded, status: 'complete' as const };
}
