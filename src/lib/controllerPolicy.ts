import { createHash } from 'node:crypto';
import { ENERGY, NOTE_LIMIT_TIERS } from './energy.js';
import { coinPolicyActivation } from './coinPolicy.js';

export function policySnapshot(config: {
  energy: { [Key in keyof typeof ENERGY]: number };
  tiers: typeof NOTE_LIMIT_TIERS;
  expiryActivation: string | null;
}) {
  return { ...config, version: createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16) };
}

export function policy() {
  return policySnapshot({
    energy: { ...ENERGY },
    tiers: NOTE_LIMIT_TIERS,
    expiryActivation: coinPolicyActivation()?.toISOString() ?? null,
  });
}
