import { createHash, randomUUID } from 'node:crypto';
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
  code_hashes: z.array(z.string().length(64).regex(/^[0-9a-f]+$/)).min(1).max(10)
    .refine(hashes => new Set(hashes).size === hashes.length).transform(hashes => hashes.sort()).optional(),
  recipients: z.array(id).min(1).max(10).refine(ids => new Set(ids).size === ids.length).transform(ids => ids.sort()),
}).refine(({ code_hashes, recipients }) => !code_hashes || code_hashes.length <= recipients.length)
  .refine(({ starts_at, ends_at }) => ends_at > starts_at && Date.parse(ends_at) - Date.parse(starts_at) <= 30 * day);
export const rewardCommand = z.union([create, z.strictObject({ action: z.literal('cancel'), reward_id: id }),
  z.strictObject({ action: z.literal('retry_notices'), reward_id: id }),
  z.strictObject({ action: z.literal('list'), before: id.optional() })]);
const claim = z.strictObject({ reward_id: id });
type Receipt = { reward_id: string; coins: number; claimed_at: string; receipt_id: string };
type RewardClaim = { userId: string; receipt: Receipt; codeHash?: string; notice?: 'pending' | 'delivered' };
type Campaign = {
  _id: string; command: z.output<typeof create>; createdAt: Date; createdBy: string;
  // Coded offers leave command.recipients empty, so even a CT35 rollback cannot grant them without a code.
  codeRecipients?: string[];
  cancelledAt?: Date; cancelledBy?: string; claims: RewardClaim[];
};
const campaigns = (db: Db) => db.collection<Campaign>('controller_rewards');
// Permanent digest reservations prevent reusing even a spent, expired or cancelled code.
const reservations = (db: Db) => db.collection<{ _id: string; campaignId: string }>('controller_reward_codes');
const durable = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } } as const;
const noticeWriteOptions = { ...durable, timeoutMS: 750 };
const paused = () => process.env.CONTROLLER_PAUSE_FINANCE === 'true';
const publishingPaused = () => process.env.CONTROLLER_PAUSE_PUBLISHING === 'true';
function summary(c: Campaign, now: string) {
  const { kind, title, coins, starts_at, ends_at, recipients } = c.command;
  const notice_delivery = { pending: 0, delivered: 0, untracked: 0 };
  for (const claim of c.claims) notice_delivery[claim.notice ?? 'untracked']++;
  return { id: c._id, kind, title, coins, starts_at, ends_at, recipient_count: (c.codeRecipients ?? recipients).length,
    ...(c.command.code_hashes && { code_quota: c.command.code_hashes.length }),
    claimed_count: c.claims.length, notice_delivery,
    status: c.cancelledAt ? 'cancelled' : now < starts_at ? 'scheduled' : now >= ends_at ? 'ended' : 'active' };
}

/** Publication is isolated from settlement. The receipt ID also identifies its one inbox row. */
async function deliverNotice(db: Db, rewardId: string, { userId, receipt }: RewardClaim) {
  if (publishingPaused()) return;
  try {
    await withTransaction(async session => {
      const campaign = await campaigns(db).findOneAndUpdate(
        { _id: rewardId, claims: { $elemMatch: { userId, 'receipt.receipt_id': receipt.receipt_id, notice: 'pending' } } },
        { $set: { 'claims.$.notice': 'delivered' } },
        { session, returnDocument: 'before', projection: { 'command.title': 1 } },
      );
      if (!campaign) return;
      const now = new Date();
      await collections.notifications(db).insertOne({
        _id: receipt.receipt_id,
        type: 'atomic_energy',
        subject: 'Reward received',
        description: `${campaign.command.title} · ${receipt.coins} ${receipt.coins === 1 ? 'coin' : 'coins'} credited.`,
        priority: 'normal', status: 'active', dismissible: true,
        icon: 'energy', action: 'Open Energy', actionUrl: '/energypage',
        targetAudience: 'reward', targetUserId: userId,
        minAppVersion: null, maxAppVersion: null,
        createdAt: now, expiresAt: new Date(+now + 30 * day),
      }, { session });
    }, noticeWriteOptions);
  } catch {
    // The transaction leaves the receipt pending. The caller can retry notice delivery.
    console.warn('reward_notice_delivery_pending');
  }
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
  if (input.action === 'retry_notices') {
    const current = await col.findOne({ _id: input.reward_id });
    if (!current) throw httpError('reward_unavailable', 409);
    for (const claim of current.claims) {
      if (claim.notice === 'pending') await deliverNotice(db, current._id, claim);
    }
    const updated = await col.findOne({ _id: current._id });
    if (!updated) throw httpError('reward_unavailable', 409);
    return { reward: summary(updated, as_of) };
  }
  // The immutable create request is also the retry key. Replaying never reopens a campaign.
  const existing = await col.findOne({ _id: input.request_id });
  if (!existing) {
    if (paused()) return null;
    if (input.ends_at <= as_of) throw httpError('reward_unavailable', 409);
    if (await collections.users(db).countDocuments({ _id: { $in: input.recipients } }) !== input.recipients.length) {
      throw httpError('invalid_recipient', 409);
    }
    const campaign: Campaign = {
      _id: input.request_id, createdAt: now, createdBy: actor, claims: [],
      command: input.code_hashes ? { ...input, recipients: [] } : input,
      ...(input.code_hashes && { codeRecipients: input.recipients }),
    };
    try {
      if (input.code_hashes) {
        const codes = input.code_hashes.map(_id => ({ _id, campaignId: campaign._id }));
        await withTransaction(async session => {
          await col.insertOne(campaign, { session });
          await reservations(db).insertMany(codes, { session });
        }, durable);
      } else {
        await col.insertOne(campaign, { writeConcern: { w: 'majority' } });
      }
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  }
  const result = existing ?? await col.findOne({ _id: input.request_id });
  if (!result) throw httpError('code_conflict', 409);
  const original = result.codeRecipients ? { ...result.command, recipients: result.codeRecipients } : result.command;
  if (JSON.stringify(original) !== JSON.stringify(input)) throw httpError('reward_request_mismatch', 409);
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
function audience(userId: string, codeHash?: string) {
  return codeHash
    ? { codeRecipients: userId, 'command.code_hashes': codeHash }
    : { 'command.recipients': userId, 'command.code_hashes': { $exists: false } };
}
function available(userId: string, now: string, codeHash?: string) {
  return { ...audience(userId, codeHash), 'command.starts_at': { $lte: now }, 'command.ends_at': { $gt: now },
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
  return settle(db, userId, claim.parse(body));
}

// Accept just one canonical field. Never echo submitted bytes or a validation issue containing a code.
export async function redeemReward(db: Db, userId: string, raw: string) {
  const code = raw.length <= 256 &&
    /^[ \t\r\n]*\{[ \t\r\n]*"code"[ \t\r\n]*:[ \t\r\n]*"([a-f0-9]{32})"[ \t\r\n]*\}[ \t\r\n]*$/.exec(raw)?.[1];
  if (!code) return undefined;
  return settle(db, userId, { codeHash: createHash('sha256').update(code).digest('hex') });
}

async function settle(db: Db, userId: string, request: { reward_id: string } | { codeHash: string }) {
  const codeHash = 'codeHash' in request ? request.codeHash : undefined;
  const settled = await withTransaction(async session => {
    const col = campaigns(db);
    const reward_id = 'reward_id' in request ? request.reward_id :
      (await reservations(db).findOne({ _id: request.codeHash }, { session }))?.campaignId;
    if (!reward_id) throw httpError('reward_unavailable', 409);
    const campaign = await col.findOne({ _id: reward_id, ...audience(userId, codeHash) }, { session });
    if (!campaign) throw httpError('reward_unavailable', 409);
    const prior = campaign.claims.find(c => c.userId === userId);
    if (prior && prior.codeHash === codeHash) return { claim: prior, created: false };
    if (prior || (codeHash && campaign.claims.some(c => c.codeHash === codeHash))) {
      throw httpError('reward_unavailable', 409);
    }
    if (paused()) return null;
    const { kind, coins, title } = campaign.command;
    const now = new Date();
    if (!(await eligibleKinds(db, userId, now, session)).includes(kind)) throw httpError('reward_unavailable', 409);
    const receipt = { reward_id, coins, claimed_at: now.toISOString(), receipt_id: randomUUID() };
    const claim: RewardClaim = { userId, receipt, notice: 'pending', ...(codeHash && { codeHash }) };
    // A cancellation or concurrent claim conflicts on this document. Retry the entire
    // transaction so the loser sees either a closed window or the original receipt.
    const reserved = await col.updateOne({
      _id: reward_id, ...available(userId, receipt.claimed_at, codeHash),
      ...(codeHash && { 'claims.codeHash': { $ne: codeHash } }),
    }, { $push: { claims: claim } }, { session });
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
    return { claim, created: true };
  }, durable);
  if (settled?.created) await deliverNotice(db, settled.claim.receipt.reward_id, settled.claim);
  return settled?.claim.receipt ?? null;
}
