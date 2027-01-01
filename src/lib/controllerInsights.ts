import type { Db, Document, Filter } from 'mongodb';
import { z } from 'zod';
import { collections, type EnergyLedgerDoc } from '../db/collections.js';
import { withTransaction } from '../db/mongo.js';
import { httpError } from './httpError.js';

import { deployedEconomy, directCapacity } from './energyPolicy.js';
import { balanceReport } from './controllerBalanceReport.js';
import {
  ledgerEvent, ledgerEvents, reconcileUpgrades, upgradeEvidenceLimit, upgradeLotLimit, type Upgrade,
} from './controllerLedgerEvents.js';

const period = z.union([
  z.object({ days: z.union([z.literal(7), z.literal(30), z.literal(90)]) }).strict(),
  z.object({ hours: z.literal(24) }).strict(),
  z.object({ from: z.iso.date(), through: z.iso.date() }).strict(),
]);
const activityPosition = z
  .object({ at: z.iso.datetime({ precision: 3 }), id: z.guid(), owner: z.guid() })
  .strict();
const activityKinds = z.enum(['daily_grant', 'convert', 'spend', 'purchase', 'admin_adjust']);
export const insightSchema = z.union([
  period,
  z.object({ reconcile: period }).strict(),
  z
    .object({
      user_id: z.guid(),
      activity_kind: activityKinds.optional(),
      activity_event: z.enum(ledgerEvents).optional(),
      activity_after: activityPosition.optional(),
    })
    .strict()
    .refine(q => !(q.activity_kind && q.activity_event)),
]);
const day = 86400000;
function interval(query: z.infer<typeof period>, now: Date) {
  const end = +now + 1; // inclusive millisecond at the snapshot boundary
  const today = Math.floor(+now / day) * day;
  const unit = 'hours' in query ? 3600000 : day;
  const start =
    'hours' in query ? end - day : 'days' in query ? today - (query.days - 1) * day : Date.parse(query.from);
  const last = 'through' in query ? Date.parse(query.through) : today;
  if (!Number.isFinite(start + last) || last > today || last < start || last - start >= 90 * day || start < 0)
    throw httpError('invalid_interval', 409);
  const stop = Math.min(end, last + day);
  const count = Math.ceil((stop - start) / unit);
  // Yesterday's comparison for today ends at the same UTC time of day.
  const prior = start - count * unit;
  const priorStop = prior + (stop - start);
  return { start, stop, unit, count, prior, priorStop };
}
export async function insights(db: Db, query: z.infer<typeof insightSchema>) {
  return withTransaction(
    async (session) => {
      const opts = { session, maxTimeMS: 5000, allowDiskUse: false };
      const now = new Date();
      if ('reconcile' in query) {
        const { start, stop } = interval(query.reconcile, now);
        return balanceReport(db, session, start, stop, now);
      }
      if ('user_id' in query) {
        const id = query.user_id;
        if (!(await collections.users(db).findOne({ _id: id }, { ...opts, projection: { _id: 1 } })))
          throw httpError('unknown_recipient', 409);
        const wallet = await collections
          .atomicUsers(db)
          .findOne(
            { _id: id },
            { ...opts, projection: { lastDailyGrantAt: 1, lastStandardSyncAt: 1, coinLotsVersion: 1 } },
          );
        const expiring =
          wallet?.coinLotsVersion === 1
            ? await collections
                .coinLots(db)
                .aggregate<{ amount: number; first: Date }>(
                  [
                    {
                      $match: {
                        userId: id,
                        remaining: { $gt: 0 },
                        expiresAt: { $gt: now, $lte: new Date(+now + 7 * day) },
                      },
                    },
                    { $group: { _id: null, amount: { $sum: '$remaining' }, first: { $min: '$expiresAt' } } },
                  ],
                  opts,
                )
                .next()
            : null;
        const sessions = await collections
          .sessions(db)
          .countDocuments({ userId: id, revoked: false, expiresAt: { $gt: now } }, opts);
        const signIn = await collections
          .sessions(db)
          .findOne({ userId: id }, { ...opts, sort: { createdAt: -1 }, projection: { createdAt: 1 } });
        const after = query.activity_after;
        if (after?.owner !== undefined && after.owner !== id) throw httpError('invalid_cursor', 409);
        const predicate: Filter<EnergyLedgerDoc> = {
          userId: id,
          ...(query.activity_kind && { kind: query.activity_kind }),
          ...(query.activity_event && { $expr: { $eq: [ledgerEvent, query.activity_event] } }),
        };
        if (after) {
          const at = new Date(after.at);
          predicate.$or = [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: after.id } }];
        }
        const rows = await collections
          .energyLedger(db)
          .find<EnergyLedgerDoc & { event: (typeof ledgerEvents)[number] }>(predicate, {
            ...opts,
            projection: {
              _id: 1,
              kind: 1,
              reason: 1,
              createdAt: 1,
              coinsDelta: 1,
              energyDelta: 1,
              resultingCoins: 1,
              resultingEnergy: 1,
              event: ledgerEvent,
            },
          })
          .sort({ createdAt: -1, _id: -1 })
          .limit(21)
          .toArray();
        return {
          event_filter: true,
          sessions,
          expiring_7: expiring?.amount ?? 0,
          next_expiry: expiring?.first ?? null,
          signIn: signIn?.createdAt ?? null,
          grant: wallet?.lastDailyGrantAt ?? null,
          sync: wallet?.lastStandardSyncAt ?? null,
          rows: rows
            .slice(0, 20)
            .map(({ kind, reason, event, createdAt, coinsDelta, energyDelta, resultingCoins, resultingEnergy }) => ({
              kind,
              event,
              createdAt,
              coinsDelta,
              energyDelta,
              resultingCoins,
              resultingEnergy,
              category:
                reason === 'controller_reversal' ? 'reversal' : reason === 'coin_expired' ? 'expiry' : null,
            })),
          activity_after:
            rows.length === 21 ? { at: rows[19].createdAt.toISOString(), id: rows[19]._id, owner: id } : null,
        };
      }
      const { start, stop, prior, priorStop, count, unit } = interval(query, now);
      const range = {
        $or: [
          { createdAt: { $gte: new Date(prior), $lt: new Date(priorStop) } },
          { createdAt: { $gte: new Date(start), $lt: new Date(stop) } },
        ],
      };
      const bucket = { $floor: { $divide: [{ $subtract: ['$createdAt', new Date(prior)] }, unit] } };
      const out = (field: string) => ({ $max: [0, { $multiply: [field, -1] }] });
      const spend = (label: string) => ({
        $sum: {
          $cond: [{ $and: [{ $eq: ['$kind', 'spend'] }, { $eq: ['$note', label] }] }, out('$energyDelta'), 0],
        },
      });
      const classified = (event: (typeof ledgerEvents)[number], value: unknown) => ({
        $sum: { $cond: [{ $eq: ['$event', event] }, value, 0] },
      });
      const evidence = await collections
        .energyLedger(db)
        .aggregate<{ movement: Document[]; upgrades: Upgrade[] }>(
          [
            { $match: range },
            { $set: { event: ledgerEvent } },
            { $facet: {
              upgrades: [
                { $match: { event: 'upgrade', createdAt: { $gte: new Date(start), $lt: new Date(stop) } } },
                { $limit: upgradeEvidenceLimit + 1 },
                { $project: {
                  userId: 1, createdAt: 1, coinOperationId: 1, coinsDelta: 1,
                  resultingCoins: 1, resultingEnergy: 1, note: 1,
                  lotIds: { $cond: [{ $isArray: '$lotIds' }, { $slice: ['$lotIds', upgradeLotLimit + 1] }, '$lotIds'] },
                } },
              ],
              movement: [
                {
                  $group: {
                    _id: bucket,
                    events: { $sum: 1 },
                    credited: { $sum: { $max: [0, '$coinsDelta'] } },
                    granted: classified('grant', { $max: [0, '$coinsDelta'] }),
                    deducted: classified('deduction', out('$coinsDelta')),
                    burned: classified('burn', out('$energyDelta')),
                    refunded: classified('refund', { $max: [0, '$energyDelta'] }),
                    debited: { $sum: out('$coinsDelta') },
                    converted: classified('conversion', out('$coinsDelta')),
                    expired: classified('expiry', out('$coinsDelta')),
                    upgrades: classified('upgrade', out('$coinsDelta')),
                    restored: {
                      $sum: {
                        $cond: [{ $eq: ['$event', 'reversal'] }, { $max: [0, '$coinsDelta'] }, 0],
                      },
                    },
                    reclaimed: {
                      $sum: { $cond: [{ $eq: ['$event', 'reversal'] }, out('$coinsDelta'), 0] },
                    },
                    received: { $sum: { $max: [0, '$energyDelta'] } },
                    spent: { $sum: out('$energyDelta') },
                    daily: {
                      $sum: { $cond: [{ $eq: ['$kind', 'daily_grant'] }, { $max: [0, '$energyDelta'] }, 0] },
                    },
                    instant: spend('Instant sync'),
                    standard: spend('Standard sync'),
                  },
                },
              ],
            } },
          ],
          opts,
        )
        .next();
      const growth = await collections
        .users(db)
        .aggregate([{ $match: range }, { $group: { _id: bucket, joined: { $sum: 1 } } }], opts)
        .toArray();
      const tiers = await collections
        .atomicUsers(db)
        .aggregate(
          [
            { $group: { _id: { $cond: [
              { $and: [{ $eq: [{ $type: '$noteLimitExpiresAt' }, 'date'] }, { $lte: ['$noteLimitExpiresAt', now] }] },
              deployedEconomy().tiers[0].limit,
              deployedEconomy() === directCapacity ? { $switch: { branches: [
                { case: { $eq: ['$capacityVersion', 2] }, then: '$noteLimit' },
                { case: { $eq: ['$noteLimit', 30] }, then: 25 },
                { case: { $eq: ['$noteLimit', 40] }, then: 50 },
                { case: { $eq: ['$noteLimit', 50] }, then: 75 },
              ], default: '$noteLimit' } } : '$noteLimit',
            ] }, wallets: { $sum: 1 } } },
            { $sort: { wallets: -1, _id: 1 } },
            { $limit: 10 },
          ],
          opts,
        )
        .toArray();
      const archived = !!(await db
        .collection('ledger_history_archives')
        .findOne({}, { ...opts, projection: { _id: 1 } }));
      const ledger = new Map((evidence?.movement ?? []).map((r) => [r._id, r]));
      const accounts = new Map(growth.map((r) => [r._id, r.joined]));
      const series = (offset: number) =>
        Array.from({ length: count }, (_, i) => {
          const key = offset + i;
          const iso = new Date(prior + key * unit).toISOString();
          const entry = ledger.get(key);
          return {
            date: unit === day ? iso.slice(0, 10) : iso,
            joined: accounts.get(key) ?? 0,
            restored: entry?.restored ?? 0,
            reclaimed: entry?.reclaimed ?? 0,
            events: entry?.events ?? 0,
            credited: entry?.credited ?? 0,
            granted: entry?.granted ?? 0,
            deducted: entry?.deducted ?? 0,
            burned: entry?.burned ?? 0,
            refunded: entry?.refunded ?? 0,
            debited: entry?.debited ?? 0,
            converted: entry?.converted ?? 0,
            expired: entry?.expired ?? 0,
            upgrades: entry?.upgrades ?? 0,
            received: entry?.received ?? 0,
            spent: entry?.spent ?? 0,
            daily: entry?.daily ?? 0,
            instant: entry?.instant ?? 0,
            standard: entry?.standard ?? 0,
          };
        });
      return {
        rows: series(count),
        previous: series(0),
        tiers,
        archived,
        as_of: now,
        through: new Date(stop - 1),
        previous_through: new Date(priorStop - 1),
        upgrade_receipts: await reconcileUpgrades(db, session, evidence?.upgrades ?? []),
        monetary_purchases: 'unavailable',
      };
    },
    { readConcern: { level: 'snapshot' } },
  );
}
