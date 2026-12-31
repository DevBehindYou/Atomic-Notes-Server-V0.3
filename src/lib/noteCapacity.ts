import { defaults, type EconomyConfiguration } from './energyPolicy.js';

export const VALIDITY_DAYS = 365;
export function annualExpiry(at: Date): Date {
  return new Date(at.getTime() + VALIDITY_DAYS * 86_400_000);
}

// Untimed pre-policy entitlements retain their original limit.
export function effectiveNoteLimit(wallet?: { noteLimit: number; noteLimitExpiresAt?: Date | null } | null, now = new Date()) {
  return !wallet || (wallet.noteLimitExpiresAt && wallet.noteLimitExpiresAt <= now)
    ? defaults.tiers[0].limit : wallet.noteLimit;
}

export function directTier(tiers: EconomyConfiguration['tiers']) {
  return tiers.find(t => t.limit === 200 && t.name === 'God' && t.costCoins === 50);
}
