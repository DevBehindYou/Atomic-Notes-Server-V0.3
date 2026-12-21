import { claimReward, listRewards, redeemReward } from '../lib/rewards.js';
import { createHash, createHmac } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { createMongoBrowserStore, randomBrowserCredential, type BrowserStore } from '../db/browserStore.js';
import { getDb } from '../db/mongo.js';
import { BROWSER_CREDENTIAL, BROWSER_OWNER, DELEGATION_WINDOW_MS, allowsBrowserIdentity, delegationHeaders, readBrowserConfig,
  readDelegatedBody, verifyDelegation, type BrowserConfig } from '../lib/browserDelegation.js';
import { completeGoogleAccount } from '../lib/googleLogin.js';
import { getBrowserAuthUrl, getOAuthClient } from '../lib/googleOAuth.js';
import { preventApiCaching } from '../middleware/preventApiCaching.js';
import { registerErrorHandler } from '../middleware/errorHandler.js';
import { createNotesRoute, type DriveAdapter } from './notes.js';

const STATE_PREFIX = 'browser.';
const STATE_MS = 10 * 60_000;
const HANDOFF_MS = 60_000;
const BROWSER_PATH = '/api/browser';
const JSON_MEDIA_TYPE = /^application\/json\s*(;|$)/i;
const METHODS = new Map([
  ['/ready', 'GET'], ['/session', 'GET'], ['/login', 'POST'], ['/finish', 'GET'], ['/logout', 'POST'],
  ['/rewards', 'GET'], ['/rewards/claim', 'POST'], ['/rewards/redeem', 'POST'],
  ['/notes/pull', 'GET'], ['/notes/push', 'POST'],
]);

type DelegatedContext = { Variables: {
  browserConfig: BrowserConfig;
  browserStore: BrowserStore;
  browserToken: string;
  browserBinding: string;
} };

type BrowserDependencies = {
  config: BrowserConfig | null;
  getStore: () => Promise<BrowserStore>;
  googleAuthUrl: (state: string, challenge: string) => string;
  googleOwner: (code: string, verifier: string) => Promise<string | null>;
  now?: () => Date;
  drive?: DriveAdapter;
  notesDb?: typeof getDb;
};

// Derive the PKCE verifier independently on each instance without persisting it.
function codeVerifier(state: string, config: BrowserConfig) {
  return createHmac('sha256', config.key).update(['atomic-browser-pkce', config.origin, state].join('\n')).digest('base64url');
}

function googleUrl(makeUrl: BrowserDependencies['googleAuthUrl'], state: string, config: BrowserConfig) {
  const challenge = createHash('sha256').update(codeVerifier(state, config)).digest('base64url');
  const url = new URL(makeUrl(state, challenge));
  if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth' ||
      url.username || url.password || url.hash || url.searchParams.get('state') !== state ||
      url.searchParams.get('client_id') !== config.clientId || url.searchParams.get('response_type') !== 'code' ||
      url.searchParams.get('redirect_uri') !== config.redirectUri ||
      url.searchParams.get('code_challenge') !== challenge || url.searchParams.get('code_challenge_method') !== 'S256') {
    throw new Error('invalid_google_auth_url');
  }
  return url.toString();
}

function unavailable(c: Context) {
  return c.json({ error: 'browser_unavailable' }, 503);
}

export function createBrowserIntegration({
  config, getStore, googleAuthUrl, googleOwner, now = () => new Date(), drive, notesDb,
}: BrowserDependencies) {
  const route = new Hono<DelegatedContext>();
  registerErrorHandler(route, { logErrors: false });

  route.use('*', preventApiCaching, async (c, next) => {
    c.header('Referrer-Policy', 'no-referrer');
    const url = new URL(c.req.url);
    const path = url.pathname.startsWith(BROWSER_PATH + '/') ? url.pathname.slice(BROWSER_PATH.length) : '';
    const method = c.req.method;
    if (!METHODS.has(path) || method !== METHODS.get(path)) return c.json({ error: 'not_found' }, 404);
    if (!config) return unavailable(c);
    const fields = delegationHeaders(c.req.raw);
    const insideWindow = (timestamp: string) => Math.abs(now().getTime() - Number(timestamp)) < DELEGATION_WINDOW_MS;
    if (!fields || !insideWindow(fields.timestamp)) return c.json({ error: 'invalid_delegation' }, 401);
    const loginFlow = path === '/login' || path === '/finish';
    const sessionFlow = !loginFlow && path !== '/ready';
    if (Boolean(fields.token) !== sessionFlow || Boolean(fields.binding) !== loginFlow) {
      return c.json({ error: 'invalid_delegation' }, 401);
    }

    let bytes: Buffer | null;
    try { bytes = await readDelegatedBody(c.req.raw); }
    catch { return c.json({ error: 'invalid_request' }, 400); }
    if (!bytes) return c.json({ error: 'request_too_large' }, 413);
    if (!insideWindow(fields.timestamp) || !verifyDelegation(fields, method, url, bytes, config.key)) {
      return c.json({ error: 'invalid_delegation' }, 401);
    }

    let store: BrowserStore;
    try {
      store = await getStore();
      if (!await store.ready()) return unavailable(c);
      if (!insideWindow(fields.timestamp)) return c.json({ error: 'invalid_delegation' }, 401);
      // Keep the unique nonce beyond the entire acceptance window, including clock skew at cleanup.
      const expiresAt = new Date(Number(fields.timestamp) + 2 * DELEGATION_WINDOW_MS);
      if (!await store.claimNonce(fields.nonce, expiresAt) || !insideWindow(fields.timestamp)) {
        return c.json({ error: 'invalid_delegation' }, 401);
      }
    } catch { return unavailable(c); }

    // The gateway performs browser Origin/CSRF checks before signing. Its upstream request
    // carries only the signed credentials, body and query, plus the media type.
    if (path === '/notes/push' || path === '/rewards/claim' || path === '/rewards/redeem') {
      if (!JSON_MEDIA_TYPE.test(c.req.header('Content-Type') ?? '')) {
        return c.json({ error: 'unsupported_media_type' }, 415);
      }
      // Pass the same bounded, verified bytes to the normal JSON parser.
      c.req.raw = new Request(c.req.url, { method, headers: c.req.raw.headers, body: new Uint8Array(bytes) });
    }
    c.set('browserConfig', config);
    c.set('browserStore', store);
    c.set('browserToken', fields.token);
    c.set('browserBinding', fields.binding);
    await next();
  });

  const requireOwner: MiddlewareHandler<DelegatedContext> = async (c, next) => {
    const [expected, duplicate] = new URL(c.req.url).searchParams.getAll('owner');
    if (!expected || duplicate !== undefined || !BROWSER_OWNER.test(expected)) {
      return c.json({ error: 'invalid_owner' }, 400);
    }
    const store = c.get('browserStore');
    let owner: string | null;
    try { owner = await store.readOwner(c.get('browserToken'), now()); }
    catch { return unavailable(c); }
    if (!owner || !BROWSER_OWNER.test(owner)) return c.json({ error: 'invalid_token' }, 401);
    if (expected !== owner) return c.json({ error: 'owner_mismatch' }, 403);
    c.set('userId', owner);
    await next();
  };

  route.get('/ready', c => {
    try {
      googleUrl(googleAuthUrl, STATE_PREFIX + randomBrowserCredential(), c.get('browserConfig'));
      return c.json({ status: 'ok' });
    } catch { return unavailable(c); }
  });
  route.get('/session', async c => {
    const token = c.get('browserToken');
    try {
      const ownerId = await c.get('browserStore').touchSession(token, now());
      return ownerId && BROWSER_OWNER.test(ownerId) ? c.json({ ownerId }) : c.json({ error: 'invalid_token' }, 401);
    } catch { return unavailable(c); }
  });
  route.post('/login', async c => {
    const binding = c.get('browserBinding');
    const state = STATE_PREFIX + randomBrowserCredential();
    try {
      const browserConfig = c.get('browserConfig');
      const url = googleUrl(googleAuthUrl, state, browserConfig);
      await c.get('browserStore').saveState(state, binding, browserConfig.origin, new Date(now().getTime() + STATE_MS));
      return c.json({ url });
    } catch { return unavailable(c); }
  });
  route.get('/finish', async c => {
    const [ticket, duplicate] = new URL(c.req.url).searchParams.getAll('ticket');
    const binding = c.get('browserBinding');
    if (!ticket || duplicate !== undefined || !BROWSER_CREDENTIAL.test(ticket)) {
      return c.json({ error: 'invalid_handoff' }, 400);
    }
    try {
      const store = c.get('browserStore');
      const handoff = await store.consumeHandoff(ticket, binding, c.get('browserConfig').origin, now());
      if (!handoff || !BROWSER_OWNER.test(handoff.ownerId)) return c.json({ error: 'invalid_handoff' }, 401);
      const token = randomBrowserCredential();
      await store.createSession(token, handoff.ownerId, now());
      return c.json({ token });
    } catch { return unavailable(c); }
  });
  route.post('/logout', requireOwner, async c => {
    try {
      const revoked = await c.get('browserStore').revokeSession(c.get('browserToken'), c.get('userId'), now());
      return revoked ? c.json({ ok: true }) : c.json({ error: 'invalid_token' }, 401);
    } catch { return unavailable(c); }
  });
  const rewardSession: MiddlewareHandler<DelegatedContext> = async (c, next) => {
    if (new URL(c.req.url).searchParams.size !== 1) return c.json({ error: 'invalid_request' }, 400);
    try {
      const owner = await c.get('browserStore').touchSession(c.get('browserToken'), now());
      if (owner !== c.get('userId')) return c.json({ error: 'invalid_token' }, 401);
    } catch { return unavailable(c); }
    await next();
  };
  route.get('/rewards', requireOwner, rewardSession, async c =>
    c.json(await listRewards(await (notesDb ?? getDb)(), c.get('userId'))));
  route.post('/rewards/claim', requireOwner, rewardSession, async c => {
    const receipt = await claimReward(await (notesDb ?? getDb)(), c.get('userId'), await c.req.json());
    return receipt ? c.json(receipt) : c.json({ error: 'operation_denied' }, 403);
  });
  route.post('/rewards/redeem', requireOwner, rewardSession, async c => {
    const receipt = await redeemReward(await (notesDb ?? getDb)(), c.get('userId'), await c.req.text());
    if (receipt === undefined) return c.json({ error: 'invalid_request' }, 400);
    return receipt ? c.json(receipt) : c.json({ error: 'operation_denied' }, 403);
  });
  route.use('/notes/*', requireOwner);
  route.route('/notes', createNotesRoute(drive, {
    browserStandard: true,
    getDb: notesDb,
    auth: async (c, next) => {
      try {
        const owner = await c.get('browserStore').touchSession(c.get('browserToken'), now());
        if (owner !== c.get('userId')) return c.json({ error: 'invalid_token' }, 401);
      } catch { return unavailable(c); }
      await next();
    },
  }));

  return {
    route,
    async callback(c: Context): Promise<Response | undefined> {
      const query = new URL(c.req.url).searchParams;
      const states = query.getAll('state');
      if (!states.some(state => state.startsWith(STATE_PREFIX))) return;
      const [state, extraState] = states;
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      if (!config) return unavailable(c);
      const [code, extraCode] = query.getAll('code');
      if (!code || code.length > 2048 || query.has('error') || extraState !== undefined || extraCode !== undefined ||
          !BROWSER_CREDENTIAL.test(state.slice(STATE_PREFIX.length))) {
        return c.json({ error: 'invalid_oauth_state' }, 400);
      }
      let store: BrowserStore;
      let pending: Awaited<ReturnType<BrowserStore['consumeState']>>;
      try {
        store = await getStore();
        if (!await store.ready()) return unavailable(c);
        pending = await store.consumeState(state, config.origin, now());
      } catch { return unavailable(c); }
      if (!pending) return c.json({ error: 'invalid_oauth_state' }, 400);

      let ownerId: string | null;
      try { ownerId = await googleOwner(code, codeVerifier(state, config)); }
      catch { return c.json({ error: 'google_login_failed' }, 502); }
      if (!ownerId || !BROWSER_OWNER.test(ownerId)) return c.json({ error: 'google_login_failed' }, 400);
      try {
        const ticket = randomBrowserCredential();
        await store.saveHandoff(ticket, pending.bindingHash, config.origin, ownerId, new Date(now().getTime() + HANDOFF_MS));
        const finish = new URL('/api/browser/finish', config.origin);
        finish.searchParams.set('ticket', ticket);
        return c.redirect(finish.toString(), 303);
      } catch { return unavailable(c); }
    },
  };
}

const browserConfig = readBrowserConfig();
export const browserIntegration = createBrowserIntegration({
  config: browserConfig,
  getStore: async () => createMongoBrowserStore(await getDb()),
  googleAuthUrl: getBrowserAuthUrl,
  async googleOwner(code, codeVerifier) {
    const client = getOAuthClient();
    const { tokens } = await client.getToken({ code, codeVerifier });
    if (!browserConfig) return null;
    const account = await completeGoogleAccount(await getDb(), client, tokens,
      async user => ({ ownerId: user.id }), undefined, undefined,
      email => allowsBrowserIdentity(browserConfig, email));
    return 'error' in account ? null : account.ownerId;
  },
});
