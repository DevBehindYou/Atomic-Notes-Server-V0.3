import { ENERGY, defaults, deployedEconomy, openingGrant, workerWeekStart } from './energyPolicy.js';
import { policy } from './controllerPolicy.js';
import { capacityExpiry, effectiveNoteLimit } from './noteCapacity.js';
import { validateOrderedHistory } from './ledgerSequence.js';
import { appendLedger } from './ledger.js';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { collections, type AtomicUserDoc } from '../db/collections.js';
import { withTransaction } from '../db/mongo.js';
import { coinOperationId, coinFingerprint, prepareCoinWallet, readCoinWallet, recordCoinOperation, replayCoinOperation, requireCoinRequestId, spendCoinLots } from './coinLots.js';

/**
 * Ported from the real Postgres SQL (supabase/migrations/006_energy.sql,
 * 007_hourly_standard_sync.sql, 009_energy_refund.sql — read directly, not
 * reconstructed from call sites this time) to Node + MongoDB transactions in
 * place of SECURITY DEFINER functions. Three real discrepancies from this
 * file's earlier call-site-only reconstruction were caught and fixed once
 * the actual SQL was available: `energy_ensure` wasn't logging the 5-coin
 * welcome gift to the ledger at all; `energy_spend_standard`'s free-window
 * branch was advancing `last_standard_sync_at` when the real function
 * touches nothing on a free call (a bug that would have let a user sync free
 * indefinitely by syncing at least once an hour); and `energy_refund` used
 * `kind: 'spend'` where the real schema uses `kind: 'admin_adjust'` for any
 * server/operator-driven balance change, refunds included.
 *
 * Error codes are kept as the exact strings the Flutter client already
 * checks for (see EnergyService._friendly in the live app), so that if the
 * client is ever pointed at this API instead of Supabase, only the
 * transport (exception message -> HTTP error body) needs to change, not the
 * set of strings it's matching against.
 */

export { ENERGY } from './energyPolicy.js';

export const NOTE_LIMIT = {
  get free() { return deployedEconomy().tiers[0].limit; },
  get ceiling() { return deployedEconomy().tiers.at(-1)!.limit; },
};

// Unversioned clients only know the original price table. Replay committed
// operations before this check, even after a later deployment.
function requireCurrentQuote(version: string | undefined, kind: 'convert' | 'capacity') {
  const active = policy();
  const legacySafe = kind === 'convert'
    ? active.energy.coinToEnergy === defaults.energy.coinToEnergy
    : JSON.stringify(active.tiers) === JSON.stringify(defaults.tiers);
  if (version === undefined ? !legacySafe : version !== active.version) {
    throw new EnergyError('policy_version_changed');
  }
}

export class EnergyError extends Error {
  readonly expose = true;
  readonly status = 409;
  code: 'policy_version_changed' | 'insufficient_coins' | 'insufficient_energy' | 'energy_cap_exceeded' | 'invalid_amount' | 'note_limit_ceiling' | 'coin_request_id_required';
  constructor(code: EnergyError['code']) {
    super(code);
    this.code = code;
  }
}

async function getOrInitWallet(db: Db, userId: string): Promise<AtomicUserDoc> {
  const existing = await readCoinWallet(db, userId);
  if (existing) return existing;

  await withTransaction(async session => { await initWalletInSession(db, userId, session); });
  return (await readCoinWallet(db, userId))!;
}

export async function initWalletInSession(db: Db, userId: string, session: import('mongodb').ClientSession) {
  const col = collections.atomicUsers(db);
  const fresh: AtomicUserDoc = {
    _id: userId,
    username: '',
    noteLimit: NOTE_LIMIT.free,
    coins: 5, // welcome gift — new wallets only, confirmed against the real SQL (006_energy.sql's energy_ensure)
    energy: 0,
    energyCap: ENERGY.defaultEnergyCap,
    lastDailyGrantAt: null,
    lastStandardSyncAt: null,
    createdAt: new Date(),
  };

  // Transactional: the wallet row and its "Welcome gift" ledger entry appear
  // together or not at all, matching the real SQL (energy_ensure inserts
  // both inside one function). Upsert rather than insert: two concurrent
  // first-calls (e.g. energy_ensure racing a note sync on login) must not
  // throw a duplicate-key error — only whichever one actually inserts writes
  // the ledger entry.
  const result = await col.updateOne({ _id: userId }, { $setOnInsert: fresh }, { upsert: true, session });
  if (result.upsertedCount > 0) {
    await prepareCoinWallet(db, fresh, session, new Date(), true);
    await writeLedger(db, session, {
      userId,
      kind: 'admin_adjust',
      coinsDelta: 5,
      energyDelta: 0,
      resultingCoins: 5,
      resultingEnergy: 0,
      note: 'Welcome gift: 5 Atomic Coins',
    }, fresh);
  }
  return (await col.findOne({ _id: userId }, { session }))!;
}

/** The wallet, created with its welcome gift if missing. One read when it already exists. */
export const energyWallet = getOrInitWallet;

/** energy_ensure — idempotent wallet init. Safe to call as often as needed. */
export async function energyEnsure(db: Db, userId: string): Promise<void> {
  await getOrInitWallet(db, userId);
}

async function writeLedger(
  db: Db,
  session: import('mongodb').ClientSession,
  entry: {
    userId: string;
    kind: 'daily_grant' | 'convert' | 'spend' | 'purchase' | 'admin_adjust';
    coinsDelta: number;
    energyDelta: number;
    resultingCoins: number;
    resultingEnergy: number;
    note: string | null;
    coinOperationId?: string;
    lotIds?: string[];
  },
  wallet: AtomicUserDoc,
) {
  await appendLedger(db, session,
    { _id: randomUUID(), createdAt: new Date(), ...entry }, wallet);
}

/** Only an explicit foreground open can claim. A full wallet uses the day
 * without creating a ledger credit. Return only the committed increment. */
export async function energyGrantDaily(db: Db, userId: string) {
  const now = new Date();
  if (openingGrant(await getOrInitWallet(db, userId), now) === null) return null;
  return withTransaction(async (session) => {
    const col = collections.atomicUsers(db);

    const wallet = await col.findOne({ _id: userId }, { session });
    const actualDelta = wallet && openingGrant(wallet, now);
    if (!wallet || actualDelta === null) return null;

    // The filter repeats what was read, so a concurrent grant (two devices opening at once) can't double-apply:
    // MongoDB detects the write conflict between the two transactions either way, and the retry then finds
    // nothing owed. This keeps the guard explicit rather than relying only on that.
    const updated = await col.findOneAndUpdate(
      { _id: userId, lastDailyGrantAt: wallet.lastDailyGrantAt },
      { $inc: { energy: actualDelta }, $set: { lastDailyGrantAt: now } },
      { returnDocument: 'after', session },
    );
    if (!updated || actualDelta === 0) return null;

    await writeLedger(db, session, {
      userId,
      kind: 'daily_grant',
      coinsDelta: 0,
      energyDelta: actualDelta,
      resultingCoins: updated.coins,
      resultingEnergy: updated.energy,
      note: 'Daily energy grant',
    }, updated);
    return { added: actualDelta, energy: updated.energy, cap: updated.energyCap };
  });
}

export async function claimWorkerEnergy(db: Db, userId: string) {
  const added = 20;
  const now = new Date();
  return withTransaction(async session => {
    const col = collections.atomicUsers(db);
    const current = await col.findOne({ _id: userId }, { session }) ??
      await initWalletInSession(db, userId, session);
    if (current.lastWorkerGrantAt && current.lastWorkerGrantAt >= workerWeekStart(now)) {
      return { status: 'claimed' };
    }
    // A full wallet forfeits this week. A partially filled wallet can
    // make room for the whole bonus without losing a fraction of it.
    const full = current.energy >= current.energyCap;
    if (!full && current.energy + added > current.energyCap) return { status: 'no_room' };
    const updated = await col.findOneAndUpdate(
      { _id: userId, lastWorkerGrantAt: current.lastWorkerGrantAt ?? { $exists: false } },
      { $inc: { energy: full ? 0 : added }, $set: { lastWorkerGrantAt: now } },
      { session, returnDocument: 'after' },
    );
    if (!updated) return { status: 'claimed' };
    if (full) return { status: 'full' };
    await appendLedger(db, session, {
      _id: randomUUID(), userId, createdAt: now, kind: 'admin_adjust', reason: 'worker_grant',
      coinsDelta: 0, energyDelta: added, resultingCoins: updated.coins,
      resultingEnergy: updated.energy, note: 'Weekly worker bonus',
    }, updated);
    return { status: 'credited', grant: { added, energy: updated.energy, cap: updated.energyCap } };
  });
}

/** energy_convert — coins -> energy at the quoted rate. Hard-rejects if it would exceed the cap. */
export async function energyConvert(db: Db, userId: string, coins: number, requestId?: string, version?: string): Promise<void> {
  if (!Number.isSafeInteger(coins) || coins <= 0) throw new EnergyError('invalid_amount');
  await getOrInitWallet(db, userId);

  await withTransaction(async (session) => {
    const col = collections.atomicUsers(db);
    const fingerprint = coinFingerprint('convert', [coins]);
    if (await replayCoinOperation(db, userId, requestId, fingerprint, session)) return;
    requireCurrentQuote(version, 'convert');
    const current = await col.findOne({ _id: userId }, { session });
    if (!current) throw new EnergyError('invalid_amount');
    const wallet = await prepareCoinWallet(db, current, session);
    requireCoinRequestId(wallet, requestId);

    await convertInSession(db, wallet, coins, requestId, session);
  });
}

// A prior opt-in remains on. Ignore the old slider value during settlement.
export const AUTO_CONVERT_BELOW = 40;

/** Called only within the transaction closing a charged sync. Its status is
 * the idempotency guard. A later settings revision cancels in-flight consent. */
export async function convertOnCrossing(db: Db, session: import('mongodb').ClientSession,
  userId: string, revision: string) {
  const current = await collections.atomicUsers(db).findOne({ _id: userId }, { session });
  if (!current || current.autoConvertRevision !== revision || !current.autoConvertThreshold ||
      current.energy >= AUTO_CONVERT_BELOW || ENERGY.coinToEnergy !== 40 ||
      current.energy + 40 > current.energyCap) return;
  const wallet = await prepareCoinWallet(db, current, session);
  if (wallet.coins < 1) return;
  await convertInSession(db, wallet, 1, randomUUID(), session, true);
}

async function convertInSession(db: Db, wallet: AtomicUserDoc, coins: number, requestId: string | undefined,
  session: import('mongodb').ClientSession, automatic = false) {
    const userId = wallet._id;
    const col = collections.atomicUsers(db);
    const fingerprint = coinFingerprint('convert', [coins]);
    if (wallet.coins < coins) throw new EnergyError('insufficient_coins');
    const energyGain = coins * ENERGY.coinToEnergy;
    if (wallet.energy + energyGain > wallet.energyCap) throw new EnergyError('energy_cap_exceeded');

    const updated = await col.findOneAndUpdate(
      { _id: userId, coins: { $gte: coins } }, // re-check under the transaction
      { $inc: { coins: -coins, energy: energyGain } },
      { returnDocument: 'after', session },
    );
    if (!updated) throw new EnergyError('insufficient_coins');

    const allocations = await spendCoinLots(db, wallet, coins, session);
    await recordCoinOperation(db, updated, requestId, fingerprint, allocations, session);
    await writeLedger(db, session, {
      userId,
      kind: 'convert',
      ...(requestId ? { coinOperationId: coinOperationId(userId, requestId), lotIds: allocations.map((a) => a.lotId) } : {}),
      coinsDelta: -coins,
      energyDelta: energyGain,
      resultingCoins: updated.coins,
      resultingEnergy: updated.energy,
      note: automatic ? 'Auto-converted 1 coin' : `Converted ${coins} coins`,
    }, updated);
}

/**
 * Buys the quoted higher tier, or the next tier for legacy clients. [fromLimit] is the limit the caller saw, so the call is
 * safe to repeat: when the limit has already moved past it, the purchase went through and the wallet is
 * returned unchanged instead of charging a second time.
 */
export async function energyUpgradeNoteLimit(db: Db, userId: string, fromLimit: number, requestId?: string, version?: string, target?: number): Promise<AtomicUserDoc> {
  if (!Number.isInteger(fromLimit) || fromLimit < 0) throw new EnergyError('invalid_amount');
  await getOrInitWallet(db, userId);

  return withTransaction(async (session) => {
    const col = collections.atomicUsers(db);
    const fingerprint = coinFingerprint('capacity', target === undefined ? [fromLimit] : [fromLimit, target]);
    const replay = await replayCoinOperation(db, userId, requestId, fingerprint, session);
    if (replay) return replay;
    const createdAt = new Date();
    const wallet = await prepareCoinWallet(db, (await col.findOne({ _id: userId }, { session }))!, session, createdAt);
    const current = effectiveNoteLimit(wallet, createdAt);
    const tiers = deployedEconomy().tiers;
    const direct = tiers.find(t => t.limit === target && t.costCoins > 0);
    if (target !== undefined && (!requestId || !version || target !== direct?.limit || target <= fromLimit)) {
      throw new EnergyError('invalid_amount');
    }
    if (current > fromLimit && target === undefined) {
      await recordCoinOperation(db, wallet, requestId, fingerprint, [], session);
      return wallet;
    }
    if (current !== fromLimit) throw new EnergyError('invalid_amount');
    // After a reset, fromLimit alone cannot distinguish a retry from a new order.
    if (wallet.noteLimitExpiresAt && wallet.noteLimitExpiresAt <= createdAt && !requestId) {
      throw new EnergyError('coin_request_id_required');
    }

    requireCurrentQuote(version, 'capacity');
    // A prior purchase can fall between current tiers or above the new ceiling.
    const nextTier = target === undefined ? tiers.find(t => t.limit > current) : direct;
    if (!nextTier) throw new EnergyError('note_limit_ceiling');
    if (wallet.coins < nextTier.costCoins) throw new EnergyError('insufficient_coins');

    const updated = await col.findOneAndUpdate(
      { _id: userId, noteLimit: wallet.noteLimit, coins: { $gte: nextTier.costCoins } },
      { $inc: { coins: -nextTier.costCoins }, $set: {
        noteLimit: nextTier.limit, noteLimitExpiresAt: capacityExpiry(createdAt),
        ...(NOTE_LIMIT.free === 25 ? { capacityVersion: 2 as const } : {}),
      } },
      { returnDocument: 'after', session },
    );
    if (!updated) throw new EnergyError('insufficient_coins');

    const allocations = await spendCoinLots(db, wallet, nextTier.costCoins, session);
    const ledgerId = randomUUID();
    const evidenceId = requestId ?? ledgerId;
    await recordCoinOperation(db, updated, evidenceId, fingerprint, allocations, session, createdAt,
      { ledgerId, coinsDebited: nextTier.costCoins });
    await appendLedger(db, session, {
      _id: ledgerId,
      createdAt,
      userId,
      kind: 'purchase',
      coinOperationId: coinOperationId(userId, evidenceId),
      lotIds: allocations.map((a) => a.lotId),
      coinsDelta: -nextTier.costCoins,
      energyDelta: 0,
      resultingCoins: updated.coins,
      resultingEnergy: updated.energy,
      note: `Note limit ${fromLimit} to ${nextTier.limit} (${nextTier.name})`,
    }, updated);
    return updated;
  });
}

/**
 * energy_refund — reverses a charge that couldn't be delivered (e.g. sync
 * upload failed after energy was already spent). No `refund` kind exists in
 * the live schema's check constraint (daily_grant/convert/spend/purchase/
 * admin_adjust only) — logged as `spend` with a positive delta, same
 * convention a refund would need under that constraint.
 */
export async function energyRefund(db: Db, userId: string, amount: number, reason: string): Promise<void> {
  if (!Number.isInteger(amount) || amount <= 0) return; // no-op, matches the live client's guard
  await getOrInitWallet(db, userId);

  await withTransaction(async (session) => {
    const col = collections.atomicUsers(db);
    const wallet = await col.findOne({ _id: userId }, { session });
    if (!wallet) return;

    const actualDelta = Math.max(0, Math.min(amount, wallet.energyCap - wallet.energy));
    if (actualDelta === 0) return; // already at cap — nothing to credit

    const updated = await col.findOneAndUpdate(
      { _id: userId },
      { $inc: { energy: actualDelta } },
      { returnDocument: 'after', session },
    );
    if (!updated) return;

    await writeLedger(db, session, {
      userId,
      kind: 'admin_adjust', // confirmed against the real SQL (009_energy_refund.sql) — not 'spend', this backend's first-pass guess
      coinsDelta: 0,
      energyDelta: actualDelta,
      resultingCoins: updated.coins,
      resultingEnergy: updated.energy,
      note: `Refund: ${reason}`,
    }, updated);
  });
}

/** User-visible history is bounded independently of financial-record retention. */
export async function energyHistory(db: Db, userId: string) {
  return withTransaction(async session => {
    const wallet = await collections.atomicUsers(db).findOne({ _id: userId }, { session });
    const sort: import('mongodb').Sort = wallet?.historyRetentionVersion === 1
      ? { historySequence: -1 } : { createdAt: -1, _id: -1 };
    const rows = await collections.energyLedger(db).find({ userId }, { session }).sort(sort)
      .limit(wallet?.historyRetentionVersion === 1 ? 52 : 50).toArray();
    if (wallet?.historyRetentionVersion === 1) {
      validateOrderedHistory(wallet, rows);
      if (rows.length > 50) throw new Error('ledger_sequence_invariant');
    }
    return rows;
  }, { readConcern: { level: 'snapshot' } });
}
