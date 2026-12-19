import type { Context, Next } from 'hono';
import { identify, permitted } from '../lib/operatorPolicy.js';

// Only the trusted Controller holds operator API keys. Never trust roles from headers or request bodies.
export async function requireAdmin(c: Context, next: Next) {
  if (!process.env.ADMIN_API_KEY) return c.json({ error: 'admin_api_not_configured' }, 500);
  const actor = identify(c.req.header('x-admin-api-key'));
  if (!actor) return c.json({ error: 'unauthorized' }, 401);
  if (!permitted(actor, c.req.method, c.req.path)) return c.json({ error: 'operation_denied' }, 403);
  return next();
}
