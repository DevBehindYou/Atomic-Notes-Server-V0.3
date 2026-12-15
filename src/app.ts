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

const app = new Hono().basePath('/api');
// Sensitive responses include redirects and failures as well as successful reads.
// Set the policy on the final response, including early middleware returns.
app.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});
app.use('*', bodyLimit({ maxSize: 4 * 1024 * 1024, onError: (c) => c.json({ error: 'request_too_large' }, 413) }));

app.use(
  '*',
  cors({
    origin: process.env.ALLOWED_ORIGIN?.split(',').map((origin) => origin.trim()).filter(Boolean) ?? [],
  }),
);

registerErrorHandler(app);

app.get('/health', (c) => c.json({ ok: true }));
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
