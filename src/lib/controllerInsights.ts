import type { Db } from 'mongodb';
import { z } from 'zod';
import { collections } from '../db/collections.js';
import { withTransaction } from '../db/mongo.js';
import { httpError } from './httpError.js';

export const insightSchema = z.union([
  z.object({ days: z.union([z.literal(7), z.literal(30), z.literal(90)]) }).strict(),
  z.object({ user_id: z.guid() }).strict(),
]);
const day = 86400000;
export async function insights(db: Db, query: z.infer<typeof insightSchema>) {
  return withTransaction(
    async (session) => {
      const opts = { session, maxTimeMS: 5000, allowDiskUse: false };
      const now = new Date();
      if ('user_id' in query) {
        const id = query.user_id;
        if (!(await collections.users(db).findOne({ _id: id }, { ...opts, projection: { _id: 1 } })))
          throw httpError('unknown_recipient', 409);
        const wallet = await collections
          .atomicUsers(db)
          .findOne({ _id: id }, { ...opts, projection: { lastDailyGrantAt: 1, lastStandardSyncAt: 1 } });
        const sessions = await collections
          .sessions(db)
          .countDocuments({ userId: id, revoked: false, expiresAt: { $gt: now } }, opts);
        const signIn = await collections
          .sessions(db)
          .findOne({ userId: id }, { ...opts, sort: { createdAt: -1 }, projection: { createdAt: 1 } });
        const rows = await collections
          .energyLedger(db)
          .find(
            { userId: id },
            {
              ...opts,
              projection: {
                _id: 0,
                kind: 1,
                createdAt: 1,
                coinsDelta: 1,
                energyDelta: 1,
                resultingCoins: 1,
                resultingEnergy: 1,
              },
            },
          )
          .sort({ createdAt: -1, _id: -1 })
          .limit(20)
          .toArray();
        return {
          sessions,
          signIn: signIn?.createdAt ?? null,
          grant: wallet?.lastDailyGrantAt ?? null,
          sync: wallet?.lastStandardSyncAt ?? null,
          rows,
        };
      }
      const from = new Date(Math.floor(now.getTime() / day) * day - (query.days - 1) * day);
      const range = { createdAt: { $gte: from, $lte: now } };
      const bucket = { $dateToString: { date: '$createdAt', format: '%Y-%m-%d', timezone: 'UTC' } };
      const out = (field: string) => ({ $max: [0, { $multiply: [field, -1] }] });
      const spend = (label: string) => ({
        $sum: {
          $cond: [{ $and: [{ $eq: ['$kind', 'spend'] }, { $eq: ['$note', label] }] }, out('$energyDelta'), 0],
        },
      });
      const movement = await collections
        .energyLedger(db)
        .aggregate(
          [
            { $match: range },
            {
              $group: {
                _id: bucket,
                events: { $sum: 1 },
                credited: { $sum: { $max: [0, '$coinsDelta'] } },
                debited: { $sum: out('$coinsDelta') },
                converted: { $sum: { $cond: [{ $eq: ['$kind', 'convert'] }, out('$coinsDelta'), 0] } },
                expired: { $sum: { $cond: [{ $eq: ['$reason', 'coin_expired'] }, out('$coinsDelta'), 0] } },
                upgrades: { $sum: { $cond: [{ $eq: ['$kind', 'purchase'] }, out('$coinsDelta'), 0] } },
                received: { $sum: { $max: [0, '$energyDelta'] } },
                spent: { $sum: out('$energyDelta') },
                daily: { $sum: { $cond: [{ $eq: ['$kind', 'daily_grant'] }, { $max: [0, '$energyDelta'] }, 0] } },
                instant: spend('Instant sync'),
                standard: spend('Standard sync'),
              },
            },
          ],
          opts,
        )
        .toArray();
      const growth = await collections
        .users(db)
        .aggregate([{ $match: range }, { $group: { _id: bucket, joined: { $sum: 1 } } }], opts)
        .toArray();
      const tiers = await collections
        .atomicUsers(db)
        .aggregate(
          [
            { $group: { _id: '$noteLimit', wallets: { $sum: 1 } } },
            { $sort: { wallets: -1, _id: 1 } },
            { $limit: 10 },
          ],
          opts,
        )
        .toArray();
      const archived = !!(await db
        .collection('ledger_history_archives')
        .findOne({}, { ...opts, projection: { _id: 1 } }));
      const rows = Array.from({ length: query.days }, (_, i) => {
        const date = new Date(from.getTime() + i * day).toISOString().slice(0, 10);
        const entry = movement.find((v) => v._id === date);
        return {
          date,
          joined: growth.find((v) => v._id === date)?.joined ?? 0,
          events: entry?.events ?? 0,
          credited: entry?.credited ?? 0,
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
      return { rows, tiers, archived, as_of: now };
    },
    { readConcern: { level: 'snapshot' } },
  );
}
