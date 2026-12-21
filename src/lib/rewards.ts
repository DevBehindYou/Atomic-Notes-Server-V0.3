import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { collections } from '../db/collections.js';
import { withTransaction } from '../db/mongo.js';
import { coinFingerprint, coinOperationId, creditCoinLot, prepareCoinWallet, recordCoinOperation } from './coinLots.js';
import { initWalletInSession } from './energy.js';
import { httpError } from './httpError.js';
import { appendLedger } from './ledger.js';

const day = 86_400_000;
const id = z.uuidv4().lowercase();
const instant = z.iso.datetime({ precision: 3 });
const create = z.strictObject({
  action: z.literal('create'), request_id: id,
  kind: z.enum(['welcome', 'retention', 'milestone', 'compensation', 'promotion']),
  title: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}\u2028\u2029<>]+$/u),
  coins: z.number().int().min(1).max(100),
  starts_at: instant, ends_at: instant,
  recipients: z.array(id).min(1).max(10).refine(ids => new Set(ids).size === ids.length).transform(ids => ids.sort()),
}).refine(({ starts_at, ends_at }) => ends_at > starts_at && Date.parse(ends_at) - Date.parse(starts_at) <= 30 * day);
export const rewardCommand = z.union([create, z.strictObject({ action: z.literal('cancel'), reward_id: id }),
  z.strictObject({ action: z.literal('list'), before: id.optional() })]);
const claim = z.strictObject({ reward_id: id });
type Receipt = { reward_id: string; coins: number; claimed_at: string; receipt_id: string };
type Campaign = {
  _id: string; command: z.output<typeof create>; createdAt: Date; createdBy: string;
  cancelledAt?: Date; cancelledBy?: string; claims: { userId: string; receipt: Receipt }[];
};
const campaigns = (db: Db) => db.collection<Campaign>('controller_rewards');
const durable = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } } as const;
const paused = () => process.env.CONTROLLER_PAUSE_FINANCE === 'true';
function summary(c: Campaign, now: string) {
  const { kind, title, coins, starts_at, ends_at, recipients } = c.command;
  return { id: c._id, kind, title, coins, starts_at, ends_at, recipient_count: recipients.length,
    claimed_count: c.claims.length,
    status: c.cancelledAt ? 'cancelled' : now < starts_at ? 'scheduled' : now >= ends_at ? 'ended' : 'active' };
}

export async function manageRewards(db: Db, actor: string, input: z.output<typeof rewardCommand>) {
  const col = campaigns(db);
  const now = new Date(), as_of = now.toISOString();
  if (input.action === 'list') {
    const pivot = input.before && await col.findOne({ _id: input.before });
    if (input.before && !pivot) throw httpError('reward_unavailable', 409);
    const page = await col.find(pivot ? { $or: [{ createdAt: { $lt: pivot.createdAt } },
      { createdAt: pivot.createdAt, _id: { $lt: pivot._id } }] } : {})
      .sort({ createdAt: -1, _id: -1 }).limit(21).toArray();
    return { rewards: page.slice(0, 20).map(c => summary(c, as_of)), next: page.length > 20 ? page[19]!._id : null, as_of };
  }
  if (input.action === 'cancel') {
    await col.updateOne({ _id: input.reward_id, cancelledAt: { $exists: false } },
      { $set: { cancelledAt: now, cancelledBy: actor } }, { writeConcern: { w: 'majority' } });
    const current = await col.findOne({ _id: input.reward_id });
    if (!current) throw httpError('reward_unavailable', 409);
    return { reward: summary(current, as_of) };
  }
  // The immutable create request is also the retry key. Replaying never reopens a campaign.
  const existing = await col.findOne({ _id: input.request_id });
  if (!existing) {
    if (paused()) return null;
    if (input.ends_at <= as_of) throw httpError('reward_unavailable', 409);
    if (await collections.users(db).countDocuments({ _id: { $in: input.recipients } }) !== input.recipients.length) {
      throw httpError('invalid_recipient', 409);
    }
    try {
      await col.insertOne({ _id: input.request_id, command: input, createdAt: now, createdBy: actor, claims: [] },
        { writeConcern: { w: 'majority' } });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  }
  const result = existing ?? await col.findOne({ _id: input.request_id });
  if (!result || JSON.stringify(result.command) !== JSON.stringify(input)) throw httpError('reward_request_mismatch', 409);
  return { reward: summary(result, as_of) };
}

// Use the same eligibility checks at discovery and settlement. Never accept client-supplied facts.
async function eligibleKinds(db: Db, userId: string, now: Date, session?: ClientSession) {
  const user = await collections.users(db).findOne({ _id: userId }, { session, projection: { createdAt: 1 } });
  const kinds: string[] = [];
  if (!user) return kinds;
  kinds.push('promotion', 'compensation');
  const age = now.getTime() - user.createdAt.getTime();
  if (age >= 0 && age < 7 * day) kinds.push('welcome');
  if (age >= 30 * day) kinds.push('retention');
  if (await collections.notes(db).countDocuments({ userId, deleted: false }, { limit: 10, session }) === 10) {
    kinds.push('milestone');
  }
  return kinds;
}
function available(userId: string, now: string) {
  return { 'command.recipients': userId, 'command.starts_at': { $lte: now }, 'command.ends_at': { $gt: now },
    cancelledAt: { $exists: false }, 'claims.userId': { $ne: userId } };
}
export async function listRewards(db: Db, userId: string) {
  if (paused()) return { rewards: [] };
  const now = new Date();
  const kinds = await eligibleKinds(db, userId, now);
  const rows = await campaigns(db).find({ ...available(userId, now.toISOString()), 'command.kind': { $in: kinds } })
    .sort({ 'command.ends_at': 1, _id: 1 }).limit(20).toArray();
  return { rewards: rows.map(({ _id: id, command: { kind, title, coins, ends_at } }) => ({ id, kind, title, coins, ends_at })) };
}

export async function claimReward(db: Db, userId: string, body: unknown) {
  const { reward_id } = claim.parse(body);
  return withTransaction(async session => {
    const col = campaigns(db);
    const campaign = await col.findOne({ _id: reward_id, 'command.recipients': userId }, { session });
    if (!campaign) throw httpError('reward_unavailable', 409);
    const prior = campaign.claims.find(c => c.userId === userId);
    if (prior) return prior.receipt;
    if (paused()) return null;
    const { kind, coins, title } = campaign.command;
    const now = new Date();
    if (!(await eligibleKinds(db, userId, now, session)).includes(kind)) throw httpError('reward_unavailable', 409);
    const receipt = { reward_id, coins, claimed_at: now.toISOString(), receipt_id: randomUUID() };
    // A cancellation or concurrent claim conflicts on this document. Retry the entire
    // transaction so the loser sees either a closed window or the original receipt.
    const reserved = await col.updateOne({ _id: reward_id, ...available(userId, receipt.claimed_at) },
      { $push: { claims: { userId, receipt } } }, { session });
    if (!reserved.modifiedCount) throw httpError('reward_unavailable', 409);

    const wallets = collections.atomicUsers(db);
    const current = await wallets.findOne({ _id: userId }, { session }) ?? await initWalletInSession(db, userId, session);
    const wallet = await prepareCoinWallet(db, current, session, now);
    const total = wallet.coins + coins;
    if (!Number.isSafeInteger(total)) throw httpError('invalid_amount', 409);
    const operation = coinOperationId(userId, receipt.receipt_id);
    await wallets.updateOne({ _id: userId }, { $set: { coins: total } }, { session });
    await creditCoinLot(db, wallet, coins, operation, session, now);
    await recordCoinOperation(db, { ...wallet, coins: total }, receipt.receipt_id,
      coinFingerprint('reward', [reward_id, coins]), [], session, now);
    await appendLedger(db, session, {
      _id: receipt.receipt_id, userId, kind: 'admin_adjust', coinsDelta: coins, energyDelta: 0,
      resultingCoins: total, resultingEnergy: wallet.energy, note: 'Reward · ' + title, createdAt: now,
      coinOperationId: operation, lotIds: wallet.coinLotsVersion === 1 ? [operation] : [],
    }, wallet);
    return receipt;
  }, durable);
}
