import type { ClientSession, Db, Document } from 'mongodb';
import { z } from 'zod';
import { atomicUserSchema, collections, type AtomicUserDoc } from '../db/collections.js';
import { ENERGY } from './energyPolicy.js';
import { httpError } from './httpError.js';
import { escapeRegex } from './validation.js';

export const directorySchema = z
  .object({
    q: z
      .string()
      .trim()
      .max(254)
      .regex(/^[^\0]*$/)
      .optional(),
    filter: z.enum(['all', 'wallet', 'no_wallet', 'vault']).optional(),
    cursor: z.string().optional(),
    limit: z.union([z.literal(25), z.literal(50), z.literal(100)]).optional(),
  })
  .strict();

const userId = z.guid();
const freeNoteLimit = atomicUserSchema.shape.noteLimit.parse(undefined);

function afterId(cursor: string): string {
  // A canonical base64url-encoded 36-byte GUID. Buffer also accepts malformed input.
  if (cursor.length !== 48) throw httpError('invalid_cursor', 409);
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!userId.safeParse(id).success || Buffer.from(id).toString('base64url') !== cursor) {
    throw httpError('invalid_cursor', 409);
  }
  return id;
}

type Source = 'users' | 'atomic_users' | 'vaults';

function membership(from: Source, exists: boolean): Document[] {
  return [
    {
      $lookup: {
        from,
        localField: '_id',
        foreignField: '_id',
        pipeline: [{ $project: { _id: 1 } }],
        as: 'membership',
      },
    },
    { $match: { 'membership.0': { $exists: exists } } },
  ];
}

type Profile = {
  _id: string;
  email: string;
  createdAt: Date;
  wallet?: Pick<AtomicUserDoc, 'username' | 'coins' | 'energy' | 'energyCap' | 'noteLimit' | 'coinLotsVersion'>;
  hasVault: boolean;
  totalNotes: number;
  spendable: number;
};

/** The caller supplies the snapshot. Never initialize wallets or settle expiry here. */
export async function listUsers(
  db: Db,
  session: ClientSession,
  query: z.infer<typeof directorySchema>,
  selected?: string[],
) {
  const { limit = 25, filter = 'all', q, cursor } = directorySchema.parse(query);
  const after = cursor === undefined ? undefined : afterId(cursor);
  if (selected && selected.length > 50) throw httpError('limit_exceeded', 409);
  const selection = selected && z.array(userId).parse(selected);
  const options = { session, maxTimeMS: 5000, allowDiskUse: false };
  const now = new Date();

  // Seek by immutable _id. Check membership before limiting so sparse filters,
  // orphan wallets and duplicate usernames cannot hide the next recipient.
  async function candidates(source: Source, match: Document = {}) {
    const pipeline: Document[] = [];
    if (after || selection) {
      pipeline.push({
        $match: {
          _id: {
            ...(after && { $gt: after }),
            ...(selection && { $in: selection }),
          },
        },
      });
    }
    pipeline.push({ $match: match }, { $sort: { _id: 1 } });
    if (source !== 'users') pipeline.push(...membership('users', true));
    if (filter === 'vault' && source !== 'vaults') pipeline.push(...membership('vaults', true));
    if (filter === 'wallet' && source !== 'atomic_users') pipeline.push(...membership('atomic_users', true));
    if (filter === 'no_wallet') pipeline.push(...membership('atomic_users', false));
    pipeline.push({ $limit: limit + 1 }, { $project: { _id: 1 } });
    const hits = await db.collection(source).aggregate<{ _id: string }>(pipeline, options).toArray();
    return hits.map((hit) => hit._id);
  }

  let ids: string[];
  if (q) {
    // Search each owning collection directly. The existing email index is binary
    // and usernames can be mixed case, so bound scan time as well as result size.
    const exact = { $regex: `^\\s*${escapeRegex(q)}\\s*$`, $options: 'i' };
    const matches = new Set<string>();
    if (q.includes('@') || userId.safeParse(q).success) {
      const field = q.includes('@') ? 'email' : '_id';
      for (const id of await candidates('users', { [field]: exact })) matches.add(id);
    }
    if (filter !== 'no_wallet') {
      for (const id of await candidates('atomic_users', { username: exact })) matches.add(id);
    }
    // Both streams have the same binary GUID order and can overlap.
    ids = [...matches].sort();
  } else {
    ids = await candidates(filter === 'vault' ? 'vaults' : filter === 'wallet' ? 'atomic_users' : 'users');
  }

  const page = ids.slice(0, limit);
  if (!page.length) return { rows: [], next_cursor: null };
  const profiles = await collections
    .users(db)
    .aggregate<Profile>(
      [
        { $match: { _id: { $in: page } } },
        { $sort: { _id: 1 } },
        { $limit: limit },
        { $project: { email: 1, createdAt: 1 } },
        {
          $lookup: {
            from: 'atomic_users',
            localField: '_id',
            foreignField: '_id',
            pipeline: [
              {
                $project: {
                  _id: 0,
                  username: 1,
                  coins: 1,
                  energy: 1,
                  energyCap: 1,
                  noteLimit: 1,
                  coinLotsVersion: 1,
                },
              },
            ],
            as: 'wallets',
          },
        },
        { $set: { wallet: { $arrayElemAt: ['$wallets', 0] } } },
        {
          $lookup: {
            from: 'vaults',
            localField: '_id',
            foreignField: '_id',
            pipeline: [{ $project: { _id: 1 } }],
            as: 'vault',
          },
        },
        {
          $lookup: {
            from: 'notes',
            localField: '_id',
            foreignField: 'userId',
            pipeline: [{ $match: { deleted: false } }, { $count: 'n' }],
            as: 'notes',
          },
        },
        {
          $lookup: {
            from: 'coin_lots',
            localField: '_id',
            foreignField: 'userId',
            pipeline: [
              {
                $match: {
                  remaining: { $gt: 0 },
                  $or: [{ expiresAt: { $type: 'null' } }, { expiresAt: { $gt: now } }],
                },
              },
              { $group: { _id: null, coins: { $sum: '$remaining' } } },
            ],
            as: 'lots',
          },
        },
        {
          $project: {
            email: 1,
            createdAt: 1,
            wallet: 1,
            hasVault: { $gt: [{ $size: '$vault' }, 0] },
            totalNotes: { $ifNull: [{ $arrayElemAt: ['$notes.n', 0] }, 0] },
            spendable: { $ifNull: [{ $arrayElemAt: ['$lots.coins', 0] }, 0] },
          },
        },
      ],
      options,
    )
    .toArray();

  const rows = profiles.map(({ _id, email, createdAt, wallet, hasVault, totalNotes, spendable }) => ({
    user_id: _id,
    email,
    username: wallet?.username || null,
    has_wallet: Boolean(wallet),
    coins: wallet?.coinLotsVersion === 1 ? spendable : (wallet?.coins ?? 0),
    energy: wallet?.energy ?? 0,
    energy_cap: wallet?.energyCap ?? ENERGY.defaultEnergyCap,
    note_limit: wallet?.noteLimit ?? freeNoteLimit,
    total_notes: totalNotes,
    has_vault: hasVault,
    created_at: createdAt.toISOString(),
  }));
  const next_cursor = ids.length > limit ? Buffer.from(page[limit - 1]).toString('base64url') : null;
  return { rows, next_cursor };
}
