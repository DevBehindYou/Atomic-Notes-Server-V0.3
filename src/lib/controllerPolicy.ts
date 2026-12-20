import { createHash } from 'node:crypto';
import { deployedEconomy, type EconomyConfiguration } from './energyPolicy.js';
import { coinPolicyActivation } from './coinPolicy.js';

export function policySnapshot(config: {
  energy: EconomyConfiguration['energy'];
  tiers: EconomyConfiguration['tiers'];
  expiryActivation: string | null;
}) {
  return { ...config, version: createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16) };
}

export function policy() {
  return policySnapshot({
    ...deployedEconomy(),
    expiryActivation: coinPolicyActivation()?.toISOString() ?? null,
  });
}
