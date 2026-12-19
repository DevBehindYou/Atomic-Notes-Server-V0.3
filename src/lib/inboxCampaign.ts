import { createHash, createHmac } from 'node:crypto';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { collections } from '../db/collections.js';
import { withTransaction } from '../db/mongo.js';
import { directoryFilter, listUsers } from './adminDirectory.js';
import { httpError } from './httpError.js';

const link = z.enum(['https://atomic-notes.devbehindyou.com/', 'https://atomic-notes.devbehindyou.com/updates']);
const audience = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('selected'), ids: z.array(z.guid()).min(1).max(50) }).strict(),
  z
    .object({
      scope: z.literal('filtered'),
      filter: directoryFilter,
      q: z
        .string()
        .trim()
        .max(254)
        .regex(/^[^\0]*$/),
    })
    .strict(),
  z.object({ scope: z.literal('all') }).strict(),
]);
const draft = z
  .object({
    id: z.guid(),
    audience,
    type: z.enum([
      'server_down',
      'server_restored',
      'maintenance',
      'new_update',
      'update_required',
      'bug_report',
      'bug_fixed',
      'new_feature',
      'upcoming_feature',
      'security',
      'account',
      'atomic_energy',
      'general',
    ]),
    priority: z.enum(['low', 'normal', 'high', 'critical']),
    subject: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(800),
    dismissible: z.boolean(),
    starts_at: z.iso.datetime({ precision: 3 }).optional(),
    hours: z.union([z.literal(24), z.literal(72), z.literal(168), z.literal(720)]),
    button: z
      .object({ label: z.string().trim().min(1).max(40), url: link })
      .strict()
      .optional(),
  })
  .strict();
export const campaignSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preview'), draft }).strict(),
  z
    .object({
      action: z.literal('publish'),
      draft,
      issued: z.number().int().positive(),
      proof: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
]);
type Receipt = {
  operator?: string;
  startsAt?: Date;
  _id: string;
  proof: string;
  digest: string;
  count: number;
  published: Date;
};

// No draft persistence or recipient addresses outside the authenticated response.
// Recompute the same bounded cohort on publish and reject stale or modified reviews.
export async function campaign(db: Db, input: z.infer<typeof campaignSchema>, actor = 'owner') {
  const d = input.draft,
    a = d.audience;
  if (a.scope === 'filtered' && !a.q && a.filter === 'all') throw httpError('choose_audience', 409);
  const receipts = db.collection<Receipt>('controller_campaign_receipts');
  const issued = input.action === 'preview' ? Date.now() : input.issued;
  const digest = createHash('sha256')
    .update(JSON.stringify([d, issued]))
    .digest('hex');
  const saved = (row: Receipt) => {
    if (
      (row.operator ?? 'owner') !== actor ||
      input.action !== 'publish' ||
      row.proof !== input.proof ||
      row.digest !== digest
    )
      throw httpError('request_id_conflict', 409);
    return { id: d.id, count: row.count, published: row.published, starts_at: row.startsAt ?? null };
  };
  try {
    return await withTransaction(
      async (session) => {
        const existing = await receipts.findOne({ _id: d.id }, { session });
        if (existing) return saved(existing);
        if (issued > Date.now() || Date.now() - issued > 600000) throw httpError('review_expired', 409);
        const start = d.starts_at ? new Date(d.starts_at) : undefined;
        if (start && (start.getTime() <= Date.now() || start.getTime() > issued + 90 * 86400000))
          throw httpError('invalid_schedule', 409);
        const ids = a.scope === 'selected' ? [...new Set(a.ids)] : undefined;
        const page = await listUsers(
          db,
          session,
          { limit: 100, ...(a.scope === 'filtered' ? { filter: a.filter, q: a.q } : {}) },
          ids,
        );
        if (page.next_cursor || page.rows.length > 50) throw httpError('limit_exceeded', 409);
        if (!page.rows.length || (ids && page.rows.length !== ids.length))
          throw httpError('unknown_recipient', 409);
        const recipients = page.rows.map((r) => ({ user_id: r.user_id, email: r.email }));
        const proof = createHmac('sha256', process.env.ADMIN_API_KEY!)
          .update(JSON.stringify(['inbox-v2', actor, d, issued, recipients]))
          .digest('hex');
        if (input.action === 'preview') return { recipients, issued, proof };
        if (input.proof !== proof) throw httpError('stale_review', 409);
        const now = new Date();
        if (start && start <= now) throw httpError('invalid_schedule', 409);
        const record = {
          operator: actor,
          ...(start && { startsAt: start }),
          _id: d.id,
          proof,
          digest,
          count: recipients.length,
          published: now,
        };
        // One counter document per operator. A receipt replay never consumes another slot.
        const counters = db.collection<{ _id: string; window: number; count: number }>(
          'controller_campaign_limits',
        );
        const window = Math.floor(now.getTime() / 60000);
        const counter = await counters.findOne({ _id: actor }, { session });
        const count = (counter?.window === window ? counter.count : 0) + 1;
        if (count > 5) throw httpError('campaign_rate_limit', 429);
        await counters.updateOne({ _id: actor }, { $set: { window, count } }, { session, upsert: true });
        await receipts.insertOne(record, { session });
        await collections.notifications(db).insertOne(
          {
            _id: d.id,
            subject: d.subject,
            description: d.description,
            type: d.type,
            priority: d.priority,
            status: start ? 'scheduled' : 'active',
            ...(start && { startsAt: start }),
            dismissible: d.dismissible,
            action: d.button?.label ?? null,
            actionUrl: d.button?.url ?? null,
            targetAudience: 'campaign',
            targetUserId: null,
            icon: null,
            minAppVersion: null,
            maxAppVersion: null,
            createdAt: start ?? now,
            expiresAt: new Date((start ?? now).getTime() + d.hours * 3600000),
          },
          { session },
        );
        await collections.notificationRecipients(db).insertMany(
          recipients.map(({ user_id }) => ({
            _id: d.id + ':' + user_id,
            userId: user_id,
            notificationId: d.id,
          })),
          { session },
        );
        return saved(record);
      },
      { readConcern: { level: 'snapshot' } },
    );
  } catch (e) {
    if ((e as { code?: number })?.code !== 11000) throw e;
    const row = await receipts.findOne({ _id: d.id });
    if (!row) throw httpError('request_id_conflict', 409);
    return saved(row);
  }
}
