import { manageRewards, rewardCommand } from '../lib/rewards.js';
import {draftSchema,manageDrafts} from '../lib/inboxCampaign.js';
import { policy } from '../lib/controllerPolicy.js';
import { changePolicySchedule, listPolicySchedule, policyScheduleSchema, validatePolicyProposal } from '../lib/controllerPolicySchedule.js';
import {operator,capabilities,charge,budgets,dailyKey} from '../lib/operatorPolicy.js';
import { legacyDateTimeSchema } from '../lib/legacyDateTime.js';
import { appendLedger } from '../lib/ledger.js';
import { httpError } from '../lib/httpError.js';
import { escapeRegex } from '../lib/validation.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { getDb, withTransaction } from '../db/mongo.js';
import { collections, type NotificationDoc } from '../db/collections.js';
import { requireAdmin } from '../middleware/adminAuth.js';
import { computeControllerStats } from '../lib/adminStats.js';
import { directorySchema, listUsers } from '../lib/adminDirectory.js';
import { batchSchema, handleBatch, recordDirectReceipt } from '../lib/controllerBatches.js';
import { logEvent } from '../lib/logs.js';
import { getEnvIssues } from '../lib/env.js';
import { ENERGY, NOTE_LIMIT } from '../lib/energy.js';
import { coinDetails, coinFingerprint, coinOperationId, creditCoinLot, prepareCoinWallet, readCoinWallet, recordCoinOperation, replayCoinOperation, requireCoinRequestId, spendCoinLots } from '../lib/coinLots.js';
import { AUDIENCES, audienceUserIds } from '../lib/notificationFeed.js';
import { validNoticeAction } from '../lib/noticeDestination.js';
import { deliveryCounts } from '../lib/notificationReport.js';
import { manageReleaseNotes, releaseCommand } from '../lib/releaseNotes.js';
import { manageUpdatePolicy, updateCommand } from '../lib/updatePolicy.js';
import { manageOperationalNotices, operationalNoticeCommand, PublishingPausedError } from '../lib/operationalNotices.js';
import { checkLogin, controllerSessionEpoch, recordLoginFailure, recordLoginSuccess, revokeControllerSessions } from '../lib/controllerLogin.js';

import { campaign, campaignSchema } from '../lib/inboxCampaign.js';
import { insights, insightSchema } from '../lib/controllerInsights.js';
import {
  appendOperatorEvent, listOperatorEvents, noticeFacts, noticeScope, observedPolicy,
  operatorAuditSchema, recordOperatorPolicy,
} from '../lib/controllerOperatorAudit.js';

const admin = new Hono();
admin.use('*', requireAdmin);

admin.get('/access',async c=>{
  const actor=operator(c);
  const now=new Date();
  const used=actor.dailyCoins?(await budgets(await getDb()).findOne({_id:dailyKey(actor,now)}))?.used??0:null;
  return c.json({operator:actor.id,role:actor.role,capabilities:capabilities(actor),policy:policy(),daily_budget:actor.dailyCoins??null,used,as_of:now});
});

admin.post('/drafts',async c=>{
 const input=draftSchema.parse(await c.req.json());
 return c.json(await manageDrafts(await getDb(),operator(c).id,input));
});

admin.post('/campaigns', async c => {
  const input = campaignSchema.parse(await c.req.json());
  const actor=operator(c);
  if(input.action==='publish'&&capabilities(actor).publishingPaused)return c.json({error:'publishing_paused'},403);
  return c.json(await campaign(await getDb(), input,actor.id));
});

admin.post('/insights', async c => {
  const input = insightSchema.parse(await c.req.json());
  if('user_id' in input&&!capabilities(operator(c)).history)return c.json({error:'operation_denied'},403);
  return c.json(await insights(await getDb(), input));
});

admin.post('/users', async c => {
  const query = directorySchema.parse(await c.req.json());
  const db = await getDb();
  return c.json(await withTransaction(session => listUsers(db, session, query),
    { readConcern: { level: 'snapshot' } }));
});

admin.post('/bulk', async c => {
  const command = batchSchema.parse(await c.req.json());
  const actor=operator(c);
  if(['commit','approve','submit'].includes(command.action)&&capabilities(actor).financePaused)return c.json({error:'finance_paused'},403);
  return c.json(await handleBatch(await getDb(), command,actor));
});

admin.post('/operator-audit', async (c) => {
  const input = operatorAuditSchema.parse(await c.req.json());
  const actor = operator(c);
  if (input.action !== 'list' && actor.role !== 'owner') return c.json({ error: 'operation_denied' }, 403);
  const db = await getDb();
  if (input.action === 'list') return c.json(await listOperatorEvents(db, input, actor));
  if (input.action === 'policy_state') return c.json(await observedPolicy(db));
  try {
    return c.json(await withTransaction(session => recordOperatorPolicy(db, session, input, actor),
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }));
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw httpError('audit_policy_changed', 409);
    throw error;
  }
});

admin.post('/rewards', async c => {
  const actor = operator(c);
  if (actor.role !== 'owner') return c.json({ error: 'operation_denied' }, 403);
  const result = await manageRewards(await getDb(), actor.id, rewardCommand.parse(await c.req.json()));
  return result ? c.json(result) : c.json({ error: 'finance_paused' }, 403);
});

admin.post('/release-notes', async c => {
  const actor = operator(c);
  if (!capabilities(actor).announcements) return c.json({ error: 'operation_denied' }, 403);
  const input = releaseCommand.parse(await c.req.json());
  if (input.action === 'publish' && capabilities(actor).publishingPaused) {
    return c.json({ error: 'publishing_paused' }, 403);
  }
  return c.json(await manageReleaseNotes(await getDb(), input));
});

admin.post('/update-policy', async c => {
  const cap = capabilities(operator(c));
  if (!cap.owner) return c.json({ error: 'operation_denied' }, 403);
  const input = updateCommand.parse(await c.req.json());
  if (input.action === 'set' && cap.publishingPaused) {
    return c.json({ error: 'publishing_paused' }, 403);
  }
  return c.json(await manageUpdatePolicy(await getDb(), input));
});

admin.post('/operational-notices', async c => {
  const actor = operator(c);
  const cap = capabilities(actor);
  if (!cap.owner) return c.json({ error: 'operation_denied' }, 403);
  const input = operationalNoticeCommand.parse(await c.req.json());
  try {
    return c.json(await manageOperationalNotices(await getDb(), input, actor, cap.publishingPaused));
  } catch (error) {
    if (error instanceof PublishingPausedError) return c.json({ error: 'publishing_paused' }, 403);
    throw error;
  }
});

admin.post('/policy-schedule', async (c) => {
  const actor = operator(c);
  if (actor.role !== 'owner') return c.json({ error: 'operation_denied' }, 403);
  const input = policyScheduleSchema.parse(await c.req.json());
  if (input.action === 'validate') return c.json({ target: validatePolicyProposal(input) });
  const db = await getDb();
  if (input.action === 'list') return c.json(await listPolicySchedule(db, input.before));
  try {
    return c.json(await withTransaction(session => changePolicySchedule(db, session, input, actor),
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }));
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw httpError('policy_schedule_changed', 409);
    throw error;
  }
});

// ---------------------------------------------------------------------------
// health
// ---------------------------------------------------------------------------
admin.get('/health', async (c) => {
  // Variable names and problems only, never values.
  const configuration = getEnvIssues();
  try {
    const db = await getDb();
    await collections.notifications(db).countDocuments({});
    return c.json({ coin_request_replay: true, db: true, dbError: null, configuration, time: new Date().toISOString() });
  } catch (e) {
    return c.json({ coin_request_replay: true, db: false, dbError: e instanceof Error ? e.message : 'DB error', configuration, time: new Date().toISOString() });
  }
});

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------
admin.get('/stats', async (c) => {
  try {
    const db = await getDb();
    const stats = await computeControllerStats(db);
    return c.json({ stats });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Failed to load stats' }, 500);
  }
});

// ---------------------------------------------------------------------------
// user lookup by email
// ---------------------------------------------------------------------------
admin.get('/user', async (c) => {
  const email = c.req.query('email')?.trim();
  if (!email) return c.json({ error: 'email is required' }, 400);

  const db = await getDb();
  const user = await collections.users(db).findOne({ email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } });
  if (!user) return c.json({ error: 'No user with that email' }, 404);

  const wallet = await readCoinWallet(db, user._id);
  // No last_sign_in_at concept from Supabase auth.users anymore — the most
  // recent session's createdAt is the closest honest equivalent.
  const lastSession = await collections
    .sessions(db)
    .find({ userId: user._id })
    .sort({ createdAt: -1 })
    .limit(1)
    .toArray();

  const details = wallet?.coinLotsVersion === 1 ? await coinDetails(db, user._id) : null;
  return c.json({
    user_id: user._id,
    email: user.email,
    username: wallet?.username ?? null,
    email_confirmed: true, // Google-verified at sign-in; there is no separate confirmation step
    last_sign_in_at: lastSession[0]?.createdAt.toISOString() ?? null,
    auth_created_at: user.createdAt.toISOString(),
    has_wallet: Boolean(wallet),
    coins: details?.enabled ? details.coins : wallet?.coins ?? 0,
    coin_details: details,
    energy: wallet?.energy ?? 0,
    energy_cap: wallet?.energyCap ?? ENERGY.defaultEnergyCap,
    last_daily_grant_at: wallet?.lastDailyGrantAt?.toISOString() ?? null,
  });
});

const coinCursorSchema = z.object({ at: legacyDateTimeSchema(), id: z.string().min(1).max(100) });
admin.get('/coins', async (c) => {
  const userId = z.guid().parse(c.req.query('user_id'));
  const cursor = c.req.query('cursor');
  if (cursor && cursor.length > 512) return c.json({ error: 'invalid_cursor' }, 400);
  const decoded = cursor ? coinCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString())) : null;
  return c.json(await coinDetails(await getDb(), userId, decoded ? { at: new Date(decoded.at), id: decoded.id } : undefined));
});

// ---------------------------------------------------------------------------
// energy adjustment — direct port of Community's energy/route.ts logic,
// now living where the rest of the wallet-mutation logic already lives
// (lib/energy.ts's transactional pattern) instead of a second copy of it.
// ---------------------------------------------------------------------------
/** Largest single adjustment: well past any real grant, far below anything that loses integer precision. */
const MAX_ADJUST = 100_000;
// Coins and energy are whole numbers everywhere else (spend, convert, tiers); a fractional delta would leave a
// wallet holding part of a coin.
const adjustDelta = z.number().refine(Number.isInteger).min(-MAX_ADJUST).max(MAX_ADJUST).default(0);
const adjustSchema = z
  .object({
    email: z.string().email().optional(),
    user_id: z.guid().optional(),
    request_id: z.guid().optional(),
    coins_delta: adjustDelta,
    energy_delta: adjustDelta,
    note: z.string().max(120).optional(),
  })
  .refine((b) => b.email || b.user_id, { message: 'email or user_id is required' })
  .refine((b) => b.coins_delta !== 0 || b.energy_delta !== 0, { message: 'nothing to adjust' });

admin.post('/energy', async (c) => {
  const body = adjustSchema.parse(await c.req.json());
  const actor=operator(c);
  if(actor.role!=='owner'&&(!body.request_id||Math.abs(body.coins_delta)>1000 || Math.abs(body.energy_delta)>120 || !body.note?.trim()))
    return c.json({error:'scoped_adjustment_requires_reason_and_limits'},400);
  const db = await getDb();

  let resolvedUserId = body.user_id;
  if (!resolvedUserId && body.email) {
    const user = await collections.users(db).findOne({ email: { $regex: `^${escapeRegex(body.email)}$`, $options: 'i' } });
    if (!user) return c.json({ error: 'user not found' }, 404);
    resolvedUserId = user._id;
  }
  // Copied to a const: TypeScript doesn't carry the narrowing above into the
  // closure below (a `let` captured by a nested function is re-widened to
  // its declared type), so `resolvedUserId` inside withTransaction would
  // still type-check as `string | undefined` without this.
  const userId: string = resolvedUserId!;

  const result = await withTransaction(async (session) => {
    const col = collections.atomicUsers(db);
    const now = new Date();
    // Preserve owner receipts issued before scoped credentials existed.
    const fingerprint = coinFingerprint('adjust', [body.coins_delta, body.energy_delta, body.note?.trim() || '',
      ...(actor.role === 'owner' ? [] : [actor.id])]);
    const replay = await replayCoinOperation(db, userId, body.request_id, fingerprint, session);
    if (replay) return { newCoins: replay.coins, newEnergy: replay.energy };
    if (Math.abs(body.coins_delta) > 1000) throw httpError('individual_limit_exceeded', 409);
    if (actor.role !== 'owner' && !(await collections.users(db).findOne({ _id: userId }, { session, projection: { _id: 1 } })))
      throw httpError('unknown_recipient', 409);
    let wallet = await col.findOne({ _id: userId }, { session });
    const walletExisted = Boolean(wallet);
    if (!wallet) {
      wallet = { _id: userId, username: '', noteLimit: NOTE_LIMIT.free, coins: 0, energy: 0, energyCap: ENERGY.defaultEnergyCap,
        lastDailyGrantAt: null, lastStandardSyncAt: null, createdAt: now };
      await col.updateOne({ _id: userId }, { $setOnInsert: wallet }, { session, upsert: true });
    }
    wallet = await prepareCoinWallet(db, wallet, session, now);
    requireCoinRequestId(wallet, body.request_id);
    const curCoins = wallet?.coins ?? 0;
    const curEnergy = wallet?.energy ?? 0;
    const cap = wallet?.energyCap ?? ENERGY.defaultEnergyCap;
    if (actor.role !== 'owner' && curCoins + body.coins_delta < 0) throw httpError('insufficient_coins', 409);
    const newCoins = Math.max(0, curCoins + body.coins_delta);
    if (!Number.isSafeInteger(newCoins)) throw httpError('invalid_amount', 409);
    await charge(db,session,actor,newCoins-curCoins,now);
    const newEnergy = Math.min(cap, Math.max(0, curEnergy + body.energy_delta));

    await col.updateOne(
      { _id: userId },
      {
        $set: { coins: newCoins, energy: newEnergy },
        $setOnInsert: {
          username: '',
          noteLimit: NOTE_LIMIT.free,
          energyCap: ENERGY.defaultEnergyCap,
          lastDailyGrantAt: null,
          lastStandardSyncAt: null,
          createdAt: new Date(),
        },
      },
      { upsert: true, session },
    );

    const allocations = await spendCoinLots(db, wallet, Math.max(0, curCoins - newCoins), session);
    const operationId = body.request_id ? coinOperationId(userId, body.request_id) : undefined;
    if (newCoins > curCoins) await creditCoinLot(db, wallet, newCoins - curCoins, operationId!, session, now);
    await recordCoinOperation(db, { ...wallet, coins: newCoins, energy: newEnergy }, body.request_id, fingerprint, allocations, session, now);
    if (body.request_id && !body.energy_delta && newCoins !== curCoins) {
      await recordDirectReceipt(db, session, actor, {
        userId, requestId: body.request_id, before: curCoins, after: newCoins, now, fingerprint,
      });
    }
    await appendLedger(db, session,
      {
        _id: randomUUID(),
        ...(operationId ? { coinOperationId: operationId, lotIds: newCoins > curCoins && wallet.coinLotsVersion === 1 ? [operationId] : allocations.map((a) => a.lotId) } : {}),
        userId,
        kind: 'admin_adjust',
        reason: 'operator_adjustment',
        coinsDelta: newCoins - curCoins,
        energyDelta: newEnergy - curEnergy,
        resultingCoins: newCoins,
        resultingEnergy: newEnergy,
        // The App shows this note in the user's Activity list, so the default speaks to them.
        note: body.note?.trim() || 'Balance adjusted by Atomic Notes',
        createdAt: new Date(),
      }, wallet);

    await appendOperatorEvent(db, session, actor.id, {
      kind: 'wallet', action: 'wallet_adjusted', scope: 'account',
      facts: {
        requested_coins: body.coins_delta, applied_coins: newCoins - curCoins,
        requested_energy: body.energy_delta, applied_energy: newEnergy - curEnergy,
        wallet_existed: walletExisted,
      },
    }, body.request_id, now);

    return { newCoins, newEnergy };
  });

  await logEvent(db, 'admin_energy_adjust', {
    userId,
    meta: { operator:actor.id, coinsDelta: body.coins_delta, energyDelta: body.energy_delta, note: body.note },
  });

  return c.json({ ok: true, user_id: userId, coins: result.newCoins, energy: result.newEnergy });
});

// ---------------------------------------------------------------------------
// notifications CRUD — wire shape is snake_case throughout, matching the
// live app's `notifications` table columns exactly (Controller's UI and the
// Flutter client, if notifications are ever wired up there, both expect
// these names). Internal storage is camelCase, per db/collections.ts.
// ---------------------------------------------------------------------------
function toWire(n: NotificationDoc) {
  const now = new Date();
  return {
    id: n._id,
    type: n.type,
    subject: n.subject,
    description: n.description,
    priority: n.priority,
    status: n.status === 'resolved' && n.targetAudience === 'campaign' ? 'resolved' :
      n.expiresAt && n.expiresAt <= now ? 'expired' :
      n.status === 'scheduled' && n.startsAt && n.startsAt <= now ? 'active' : n.status,
    starts_at:n.startsAt?.toISOString()??null,
    action: n.action,
    action_url: n.actionUrl,
    icon: n.icon,
    ...(n.actionStyle && { action_style: n.actionStyle }),
    ...(n.language && { language: n.language }),
    target_audience: n.targetAudience,
    target_user_id: n.targetUserId,
    min_app_version: n.minAppVersion,
    max_app_version: n.maxAppVersion,
    dismissible: n.dismissible,
    ...(n.requiresAcknowledgment && { requires_acknowledgment: true }),
    created_at: n.createdAt.toISOString(),
    expires_at: n.expiresAt ? n.expiresAt.toISOString() : null,
  };
}

admin.get('/notifications', async (c) => {
  const limit = z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
    .transform(Number).safeParse(c.req.query('limit') ?? '50');
  if (!limit.success) return c.json({ error: 'invalid_notification_limit' }, 400);
  let cursor: { created_at: string; id: string } | null = null;
  const encodedCursor = c.req.query('cursor');
  if (encodedCursor !== undefined) {
    if (encodedCursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(encodedCursor)) {
      return c.json({ error: 'invalid_notification_cursor' }, 400);
    }
    try {
      cursor = z.object({ created_at: legacyDateTimeSchema(), id: z.guid() }).strict()
        .parse(JSON.parse(Buffer.from(encodedCursor, 'base64url').toString('utf8')));
    } catch {
      return c.json({ error: 'invalid_notification_cursor' }, 400);
    }
  }
  const db = await getDb();
  const createdAt = cursor ? new Date(cursor.created_at) : null;
  const filter = cursor ? { $or: [
    { createdAt: { $lt: createdAt! } },
    { createdAt: createdAt!, _id: { $lt: cursor.id } },
  ] } : {};
  const candidates = await collections.notifications(db).find({...filter,...(operator(c).role==='campaign'&&{targetAudience:'campaign'})})
    .sort({ createdAt: -1, _id: -1 }).limit(limit.data + 1).toArray();
  const rows = candidates.slice(0, limit.data);
  const counts = await deliveryCounts(db, rows);
  const last = rows.at(-1);
  const nextCursor = candidates.length > limit.data && last
    ? Buffer.from(JSON.stringify({ created_at: last.createdAt.toISOString(), id: last._id })).toString('base64url')
    : null;
  return c.json({
    rows: rows.map((n) => {
      const wire = toWire(n);
      if (n.targetAudience !== 'campaign') {
        const count = counts.legacy.get(n._id);
        return {
          ...wire,
          recipients: counts.recipients.get(n._id) ?? null,
          reads: count?.read ?? 0,
          ...(n.requiresAcknowledgment && { acknowledgments: count?.acknowledged ?? 0 }),
        };
      }
      const count = counts.campaigns.get(n._id);
      const accepted = count?.accepted ?? 0;
      const report = {
        queued: wire.status === 'scheduled' ? accepted : 0,
        accepted,
        opened: count?.opened ?? 0,
        read: count?.read ?? 0,
        dismissed: count?.dismissed ?? 0,
        acknowledged: n.requiresAcknowledgment ? count?.acknowledged ?? 0 : null,
        failed: null,
        provider_accepted: null,
      };
      return {
        ...wire,
        recipients: count?.accepted ?? null,
        reads: report.read,
        ...(n.requiresAcknowledgment && { acknowledgments: report.acknowledged }),
        in_app_reporting: report,
      };
    }),
    next_cursor: nextCursor,
  });
});

const createNotificationSchema = z.object({
  id: z.guid().optional(),
  type: z.string().min(1),
  subject: z.string().min(1),
  description: z.string().min(1),
  priority: z.enum(['low', 'normal', 'high', 'critical']).optional(),
  status: z.enum(['active', 'resolved', 'expired']).optional(),
  action: z.string().nullable().optional(),
  action_url: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  target_audience: z.enum(AUDIENCES).optional(),
  target_user_id: z.guid().nullable().optional(),
  target_email: z.string().email().nullable().optional(),
  min_app_version: z.string().nullable().optional(),
  max_app_version: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
  dismissible: z.boolean().optional(),
}).refine(
  (notice) => Boolean(notice.target_audience || notice.target_user_id || notice.target_email),
  'Choose an explicit announcement audience or recipient',
);

admin.post('/notifications', async (c) => {
  const body = createNotificationSchema.parse(await c.req.json());
  const publicAnnouncement = body.target_audience === 'all' && !body.target_user_id && !body.target_email;
  if (!validNoticeAction({ action: body.action, actionUrl: body.action_url }, !publicAnnouncement)) {
    return c.json({ error: 'invalid_notification_action' }, 400);
  }
  const actor = operator(c);
  const db = await getDb();

  let targetUserId = body.target_user_id ?? null;
  if (!targetUserId && body.target_email) {
    const user = await collections.users(db).findOne({ email: { $regex: `^${escapeRegex(body.target_email)}$`, $options: 'i' } });
    if (!user) return c.json({ error: 'target user not found' }, 404);
    targetUserId = user._id;
  }

  const doc: NotificationDoc = {
    _id: body.id ?? randomUUID(),
    type: body.type,
    subject: body.subject,
    description: body.description,
    priority: body.priority ?? 'normal',
    status: body.status ?? 'active',
    action: body.action ?? null,
    actionUrl: body.action_url ?? null,
    icon: body.icon ?? null,
    targetAudience: body.target_audience ?? 'all',
    targetUserId,
    minAppVersion: body.min_app_version ?? null,
    maxAppVersion: body.max_app_version ?? null,
    dismissible: body.dismissible !== false,
    createdAt: new Date(),
    expiresAt: body.expires_at ? new Date(body.expires_at) : null,
  };
  // Active and Inactive are decided now, while "who opened the App in the last 7 days" still means something:
  // anyone who later reads the feed has just opened it.
  let audienceSize: number;
  let userIds: string[] = [];
  if (targetUserId) {
    audienceSize = 1;
  } else if (doc.targetAudience === 'active' || doc.targetAudience === 'inactive') {
    userIds = await audienceUserIds(db, doc.targetAudience);
    audienceSize = userIds.length;
  } else if (doc.targetAudience === 'new') {
    // Nobody yet: it reaches accounts created from now on.
    audienceSize = 0;
  } else {
    audienceSize = await collections.users(db).countDocuments({});
  }
  // Publish the notice and its resolved audience together. A duplicate notice
  // must not acquire new recipients, and a failed recipient insert must not
  // leave a partial publication. Keep this resolved set stable across retries.
  await withTransaction(async (session) => {
    await collections.notifications(db).insertOne(doc, { session });
    if (userIds.length > 0) {
      await collections.notificationRecipients(db).insertMany(
        userIds.map((userId) => ({ _id: `${doc._id}:${userId}`, notificationId: doc._id, userId })),
        { session, ordered: true },
      );
    }
    await appendOperatorEvent(db, session, actor.id, {
      kind: 'notification', action: 'notice_created', scope: noticeScope(doc.targetAudience, Boolean(targetUserId)),
      facts: noticeFacts(doc._id, null, doc.status, audienceSize),
    }, doc._id, doc.createdAt);
  });
  return c.json({ row: toWire(doc), audience_size: audienceSize });
});

const patchNotificationBodySchema = z.object({
  id: z.guid(),
  type: z.string().min(1).optional(),
  subject: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  priority: z.enum(['low', 'normal', 'high', 'critical']).optional(),
  status: z.enum(['active', 'resolved', 'expired']).optional(),
  action: z.string().nullable().optional(),
  action_url: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  target_user_id: z.guid().nullable().optional(),
  min_app_version: z.string().nullable().optional(),
  max_app_version: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
  dismissible: z.boolean().optional(),
});

/** snake_case request body -> the camelCase partial Mongo's $set expects. Plain
 * and explicit on purpose — a clever conditional-spread version of this risks
 * inferring a type TypeScript can't cleanly match against the driver's
 * update-filter type; this can't get that wrong. */
function notificationPatchFields(b: z.infer<typeof patchNotificationBodySchema>): Partial<NotificationDoc> {
  const fields: Partial<NotificationDoc> = {};
  if (b.type !== undefined) fields.type = b.type;
  if (b.subject !== undefined) fields.subject = b.subject;
  if (b.description !== undefined) fields.description = b.description;
  if (b.priority !== undefined) fields.priority = b.priority;
  if (b.status !== undefined) fields.status = b.status;
  if (b.action !== undefined) fields.action = b.action;
  if (b.action_url !== undefined) fields.actionUrl = b.action_url;
  if (b.icon !== undefined) fields.icon = b.icon;
  if (b.target_user_id !== undefined) fields.targetUserId = b.target_user_id;
  if (b.min_app_version !== undefined) fields.minAppVersion = b.min_app_version;
  if (b.max_app_version !== undefined) fields.maxAppVersion = b.max_app_version;
  if (b.expires_at !== undefined) fields.expiresAt = b.expires_at ? new Date(b.expires_at) : null;
  if (b.dismissible !== undefined) fields.dismissible = b.dismissible;
  return fields;
}

admin.patch('/notifications', async (c) => {
  const body = patchNotificationBodySchema.parse(await c.req.json());
  const fields = notificationPatchFields(body);
  const db = await getDb();
  if (Object.keys(fields).length === 0) return c.json({ error: 'no fields to update' }, 400);

  const actor=operator(c);
  const scoped=actor.role==='campaign';
  if(scoped&&(Object.keys(fields).length!==1||!['resolved','expired'].includes(fields.status??'')))return c.json({error:'operation_denied'},403);
  if(capabilities(actor).publishingPaused && (Object.keys(fields).length!==1 || !['resolved','expired'].includes(fields.status??'')))return c.json({error:'publishing_paused'},403);
  const requestId = randomUUID();
  const result = await withTransaction(async (session) => {
    const notices = collections.notifications(db);
    const before = await notices.findOne(
      { _id: body.id, ...(scoped?{targetAudience:'campaign'}:{}), ...(Object.keys(fields).some(k => k !== 'status') || fields.status === 'active'
        ? { targetAudience: { $ne: 'campaign' } } : {}) },
      { session },
    );
    if (!before) return null;
    const after = { ...before, ...fields };
    if ((before.targetUserId ?? null) !== (after.targetUserId ?? null)) {
      throw httpError('notice_recipient_immutable', 409);
    }
    if ('action' in fields || 'actionUrl' in fields) {
      const publicAnnouncement = after.targetAudience === 'all' && !after.targetUserId;
      if (!validNoticeAction(after, !publicAnnouncement)) return { error: 'invalid_notification_action' } as const;
    }
    if (before.targetAudience === 'campaign' && before.status === after.status) return after;
    await notices.updateOne({ _id: body.id }, { $set: fields }, { session });
    await appendOperatorEvent(db, session, actor.id, {
      kind: 'notification', action: fields.status === 'resolved' || fields.status === 'expired' ? 'notice_withdrawn' : 'notice_updated',
      scope: noticeScope(after.targetAudience, Boolean(after.targetUserId)),
      facts: noticeFacts(body.id, before.status, after.status, null),
    }, requestId);
    return after;
  });
  if (!result) return c.json({ error: 'not_found' }, 404);
  if ('error' in result) return c.json(result, 400);
  return c.json({ row: toWire(result) });
});

admin.delete('/notifications', async (c) => {
  const id = c.req.query('id');
  if (!id) return c.json({ error: 'id is required' }, 400);
  const db = await getDb();
  const actor = operator(c);
  const requestId = randomUUID();
  await withTransaction(async (session) => {
    const notices = collections.notifications(db);
    const previous = await notices.findOne({ _id: id }, { session });
    if (previous?.targetAudience === 'campaign') throw httpError('use_withdrawal', 409);
    if (previous) await notices.deleteOne({ _id: id }, { session });
    // Its per-user state and recipient list mean nothing without it.
    await collections.notificationStates(db).deleteMany({ notificationId: id }, { session });
    await collections.notificationRecipients(db).deleteMany({ notificationId: id }, { session });
    if (previous) {
      await appendOperatorEvent(db, session, actor.id, {
        kind: 'notification', action: 'notice_deleted', scope: noticeScope(previous.targetAudience, Boolean(previous.targetUserId)),
        facts: noticeFacts(id, previous.status, null, null),
      }, requestId);
    }
  });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Controller sign-in throttle and "log out everywhere". The Controller is stateless serverless functions, so
// the state both need lives here. The client is its IP address, stored only as a hash.
// ---------------------------------------------------------------------------
const loginAttemptSchema = z.object({
  client: z.string().min(1).max(200),
  result: z.enum(['check', 'failure', 'success']),
});

admin.post('/controller/login-attempts', async (c) => {
  const body = loginAttemptSchema.parse(await c.req.json());
  const db = await getDb();
  if (body.result === 'check') return c.json(await checkLogin(db, body.client));
  if (body.result === 'failure') return c.json(await recordLoginFailure(db, body.client));
  await recordLoginSuccess(db, body.client);
  return c.json({ allowed: true, retry_after_seconds: 0 });
});

admin.get('/controller/session-epoch', async (c) => {
  return c.json({ revoked_before: await controllerSessionEpoch(await getDb()) });
});

const epochSchema = z.object({ revoked_before: z.number().refine(Number.isInteger).positive() });

admin.post('/controller/session-epoch', async (c) => {
  const { revoked_before: revokedBefore } = epochSchema.parse(await c.req.json());
  // A time far in the future would end every session to come as well; the Controller only ever sends "now".
  if (revokedBefore > Date.now() + 5 * 60 * 1000) return c.json({ error: 'revoked_before_in_future' }, 400);
  const db = await getDb();
  const actor = operator(c);
  const requestId = randomUUID();
  const effective = await withTransaction(async (session) => {
    const previous = await controllerSessionEpoch(db, session);
    if (previous !== null && previous >= revokedBefore) return previous;
    const next = await revokeControllerSessions(db, revokedBefore, session);
    await appendOperatorEvent(db, session, actor.id, {
      kind: 'session', action: 'controller_sessions_revoked', scope: 'controller',
      facts: { prior_epoch: previous, new_epoch: next },
    }, requestId);
    return next;
  });
  return c.json({ revoked_before: effective });
});

export default admin;
