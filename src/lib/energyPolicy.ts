import { z } from 'zod';

/** Monday at 00:00 UTC for every account. */
export function workerWeekStart(now: Date) {
  const monday = new Date(now);
  monday.setUTCHours(0, 0, 0, 0);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  return monday;
}

/** Production days begin at midnight UTC. Null means already claimed.
 * Zero means this opening consumes the window at full capacity. */
export function openingGrant(wallet: { lastDailyGrantAt: Date | null, energy: number, energyCap: number }, now: Date) {
  const window = ENERGY.dailyGrantWindowMs;
  const last = wallet.lastDailyGrantAt;
  if (last && Math.floor(last.getTime() / window) >= Math.floor(now.getTime() / window)) return null;
  return Math.max(0, Math.min(ENERGY.dailyGrant, wallet.energyCap - wallet.energy));
}

export const stagingDailyGrantVariable = 'ATOMIC_STAGING_DAILY_ENERGY_GRANT';
export const stagingPolicyVariable = 'ATOMIC_STAGING_ECONOMY_POLICY';
const amount = z.number().int().min(1).max(120);
const interval = z.number().int().min(60_000).max(604_800_000).refine(ms => ms % 60_000 === 0);

// Field order is also the canonical order of the existing policy fingerprint.
export const economyConfiguration = z.object({
  energy: z.object({
    coinToEnergy: amount,
    dailyGrant: amount,
    syncStandardCost: amount,
    syncInstantCost: amount,
    defaultEnergyCap: amount,
    standardSyncIntervalMs: interval,
    dailyGrantWindowMs: interval,
  }).strict().refine(e => e.syncStandardCost <= e.syncInstantCost &&
    Math.max(e.dailyGrant, e.coinToEnergy, e.syncInstantCost) <= e.defaultEnergyCap),
  tiers: z.array(z.object({
    limit: z.number().int().min(1).max(1000),
    name: z.string().min(1).max(32).regex(/^[A-Za-z0-9][A-Za-z0-9 -]*$/).refine(name => name === name.trim()),
    costCoins: z.number().int().min(0).max(100_000),
  }).strict()).min(2).max(12).refine(tiers =>
    new Set(tiers.map(t => t.name.toLowerCase())).size === tiers.length &&
    tiers.every((t, i) => i === 0 ? (t.limit === 30 || t.limit === 25) && t.costCoins === 0 :
      t.limit > tiers[i - 1].limit && t.costCoins > 0)),
}).strict();

export type EconomyConfiguration = z.infer<typeof economyConfiguration>;
export const defaults = economyConfiguration.parse({
  energy: {
    coinToEnergy: 40, dailyGrant: 20, syncStandardCost: 5, syncInstantCost: 10,
    defaultEnergyCap: 120, standardSyncIntervalMs: 3_600_000, dailyGrantWindowMs: 86_400_000,
  },
  tiers: [
    { limit: 30, name: 'Tachyon', costCoins: 0 },
    { limit: 40, name: 'Antimatter', costCoins: 10 },
    { limit: 50, name: 'Monopole', costCoins: 20 },
    { limit: 100, name: 'Strangelet', costCoins: 30 },
    { limit: 200, name: 'God', costCoins: 50 },
  ],
});

// All accounts switch together, including existing free accounts. Set the
// same immutable activation instant on every instance after clients are ready.
export const directCapacity = economyConfiguration.parse({
  energy: defaults.energy,
  tiers: [
    { limit: 25, name: 'Tachyon', costCoins: 0 },
    { limit: 50, name: 'Antimatter', costCoins: 10 },
    { limit: 75, name: 'Monopole', costCoins: 20 },
    { limit: 100, name: 'Strangelet', costCoins: 30 },
    { limit: 200, name: 'God', costCoins: 50 },
  ],
});

export function capacityCutover(env = process.env) {
  const value = env.ATOMIC_CAPACITY_V2_AT;
  if (!value) return null;
  const at = new Date(value);
  if (!Number.isFinite(+at) || at.toISOString() !== value) throw new Error('invalid capacity activation');
  return at;
}

let cached: { source: string; value: EconomyConfiguration } | undefined;
export function deployedEconomy(env: NodeJS.ProcessEnv = process.env): EconomyConfiguration {
  const legacy = env[stagingDailyGrantVariable];
  const source = env[stagingPolicyVariable];
  const activation = capacityCutover(env);
  if (legacy === undefined && source === undefined) {
    return activation && +activation <= Date.now() ? directCapacity : defaults;
  }
  if (activation) throw new Error('cannot combine capacity rollout and staging overrides');
  if (!/^atomic_notes_app_staging(?:_[a-z0-9]+)?$/.test(env.MONGODB_DB_NAME ?? '') ||
      env.GOOGLE_REDIRECT_URI !== 'https://atomic-notes-app-server-staging.vercel.app/api/auth/callback') {
    throw new Error('requires the dedicated staging database and callback');
  }
  if (source === undefined) {
    if (!legacy || !/^[1-9]\d{0,2}$/.test(legacy) || Number(legacy) > defaults.energy.defaultEnergyCap) {
      throw new Error('must be a whole number from 1 through the default energy cap');
    }
    return { ...defaults, energy: { ...defaults.energy, dailyGrant: Number(legacy) } };
  }
  if (legacy !== undefined) throw new Error('cannot combine grant and full policy overrides');
  if (cached?.source === source) return cached.value;
  try {
    if (source.length > 4096) throw new Error();
    const value = economyConfiguration.parse(JSON.parse(source));
    if (value.tiers[0].limit !== 30) throw new Error('staging free tier must be 30');
    cached = { source, value };
    return value;
  } catch {
    throw new Error('invalid economy configuration');
  }
}

// Resolve lazily so tooling can import protocol modules without initializing a database.
export const ENERGY = {
  get coinToEnergy() { return deployedEconomy().energy.coinToEnergy; },
  get dailyGrant() { return deployedEconomy().energy.dailyGrant; },
  get syncStandardCost() { return deployedEconomy().energy.syncStandardCost; },
  get syncInstantCost() { return deployedEconomy().energy.syncInstantCost; },
  get defaultEnergyCap() { return deployedEconomy().energy.defaultEnergyCap; },
  get standardSyncIntervalMs() { return deployedEconomy().energy.standardSyncIntervalMs; },
  get dailyGrantWindowMs() { return deployedEconomy().energy.dailyGrantWindowMs; },
};
