import { Hono } from 'hono';
import { z } from 'zod';
import { getDb } from '../db/mongo.js';
import { requireAuth } from '../middleware/auth.js';
import { acknowledgeNotification, feedFor, markNotification, noticeDismissible, reachableNotification, toFeedWire, versionAllows } from '../lib/notificationFeed.js';
import { collections } from '../db/collections.js';

/**
 * The App's notification feed: what the Controller published to this user (Everyone, an Active/Inactive
 * audience they were part of, or them directly), with their own read and dismiss state.
 */
const notifications = new Hono();
notifications.use('*', requireAuth);

const appVersionSchema = z.string().max(32).regex(/^[0-9][0-9A-Za-z.+-]*$/).optional();
const idSchema = z.guid();

notifications.get('/', async (c) => {
  const appVersion = appVersionSchema.parse(c.req.query('app_version') || undefined);
  const rows = await feedFor(await getDb(), c.get('userId') as string, appVersion);
  return c.json({ rows: rows.map(toFeedWire) });
});

notifications.post('/read-all', async (c) => {
  const db = await getDb();
  const userId = c.get('userId') as string;
  const appVersion = appVersionSchema.parse(c.req.query('app_version') || undefined);
  const unread = (await feedFor(db, userId, appVersion)).filter((item) => !item.state?.readAt);
  await Promise.all(unread.map((item) => markNotification(db, userId, item.notification._id)));
  return c.json({ ok: true, marked: unread.length });
});

notifications.post('/:id/read', async (c) => {
  const id = idSchema.parse(c.req.param('id'));
  const open = c.req.query('opened') === '1';
  const appVersion = open ? appVersionSchema.parse(c.req.query('app_version') || undefined) : undefined;
  const db = await getDb();
  const userId = c.get('userId') as string;
  const now = new Date();
  const notice = await reachableNotification(db, userId, id, now);
  if (!notice || (open && !versionAllows(notice, appVersion))) return c.json({ error: 'not_found' }, 404);
  await markNotification(db, userId, id, { open: open && notice.targetAudience === 'campaign', now });
  return c.json({ ok: true });
});

notifications.post('/:id/acknowledge', async (c) => {
  const id = idSchema.parse(c.req.param('id'));
  const appVersion = appVersionSchema.parse(c.req.query('app_version') || undefined);
  const db = await getDb();
  const userId = c.get('userId') as string;
  const now = new Date();
  const notification = await reachableNotification(db, userId, id, now);
  if (!notification || !versionAllows(notification, appVersion)) return c.json({ error: 'not_found' }, 404);
  if (!notification.requiresAcknowledgment) return c.json({ error: 'acknowledgment_not_required' }, 409);
  const time = await acknowledgeNotification(db, userId, id, now);
  return c.json({ ok: true, acknowledged_at: time.toISOString() });
});

notifications.post('/:id/dismiss', async (c) => {
  const id = idSchema.parse(c.req.param('id'));
  const db = await getDb();
  const userId = c.get('userId') as string;
  const notification = await reachableNotification(db, userId, id);
  if (!notification) return c.json({ error: 'not_found' }, 404);
  // Pinned by the Controller: the user cannot dismiss it. Visibility still
  // follows audience, version, expiry and the bounded feed selection.
  if (notification.requiresAcknowledgment) {
    const state = await collections.notificationStates(db).findOne({ _id: `${userId}:${id}` }, { projection: { acknowledgedAt: 1 } });
    if (!noticeDismissible(notification, state)) return c.json({ error: 'acknowledgment_required' }, 409);
  } else if (!noticeDismissible(notification)) return c.json({ error: 'not_dismissible' }, 409);
  await markNotification(db, userId, id, { dismiss: true });
  return c.json({ ok: true });
});

export default notifications;
