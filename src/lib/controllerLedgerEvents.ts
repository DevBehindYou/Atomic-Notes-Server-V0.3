import type { ClientSession, Db } from 'mongodb';
import { collections, type EnergyLedgerDoc } from '../db/collections.js';
import { coinFingerprint, coinOperationId } from './coinLots.js';

export const ledgerEvents = [
  'grant', 'deduction', 'burn', 'conversion', 'upgrade', 'expiry', 'refund', 'reversal', 'other',
] as const;

const kind = (value: string) => ({ $eq: ['$kind', value] });
const reason = (value: string) => ({ $eq: ['$reason', value] });
const positive = (field: string) => ({ $and: [{ $isNumber: field }, { $gt: [field, 0] }] });
const negative = (field: string) => ({ $and: [{ $isNumber: field }, { $lt: [field, 0] }] });
const adjust = kind('admin_adjust');

// Legacy kind strings remain the public wire format. Structured writer metadata
// takes priority here. Operator-supplied notes never identify refunds or reversals.
export const ledgerEvent = {
  $switch: {
    branches: [
      { case: { $and: [adjust, reason('controller_reversal')] }, then: 'reversal' },
      { case: { $and: [adjust, reason('coin_expired'), negative('$coinsDelta')] }, then: 'expiry' },
      { case: { $and: [adjust, reason('sync_refund'), { $eq: ['$coinsDelta', 0] }, positive('$energyDelta')] }, then: 'refund' },
      { case: kind('daily_grant'), then: 'grant' },
      { case: { $and: [kind('convert'), negative('$coinsDelta'), positive('$energyDelta')] }, then: 'conversion' },
      { case: { $and: [kind('purchase'), negative('$coinsDelta'), { $eq: ['$energyDelta', 0] }] }, then: 'upgrade' },
      { case: { $and: [kind('spend'), negative('$energyDelta')] }, then: 'burn' },
      { case: { $and: [adjust, positive('$coinsDelta')] }, then: 'grant' },
      { case: { $and: [adjust, negative('$coinsDelta')] }, then: 'deduction' },
    ],
    default: 'other',
  },
};

const evidenceLimit = 500;
const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
type Upgrade = Pick<EnergyLedgerDoc,
  'userId' | 'coinOperationId' | 'coinsDelta' | 'energyDelta' | 'resultingCoins' | 'resultingEnergy' | 'note' | 'lotIds'>;

// Check the selected retained window without streaming the ledger or exposing identifiers.
export async function reconcileUpgrades(db: Db, session: ClientSession, start: number, stop: number) {
  const opts = { session, maxTimeMS: 5000 };
  const ledger = collections.energyLedger(db);
  const rows = await ledger.find<Upgrade>({
    kind: 'purchase', coinsDelta: { $lt: 0 }, energyDelta: 0,
    createdAt: { $gte: new Date(start), $lt: new Date(stop) },
  }, {
    ...opts,
    projection: {
      userId: 1, coinOperationId: 1, coinsDelta: 1, energyDelta: 1,
      resultingCoins: 1, resultingEnergy: 1, note: 1, lotIds: 1,
    },
  }).limit(evidenceLimit + 1).toArray();
  if (rows.length > evidenceLimit) {
    return { status: 'window_too_large' as const, limit: evidenceLimit };
  }

  const ids = [...new Set(rows.flatMap(r =>
    typeof r.coinOperationId === 'string' && r.coinOperationId.startsWith(r.userId + ':') ? [r.coinOperationId] : [],
  ))];
  const owners = [...new Set(rows.map(r => r.userId))];
  const receipts = ids.length ? await collections.coinOperations(db).find({ _id: { $in: ids } }, {
    ...opts,
    projection: {
      userId: 1, requestId: 1, fingerprint: 1, allocations: 1, capacityDebit: 1,
      'result._id': 1, 'result.coins': 1, 'result.energy': 1, 'result.noteLimit': 1, 'result.coinLotsVersion': 1,
    },
  }).toArray() : [];
  const references = ids.length ? await ledger.aggregate<{ _id: string; count: number }>([
    { $match: { userId: { $in: owners }, coinOperationId: { $in: ids } } },
    { $group: { _id: '$coinOperationId', count: { $sum: 1 } } },
  ], { ...opts, allowDiskUse: false }).toArray() : [];
  const byId = new Map(receipts.map(r => [r._id, r]));
  const counts = new Map(references.map(r => [r._id, r.count]));
  const report = { status: 'checked' as const, confirmed: 0, confirmed_coins: 0, missing: 0, discrepant: 0 };
  for (const row of rows) {
    const id = row.coinOperationId;
    if (!id) { report.missing++; continue; }
    const receipt = byId.get(id);
    if (typeof id !== 'string' || !id.startsWith(row.userId + ':') || (counts.get(id) ?? 0) > 1) {
      report.discrepant++;
      continue;
    }
    if (!receipt) { report.missing++; continue; }
    const limits = typeof row.note === 'string' && /^Note limit (\d+) to (\d+) \(/.exec(row.note);
    const from = limits ? Number(limits[1]) : NaN;
    const to = limits ? Number(limits[2]) : NaN;
    const result = receipt.result;
    const capacityDebit = receipt.capacityDebit;
    const allocations = receipt.allocations;
    const refs = row.lotIds ?? [];
    const allocationsMatch = Array.isArray(allocations) && Array.isArray(refs) &&
      (result?.coinLotsVersion === 1
        ? allocations.every(a => typeof a?.lotId === 'string' && isAmount(a.amount) && a.amount > 0) &&
          new Set(allocations.map(a => a.lotId)).size === allocations.length &&
          allocations.reduce((total, a) => total + a.amount, 0) === -row.coinsDelta &&
          JSON.stringify(allocations.map(a => a.lotId).sort()) === JSON.stringify([...refs].sort())
        : allocations.length === 0 && refs.length === 0);
    if (receipt.userId !== row.userId || result?._id !== row.userId ||
      typeof receipt.requestId !== 'string' || coinOperationId(row.userId, receipt.requestId) !== id ||
      counts.get(id) !== 1 || !isAmount(from) || !isAmount(to) || to <= from ||
      !isAmount(row.coinsDelta) || !isAmount(report.confirmed_coins - row.coinsDelta) ||
      receipt.fingerprint !== coinFingerprint('capacity', [from]) ||
      result.noteLimit !== to || result.coins !== row.resultingCoins || result.energy !== row.resultingEnergy ||
      (capacityDebit !== undefined && (!isAmount(capacityDebit) || capacityDebit !== -row.coinsDelta)) ||
      !allocationsMatch) {
      report.discrepant++;
      continue;
    }
    if (result.coinLotsVersion !== 1 && capacityDebit === undefined) {
      report.missing++;
      continue;
    }
    report.confirmed++;
    report.confirmed_coins += -row.coinsDelta;
  }
  return report;
}
