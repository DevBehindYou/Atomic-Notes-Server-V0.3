import { Hono } from 'hono';
import { getDb } from '../db/mongo.js';
import { collections } from '../db/collections.js';
import { noticeActionWire } from '../lib/noticeDestination.js';
import { listReleaseNotes, releaseList } from '../lib/releaseNotes.js';
import { checkUpdate, updateQuery } from '../lib/updatePolicy.js';
import { listPublicOperationalNotices, operationalNoticeQuery } from '../lib/operationalNotices.js';

const publicRoute = new Hono();

publicRoute.get('/release-notes', async (c) => {
  const query = releaseList.parse(c.req.query());
  return c.json(await listReleaseNotes(await getDb(), query));
});

publicRoute.get('/update-policy', async c => {
  const sample = updateQuery.parse(c.req.query());
  return c.json(await checkUpdate(await getDb(), sample));
});

// Purely informational maintenance/incident status notices. Kept separate from
// Community announcements (/notifications/active) and private inbox campaigns.
publicRoute.get('/operational-notices', async (c) => {
  const query = operationalNoticeQuery.parse(c.req.query());
  return c.json(await listPublicOperationalNotices(await getDb(), query.surface));
});

/**
 * Unauthenticated on purpose — this is public marketing-site content, the
 * same trust level as the rest of Community's static pages. Only active,
 * unexpired Community announcements belong here. Community's pages do their
 * own limit(3)/priority-sort in JS (see page.tsx / updates/page.tsx) — kept
 * there rather than duplicated here, so this endpoint stays one shape shared
 * by both callers.
 */
publicRoute.get('/notifications/active', async (c) => {
  const db = await getDb();
  const now = new Date();
  const rows = await collections
    .notifications(db)
    .find({ status: 'active', targetAudience: 'all', targetUserId: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] })
    .sort({ createdAt: -1 })
    .toArray();

  return c.json({
    rows: rows.map((n) => ({
      id: n._id,
      type: n.type,
      subject: n.subject,
      description: n.description,
      priority: n.priority,
      status: n.status,
      ...noticeActionWire(n, false),
      icon: n.icon,
      target_audience: n.targetAudience,
      min_app_version: n.minAppVersion,
      max_app_version: n.maxAppVersion,
      created_at: n.createdAt.toISOString(),
      expires_at: n.expiresAt ? n.expiresAt.toISOString() : null,
    })),
  });
});

export default publicRoute;
