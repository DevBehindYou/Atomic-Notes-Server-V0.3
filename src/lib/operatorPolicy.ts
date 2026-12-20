import { timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { httpError } from './httpError.js';

const staff = z
  .array(
    z
      .object({
        id: z
          .string()
          .regex(/^[a-z][a-z0-9_-]{2,39}$/)
          .refine((id) => id !== 'owner'),
        role: z.enum(['read', 'support', 'campaign', 'finance']),
        key: z.string().regex(/^[!-~]{32,256}$/),
        dailyCoins: z.number().int().min(1).max(1000000).optional(),
      })
      .strict(),
  )
  .max(50);
export type Operator = {
  id: string;
  role: 'owner' | 'read' | 'support' | 'campaign' | 'finance';
  dailyCoins?: number;
};
export const owner: Operator = { id: 'owner', role: 'owner' };
export function identify(key: string | undefined): Operator | null {
  const root = process.env.ADMIN_API_KEY;
  if (!key || !root) return null;
  const equals = (v: string) =>
    Buffer.byteLength(v) === Buffer.byteLength(key) && timingSafeEqual(Buffer.from(v), Buffer.from(key));
  if (equals(root)) return owner;
  try {
    const entries = staff.parse(JSON.parse(process.env.CONTROLLER_ACCESS_KEYS || '[]'));
    if (
      new Set(entries.map((x) => x.id)).size !== entries.length ||
      new Set([root, ...entries.map((x) => x.key)]).size !== entries.length + 1
    )
      return null;
    const match = entries.find((x) => equals(x.key));
    if (!match || (match.role === 'finance' && !match.dailyCoins)) return null;
    return { id: match.id, role: match.role, dailyCoins: match.dailyCoins };
  } catch {
    return null;
  }
}
export function operator(c: Context): Operator {
  const actor = identify(c.req.header('x-admin-api-key'));
  if (!actor) throw httpError('unauthorized', 401);
  return actor;
}
// Re-check permission when settling. A decision made before a reviewer was
// removed or demoted must not keep authorizing transfers.
export function canStillReview(id: string): boolean {
  if (id === 'owner') return Boolean(process.env.ADMIN_API_KEY);
  try {
    const row = staff.parse(JSON.parse(process.env.CONTROLLER_ACCESS_KEYS || '[]')).find(v => v.id === id);
    const current = identify(row?.key);
    return current?.role === 'finance' && current.id === id;
  } catch {
    return false;
  }
}
export function capabilities(actor: Operator) {
  const owner = actor.role === 'owner';
  return {
    directory: actor.role !== 'read',
    history: ['support', 'finance', 'owner'].includes(actor.role),
    finance: owner || actor.role === 'finance',
    campaign: owner || actor.role === 'campaign',
    announcements: owner,
    owner,
    financePaused: process.env.CONTROLLER_PAUSE_FINANCE === 'true',
    publishingPaused: process.env.CONTROLLER_PAUSE_PUBLISHING === 'true',
  };
}
export function permitted(actor: Operator, method: string, path: string) {
  const cap = capabilities(actor);
  const action = method + ' ' + path.replace(/^\/(?:api\/)?admin(?=\/)/, '');
  if (action === 'POST /energy' && cap.financePaused) return false;
  if (action === 'POST /notifications' && cap.publishingPaused) return false;
  if (cap.owner) return true;
  switch (action) {
    case 'GET /health':
    case 'GET /access':
    case 'GET /stats':
    case 'GET /controller/session-epoch':
    case 'POST /insights':
      return true;
    case 'POST /users':
      return cap.directory;
    case 'GET /coins':
    case 'GET /user':
      return cap.history;
    case 'POST /drafts':
    case 'POST /campaigns':
    case 'GET /notifications':
    case 'PATCH /notifications':
      return cap.campaign;
    case 'POST /energy':
    case 'POST /bulk':
      return cap.finance;
    case 'POST /operator-audit':
      return cap.finance || cap.campaign;
    default:
      return false;
  }
}

export function dailyKey(actor: Operator, now: Date) {
  return actor.id + ':' + now.toISOString().slice(0, 10);
}
export const budgets = (db: Db) => db.collection<{ _id: string; used: number }>('controller_daily_budgets');
// Charged inside the same transaction as the ledger write, after replay checks.
export async function charge(db: Db, session: ClientSession, actor: Operator, coins: number, now: Date) {
  if (!actor.dailyCoins || !coins) return;
  const _id = dailyKey(actor, now);
  const used = (await budgets(db).findOne({ _id }, { session }))?.used ?? 0;
  if (used + Math.abs(coins) > actor.dailyCoins) throw httpError('daily_coin_budget_exceeded', 409);
  await budgets(db).updateOne({ _id }, { $inc: { used: Math.abs(coins) } }, { session, upsert: true });
}
