import type { ClientSession, Db } from 'mongodb';
import { collections, type EnergyLedgerDoc } from '../db/collections.js';
import { REORDER_WINDOW_MS } from '../db/economicReconciliation.js';

const maxRows = 10_000;
type Amount = { coins: number; energy: number };
type LedgerRow = Pick<
  EnergyLedgerDoc,
  | 'userId'
  | 'createdAt'
  | 'historySequence'
  | 'coinsDelta'
  | 'energyDelta'
  | 'resultingCoins'
  | 'resultingEnergy'
>;

const zero = (): Amount => ({ coins: 0, energy: 0 });
const change = (row: LedgerRow): Amount => ({ coins: row.coinsDelta, energy: row.energyDelta });
const balance = (row: LedgerRow): Amount => ({ coins: row.resultingCoins, energy: row.resultingEnergy });
const add = (a: Amount, b: Amount): Amount => ({ coins: a.coins + b.coins, energy: a.energy + b.energy });
const subtract = (a: Amount, b: Amount): Amount => ({
  coins: a.coins - b.coins,
  energy: a.energy - b.energy,
});
const same = (a: Amount, b: Amount) => a.coins === b.coins && a.energy === b.energy;
const valid = (value: Amount) => Number.isSafeInteger(value.coins) && Number.isSafeInteger(value.energy);

function checkChain(rows: LedgerRow[]) {
  if (rows.some((row) => !valid(change(row)) || !valid(balance(row)))) return { outcome: 'unknown' } as const;
  if (rows.some((row) => row.historySequence !== undefined)) {
    if (rows.some((row) => !Number.isSafeInteger(row.historySequence) || row.historySequence! < 1))
      return { outcome: 'unknown' } as const;
    rows.sort((a, b) => a.historySequence! - b.historySequence!);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].historySequence !== rows[i - 1].historySequence! + 1)
        return { outcome: 'unknown' } as const;
    }
  }
  const opening = subtract(balance(rows[0]), change(rows[0]));
  let cursor = opening;
  let net = zero();
  if (!valid(opening)) return { outcome: 'unknown' } as const;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    cursor = add(cursor, change(row));
    if (!same(cursor, balance(row))) {
      // Legacy timestamps can reflect creation order instead of transaction
      // order. A short gap alone cannot establish a discrepancy.
      const nearby = i > 0 && Math.abs(+row.createdAt - +rows[i - 1].createdAt) <= REORDER_WINDOW_MS;
      return { outcome: row.historySequence === undefined && nearby ? 'unknown' : 'discrepant' } as const;
    }
    net = add(net, change(row));
    if (!valid(net)) return { outcome: 'unknown' } as const;
  }
  return { outcome: 'matched', opening, net, closing: cursor } as const;
}

export async function balanceReport(db: Db, session: ClientSession, start: number, stop: number, now: Date) {
  const opts = { session, maxTimeMS: 5000 };
  const window = { from: new Date(start), through: new Date(stop - 1), as_of: now, limit: maxRows };
  const records = await collections
    .energyLedger(db)
    .find<LedgerRow>(
      { createdAt: { $gte: window.from, $lt: new Date(stop) } },
      {
        ...opts,
        projection: {
          userId: 1,
          createdAt: 1,
          historySequence: 1,
          coinsDelta: 1,
          energyDelta: 1,
          resultingCoins: 1,
          resultingEnergy: 1,
          _id: 0,
        },
      },
    )
    .limit(maxRows + 1)
    .toArray();
  if (records.length > maxRows) return { ...window, status: 'limit_exceeded' as const };

  const owners = new Map<string, LedgerRow[]>();
  let unattributed = 0;
  for (const row of records) {
    if (typeof row.userId !== 'string' || !row.userId) {
      unattributed++;
      continue;
    }
    const list = owners.get(row.userId);
    if (list) list.push(row);
    else owners.set(row.userId, [row]);
  }
  const summary = {
    owners: owners.size,
    matched: 0,
    discrepant: 0,
    unknown: 0,
    unattributed,
    entries: records.length,
    opening: zero(),
    net: zero(),
    closing: zero(),
  };
  const current = stop === +now + 1 ? { matched: 0, discrepant: 0, unknown: 0 } : null;
  const ledgerClose = new Map<string, Amount>();
  for (const [owner, rows] of owners) {
    rows.sort((a, b) => +a.createdAt - +b.createdAt);
    // Legacy entries that share a boundary millisecond have no reliable order.
    const sameTimestamp = rows.some(
      (row, i) => i > 0 && row.historySequence === undefined && +row.createdAt === +rows[i - 1].createdAt,
    );
    const chain = sameTimestamp ? { outcome: 'unknown' as const } : checkChain(rows);
    summary[chain.outcome]++;
    if (chain.outcome !== 'matched') continue;
    summary.opening = add(summary.opening, chain.opening);
    summary.net = add(summary.net, chain.net);
    summary.closing = add(summary.closing, chain.closing);
    if (current) ledgerClose.set(owner, chain.closing);
  }

  if (current) {
    for (const ids of chunks([...ledgerClose.keys()], 1000)) {
      const wallets = await collections
        .atomicUsers(db)
        .find({ _id: { $in: ids } }, { ...opts, projection: { _id: 1, coins: 1, energy: 1 } })
        .toArray();
      const found = new Map(wallets.map((wallet) => [wallet._id, wallet]));
      for (const id of ids) {
        const wallet = found.get(id);
        const actual = wallet && { coins: wallet.coins, energy: wallet.energy };
        if (!actual || !valid(actual)) current.unknown++;
        else if (same(actual, ledgerClose.get(id)!)) current.matched++;
        else current.discrepant++;
      }
    }
  }
  const archived = await db
    .collection('ledger_history_archives')
    .findOne({}, { ...opts, projection: { _id: 1 } });
  if (![summary.opening, summary.net, summary.closing].every(valid))
    return { ...window, status: 'totals_unavailable' as const };
  return { ...window, status: 'ready' as const, summary, current, archived: Boolean(archived) };
}

function* chunks<T>(values: T[], size: number) {
  for (let start = 0; start < values.length; start += size) yield values.slice(start, start + size);
}
