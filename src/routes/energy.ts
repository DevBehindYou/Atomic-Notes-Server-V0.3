import { claimReward, listRewards, redeemReward } from '../lib/rewards.js';
import { legacyDateTimeSchema } from '../lib/legacyDateTime.js';
import { policy } from '../lib/controllerPolicy.js';
import { paidTargets, effectiveNoteLimit, CAPACITY_DAYS } from '../lib/noteCapacity.js';
import { COIN_VALIDITY_DAYS } from '../lib/coinPolicy.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { getDb } from '../db/mongo.js';
import { randomUUID } from 'node:crypto';
import { collections, type AtomicUserDoc } from '../db/collections.js';
import { requireAuth } from '../middleware/auth.js';
import {
  ENERGY,
  AUTO_CONVERT_BELOW,
  EnergyError,
  NOTE_LIMIT,
  energyEnsure,
  energyGrantDaily,
  claimWorkerEnergy,
  energyConvert,
  energyUpgradeNoteLimit,
  energyHistory,
} from '../lib/energy.js';

import { coinDetails, readCoinWallet } from '../lib/coinLots.js';
import { readHeldRefundEnergy } from '../lib/refundCredit.js';

const energy = new Hono();
energy.use('*', requireAuth);

energy.get('/rewards', async c => c.json(await listRewards(await getDb(), c.get('userId') as string)));
energy.post('/rewards/claim', async c => {
  const receipt = await claimReward(await getDb(), c.get('userId') as string, await c.req.json());
  return receipt ? c.json(receipt) : c.json({ error: 'operation_denied' }, 403);
});

energy.post('/rewards/redeem', async c => {
  if (new URL(c.req.url).search || !/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? '')) {
    return c.json({ error: 'invalid_request' }, 400);
  }
  const receipt = await redeemReward(await getDb(), c.get('userId') as string, await c.req.text());
  if (receipt === undefined) return c.json({ error: 'invalid_request' }, 400);
  return receipt ? c.json(receipt) : c.json({ error: 'operation_denied' }, 403);
});

function handleEnergyError(c: import('hono').Context, e: unknown) {
  if (e instanceof EnergyError) return c.json({ error: e.code }, 409);
  throw e;
}

/**
 * The live Flutter client's Wallet.fromMap/EnergyTx.fromMap (energy_models.dart)
 * read snake_case keys — a direct carry-over from when they read Supabase rows
 * directly. Internal storage here is camelCase (see db/collections.ts); these
 * two functions are the wire-format translation, same pattern as notes'
 * push/pull toWireRow. Getting this wrong doesn't throw — it silently shows
 * wrong numbers (energyCap always falling back to 120, every ledger delta
 * reading as 0), which is worse than an error, so keep this in sync with
 * energy_models.dart if either side's shape changes.
 */
function walletToWire(w: AtomicUserDoc | null, now: Date) {
  return w
    ? {
        coins: w.coins,
        coin_expiry_enabled: w.coinLotsVersion === 1,
        energy: w.energy,
        energy_cap: w.energyCap,
        note_limit: effectiveNoteLimit(w, now),
        last_daily_grant_at: w.lastDailyGrantAt ? w.lastDailyGrantAt.toISOString() : null,
      }
    : null;
}

// The nested wallet has a strict legacy schema. Publish optional metadata alongside it.
function walletState(w: AtomicUserDoc | null) {
  const now = new Date();
  return {
    wallet: walletToWire(w, now),
    note_limit_expires_at: w?.noteLimitExpiresAt && w.noteLimitExpiresAt > now
      ? w.noteLimitExpiresAt.toISOString() : null,
    auto_convert: {
      threshold: w?.autoConvertThreshold ? AUTO_CONVERT_BELOW : null,
      revision: w?.autoConvertRevision ?? null,
    },
    limits: limitsToWire(),
  };
}

/** The prices and ceilings, so the App shows what the Server enforces instead of a copy that can drift. */
function limitsToWire() {
  const active = policy();
  return {
    policy_version: active.version,
    coin_to_energy: active.energy.coinToEnergy,
    note_limit_free: NOTE_LIMIT.free,
    note_limit_ceiling: NOTE_LIMIT.ceiling,
    note_limit_direct_targets: paidTargets(active.tiers),
    note_limit_duration_days: CAPACITY_DAYS,
    coin_validity_days: active.expiryActivation ? COIN_VALIDITY_DAYS : null,
    note_limit_tiers: active.tiers.map((t) => ({
      limit: t.limit,
      name: t.name,
      cost_coins: t.costCoins,
    })),
    sync_standard_cost: ENERGY.syncStandardCost,
    sync_instant_cost: ENERGY.syncInstantCost,
    sync_standard_interval_seconds: ENERGY.standardSyncIntervalMs / 1000,
    daily_grant_energy: ENERGY.dailyGrant,
    daily_grant_interval_seconds: ENERGY.dailyGrantWindowMs / 1000,
  };
}

function historyToWire(rows: Awaited<ReturnType<typeof energyHistory>>) {
  return rows.map((r) => ({
    id: r._id,
    kind: r.kind,
    coins_delta: r.coinsDelta,
    energy_delta: r.energyDelta,
    resulting_coins: r.resultingCoins,
    resulting_energy: r.resultingEnergy,
    note: r.note,
    created_at: r.createdAt.toISOString(),
  }));
}

energy.post('/worker', async c => {
  const input = await c.req.json().catch(() => null);
  if (new URL(c.req.url).search || !z.object({}).strict().safeParse(input).success) {
    return c.json({ error: 'invalid_request' }, 400);
  }
  return c.json(await claimWorkerEnergy(await getDb(), c.get('userId') as string));
});

energy.post('/open', async (c) => {
  const grant = await energyGrantDaily(await getDb(), c.get('userId') as string);
  return c.json({ grant });
});

/** GET /energy reads the wallet without claiming a foreground grant. */
energy.get('/', async (c) => {
  const userId = c.get('userId') as string;
  const db = await getDb();
  await energyEnsure(db, userId);

  const wallet = await readCoinWallet(db, userId);
  const history = await energyHistory(db, userId);
  const details = wallet?.coinLotsVersion === 1 ? await coinDetails(db, userId) : null;
  const state = walletState(wallet && details?.enabled ? { ...wallet, coins: details.coins! } : wallet);
  return c.json({ ...state, wallet: wallet && state.wallet ? { ...state.wallet, held_refund_energy: readHeldRefundEnergy(wallet) } : null,
    coin_request_replay: true, coin_details: details, history: historyToWire(history) });
});

const policyVersion = z.string().regex(/^[a-f0-9]{16}$/).optional();
// Compare the last settings revision to reject stale devices and delayed
// retries. Enabling only arms future crossings, never an immediate debit.
const autoConvertSchema = z.object({
  threshold: z.literal(AUTO_CONVERT_BELOW).nullable(),
  revision: z.guid().nullable(),
  policy_version: z.string().regex(/^[a-f0-9]{16}$/),
}).strict();

energy.post('/auto-convert', async c => {
  const userId = c.get('userId') as string;
  const { threshold, revision, policy_version } = autoConvertSchema.parse(await c.req.json());
  const db = await getDb();
  const enabling = threshold !== null;
  if (enabling && (policy().version !== policy_version || ENERGY.coinToEnergy !== 40)) {
    return c.json({ error: 'policy_version_changed' }, 409);
  }
  const wallet = await collections.atomicUsers(db).findOneAndUpdate({
    _id: userId, autoConvertRevision: revision ?? { $exists: false },
    ...(enabling ? { energyCap: { $gte: threshold + 40 } } : {}),
  }, enabling ? { $set: { autoConvertThreshold: threshold, autoConvertRevision: randomUUID() } }
    : { $unset: { autoConvertThreshold: '' }, $set: { autoConvertRevision: randomUUID() } },
  { returnDocument: 'after' });
  if (!wallet) return c.json({ error: 'settings_changed' }, 409);
  return c.json({ saved: true });
});

const convertSchema = z.object({ coins: z.number().refine(Number.isInteger).positive().max(Number.MAX_SAFE_INTEGER), request_id: z.guid().optional(), policy_version: policyVersion });
energy.post('/convert', async (c) => {
  const userId = c.get('userId') as string;
  const db = await getDb();
  const { coins, request_id, policy_version } = convertSchema.parse(await c.req.json());
  try {
    await energyConvert(db, userId, coins, request_id, policy_version);
  } catch (e) {
    return handleEnergyError(c, e);
  }
  const wallet = await readCoinWallet(db, userId);
  return c.json(walletState(wallet));
});

/**
 * POST /energy/note-limit — buys a quoted higher tier of note capacity with coins, up to the ceiling.
 * [from_limit] is the limit the App showed, which makes a repeated call harmless.
 */
const noteLimitSchema = z.object({ from_limit: z.number().int().nonnegative(), target_limit: z.number().int().positive().max(1000).optional(),
  request_id: z.guid().optional(), policy_version: policyVersion });
energy.post('/note-limit', async (c) => {
  const userId = c.get('userId') as string;
  const db = await getDb();
  const { from_limit, request_id, policy_version, target_limit } = noteLimitSchema.parse(await c.req.json());
  try {
    await energyUpgradeNoteLimit(db, userId, from_limit, request_id, policy_version, target_limit);
    const wallet = await readCoinWallet(db, userId);
    return c.json(walletState(wallet));
  } catch (e) {
    return handleEnergyError(c, e);
  }
});

const cursorSchema = z.object({ at: legacyDateTimeSchema(), id: z.string().min(1).max(100) });
energy.get('/coins', async (c) => {
  const db = await getDb();
  const userId = c.get('userId') as string;
  await energyEnsure(db, userId);
  const cursor = c.req.query('cursor');
  if (cursor && cursor.length > 512) return c.json({ error: 'invalid_cursor' }, 400);
  const decoded = cursor ? cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString())) : null;
  return c.json(await coinDetails(db, userId, decoded ? { at: new Date(decoded.at), id: decoded.id } : undefined));
});

// Charging is done by the Server when a sync runs. A client can neither spend nor refund energy itself.
energy.post('/spend', (c) => c.json({ error: 'client_spending_disabled' }, 410));
energy.post('/spend-standard', (c) => c.json({ error: 'client_spending_disabled' }, 410));
// Refunds are performed only by the Server when a recorded sync fails.
energy.post('/refund', (c) => c.json({ error: 'client_refunds_disabled' }, 410));

export default energy;
