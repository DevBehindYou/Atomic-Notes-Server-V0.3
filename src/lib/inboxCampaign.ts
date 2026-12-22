import { createHash, createHmac } from 'node:crypto';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { collections } from '../db/collections.js';
import { withTransaction } from '../db/mongo.js';
import { directoryFilter, directorySchema, listUsers } from './adminDirectory.js';
import { httpError } from './httpError.js';
import { appendOperatorEvent, noticeFacts, noticeScope } from './controllerOperatorAudit.js';

const destination = z.enum([
  'https://atomic-notes.devbehindyou.com/',
  'https://atomic-notes.devbehindyou.com/updates',
]);
const audience = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('test'), email: z.string().trim().max(254).email() }).strict(),
  z.object({ scope: z.literal('direct'), user_id: z.guid() }).strict(),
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
      search_by: directorySchema.shape.search_by,
    })
    .strict(),
  z.object({ scope: z.literal('all') }).strict(),
]);
const draftFields = z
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
    icon: z.enum(['info', 'update', 'security', 'status', 'energy']).optional(),
    language: z.enum(['en', 'hi', 'ar', 'ja']).optional(),
    dismissible: z.boolean(),
    requires_acknowledgment: z.literal(true).optional(),
    starts_at: z.iso.datetime({ precision: 3 }).optional(),
    ends_at: z.iso.datetime({ precision: 3 }).optional(),
    hours: z.union([z.literal(24), z.literal(72), z.literal(168), z.literal(720)]),
    button: z
      .object({ label: z.string().trim().min(1).max(40), url: destination })
      .strict()
      .optional(),
    link: destination.optional(),
  })
  .strict();
const singleAction = (value: { link?: string; button?: object }) => !(value.link && value.button);
const validBehavior = (value: { requires_acknowledgment?: true; dismissible: boolean }) =>
  !value.requires_acknowledgment || !value.dismissible;
const draft = draftFields.refine(singleAction, 'Use one destination style')
  .refine(validBehavior, 'Acknowledgment required notices start pinned');
// Save only content. Recipients and review proofs never enter the reusable draft.
const content = draftFields
  .omit({ audience: true })
  .extend({
    subject: z.string().trim().max(100),
    description: z.string().trim().max(800),
  })
  .refine((v) => Boolean(v.subject || v.description), 'Add a title or message')
  .refine(singleAction, 'Use one destination style')
  .refine(validBehavior, 'Acknowledgment required notices start pinned');
const linkLabels = { en: 'Open link', hi: 'लिंक खोलें', ar: 'فتح الرابط', ja: 'リンクを開く' };
const version = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const draftSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('save'), content, version }).strict(),
  z.object({ action: z.literal('discard'), id: z.guid(), version }).strict(),
]);
type PersonalDrafts = {
  _id: string;
  version: number;
  items: Array<{ updated: Date; content: z.infer<typeof content> }>;
};
export async function manageDrafts(db: Db, actor: string, input: z.infer<typeof draftSchema>) {
  const shelf = db.collection<PersonalDrafts>('controller_inbox_drafts');
  const current = await shelf.findOne({ _id: actor });
  const { items, version } = current ?? { items: [], version: 0 };
  if (input.action === 'list') return { items, version };
  if (version !== input.version) throw httpError('draft_changed', 409);
  const id = input.action === 'save' ? input.content.id : input.id;
  const next = items.filter((r) => r.content.id !== id);
  if (input.action === 'save') next.unshift({ content: input.content, updated: new Date() });
  else if (next.length === items.length) throw httpError('draft_changed', 409);
  if (next.length > 12) throw httpError('draft_limit', 409);
  const data = { items: next, version: version + 1 };
  try {
    const result = await shelf.updateOne({ _id: actor, version }, { $set: data }, { upsert: !current });
    if (!result.matchedCount && !result.upsertedCount) throw httpError('draft_changed', 409);
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw httpError('draft_changed', 409);
    throw error;
  }
  return data;
}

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
  expiresAt?: Date;
  _id: string;
  proof: string;
  digest: string;
  count: number;
  published: Date;
};

// Publication is independent of the personal draft shelf.
// Recompute the same bounded cohort on publish and reject stale or modified reviews.
export async function campaign(db: Db, input: z.infer<typeof campaignSchema>, actor = 'owner') {
  const d = input.draft,
    a = d.audience;
  if (a.scope === 'filtered' && !a.q && a.filter === 'all') throw httpError('choose_audience', 409);
  // Tests share the publication guard, idempotency receipt and throttle. A test
  // proof cannot authorize a normal audience or a different recipient.
  if (
    a.scope === 'test' &&
    (d.starts_at || d.ends_at || d.requires_acknowledgment ||
      !d.dismissible ||
      d.hours !== 24 ||
      d.priority !== 'normal' ||
      d.type !== 'general' ||
      d.subject.length > 93)
  )
    throw httpError('invalid_test', 409);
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
    return { id: d.id, count: row.count, published: row.published, starts_at: row.startsAt ?? null,
      ...(row.expiresAt && { expires_at: row.expiresAt }) };
  };
  try {
    return await withTransaction(
      async (session) => {
        const existing = await receipts.findOne({ _id: d.id }, { session });
        if (existing) return saved(existing);
        if (issued > Date.now() || Date.now() - issued > 600000) throw httpError('review_expired', 409);
        const start = d.starts_at ? new Date(d.starts_at) : undefined;
        const end = d.ends_at ? new Date(d.ends_at) : undefined;
        const now = new Date();
        const delivery = start ?? now;
        if (start && (+start <= +now || +start > issued + 90 * 86400000))
          throw httpError('invalid_schedule', 409);
        if (end && (+end <= +delivery || +end > +(start ?? new Date(issued)) + 30 * 86400000))
          throw httpError('invalid_expiry', 409);
        const ids = a.scope === 'direct' ? [a.user_id] : a.scope === 'selected' ? [...new Set(a.ids)] : undefined;
        const page = await listUsers(
          db,
          session,
          {
            limit: a.scope === 'test' ? 100 : 50,
            ...(a.scope === 'test' && { q: a.email }),
            ...(a.scope === 'filtered' && { filter: a.filter, q: a.q, search_by: a.search_by }),
          },
          ids,
        );
        if (a.scope === 'test') {
          const exact = page.rows.filter((row) => row.email.trim().toLowerCase() === a.email.toLowerCase());
          if (page.next_cursor || exact.length !== 1) throw httpError('unknown_recipient', 409);
          page.rows = exact;
        }
        if (page.next_cursor || page.rows.length > 50) throw httpError('limit_exceeded', 409);
        if (!page.rows.length || (ids && page.rows.length !== ids.length))
          throw httpError('unknown_recipient', 409);
        const recipients = page.rows.map((r) => ({ user_id: r.user_id, email: r.email }));
        const proof = createHmac('sha256', process.env.ADMIN_API_KEY!)
          .update(JSON.stringify(['inbox-v2', actor, d, issued, recipients]))
          .digest('hex');
        if (input.action === 'preview') {
          const activeSessions = await collections.sessions(db).countDocuments({
            userId: { $in: recipients.map(row => row.user_id) },
            revoked: false,
            expiresAt: { $gt: new Date(issued) },
          }, { session, maxTimeMS: 5000 });
          return {
            recipients, issued, proof,
            expires_at: end ?? new Date(+(start ?? new Date(issued)) + d.hours * 3600000),
            counts: { accounts: recipients.length, active_native_sessions: activeSessions, eligible_devices: null },
          };
        }
        if (input.proof !== proof) throw httpError('stale_review', 409);
        const publishedAt = new Date();
        if (start && start <= publishedAt) throw httpError('invalid_schedule', 409);
        if (end && end <= publishedAt) throw httpError('invalid_expiry', 409);
        const expiresAt = end ?? new Date(+(start ?? publishedAt) + d.hours * 3600000);
        const record = {
          operator: actor,
          ...(start && { startsAt: start }),
          expiresAt,
          _id: d.id,
          proof,
          digest,
          count: recipients.length,
          published: publishedAt,
        };
        // One counter document per operator. A receipt replay never consumes another slot.
        const counters = db.collection<{ _id: string; window: number; count: number }>(
          'controller_campaign_limits',
        );
        const window = Math.floor(publishedAt.getTime() / 60000);
        const counter = await counters.findOne({ _id: actor }, { session });
        const count = (counter?.window === window ? counter.count : 0) + 1;
        if (count > 5) throw httpError('campaign_rate_limit', 429);
        await counters.updateOne({ _id: actor }, { $set: { window, count } }, { session, upsert: true });
        await receipts.insertOne(record, { session });
        await collections.notifications(db).insertOne(
          {
            _id: d.id,
            subject: a.scope === 'test' ? '[Test] ' + d.subject : d.subject,
            description: d.description,
            type: d.type,
            priority: d.priority,
            status: start ? 'scheduled' : 'active',
            ...(start && { startsAt: start }),
            dismissible: d.dismissible,
            ...(d.requires_acknowledgment && { requiresAcknowledgment: true as const }),
            action: d.button?.label ?? (d.link ? linkLabels[d.language ?? 'en'] : null),
            actionUrl: d.button?.url ?? d.link ?? null,
            ...(d.link && { actionStyle: 'link' as const }),
            ...(d.language && { language: d.language }),
            targetAudience: 'campaign',
            targetUserId: null,
            icon: d.icon ?? null,
            minAppVersion: null,
            maxAppVersion: null,
            createdAt: start ?? publishedAt,
            expiresAt,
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
        await appendOperatorEvent(db, session, actor, {
          kind: 'notification', action: a.scope === 'test' ? 'inbox_test_published' : 'campaign_published',
          scope: noticeScope(a.scope, a.scope === 'direct'),
          facts: noticeFacts(d.id, null, start ? 'scheduled' : 'active', recipients.length),
        }, d.id, publishedAt);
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
