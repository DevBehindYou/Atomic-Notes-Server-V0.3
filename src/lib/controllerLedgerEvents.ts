import type { ClientSession, Db } from 'mongodb';
import { collections, type EnergyLedgerDoc } from '../db/collections.js';
import { coinFingerprint, coinOperationId } from './coinLots.js';

export const ledgerEvents = [
  'grant', 'deduction', 'burn', 'conversion', 'upgrade', 'expiry', 'refund', 'reversal', 'adjustment', 'other',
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
      { case: { $and: [adjust, reason('worker_grant'), positive('$energyDelta')] }, then: 'grant' },
      { case: kind('daily_grant'), then: 'grant' },
      { case: { $and: [kind('convert'), negative('$coinsDelta'), positive('$energyDelta')] }, then: 'conversion' },
      { case: { $and: [kind('purchase'), negative('$coinsDelta'), { $eq: ['$energyDelta', 0] }] }, then: 'upgrade' },
      { case: { $and: [kind('spend'), negative('$energyDelta')] }, then: 'burn' },
      {
        case: { $and: [adjust, { $or: [
          { $and: [positive('$coinsDelta'), negative('$energyDelta')] },
          { $and: [negative('$coinsDelta'), positive('$energyDelta')] },
        ] }] },
        then: 'adjustment',
      },
      { case: { $and: [adjust, positive('$coinsDelta')] }, then: 'grant' },
      { case: { $and: [adjust, negative('$coinsDelta')] }, then: 'deduction' },
      { case: { $and: [adjust, reason('operator_adjustment'), positive('$energyDelta')] }, then: 'grant' },
      { case: { $and: [adjust, reason('operator_adjustment'), negative('$energyDelta')] }, then: 'deduction' },
    ],
    default: 'other',
  },
};

export const upgradeEvidenceLimit = 500;
export const upgradeLotLimit = 200;
const reportLotLimit = 5000;
const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
export type Upgrade = Pick<EnergyLedgerDoc,
  '_id' | 'userId' | 'createdAt' | 'coinOperationId' | 'coinsDelta' | 'resultingCoins' | 'resultingEnergy' | 'note' | 'lotIds'>;

// The existing period aggregation supplies the bounded evidence sample. The
// follow-up reads are by primary key and share its snapshot.
export async function reconcileUpgrades(db: Db, session: ClientSession, rows: Upgrade[]) {
  const opts = { session, maxTimeMS: 5000 };
  if (rows.length > upgradeEvidenceLimit) {
    return { status: 'window_too_large' as const, limit: upgradeEvidenceLimit };
  }

  const ids = [...new Set(rows.flatMap(r =>
    typeof r.coinOperationId === 'string' && r.coinOperationId.startsWith(r.userId + ':') ? [r.coinOperationId] : [],
  ))];
  const receipts = ids.length ? await collections.coinOperations(db).find({ _id: { $in: ids } }, {
    ...opts,
    projection: {
      userId: 1, requestId: 1, fingerprint: 1, capacity: 1, createdAt: 1,
      allocations: { $slice: upgradeLotLimit + 1 },
      'result._id': 1, 'result.coins': 1, 'result.energy': 1, 'result.noteLimit': 1, 'result.coinLotsVersion': 1,
    },
  }).toArray() : [];
  const lotIds = new Set<string>();
  for (const receipt of receipts) {
    if (!receipt.capacity || !Array.isArray(receipt.allocations)) continue;
    if (receipt.allocations.length > upgradeLotLimit) return { status: 'allocation_limit' as const };
    for (const allocation of receipt.allocations) {
      if (typeof allocation?.lotId === 'string') lotIds.add(allocation.lotId);
    }
    if (lotIds.size > reportLotLimit) return { status: 'allocation_limit' as const };
  }
  const lots = lotIds.size ? await collections.coinLots(db).find({ _id: { $in: [...lotIds] } }, {
    ...opts, projection: { userId: 1, amount: 1 },
  }).toArray() : [];
  const byId = new Map(receipts.map(r => [r._id, r]));
  const byLot = new Map(lots.map(lot => [lot._id, lot]));
  const report = { status: 'checked' as const, confirmed: 0, confirmed_coins: 0, missing: 0, discrepant: 0 };
  for (const row of rows) {
    const id = row.coinOperationId;
    if (!id) { report.missing++; continue; }
    const receipt = byId.get(id);
    if (typeof id !== 'string' || !id.startsWith(row.userId + ':')) {
      report.discrepant++;
      continue;
    }
    if (!receipt) { report.missing++; continue; }
    if (receipt.capacity === undefined) { report.missing++; continue; }
    const limits = typeof row.note === 'string' && /^Note limit (\d+) to (\d+) \(/.exec(row.note);
    const from = limits ? Number(limits[1]) : NaN;
    const to = limits ? Number(limits[2]) : NaN;
    const result = receipt.result;
    const capacity = receipt.capacity;
    const allocations = receipt.allocations;
    const refs = row.lotIds ?? [];
    const allocationsMatch = Array.isArray(allocations) && Array.isArray(refs) &&
      (result?.coinLotsVersion === 1
        ? allocations.every(a => {
            const lot = byLot.get(a?.lotId);
            return lot?.userId === row.userId && isAmount(a.amount) && a.amount > 0 && a.amount <= lot.amount;
          }) &&
          new Set(allocations.map(a => a.lotId)).size === allocations.length &&
          allocations.reduce((total, a) => total + a.amount, 0) === -row.coinsDelta &&
          JSON.stringify(allocations.map(a => a.lotId).sort()) === JSON.stringify([...refs].sort())
        : allocations.length === 0 && refs.length === 0);
    if (receipt.userId !== row.userId || result?._id !== row.userId ||
      typeof receipt.requestId !== 'string' || coinOperationId(row.userId, receipt.requestId) !== id ||
      capacity?.ledgerId !== row._id || !(receipt.createdAt instanceof Date) || !(row.createdAt instanceof Date) ||
      +receipt.createdAt !== +row.createdAt || !isAmount(from) || !isAmount(to) || to <= from ||
      !isAmount(row.coinsDelta) || !isAmount(report.confirmed_coins - row.coinsDelta) ||
      (receipt.fingerprint !== coinFingerprint('capacity', [from]) &&
        receipt.fingerprint !== coinFingerprint('capacity', [from, to])) ||
      result.noteLimit !== to || result.coins !== row.resultingCoins || result.energy !== row.resultingEnergy ||
      !isAmount(capacity.coinsDebited) || capacity.coinsDebited !== -row.coinsDelta ||
      !allocationsMatch) {
      report.discrepant++;
      continue;
    }
    report.confirmed++;
    report.confirmed_coins += -row.coinsDelta;
  }
  return report;
}
