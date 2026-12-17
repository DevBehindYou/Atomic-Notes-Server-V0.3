import { Hono } from 'hono';
import { z } from 'zod';
import crypto from 'node:crypto';
import type { Db } from 'mongodb';
import type { Credentials } from 'google-auth-library';
import { getDb } from '../db/mongo.js';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { getAuthUrl, getOAuthClient, getOAuthClientForServerAuthCode } from '../lib/googleOAuth.js';
import { completeGoogleAccount } from '../lib/googleLogin.js';
import { browserIntegration } from './browser.js';
import { createSession, revokeSession } from '../lib/session.js';
import { logEvent } from '../lib/logs.js';
import { requireAuth } from '../middleware/auth.js';
import { bodyLimit } from 'hono/body-limit';
import { listManagedSessions, revokeManagedSession } from '../lib/sessionManagement.js';

const auth = new Hono();

export async function completeGoogleLogin(
  db: Db, client: Pick<ReturnType<typeof getOAuthClient>, 'verifyIdToken'>, tokens: Credentials,
  userAgent: string | null | undefined, setupFolders?: Parameters<typeof completeGoogleAccount>[4],
  profileOf?: Parameters<typeof completeGoogleAccount>[5],
) {
  return completeGoogleAccount(db, client, tokens, async (user, returning) => {
    const token = await createSession(db, user.id, userAgent);
    await logEvent(db, 'login', { userId: user.id, meta: { via: returning ? 'google_return' : 'google_first' } });
    return { token, user };
  }, setupFolders, profileOf);
}

// ---------------------------------------------------------------------------
// Web redirect flow — kept for completeness/testing from a browser. The
// Flutter app should use POST /google/mobile below instead; a redirect-based
// OAuth flow inside a mobile app means a webview or custom-tab plus deep
// link handling, real friction native sign-in avoids entirely.
// ---------------------------------------------------------------------------
const stateHash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const stateCookie = 'atomic_oauth_state';
auth.get('/google', async (c) => {
  const state = crypto.randomBytes(32).toString('base64url');
  const binding = crypto.randomBytes(32).toString('base64url');
  const db = await getDb();
  await db.collection<{ _id: string; binding: string; expiresAt: Date }>('oauth_states').insertOne({
    _id: stateHash(state), binding: stateHash(binding), expiresAt: new Date(Date.now() + 600000),
  });
  setCookie(c, stateCookie, binding, { httpOnly: true, secure: new URL(c.req.url).protocol === 'https:',
    sameSite: 'Lax', path: '/api/auth', maxAge: 600 });
  return c.redirect(getAuthUrl(state));
});

auth.get('/callback', async (c) => {
  const browser = await browserIntegration.callback(c);
  if (browser) return browser;
  const code = c.req.query('code'), state = c.req.query('state'), binding = getCookie(c, stateCookie);
  deleteCookie(c, stateCookie, { path: '/api/auth' });
  if (!code || !state || !binding) return c.json({ error: 'invalid_oauth_state' }, 400);
  const db = await getDb();
  const pending = await db.collection<{ _id: string; binding: string; expiresAt: Date }>('oauth_states').findOneAndDelete({
    _id: stateHash(state), binding: stateHash(binding), expiresAt: { $gt: new Date() },
  });
  if (!pending) return c.json({ error: 'invalid_oauth_state' }, 400);
  const client = getOAuthClient();
  const { tokens } = await client.getToken(code);

  const result = await completeGoogleLogin(db, client, tokens, c.req.header('user-agent'));
  if ('error' in result) return c.json(result, 400);

  // Swap for a redirect into the Flutter app's custom URL scheme if this
  // path is ever used from a mobile browser tab instead of the app.
  return c.json(result);
});

// ---------------------------------------------------------------------------
// Native mobile flow. Client-side: `google_sign_in` configured with
// `serverClientId: <this project's WEB OAuth client ID>` (a second OAuth
// client, type "Web application", registered alongside the app's own —
// `google_sign_in` needs one to request offline server access even though
// the app itself signs in with its native/Android/iOS client) and
// `scopes: ['email', 'https://www.googleapis.com/auth/drive.file']`. After
// `signIn()`, `googleSignInAccount.serverAuthCode` is what gets POSTed here.
// ---------------------------------------------------------------------------
const mobileLoginSchema = z.object({ serverAuthCode: z.string().min(1) });

auth.post('/google/mobile', async (c) => {
  const { serverAuthCode } = mobileLoginSchema.parse(await c.req.json());
  const db = await getDb();
  const client = getOAuthClientForServerAuthCode();

  let tokens: Credentials;
  try {
    ({ tokens } = await client.getToken(serverAuthCode));
  } catch (e) {
    return c.json(
      {
        error: 'code_exchange_failed',
        hint:
          'Usually means the serverAuthCode was already used (they are single-use) or the ' +
          "server's GOOGLE_CLIENT_ID/SECRET don't match the serverClientId the app requested.",
      },
      400,
    );
  }

  const result = await completeGoogleLogin(db, client, tokens, c.req.header('user-agent'));
  if ('error' in result) return c.json(result, 400);
  return c.json(result);
});

auth.post('/logout', requireAuth, async (c) => {
  const db = await getDb();
  const token = c.get('sessionToken') as string;
  const userId = c.get('userId') as string;
  await revokeSession(db, token);
  await logEvent(db, 'logout', { userId });
  return c.json({ ok: true });
});

auth.get('/sessions', requireAuth, async (c) => {
  c.header('Cache-Control', 'no-store');
  const db = await getDb();
  return c.json(await listManagedSessions(db, c.get('userId'), c.get('sessionToken') as string));
});

auth.post('/sessions/revoke', requireAuth, bodyLimit({ maxSize: 1024,
  onError: c => c.json({ error: 'request_too_large' }, 413) }), async (c) => {
  c.header('Cache-Control', 'no-store');
  const db = await getDb();
  return c.json(await revokeManagedSession(db, c.get('userId'), c.get('sessionToken') as string, await c.req.json()));
});

export default auth;
