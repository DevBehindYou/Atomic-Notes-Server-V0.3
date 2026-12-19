import { createHash } from 'node:crypto';
import { ENERGY, NOTE_LIMIT_TIERS } from './energy.js';
import { coinPolicyActivation } from './coinPolicy.js';

export function policy() {
  const config = {
    energy: ENERGY,
    tiers: NOTE_LIMIT_TIERS,
    expiryActivation: coinPolicyActivation()?.toISOString() ?? null,
  };
  return { ...config, version: createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16) };
}
