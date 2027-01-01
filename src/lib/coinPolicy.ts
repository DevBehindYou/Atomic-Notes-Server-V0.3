import type { CoinLotDoc } from '../db/collections.js';

// The clock starts at the original credit, including when importing a balance.
export const V03_DATABASE = 'atomic_notes_app_v03';
export const COIN_VALIDITY_DAYS = 365;
export function coinExpiry(at: Date): Date {
  return new Date(at.getTime() + COIN_VALIDITY_DAYS * 86_400_000);
}

/** Only the separate production database opts in by default. */
export function coinPolicyActivation(now = new Date()): Date | null {
  const value = process.env.COIN_EXPIRY_ACTIVATED_AT ||
    (process.env.MONGODB_DB_NAME === V03_DATABASE ? '2026-12-31T18:30:00.000Z' : undefined);
  if (!value) return null;
  // Require an explicit UTC instant; ambiguous local dates must never activate an economy policy.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error('Invalid COIN_EXPIRY_ACTIVATED_AT');
  }
  const at = new Date(value);
  return now >= at ? at : null;
}

// An opening balance may include partially spent gifts and several later grants.
// With a fixed term, earliest expiry first means the newest credits survive.
// Require a continuous ledger back to the credits covering the balance. A
// missing receipt must never invent a credit time or silently renew coins.
export function openingCoinLots(userId: string, balance: number, now: Date,
  newestFirst: ReadonlyArray<{ createdAt: Date; coinsDelta: number; resultingCoins: number }>): CoinLotDoc[] {
  const lots: CoinLotDoc[] = [];
  let remaining = balance, expected = balance, lastTime = now.getTime();
  for (const row of newestFirst) {
    if (!remaining) break;
    if (!(row.createdAt instanceof Date) || !Number.isFinite(+row.createdAt) || +row.createdAt > lastTime
      || !Number.isSafeInteger(row.coinsDelta) || row.resultingCoins !== expected
      || !Number.isSafeInteger(expected - row.coinsDelta) || expected - row.coinsDelta < 0) {
      throw new Error('opening_coin_history_inconsistent');
    }
    expected -= row.coinsDelta;
    lastTime = +row.createdAt;
    if (row.coinsDelta <= 0) continue;
    const amount = Math.min(remaining, row.coinsDelta);
    const operationId = `${userId}:opening`;
    lots.push({ _id: lots.length ? `${operationId}:${lots.length}` : operationId,
      userId, source: 'legacy', operationId, amount, remaining: amount,
      creditedAt: row.createdAt, expiresAt: coinExpiry(row.createdAt) });
    remaining -= amount;
  }
  if (remaining) throw new Error('opening_coin_history_incomplete');
  return lots;
}

export function lotToWire(lot: CoinLotDoc, now: Date) {
  return { id: lot._id, source: lot.source, credited_at: lot.creditedAt.toISOString(),
    expires_at: lot.expiresAt?.toISOString() ?? null, amount: lot.amount,
    remaining: lot.expiresAt && lot.expiresAt <= now ? 0 : lot.remaining };
}
