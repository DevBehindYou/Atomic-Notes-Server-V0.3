// Only newly credited lots use this policy. Never recompute stored expiries.
export const COIN_VALIDITY_DAYS = 365;
export function coinExpiry(at: Date): Date {
  return new Date(at.getTime() + COIN_VALIDITY_DAYS * 86_400_000);
}

/** Only the separate production database opts in by default. */
export function coinPolicyActivation(now = new Date()): Date | null {
  const value = process.env.COIN_EXPIRY_ACTIVATED_AT ||
    (process.env.MONGODB_DB_NAME === 'atomic_notes_app_v03' ? '2026-12-31T18:30:00.000Z' : undefined);
  if (!value) return null;
  // Require an explicit UTC instant; ambiguous local dates must never activate an economy policy.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error('Invalid COIN_EXPIRY_ACTIVATED_AT');
  }
  const at = new Date(value);
  return now >= at ? at : null;
}
