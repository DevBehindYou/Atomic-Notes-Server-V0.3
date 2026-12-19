import { policy } from './controllerPolicy.js';
import { canStillReview, charge, owner, type Operator } from './operatorPolicy.js';
import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { collections } from '../db/collections.js';
import { withTransaction } from '../db/mongo.js';
import { directoryFilter, listUsers } from './adminDirectory.js';
import {
  coinFingerprint,
  coinOperationId,
  creditCoinLot,
  prepareCoinWallet,
  recordCoinOperation,
  spendCoinLots,
} from './coinLots.js';
import { appendLedger } from './ledger.js';
import { httpError } from './httpError.js';
import {
  appendCoinAudit,
  auditList,
  auditLookup,
  listCoinAudit,
  readCoinAudit,
  recordCoinRefusal,
  settlementRefusals,
  type Refusal,
} from './controllerCoinAudit.js';

// Each reviewed batch must fit one transaction. Never truncate an audience.
const MAX_USERS = 50;
const MAX_TOTAL = 10_000;
const REVIEW_MS = 10 * 60 * 1000;
const preview = z
  .object({
    action: z.literal('preview'),
    request_id: z.guid(),
    operation: z.enum(['grant', 'deduct']),
    amount: z.number().int().min(1).max(1000),
    reason: z.string().trim().min(3).max(120),
    scope: z.enum(['selected', 'filtered', 'all']),
    user_ids: z.array(z.guid()).min(1).max(MAX_USERS).optional(),
    q: z.string().trim().max(254).optional(),
    filter: directoryFilter.optional(),
  })
  .strict()
  .refine((b) => {
    if (b.scope === 'filtered') return !b.user_ids && Boolean(b.q || (b.filter && b.filter !== 'all'));
    return !b.q && (!b.filter || b.filter === 'all') && (b.scope === 'selected') === Boolean(b.user_ids);
  }, 'Invalid audience');
export const batchSchema = z.union([
  preview,
  auditList,
  auditLookup,
  z
    .object({
      action: z.literal('reverse'),
      request_id: z.guid(),
      original: z.guid(),
      reason: z.string().trim().min(3).max(120),
    })
    .strict(),
  z.object({ action: z.enum(['submit', 'approve', 'reject']), request_id: z.guid() }).strict(),
  z.object({ action: z.literal('pending') }).strict(),
  z.object({ action: z.enum(['commit', 'status']), request_id: z.guid() }).strict(),
  z.object({ action: z.literal('recent') }).strict(),
]);

type Recipient = { user_id: string; email: string; before: number; after: number; skip: string | null };
type Batch = {
  settlementRefused?: Refusal;
  operator?: string;
  requiresReview?: boolean;
  submitted?: Date;
  decision?: 'approved' | 'rejected';
  reviewer?: string;
  reviewed?: Date;
  reversalOf?: string;
  directRequest?: string;
  policyVersion?: string;
  _id: string;
  fingerprint: string;
  created: Date;
  purgeAfter?: Date;
  completed?: Date;
  request_id: string;
  scope: 'selected' | 'filtered' | 'all';
  operation: 'grant' | 'deduct';
  amount: number;
  reason: string;
  state: 'preview' | 'completed';
  expires_at: Date;
  rows: Recipient[];
  total: number;
  preview_only: boolean;
};
const batches = (db: Db) => db.collection<Batch>('controller_coin_batches');
const reversals = (db: Db) =>
  db.collection<{ _id: string; correction: string; time: Date }>('controller_reversals');
const snapshot = { readConcern: { level: 'snapshot' as const }, writeConcern: { w: 'majority' as const } };

// Direct coin-only adjustments share the correction workflow but keep their
// per-account idempotency key separate from the global receipt identifier.
export async function recordDirectReceipt(
  db: Db,
  session: ClientSession,
  actor: Operator,
  receipt: {
    userId: string;
    requestId: string;
    before: number;
    after: number;
    now: Date;
    fingerprint: string;
  },
) {
  const { userId, requestId, before, after, now, fingerprint } = receipt;
  const user = await collections.users(db).findOne({ _id: userId }, { session, projection: { email: 1 } });
  if (!user?.email || after === before) return;
  const id = randomUUID(),
    amount = Math.abs(after - before);
  const batch: Batch = {
    _id: id,
    request_id: id,
    fingerprint,
    operator: actor.id,
    directRequest: requestId,
    policyVersion: policy().version,
    operation: after > before ? 'grant' : 'deduct',
    scope: 'selected',
    reason: 'Individual wallet adjustment',
    amount,
    total: amount,
    rows: [{ user_id: userId, email: identity(user.email), before, after, skip: null }],
    state: 'completed',
    created: now,
    completed: now,
    expires_at: now,
    preview_only: false,
  };
  await batches(db).insertOne(batch, { session });
  await appendCoinAudit(db, session, batch, 'direct_adjustment', actor, now, 'none');
}

function needsReview(b: Batch) {
  return (
    !b.preview_only &&
    (b.requiresReview || !!b.reversalOf || b.total > 1000 || b.rows.length > 10 || b.scope === 'all')
  );
}

function summary(b: Batch) {
  return {
    request_id: b._id,
    operator: b.operator ?? 'owner',
    requires_review: needsReview(b),
    submitted_at: b.submitted,
    decision: b.decision,
    reviewer: b.reviewer,
    reviewed_at: b.reviewed,
    reversal_of: b.reversalOf,
    direct_request: b.directRequest,
    policy_version: b.policyVersion ?? null,
    operation: b.operation,
    scope: b.scope,
    amount: b.amount,
    reason: b.reason,
    state: b.state,
    expires_at: b.expires_at,
    created_at: b.created,
    completed_at: b.completed,
    total: b.total,
    preview_only: b.preview_only,
    recipients: b.rows.length,
  };
}

// Persist only the identity digest with the receipt. Re-resolve display addresses
// on authorized reads and never show a replacement identity on an old receipt.
function identity(email: string) {
  return coinFingerprint('account', [email]);
}
async function detail(db: Db, b: Batch) {
  const users = await collections
    .users(db)
    .find({ _id: { $in: b.rows.map((r) => r.user_id) } }, { projection: { email: 1 } })
    .toArray();
  const emails = new Map(users.map((u) => [u._id, u.email]));
  return {
    ...summary(b),
    reversed_by:
      b.state === 'completed' && !b.reversalOf
        ? (await reversals(db).findOne({ _id: b._id }))?.correction
        : undefined,
    rows: b.rows.map((r) => {
      const email = emails.get(r.user_id);
      return { ...r, email: email && identity(email) === r.email ? email : 'Account changed' };
    }),
  };
}

async function coversAll(db: Db, session: ClientSession, scope: Batch['scope'], ids: string[]) {
  if (scope === 'all') return true;
  // Explicit individual adjustments are allowed. A filtered audience is never
  // a workaround for a system-wide deduction, even if the directory is small.
  if (scope === 'selected' && ids.length === 1) return false;
  // A dangling wallet without an account is not another eligible recipient.
  const outside = await collections
    .atomicUsers(db)
    .aggregate(
      [
        { $match: { _id: { $nin: ids } } },
        {
          $lookup: {
            from: 'users',
            localField: '_id',
            foreignField: '_id',
            as: 'owner',
            pipeline: [{ $project: { _id: 1 } }],
          },
        },
        { $match: { 'owner.0': { $exists: true } } },
        { $limit: 1 },
        { $project: { _id: 1 } },
      ],
      { session, maxTimeMS: 5000 },
    )
    .toArray();
  return outside.length === 0;
}

async function plan(db: Db, body: z.infer<typeof preview>, actor: Operator): Promise<Batch> {
  const col = batches(db);
  const ids = body.user_ids ? [...new Set(body.user_ids)].sort() : undefined;
  const fingerprint = coinFingerprint('batch', [
    body.operation,
    body.scope,
    body.amount,
    body.reason,
    ids,
    body.q,
    body.filter,
  ]);
  const match = (saved: Batch) => {
    if ((saved.operator ?? 'owner') !== actor.id || saved.fingerprint !== fingerprint)
      throw httpError('request_id_conflict', 409);
    return saved;
  };
  // Only abandoned previews expire. Final receipts have no TTL field.
  await col.createIndex({ purgeAfter: 1 }, { expireAfterSeconds: 0 });
  await col.createIndex({ created: -1 });
  await col.createIndex({ state: 1, submitted: 1, expires_at: 1 });
  try {
    return await withTransaction(async (session) => {
      const saved = await col.findOne({ _id: body.request_id }, { session });
      if (saved) return match(saved);
      const page = await listUsers(
        db,
        session,
        { limit: 100, filter: body.filter ?? 'all', q: body.q ?? '' },
        ids,
      );
      if (page.next_cursor || page.rows.length > MAX_USERS) throw httpError('limit_exceeded', 409);
      if (ids && page.rows.length !== ids.length) throw httpError('unknown_recipient', 409);
      const rows = page.rows.map((u) => {
        const skip = !u.has_wallet
          ? 'no_wallet'
          : body.operation === 'deduct' && u.coins < body.amount
            ? 'insufficient_coins'
            : null;
        const delta = body.operation === 'grant' ? body.amount : -body.amount;
        const after = u.coins + (skip ? 0 : delta);
        if (!Number.isSafeInteger(after) || after < 0) throw httpError('invalid_amount', 409);
        return { user_id: u.user_id, email: identity(u.email), before: u.coins, after, skip };
      });
      const total = body.amount * rows.filter((r) => !r.skip).length;
      if (total > MAX_TOTAL) throw httpError('limit_exceeded', 409);
      const preview_only =
        body.operation === 'deduct' &&
        (await coversAll(
          db,
          session,
          body.scope,
          rows.map((r) => r.user_id),
        ));
      const batch: Batch = {
        operator: actor.id,
        requiresReview:
          body.operation === 'grant' &&
          (await coversAll(
            db,
            session,
            body.scope,
            rows.map((r) => r.user_id),
          )),
        policyVersion: policy().version,
        _id: body.request_id,
        request_id: body.request_id,
        fingerprint,
        operation: body.operation,
        scope: body.scope,
        amount: body.amount,
        reason: body.reason,
        state: 'preview',
        created: new Date(),
        rows,
        total,
        preview_only,
        expires_at: new Date(Date.now() + REVIEW_MS),
        purgeAfter: new Date(Date.now() + 86400000),
      };
      await col.insertOne(batch, { session });
      await appendCoinAudit(db, session, batch, 'previewed', actor, batch.created, 'none');
      return batch;
    }, snapshot);
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      const saved = await col.findOne({ _id: body.request_id });
      if (saved) return match(saved);
    }
    throw err;
  }
}

async function settle(db: Db, requestId: string, actor: Operator): Promise<Batch> {
  return withTransaction(async (session) => {
    const col = batches(db);
    const b = await col.findOne({ _id: requestId }, { session });
    if (!b || (b.operator ?? 'owner') !== actor.id) throw httpError('batch_not_found', 409);
    if (b.state === 'completed') return b;
    const now = new Date();
    if (b.expires_at <= now) throw httpError('preview_expired', 409);
    const ids = b.rows.map((r) => r.user_id);
    if (b.operation === 'deduct' && (b.preview_only || (await coversAll(db, session, b.scope, ids)))) {
      throw httpError('all_deductions_preview_only', 409);
    }
    if (
      (needsReview(b) || (b.operation === 'grant' && (await coversAll(db, session, b.scope, ids)))) &&
      (b.decision !== 'approved' ||
        !b.submitted ||
        !b.reviewer ||
        b.reviewer === actor.id ||
        !canStillReview(b.reviewer))
    )
      throw httpError('independent_approval_required', 409);
    if (b.policyVersion && b.policyVersion !== policy().version) throw httpError('stale_preview', 409);
    const original = b.reversalOf
      ? await col.findOne(
          { _id: b.reversalOf, state: 'completed', reversalOf: { $exists: false } },
          { session },
        )
      : null;
    if (b.reversalOf) {
      if (!original || (await reversals(db).findOne({ _id: b.reversalOf }, { session })))
        throw httpError('reversal_unavailable', 409);
    }
    await charge(db, session, actor, b.total, now);
    if (!b.total) throw httpError('no_eligible_users', 409);
    // Claim the exact snapshot first. A concurrent commit conflicts here and
    // Mongo retries it against the completed receipt instead of paying twice.
    await col.updateOne(
      { _id: b._id, state: 'preview' },
      { $set: { state: 'completed', completed: now }, $unset: { purgeAfter: '' } },
      { session },
    );
    const users = await collections
      .users(db)
      .find({ _id: { $in: ids } }, { session, projection: { email: 1 } })
      .toArray();
    const addresses = new Map(users.map((u) => [u._id, u.email]));
    for (const row of b.rows) {
      if (row.skip) continue;
      const userId = row.user_id;
      const email = addresses.get(userId);
      const wallets = collections.atomicUsers(db);
      const raw = await wallets.findOne({ _id: userId }, { session });
      if (!raw || !email || identity(email) !== row.email) throw httpError('stale_preview', 409);
      const wallet = await prepareCoinWallet(db, raw, session, now);
      if (wallet.coins !== row.before) throw httpError('stale_preview', 409);
      const delta = row.after - row.before;
      const opId = coinOperationId(userId, requestId);
      if (await collections.coinOperations(db).findOne({ _id: opId }, { session }))
        throw httpError('request_id_conflict', 409);
      const allocations = original
        ? await compensate(db, session, original, row, wallet, now, true)
        : await spendCoinLots(db, wallet, Math.max(0, -delta), session);
      if (!original && delta > 0) await creditCoinLot(db, wallet, delta, opId, session, now);
      await wallets.updateOne({ _id: userId }, { $set: { coins: row.after } }, { session });
      await recordCoinOperation(
        db,
        { ...wallet, coins: row.after },
        requestId,
        b.fingerprint,
        allocations,
        session,
        now,
      );
      await appendLedger(
        db,
        session,
        {
          _id: randomUUID(),
          userId,
          kind: 'admin_adjust',
          ...(original
            ? {
                reason: 'controller_reversal',
                reversesCoinOperationId: coinOperationId(userId, original.directRequest ?? original._id),
              }
            : {}),
          coinOperationId: opId,
          lotIds:
            !original && delta > 0 && wallet.coinLotsVersion === 1 ? [opId] : allocations.map((a) => a.lotId),
          coinsDelta: delta,
          energyDelta: 0,
          resultingCoins: row.after,
          resultingEnergy: wallet.energy,
          note: original
            ? 'Coin adjustment reversed by Atomic Notes'
            : delta > 0
              ? 'Coin grant from Atomic Notes'
              : 'Coin deduction by Atomic Notes',
          createdAt: now,
        },
        wallet,
      );
    }
    if (b.reversalOf)
      await reversals(db).insertOne({ _id: b.reversalOf, correction: b._id, time: now }, { session });
    const settled: Batch = { ...b, state: 'completed', completed: now };
    await appendCoinAudit(
      db,
      session,
      settled,
      'settled',
      actor,
      now,
      b.decision === 'approved' ? 'approved' : 'preview',
    );
    return settled;
  }, snapshot);
}

// A correction must be the next coin operation for every settled recipient.
// Restore the exact debited lots, including their original expiry. Never debit a substitute lot.
async function compensate(
  db: Db,
  session: ClientSession,
  original: Batch,
  row: Recipient,
  wallet: import('../db/collections.js').AtomicUserDoc,
  now: Date,
  apply: boolean,
) {
  const userId = row.user_id;
  const opId = coinOperationId(userId, original.directRequest ?? original._id);
  const op = await collections.coinOperations(db).findOne({ _id: opId, userId }, { session });
  const amount = original.amount;
  if (
    !op ||
    op.fingerprint !== original.fingerprint ||
    op.result.coins !== wallet.coins ||
    wallet.coins !== row.before ||
    (op.result.coinMutationRevision ?? 0) + 1 !== wallet.coinMutationRevision ||
    wallet.coinLotsVersion !== op.result.coinLotsVersion ||
    Math.abs(row.after - row.before) !== amount ||
    row.after < 0
  )
    throw httpError('reversal_not_safe', 409);
  if (wallet.coinLotsVersion !== 1) return [];
  const grant = original.operation === 'grant';
  const allocations = grant ? [{ lotId: opId, amount }] : op.allocations;
  if (allocations.reduce((sum, x) => sum + x.amount, 0) !== amount) throw httpError('reversal_not_safe', 409);
  for (const { lotId, amount: change } of allocations) {
    const lots = collections.coinLots(db);
    const lot = await lots.findOne({ _id: lotId, userId }, { session });
    if (
      !lot ||
      change <= 0 ||
      !['legacy', 'welcome', 'controller'].includes(lot.source) ||
      (lot.expiresAt && lot.expiresAt <= now) ||
      (grant
        ? lot.source !== 'controller' || lot.remaining !== change || lot.amount !== change
        : lot.remaining + change > lot.amount)
    )
      throw httpError('reversal_not_safe', 409);
    if (apply)
      await lots.updateOne(
        { _id: lotId, userId },
        { $inc: { remaining: grant ? -change : change } },
        { session },
      );
  }
  return allocations;
}

async function reversal(db: Db, actor: Operator, requestId: string, id: string, reason: string) {
  const col = batches(db);
  const fingerprint = coinFingerprint('reversal', [id, reason, actor.id]);
  return withTransaction(async (session) => {
    const saved = await col.findOne({ _id: requestId }, { session });
    if (saved) {
      if (saved.fingerprint !== fingerprint) throw httpError('request_id_conflict', 409);
      return saved;
    }
    const orig = await col.findOne({ _id: id, state: 'completed' }, { session });
    if (
      !orig ||
      orig.reversalOf ||
      (await reversals(db).findOne({ _id: id }, { session })) ||
      (actor.role !== 'owner' && orig.operator !== actor.id)
    )
      throw httpError('reversal_unavailable', 409);
    const rows = orig.rows.filter((r) => !r.skip).map((r) => ({ ...r, before: r.after, after: r.before }));
    if (!rows.length || orig.total !== rows.length * orig.amount) throw httpError('reversal_not_safe', 409);
    const now = new Date();
    for (const row of rows) {
      const user = await collections
        .users(db)
        .findOne({ _id: row.user_id }, { session, projection: { email: 1 } });
      const wallet = await collections.atomicUsers(db).findOne({ _id: row.user_id }, { session });
      if (!user || identity(user.email) !== row.email || !wallet) throw httpError('reversal_not_safe', 409);
      await compensate(db, session, orig, row, wallet, now, false);
    }
    const operation = orig.operation === 'grant' ? 'deduct' : 'grant';
    const correction: Batch = {
      _id: requestId,
      request_id: requestId,
      fingerprint,
      operator: actor.id,
      policyVersion: policy().version,
      reversalOf: id,
      amount: orig.amount,
      total: orig.total,
      scope: orig.scope,
      operation,
      rows,
      reason,
      created: now,
      state: 'preview',
      preview_only:
        operation === 'deduct' &&
        (await coversAll(
          db,
          session,
          orig.scope,
          rows.map((r) => r.user_id),
        )),
      expires_at: new Date(+now + REVIEW_MS),
      purgeAfter: new Date(+now + 86400000),
    };
    await col.insertOne(correction, { session });
    await appendCoinAudit(db, session, correction, 'previewed', actor, now, 'none');
    return correction;
  }, snapshot);
}
async function decide(db: Db, actor: Operator, id: string, action: 'submit' | 'approve' | 'reject') {
  const col = batches(db);
  return withTransaction(async (session) => {
    const b = await col.findOne({ _id: id }, { session });
    if (!b || !needsReview(b) || b.state !== 'preview' || !b.total || b.expires_at <= new Date())
      throw httpError('review_unavailable', 409);
    const author = (b.operator ?? 'owner') === actor.id;
    if (action === 'submit' ? !author : author || !b.submitted)
      throw httpError('independent_approval_required', 409);
    const patch =
      action === 'submit'
        ? { submitted: new Date() }
        : {
            decision: action === 'approve' ? ('approved' as const) : ('rejected' as const),
            reviewer: actor.id,
            reviewed: new Date(),
          };
    if (action === 'submit' && b.submitted) return b;
    if (b.decision) {
      if (b.reviewer === actor.id && b.decision === patch.decision) return b;
      throw httpError('review_closed', 409);
    }
    await col.updateOne({ _id: id }, { $set: patch }, { session });
    const updated = { ...b, ...patch };
    const step = action === 'submit' ? 'submitted' : action === 'approve' ? 'approved' : 'rejected';
    await appendCoinAudit(
      db,
      session,
      updated,
      step,
      actor,
      updated.reviewed ?? updated.submitted!,
      action === 'submit' ? 'preview' : 'awaiting_review',
    );
    return updated;
  }, snapshot);
}
export async function handleBatch(db: Db, body: z.infer<typeof batchSchema>, actor: Operator = owner) {
  if (body.action === 'audit') return listCoinAudit(db, actor, body);
  if (body.action === 'audit_receipt')
    return withTransaction((session) => readCoinAudit(db, session, actor, body.request_id), snapshot);
  if (body.action === 'pending') {
    const rows = await batches(db)
      .find({
        operator: { $ne: actor.id },
        state: 'preview',
        submitted: { $exists: true },
        decision: { $exists: false },
        expires_at: { $gt: new Date() },
      })
      .sort({ created: 1 })
      .limit(20)
      .toArray();
    return { rows: rows.map(summary) };
  }
  if (body.action === 'reverse')
    return detail(db, await reversal(db, actor, body.request_id, body.original, body.reason));
  if (body.action === 'submit' || body.action === 'approve' || body.action === 'reject')
    return detail(db, await decide(db, actor, body.request_id, body.action));
  if (body.action === 'recent') {
    const recent = await batches(db)
      .find(actor.role === 'owner' ? {} : { operator: actor.id })
      .sort({ created: -1 })
      .limit(20)
      .toArray();
    return { rows: recent.map(summary) };
  }
  if (body.action === 'preview') return detail(db, await plan(db, body, actor));
  if (body.action === 'commit') {
    let settled: Batch;
    try {
      settled = await settle(db, body.request_id, actor);
    } catch (error) {
      const known =
        error instanceof Error && (error as { expose?: boolean }).expose
          ? settlementRefusals.find((code) => code === error.message)
          : undefined;
      if (known) {
        try {
          // A visible domain refusal follows a rolled-back transaction.
          // Unknown transport outcomes must use receipt recovery instead.
          await withTransaction(
            (session) => recordCoinRefusal(db, session, body.request_id, actor, known, new Date()),
            snapshot,
          );
        } catch {
          console.warn('controller_coin_refusal_audit_unavailable');
        }
      }
      throw error;
    }
    return detail(db, settled);
  }
  const stored = await batches(db).findOne({ _id: body.request_id });
  if (
    !stored ||
    (actor.role !== 'owner' &&
      stored.operator !== actor.id &&
      !(
        stored.submitted &&
        (stored.reviewer === actor.id || (!stored.decision && stored.expires_at > new Date()))
      ))
  )
    throw httpError('batch_not_found', 409);
  return detail(db, stored);
}
