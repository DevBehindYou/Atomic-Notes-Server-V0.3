import { publicArchiveKey } from './lib/vaultArchive.js';
import { getDb } from './db/mongo.js';
import { preventApiCaching } from './middleware/preventApiCaching.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import authRoute from './routes/auth.js';
import notesRoute from './routes/notes.js';
import foldersRoute from './routes/folders.js';
import vaultRoute from './routes/vault.js';
import energyRoute from './routes/energy.js';
import atomicuserRoute from './routes/atomicuser.js';
import adminRoute from './routes/admin.js';
import publicRoute from './routes/public.js';
import notificationsRoute from './routes/notifications.js';
import capabilitiesRoute from './routes/capabilities.js';
import delegationRoute from './routes/delegation.js';
import { registerErrorHandler } from './middleware/errorHandler.js';
import { browserIntegration } from './routes/browser.js';
import { MAX_API_BODY_BYTES } from './lib/browserDelegation.js';

const app = new Hono().basePath('/api');
app.use('*', preventApiCaching);
// Mount before bodyLimit so the delegation verifier receives the original byte stream.
if (process.env.ATOMIC_BROWSER_ENABLED === 'true') app.route('/browser', browserIntegration.route);
app.use('*', bodyLimit({ maxSize: MAX_API_BODY_BYTES, onError: (c) => c.json({ error: 'request_too_large' }, 413) }));

app.use(
  '*',
  cors({
    origin: process.env.ALLOWED_ORIGIN?.split(',').map((origin) => origin.trim()).filter(Boolean) ?? [],
  }),
);

registerErrorHandler(app);

app.get('/health', (c) => c.json({ ok: true }));
let pin: string|undefined;
app.get('/archive-key',async c=>c.json({key:pin??=await publicArchiveKey(await getDb())}));
app.route('/capabilities', capabilitiesRoute);
// C38: registers nothing unless ATOMIC_DELEGATION_VERIFY_ENABLED=true, and has no deployed verifier wiring.
app.route('/delegation', delegationRoute);
app.route('/auth', authRoute);
app.route('/notes', notesRoute);
app.route('/folders', foldersRoute);
app.route('/vault', vaultRoute);
app.route('/energy', energyRoute);
app.route('/atomicuser', atomicuserRoute);
app.route('/admin', adminRoute);
app.route('/public', publicRoute);
app.route('/notifications', notificationsRoute);

export default app;
