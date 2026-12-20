const defaultDailyGrant = 20;
const defaultEnergyCap = 120;
export const stagingDailyGrantVariable = 'ATOMIC_STAGING_DAILY_ENERGY_GRANT';

export function stagingDailyGrantProblem(env: NodeJS.ProcessEnv): string | null {
  const value = env[stagingDailyGrantVariable];
  if (value === undefined) return null;
  if (!/^atomic_notes_app_staging(?:_[a-z0-9]+)?$/.test(env.MONGODB_DB_NAME ?? '') ||
      env.GOOGLE_REDIRECT_URI !== 'https://atomic-notes-app-server-staging.vercel.app/api/auth/callback') {
    return 'requires the dedicated staging database and callback';
  }
  if (!/^[1-9]\d{0,2}$/.test(value) || Number(value) > defaultEnergyCap) {
    return 'must be a whole number from 1 through the default energy cap';
  }
  return null;
}

/** Shared pricing constants; importing policy must not initialize MongoDB. */
export const ENERGY = {
  coinToEnergy: 40,
  get dailyGrant() {
    const problem = stagingDailyGrantProblem(process.env);
    if (problem) throw new Error(`${stagingDailyGrantVariable} ${problem}`);
    const value = process.env[stagingDailyGrantVariable];
    return value === undefined ? defaultDailyGrant : Number(value);
  },
  syncStandardCost: 5,
  syncInstantCost: 10,
  defaultEnergyCap,
  /** Standard sync once per interval by the Server clock; instant has no interval. */
  standardSyncIntervalMs: 60 * 60 * 1000,
  dailyGrantWindowMs: 24 * 60 * 60 * 1000,
} as const;
