import { policy } from './controllerPolicy.js';
import { charge, owner, type Operator } from './operatorPolicy.js';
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
  z.object({ action: z.enum(['commit', 'status']), request_id: z.guid() }).strict(),
  z.object({ action: z.literal('recent') }).strict(),
]);

type Recipient = { user_id: string; email: string; before: number; after: number; skip: string | null };
type Batch = {
  operator?: string;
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
const snapshot = { readConcern: { level: 'snapshot' as const }, writeConcern: { w: 'majority' as const } };

function summary(b: Batch) {
  return {
    request_id: b._id,
    operator: b.operator ?? 'owner',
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
    if (b.policyVersion && b.policyVersion !== policy().version) throw httpError('stale_preview', 409);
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
      const allocations = await spendCoinLots(db, wallet, Math.max(0, -delta), session);
      if (delta > 0) await creditCoinLot(db, wallet, delta, opId, session, now);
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
          coinOperationId: opId,
          lotIds: delta > 0 && wallet.coinLotsVersion === 1 ? [opId] : allocations.map((a) => a.lotId),
          coinsDelta: delta,
          energyDelta: 0,
          resultingCoins: row.after,
          resultingEnergy: wallet.energy,
          note: delta > 0 ? 'Coin grant from Atomic Notes' : 'Coin deduction by Atomic Notes',
          createdAt: now,
        },
        wallet,
      );
    }
    return { ...b, state: 'completed' as const, completed: now };
  }, snapshot);
}

export async function handleBatch(db: Db, body: z.infer<typeof batchSchema>, actor: Operator = owner) {
  if (body.action === 'recent') {
    const recent = await batches(db)
      .find(actor.role === 'owner' ? {} : { operator: actor.id })
      .sort({ created: -1 })
      .limit(20)
      .toArray();
    return { rows: recent.map(summary) };
  }
  if (body.action === 'preview') return detail(db, await plan(db, body, actor));
  if (body.action === 'commit') return detail(db, await settle(db, body.request_id, actor));
  const stored = await batches(db).findOne({ _id: body.request_id });
  if (!stored || (actor.role !== 'owner' && stored.operator !== actor.id)) throw httpError('batch_not_found', 409);
  return detail(db, stored);
}
