import { deployedEconomy, directCapacity, type EconomyConfiguration } from './energyPolicy.js';

export const CAPACITY_DAYS = 180;
export function capacityExpiry(at: Date): Date {
  return new Date(at.getTime() + CAPACITY_DAYS * 86_400_000);
}

type Capacity = {
  noteLimit: number; noteLimitExpiresAt?: Date | null;
  capacityVersion?: number;
};

// Translate old paid tiers on read. Keep the original term and receipts.
export function effectiveNoteLimit(wallet?: Capacity | null, now = new Date()) {
  if (!wallet || (wallet.noteLimitExpiresAt && wallet.noteLimitExpiresAt <= now)) return deployedEconomy().tiers[0].limit;
  if (!wallet.capacityVersion && deployedEconomy() === directCapacity) {
    if (wallet.noteLimit === 30) return 25;
    if (wallet.noteLimit === 40) return 50;
    if (wallet.noteLimit === 50) return 75;
  }
  return wallet.noteLimit;
}

export function paidTargets(tiers: EconomyConfiguration['tiers']) {
  return tiers.filter(t => t.costCoins > 0).map(t => t.limit);
}
