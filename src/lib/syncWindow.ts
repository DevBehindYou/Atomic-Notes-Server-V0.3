import type { AtomicUserDoc } from '../db/collections.js';
import { ENERGY } from './energyPolicy.js';
import { httpError } from './httpError.js';

/** Shared standard interval evaluated with the caller's wallet/time. */
export function assertSyncWindow(mode: 'standard' | 'instant', wallet: Pick<AtomicUserDoc, 'lastStandardSyncAt'>, now: Date) {
  if (mode === 'standard' && wallet.lastStandardSyncAt !== null) {
    // UTC clock hours are account-wide. Keep the admission timestamp intact
    // for refunds and audit, and preserve custom non-hourly cooldown policies.
    const interval = ENERGY.standardSyncIntervalMs;
    const admitted = wallet.lastStandardSyncAt.getTime();
    const start = interval === 3_600_000 ? Math.floor(admitted / interval) * interval : admitted;
    const waitMs = start + interval - now.getTime();
    if (waitMs > 0) throw httpError('sync_cooldown', 429, { retry_after_seconds: Math.ceil(waitMs / 1000) });
  }
}
