import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';

if (
  !/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/\?replicaSet=rs0&directConnection=true$/.test(
    process.env.MONGODB_URI ?? '',
  )
) {
  throw new Error('Requires the disposable local rs0 replica set');
}
process.env.MONGODB_DB_NAME = 'atomic_test_' + randomUUID().slice(0, 20);
process.env.ADMIN_API_KEY = randomUUID();
delete process.env.COIN_EXPIRY_ACTIVATED_AT;
const { getDb, closeDb } = await import('../src/db/mongo');
const { collections } = await import('../src/db/collections');
const { ensureControllerIndexes } = await import('../src/db/controllerIndexes');
const { default: admin } = await import('../src/routes/admin');
const { registerErrorHandler } = await import('../src/middleware/errorHandler');
const { energyUpgradeNoteLimit } = await import('../src/lib/energy');
const app = new Hono();
registerErrorHandler(app);
app.route('/admin', admin);

test('Controller directory and atomic coin operations', { timeout: 90000 }, async (t) => {
  const db = await getDb();
  let owned = false;
  try {
    assert.deepEqual(await db.listCollections().toArray(), []);
    owned = true;
    const call = async (path: string, body: object, status = 200) => {
      const res = await app.request('/admin/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-admin-api-key': process.env.ADMIN_API_KEY! },
        body: JSON.stringify(body),
      });
      const result = (await res.json()) as {
        rows: Array<{
          user_id: string;
          direct_request?: string;
          request_id: string;
          before: number;
          skip: string | null;
          total_notes: number;
          state: string;
          date: string;
          coinsDelta: number;
          joined: number;
          credited: number;
          granted: number;
          deducted: number;
          burned: number;
          refunded: number;
          event: string;
          restored: number;
          debited: number;
          converted: number;
          upgrades: number;
          received: number;
          daily: number;
          spent: number;
          standard: number;
          instant: number;
        }>;
        count: number;
        issued: number;
        proof: string;
        recipients: unknown[];
        counts: { accounts: number; active_native_sessions: number; eligible_devices: null };
        sessions: number;
        expiring_7: number;
        previous: { credited: number; reclaimed: number }[];
        through: string;
        previous_through: string;
        request_id: string;
        total: number;
        state: string;
        error: string;
        preview_only: boolean;
        requires_review: boolean;
        decision: string;
        reversal_of: string;
        reversed_by: string;
        version: number;
        items: { content: { subject: string } }[];
        next_cursor: string | null;
        activity_after: { owner: string; id: string; at: string } | null;
        current: { matched: number; discrepant: number; unknown: number } | null;
        summary: { owners: number; matched: number; discrepant: number; unknown: number;
          unattributed: number; entries: number; opening: {coins: number; energy:number};
          closing:{coins: number; energy:number}; net:{coins: number; energy:number} };
        status: string;
        upgrade_receipts: unknown;
        monetary_purchases: string;
      };
      assert.equal(res.status, status, JSON.stringify(result).slice(0, 240));
      return result;
    };
    const users = Array.from({ length: 30 }, (_, i) => ({
      _id: randomUUID(),
      email: 'sample' + i + '@example.test',
      displayName: 'private',
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    const [a, b, c] = users.map((u) => u._id);
    await collections.users(db).insertMany(users);
    const wallets = collections.atomicUsers(db);
    await wallets.insertMany(
      users.slice(0, 4).map((u, i) => ({
        _id: u._id,
        username: 'Operator' + i,
        noteLimit: 30,
        coins: i === 1 ? 2 : 50,
        energy: 14,
        energyCap: 120,
        createdAt: new Date(),
        lastDailyGrantAt: null,
        lastStandardSyncAt: null,
      })),
    );
    await db.collection('vaults').insertOne({ _id: b, secret: 'never_return' } as never);
    await db.collection('notes').insertMany([
      { userId: b, deleted: false, body: 'never_return' },
      { userId: b, deleted: true },
    ]);
    const preview = (ids: string[], operation = 'grant', amount = 10) => ({
      action: 'preview',
      request_id: randomUUID(),
      operation,
      amount,
      scope: 'selected',
      user_ids: ids,
      reason: 'Internal synthetic reason',
    });
    const commit = (request_id: string) => ({ action: 'commit', request_id });
    const balance = async (id: string) => (await wallets.findOne({ _id: id }))!.coins;
    await t.test('authentication, pagination, exact matching and field allowlist', async () => {
      for (const path of ['users', 'bulk'])
        assert.equal((await app.request('/admin/' + path, { method: 'POST' })).status, 401);
      const first = await call('users', { limit: 25 });
      const second = await call('users', { cursor: first.next_cursor });
      assert.equal(first.rows.length, 25);
      assert.equal(second.rows.length, 5);
      assert.equal(new Set([...first.rows, ...second.rows].map((r) => r.user_id)).size, 30);
      assert.equal(second.next_cursor, null);
      await call('users', { cursor: 'bad' }, 409);
      await call('users', { limit: 500 }, 400);
      assert.equal((await call('users', { filter: 'wallet' })).rows.length, 4);
      assert.equal((await call('users', { filter: 'no_wallet', limit: 50 })).rows.length, 26);
      for (const q of ['SAMPLE1@EXAMPLE.TEST', 'Operator1', b]) {
        const page = await call('users', { q, filter: 'vault' });
        assert.equal(page.rows.length, 1);
        assert.equal(page.rows[0].total_notes, 1);
        assert.equal(page.rows[0].user_id, b);
        assert.doesNotMatch(JSON.stringify(page), /never_return|private/);
      }
    });
    await t.test('cohort filters run before limiting and account reads exclude sensitive fields', async () => {
      for (const path of ['campaigns', 'insights'])
        assert.equal((await app.request('/admin/' + path, { method: 'POST' })).status, 401);
      assert.equal((await call('users', { filter: 'joined_7' })).rows.length, 25);
      assert.equal((await call('users', { filter: 'joined_30', q: users[0].email })).rows.length, 1);
      assert.equal((await call('users', { filter: 'low_energy' })).rows.length, 4);
      assert.equal((await call('users', { filter: 'zero_coins' })).rows.length, 0);
      await wallets.updateOne({ _id: a }, { $set: { lastDailyGrantAt: new Date(), noteLimit: 60 } });
      for (const filter of ['grant_7', 'upgraded'])
        assert.deepEqual(
          (await call('users', { filter })).rows.map((u) => u.user_id),
          [a],
        );
      await collections.sessions(db).insertOne({
        _id: 'never_return',
        userId: a,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60000),
        revoked: false,
      });
      const info = await call('insights', { user_id: a });
      assert.equal(info.sessions, 1);
      assert.deepEqual((await call('users', { filter: 'active_session' })).rows.map(r => r.user_id), [a]);
      assert.doesNotMatch(JSON.stringify(info), /never_return|private|example.test/);
      await call('insights', { days: 365 }, 400);
      await call('insights', { user_id: randomUUID() }, 409);
    });
    await t.test(
      'review binds inbox recipients, content and duration with safe replay and no Community publication',
      async () => {
        const draft = {
          id: randomUUID(),
          audience: { scope: 'selected', ids: [a, b, b] },
          subject: 'Maintenance',
          description: 'Short window',
          priority: 'normal',
          type: 'maintenance',
          dismissible: false,
          hours: 24,
          icon: 'status',
          language: 'ar',
          link: 'https://atomic-notes.devbehindyou.com/updates',
        };
        const review = await call('campaigns', { action: 'preview', draft });
        assert.equal(review.recipients.length, 2);
        assert.equal(await collections.notifications(db).countDocuments(), 0);
        const send = { action: 'publish', draft, issued: review.issued, proof: review.proof };
        await call('campaigns', { ...send, issued: Date.now() - 700000 }, 409);
        await call('campaigns', { ...send, draft: { ...draft, subject: 'changed' } }, 409);
        await call('campaigns', { ...send, draft: { ...draft, audience: { scope: 'all' } } }, 409);
        for (const change of [{ icon: 'security' }, { language: 'ja' }, { link: 'https://atomic-notes.devbehindyou.com/' }]) {
          await call('campaigns', { ...send, draft: { ...draft, ...change } }, 409);
        }
        for (const change of [
          { icon: '<image>' }, { language: 'arbitrary' },
          { button: { label: 'Open', url: draft.link } },
        ]) {
          await call('campaigns', { action: 'preview', draft: { ...draft, ...change } }, 400);
        }
        for (const url of [
          'javascript:alert(1)',
          'https://example.test/',
          'https://atomic-notes.devbehindyou.com.evil.test/',
        ]) {
          await call('campaigns', { action: 'preview', draft: { ...draft, link: url } }, 400);
          const { link: _link, ...withoutLink } = draft;
          await call('campaigns', { action: 'preview', draft: { ...withoutLink, button: { label: 'Open', url } } }, 400);
        }
        const results = await Promise.all([call('campaigns', send), call('campaigns', send)]);
        assert.deepEqual(results[0], results[1]);
        assert.equal(results[0].count, 2);
        await call('campaigns', { ...send, draft: { ...draft, subject: 'changed' } }, 409);
        assert.equal(await collections.notificationRecipients(db).countDocuments(), 2);
        const { feedFor, toFeedWire } = await import('../src/lib/notificationFeed');
        const wire = toFeedWire((await feedFor(db, a))[0]);
        assert.deepEqual([wire.dismissible, wire.icon, wire.language, wire.action_style, wire.action, wire.action_url],
          [false, 'status', 'ar', 'link', 'فتح الرابط', draft.link]);
        assert.doesNotMatch(JSON.stringify(wire), /recipients|proof|user_id|example\.test/);
        assert.equal((await feedFor(db, b)).length, 1);
        assert.equal((await feedFor(db, c)).length, 0);
        assert.equal((await feedFor(db, a, null, new Date(Date.now() + 86401000))).length, 0);
        const { default: publicRoute } = await import('../src/routes/public');
        assert.deepEqual(await (await publicRoute.request('/notifications/active')).json(), { rows: [] });
        const shifted = { ...draft, id: randomUUID(), audience: { scope: 'filtered', filter: 'upgraded', q: '' } };
        const filtered = await call('campaigns', { action: 'preview', draft: shifted });
        await wallets.updateOne({ _id: a }, { $set: { noteLimit: 30 } });
        await call(
          'campaigns',
          { action: 'publish', draft: shifted, issued: filtered.issued, proof: filtered.proof },
          409,
        );
        assert.equal(await collections.notifications(db).countDocuments(), 1);
      },
    );
    await t.test('counts accounts separately from sessions and binds direct and filtered audiences to their review', async () => {
      const owner = users[15];
      const other = users[16];
      const accounts = collections.users(db);
      const sessions = collections.sessions(db);
      const notifications = collections.notifications(db);
      const recipients = collections.notificationRecipients(db);
      const originalEmail = owner.email;
      const now = new Date();
      const fixtures = [
        { userId: owner._id, revoked: false, expiresAt: new Date(+now + 60_000) },
        { userId: owner._id, revoked: false, expiresAt: new Date(+now + 60_000) },
        { userId: owner._id, revoked: true, expiresAt: new Date(+now + 60_000) },
        { userId: owner._id, revoked: false, expiresAt: new Date(+now - 60_000) },
        { userId: other._id, revoked: false, expiresAt: new Date(+now + 60_000) },
      ].map(session => ({ ...session, _id: randomUUID(), createdAt: now }));
      const draft = (audience: object) => ({
        id: randomUUID(), audience, subject: 'Audience fixture', description: 'Private notice',
        type: 'general', priority: 'normal', dismissible: true, hours: 24,
      });
      const preview = (d: ReturnType<typeof draft>, status = 200) => call('campaigns', { action: 'preview', draft: d }, status);
      const publish = (d: ReturnType<typeof draft>, r: Awaited<ReturnType<typeof preview>>, status = 200) =>
        call('campaigns', { action: 'publish', draft: d, proof: r.proof, issued: r.issued }, status);
      const direct = draft({ scope: 'direct', user_id: owner._id });
      const extra = Array.from({ length: 21 }, (_, i) => ({
        _id: randomUUID(), email: 'ct39-extra-' + i + '@example.test', displayName: null, createdAt: now, updatedAt: now,
      }));
      await sessions.insertMany(fixtures);
      try {
        const locked = await preview(direct);
        assert.deepEqual(locked.recipients, [{ user_id: owner._id, email: originalEmail }]);
        assert.deepEqual(locked.counts, { accounts: 1, active_native_sessions: 2, eligible_devices: null });
        assert.doesNotMatch(JSON.stringify(locked), new RegExp(fixtures.map(row => row._id).join('|')));
        const several = await preview(draft({ scope: 'selected', ids: [owner._id, other._id, owner._id] }));
        assert.deepEqual(several.counts, { accounts: 2, active_native_sessions: 3, eligible_devices: null });
        const unknown = await preview(draft({ scope: 'direct', user_id: randomUUID() }), 409);
        assert.equal(unknown.error, 'unknown_recipient');
        await preview(draft({ scope: 'direct', user_id: owner._id, ids: [other._id] }), 400);
        await publish({ ...direct, audience: { scope: 'direct', user_id: other._id } }, locked, 409);

        await accounts.updateOne({ _id: owner._id }, { $set: { email: 'changed@example.test' } });
        await publish(direct, locked, 409);
        const refreshed = await preview(direct);
        assert.deepEqual(refreshed.recipients, [{ user_id: owner._id, email: 'changed@example.test' }]);
        // Sign-in changes affect estimates only, never the reviewed recipient IDs.
        await sessions.updateOne({ _id: fixtures[0]._id }, { $set: { revoked: true } });
        const published = await publish(direct, refreshed);
        assert.equal(published.count, 1);
        assert.deepEqual((await recipients.find({notificationId: direct.id}).toArray()).map(row => row.userId), [owner._id]);
        const { feedFor } = await import('../src/lib/notificationFeed');
        assert.ok((await feedFor(db, owner._id)).some(row => row.notification._id === direct.id));
        assert.ok(!(await feedFor(db, other._id)).some(row => row.notification._id === direct.id));

        const email = await preview(draft({ scope: 'filtered', filter: 'wallet', q: 'SAMPLE0@EXAMPLE.TEST', search_by: 'email' }));
        assert.deepEqual(email.recipients, [{ user_id: a, email: users[0].email }]);
        const byId = await preview(draft({ scope: 'filtered', filter: 'all', q: b, search_by: 'id' }));
        assert.deepEqual(byId.recipients, [{ user_id: b, email: users[1].email }]);
        const username = await preview(draft({ scope: 'filtered', filter: 'wallet', q: 'operator2', search_by: 'username' }));
        assert.deepEqual(username.recipients, [{ user_id: c, email: users[2].email }]);
        const everyone = draft({ scope: 'all' });
        await accounts.insertMany(extra.slice(0, 20));
        const fifty = await preview(everyone);
        assert.equal(fifty.counts.accounts, 50);
        await accounts.insertOne(extra[20]);
        assert.equal((await preview(everyone, 409)).error, 'limit_exceeded');
        assert.equal((await publish(everyone, fifty, 409)).error, 'limit_exceeded');
        assert.equal(await notifications.countDocuments({ _id: everyone.id }), 0);
      } finally {
        await recipients.deleteMany({ notificationId: direct.id });
        await notifications.deleteOne({ _id: direct.id });
        await sessions.deleteMany({ _id: { $in: fixtures.map(x => x._id) } });
        await accounts.updateOne({ _id: owner._id }, { $set: { email: originalEmail } });
        await accounts.deleteMany({ _id: { $in: extra.map(x => x._id) } });
      }
    });
    await t.test(
      'UTC analytics separate spend, daily energy and coin movement without account identifiers',
      async () => {
        const sample = randomUUID();
        const now = new Date();
        const data = [
          ['spend', 0, -3, 'Standard sync'],
          ['spend', 0, -5, 'Instant sync'],
          ['convert', -2, 10, 'convert'],
          ['daily_grant', 0, 10, 'grant'],
          ['purchase', -4, 0, 'upgrade'],
          ['admin_adjust', 7, 0, 'never_return'],
        ] as const;
        await collections.energyLedger(db).insertMany(
          data.map(([kind, coinsDelta, energyDelta, note]) => ({
            _id: randomUUID(),
            userId: sample,
            createdAt: now,
            kind,
            coinsDelta,
            energyDelta,
            note,
            resultingCoins: 0,
            resultingEnergy: 0,
          })),
        );
        for (const days of [7, 30, 90]) {
          const chart = await call('insights', { days });
          assert.equal(chart.rows.length, days);
          const row = chart.rows.find((x) => x.date === now.toISOString().slice(0, 10))!;
          assert.deepEqual(
            [
              row.joined,
              row.credited,
              row.debited,
              row.converted,
              row.upgrades,
              row.received,
              row.daily,
              row.spent,
              row.standard,
              row.instant,
            ],
            [30, 7, 6, 2, 4, 20, 10, 8, 3, 5],
          );
          assert.doesNotMatch(JSON.stringify(chart), /never_return|example.test|userId/);
        }
        await collections.energyLedger(db).deleteMany({ userId: sample });
      },
    );
    await t.test('bounds, mismatched requests and all-wallet deduction bypasses', async () => {
      await call('bulk', preview([a], 'grant', 0), 400);
      await call('bulk', preview([a], 'grant', 1.5), 400);
      await call('bulk', preview([a], 'grant', 1001), 400);
      await call('bulk', preview([randomUUID()]), 409);
      const all = { action: 'preview', scope: 'all', amount: 1, operation: 'deduct', reason: 'test preview' };
      for (const input of [
        all,
        { ...all, scope: 'filtered', filter: 'wallet' },
        preview(
          users.slice(0, 4).map((u) => u._id),
          'deduct',
        ),
      ]) {
        const data = await call('bulk', { ...input, request_id: randomUUID() });
        assert.equal(data.preview_only, true);
        assert.equal((await call('bulk', commit(data.request_id), 409)).error, 'all_deductions_preview_only');
      }
      assert.equal(await balance(a), 50);
      const allGrant = await call('bulk', { ...all, request_id: randomUUID(), operation: 'grant' });
      assert.equal(allGrant.total, 4);
      assert.equal(allGrant.rows.length, 30);
    });
    await t.test(
      'replay and concurrency yield one settlement and one ledger entry per eligible recipient',
      async () => {
        const cmd = preview([a, b, a, users[6]._id]);
        const plan = await call('bulk', cmd);
        assert.equal(plan.total, 20);
        assert.equal(plan.rows.length, 3);
        await call('bulk', { ...cmd, amount: 7 }, 409);
        assert.deepEqual(await call('bulk', cmd), plan);
        assert.equal(await balance(a), 50);
        const done = await Promise.all([1, 2].map(() => call('bulk', commit(cmd.request_id))));
        assert.deepEqual(done[0], done[1]);
        assert.equal(done[0].state, 'completed');
        assert.equal(await balance(a), 60);
        assert.equal(await balance(b), 12);
        assert.equal(await collections.energyLedger(db).countDocuments(), 2);
        assert.equal(await collections.coinOperations(db).countDocuments(), 2);
        assert.equal(await wallets.countDocuments(), 4);
        assert.doesNotMatch(
          JSON.stringify(await collections.energyLedger(db).find().toArray()),
          /Internal synthetic/,
        );
        assert.deepEqual(await call('bulk', { action: 'status', request_id: cmd.request_id }), done[0]);
        assert.ok(
          (await call('bulk', { action: 'recent' })).rows.some((r: { state: string }) => r.state === 'completed'),
        );
      },
    );
    await t.test('targeted debits skip insufficient balances and do not touch energy', async () => {
      const plan = await call('bulk', preview([a, b], 'deduct', 15));
      assert.equal(plan.total, 15);
      assert.equal(plan.rows.find((r) => r.user_id === b)?.skip, 'insufficient_coins');
      await call('bulk', commit(plan.request_id));
      assert.equal(await balance(a), 45);
      assert.equal(await balance(b), 12);
      assert.equal((await wallets.findOne({ _id: a }))!.energy, 14);
    });
    await t.test('stale or expired reviews roll back the entire transaction', async () => {
      const plan = await call('bulk', preview([a, c]));
      const [first, last] = plan.rows;
      await wallets.updateOne({ _id: last.user_id }, { $inc: { coins: 1 } });
      assert.equal((await call('bulk', commit(plan.request_id), 409)).error, 'stale_preview');
      assert.equal(await balance(first.user_id), first.before);
      assert.equal(await collections.energyLedger(db).countDocuments(), 3);
      const expired = await call('bulk', preview([b]));
      await db
        .collection<{ _id: string; expires_at: Date }>('controller_coin_batches')
        .updateOne({ _id: expired.request_id }, { $set: { expires_at: new Date(0) } });
      assert.equal((await call('bulk', commit(expired.request_id), 409)).error, 'preview_expired');
    });
    const reviewer = randomUUID();
    process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify([
      { id: 'reviewer', role: 'finance', key: reviewer, dailyCoins: 50 },
    ]);
    async function review(input: object, status = 200) {
      const r = await app.request('/admin/bulk', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-admin-api-key': reviewer },
        body: JSON.stringify(input),
      });
      assert.equal(r.status, status);
      return (await r.json()) as { decision: string; rows: { request_id: string }[] };
    }
    const reverse = (original: string) => ({
      action: 'reverse',
      original,
      request_id: randomUUID(),
      reason: 'Correct duplicate allocation',
    });
    async function approve(request_id: string) {
      await call('bulk', commit(request_id), 409);
      await review({ action: 'approve', request_id }, 409);
      await call('bulk', { action: 'submit', request_id });
      await call('bulk', { action: 'approve', request_id }, 409);
      assert.ok((await review({ action: 'pending' })).rows.some((row) => row.request_id === request_id));
      assert.equal((await review({ action: 'approve', request_id })).decision, 'approved');
      await review({ action: 'reject', request_id }, 409);
      await review(commit(request_id), 409);
    }
    await t.test('private content drafts enforce revisions and cannot store recipient membership', async () => {
      const content = {
        id: randomUUID(),
        type: 'general',
        priority: 'normal',
        subject: 'Draft',
        description: '',
        language: 'hi',
        icon: 'info',
        button: { label: 'Open', url: 'https://atomic-notes.devbehindyou.com/' },
        hours: 24,
        dismissible: true,
      };
      const save = { action: 'save', version: 0, content };
      await call('drafts', { ...save, content: { ...content, audience: { scope: 'all' } } }, 400);
      const first = await call('drafts', save);
      assert.equal(first.version, 1);
      await call('drafts', save, 409);
      const changed = await call('drafts', { ...save, version: 1, content: { ...content, subject: 'Updated' } });
      assert.equal(changed.items.length, 1);
      assert.deepEqual((await call('drafts', { action: 'list' })).items[0].content, { ...content, subject: 'Updated' });
      await call('drafts', { action: 'discard', id: content.id, version: 1 }, 409);
      assert.equal((await call('drafts', { action: 'discard', id: content.id, version: 2 })).items.length, 0);
    });
    await t.test('rejected and stale corrections fail closed, original receipt and wallet survive', async () => {
      const before = await balance(b);
      const plan = await call('bulk', preview([b], 'grant', 5));
      await call('bulk', commit(plan.request_id));
      const undo = await call('bulk', reverse(plan.request_id));
      assert.equal(undo.requires_review, true);
      await call('bulk', { action: 'submit', request_id: undo.request_id });
      await review({ action: 'reject', request_id: undo.request_id });
      await call('bulk', commit(undo.request_id), 409);
      const second = await call('bulk', reverse(plan.request_id));
      await approve(second.request_id);
      const other = await call('bulk', preview([b], 'deduct', 1));
      await call('bulk', commit(other.request_id));
      await call('bulk', commit(second.request_id), 409);
      await call('bulk', reverse(plan.request_id), 409);
      assert.equal(await balance(b), before + 4);
    });
    await t.test('direct coin-only receipts reverse once and retain the original ledger', async () => {
      const before = await balance(b),
        request_id = randomUUID();
      const payload = { user_id: b, coins_delta: 6, request_id };
      await call('energy', payload);
      await call('energy', payload);
      const list = await call('bulk', { action: 'recent' });
      const entries = list.rows.filter((r) => r.direct_request === request_id);
      assert.equal(entries.length, 1);
      const undo = await call('bulk', reverse(entries[0].request_id));
      await approve(undo.request_id);
      await call('bulk', commit(undo.request_id));
      assert.equal(await balance(b), before);
      assert.equal(
        await collections.energyLedger(db).countDocuments({ reversesCoinOperationId: b + ':' + request_id }),
        1,
      );
      await call('energy', payload);
      assert.equal(await balance(b), before);
    });
    await t.test('migrated coin lots expire and spend exactly once', async () => {
      const id = users[3]._id;
      await wallets.updateOne({ _id: id }, { $set: { coinLotsVersion: 1 } });
      for (const [n, amount] of [10, 40].entries())
        await collections.coinLots(db).insertOne({
          _id: id + ':' + n,
          userId: id,
          operationId: id + ':' + n,
          creditedAt: new Date(),
          source: 'controller',
          amount,
          remaining: amount,
          expiresAt: new Date(Date.now() + (n ? 1 : -1) * 86400000),
        });
      const plan = await call('bulk', preview([id], 'deduct', 8));
      assert.equal(plan.rows[0].before, 40);
      await call('bulk', commit(plan.request_id));
      await call('bulk', commit(plan.request_id));
      assert.equal(await balance(id), 32);
      assert.equal((await collections.coinLots(db).findOne({ _id: id + ':1' }))!.remaining, 32);
      const savedLot = await collections.coinLots(db).findOne({ _id: id + ':1' });
      const restore = await call('bulk', reverse(plan.request_id));
      await approve(restore.request_id);
      const staffConfig = process.env.CONTROLLER_ACCESS_KEYS;
      process.env.CONTROLLER_ACCESS_KEYS = '[]';
      assert.equal((await call('bulk',commit(restore.request_id),409)).error,'independent_approval_required');
      assert.equal(await balance(id),32);
      process.env.CONTROLLER_ACCESS_KEYS = staffConfig;
      await call('bulk', commit(restore.request_id));
      const restored = await collections.coinLots(db).findOne({ _id: id + ':1' });
      assert.equal(restored?.remaining, 40);
      assert.deepEqual(restored?.expiresAt, savedLot?.expiresAt);
      const credit = await call('bulk', preview([id]));
      await call('bulk', commit(credit.request_id));
      assert.equal(await balance(id), 50);
      assert.equal((await collections.coinLots(db).findOne({ _id: id + ':' + credit.request_id }))!.remaining, 10);
    });
    await t.test('grant reversal debits only the linked lot and cannot be repeated', async () => {
      const id = users[3]._id;
      const grant = await call('bulk', preview([id], 'grant', 7));
      const receipt = await call('bulk', commit(grant.request_id));
      const undo = await call('bulk', reverse(grant.request_id));
      const other = await call('bulk', reverse(grant.request_id));
      await approve(undo.request_id);
      await approve(other.request_id);
      await Promise.all([call('bulk', commit(undo.request_id)), call('bulk', commit(undo.request_id))]);
      await call('bulk', commit(other.request_id), 409);
      await call('bulk', reverse(receipt.request_id), 409);
      await call('bulk', reverse(undo.request_id), 409);
      assert.equal(
        (await call('bulk', { action: 'status', request_id: receipt.request_id })).reversed_by,
        undo.request_id,
      );
      assert.equal(await balance(id), 50);
      assert.equal((await collections.coinLots(db).findOne({ _id: id + ':' + receipt.request_id }))?.remaining, 0);
      assert.equal(
        await collections
          .energyLedger(db)
          .countDocuments({ reversesCoinOperationId: id + ':' + receipt.request_id }),
        1,
      );
    });
    await t.test('full 50-wallet batch, large audience refusal and exact spending ceiling', async () => {
      const more = Array.from({ length: 970 }, (_, i) => ({
        _id: randomUUID(),
        email: 'scale' + i + '@example.test',
        displayName: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
      await collections.users(db).insertMany(more);
      await wallets.insertMany(
        more.slice(0, 50).map((u) => ({
          _id: u._id,
          username: '',
          noteLimit: 30,
          coins: 0,
          energy: 20,
          energyCap: 120,
          createdAt: new Date(),
          lastDailyGrantAt: null,
          lastStandardSyncAt: null,
        })),
      );
      const ids = more.slice(0, 50).map((u) => u._id);
      assert.equal((await call('users', { limit: 100 })).rows.length, 100);
      assert.equal(
        (
          await call(
            'bulk',
            {
              action: 'preview',
              request_id: randomUUID(),
              amount: 1,
              operation: 'grant',
              reason: 'full cohort',
              scope: 'all',
            },
            409,
          )
        ).error,
        'limit_exceeded',
      );
      await call('bulk', preview(ids, 'grant', 201), 409);
      const p = await call('bulk', preview(ids, 'grant', 200));
      assert.equal(p.total, 10000);
      await approve(p.request_id);
      const paid = await call('bulk', commit(p.request_id));
      assert.equal(paid.state, 'completed');
      assert.equal(await wallets.countDocuments({ _id: { $in: ids }, coins: 200 }), 50);
      assert.equal(await collections.coinOperations(db).countDocuments({ requestId: p.request_id }), 50);
    });
    await t.test(
      'Scoped operators, scheduled visibility, cancellation, throttling and finance limits',
      async () => {
        const { feedFor, reachableNotification, toFeedWire } = await import('../src/lib/notificationFeed');
        const roles = ['read', 'support', 'finance', 'campaign'];
        const ops = roles.map((role) => ({ id: role, role, key: randomUUID(), dailyCoins: 6 }));
        process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify(ops);
        async function as(
          role: string,
          path: string,
          body?: object,
          expected = 200,
          method = body ? 'POST' : 'GET',
        ) {
          const resp = await app.request('/admin/' + path, {
            method,
            headers: {
              'content-type': 'application/json',
              'x-admin-api-key': ops.find((o) => o.role === role)?.key ?? 'invalid',
              'x-role': 'owner',
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          const data = (await resp.json()) as {
            error?: string;
            proof: string;
            issued: number;
            count: number;
            role: string;
            used: number;
            policy: { version: string };
            rows: { id: string; in_app_reporting?: { queued: number; accepted: number; opened: number } }[];
          };
          assert.equal(resp.status, expected, role + ' ' + path + ' ' + data.error);
          return data;
        }
        try {
          for (const role of roles) {
            const info = await as(role, 'access');
            assert.equal(info.role, role);
            assert.match(info.policy.version, /^[a-f0-9]{16}$/);
            await as(role, 'controller/session-epoch', { revoked_before: Date.now() }, 403);
            await as(role, 'notifications', {}, 403);
          }
          await as('unknown', 'access', undefined, 401);
          await as('read', 'insights', { days: 7 });
          await as('read', 'users', {}, 403);
          await as('finance', 'drafts', { action: 'list' }, 403);
          const shelf = (await as('campaign', 'drafts', { action: 'list' })) as unknown as {
            version: number;
            items: object[];
          };
          assert.equal(shelf.version, 0);
          assert.equal(shelf.items.length, 0);
          await call('energy', { user_id: a, coins_delta: 1001, request_id: randomUUID() }, 409);
          await as('read', 'insights', { user_id: a }, 403);
          await as('campaign', 'insights', { user_id: a }, 403);
          await as('support', 'insights', { user_id: a });
          await as('support', 'bulk', preview([a]), 403);
          await as('campaign', 'energy', {}, 403);
          await as('finance', 'campaigns', {}, 403);
          const start = Date.now() + 3600000;
          const draft = {
            id: randomUUID(),
            type: 'general',
            priority: 'normal',
            subject: 'Maintenance',
            description: 'Test',
            hours: 24,
            dismissible: false,
            starts_at: new Date(start).toISOString(),
            audience: { scope: 'selected', ids: [a] },
          };
          const plan = { action: 'preview', draft };
          for (const when of [Date.now() - 1, Date.now() + 91 * 86400000])
            await as(
              'campaign',
              'campaigns',
              { ...plan, draft: { ...draft, starts_at: new Date(when).toISOString() } },
              409,
            );
          const { proof, issued } = await as('campaign', 'campaigns', plan);
          const publish = { action: 'publish', draft, issued, proof };
          await call('campaigns', publish, 409);
          process.env.CONTROLLER_PAUSE_PUBLISHING = 'true';
          await as('campaign', 'campaigns', publish, 403);
          delete process.env.CONTROLLER_PAUSE_PUBLISHING;
          await as('campaign', 'campaigns', publish);
          await as('campaign', 'campaigns', publish);
          const queued = (await as('campaign', 'notifications')).rows.find(row => row.id === draft.id);
          assert.deepEqual(queued?.in_app_reporting, {
            queued: 1, accepted: 1, opened: 0, read: 0, dismissed: 0, acknowledged: null,
            failed: null, provider_accepted: null,
          });
          assert.equal(await reachableNotification(db, a, draft.id, new Date(start - 1)), null);
          assert.equal(await reachableNotification(db, b, draft.id, new Date(start)), null);
          const due = (await feedFor(db, a, null, new Date(start))).find((x) => x.notification._id === draft.id);
          assert.ok(due);
          assert.equal(toFeedWire(due).status, 'active');
          assert.equal(await reachableNotification(db, a, draft.id, new Date(start + 86400000)), null);
          await as('campaign', 'notifications', { id: draft.id, subject: 'overwrite' }, 403, 'PATCH');
          await as('campaign', 'notifications', { id: draft.id, status: 'expired' }, 200, 'PATCH');
          const cancelled = (await as('campaign', 'notifications')).rows.find(row => row.id === draft.id);
          assert.equal(cancelled?.in_app_reporting?.queued, 0);
          assert.equal(cancelled?.in_app_reporting?.accepted, 1);
          assert.equal(await reachableNotification(db, a, draft.id, new Date(start)), null);
          assert.equal(
            (await db.collection('controller_campaign_limits').findOne({ _id: 'campaign' } as never))?.count,
            1,
          );
          const p = preview([a], 'grant', 4);
          await as('finance', 'bulk', p);
          await call('bulk', commit(p.request_id), 409);
          process.env.CONTROLLER_PAUSE_FINANCE = 'true';
          await as('finance', 'bulk', commit(p.request_id), 403);
          await as('finance', 'bulk', { action: 'recent' });
          delete process.env.CONTROLLER_PAUSE_FINANCE;
          const before = await balance(a);
          await as('finance', 'bulk', commit(p.request_id));
          await as('finance', 'bulk', commit(p.request_id));
          assert.equal((await as('finance', 'access')).used, 4);
          const entry = { user_id: a, request_id: randomUUID(), coins_delta: 3, note: 'test' };
          assert.equal((await as('finance', 'energy', entry, 409)).error, 'daily_coin_budget_exceeded');
          assert.equal(await balance(a), before + 4);
          await as('finance', 'energy', { ...entry, coins_delta: 2 });
          await as('finance', 'energy', { ...entry, coins_delta: 2 });
          await call('energy', { ...entry, coins_delta: 2 }, 409);
          await as('finance', 'energy', { ...entry, user_id: randomUUID(), request_id: randomUUID() }, 409);
          assert.equal((await as('finance', 'access')).used, 6);
          assert.equal(await balance(a), before + 6);
          process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify([{ ...ops[0], role: 'invalid' }]);
          await as('read', 'access', undefined, 401);
        } finally {
          delete process.env.CONTROLLER_ACCESS_KEYS;
          delete process.env.CONTROLLER_PAUSE_FINANCE;
          delete process.env.CONTROLLER_PAUSE_PUBLISHING;
        }
      },
    );
    await t.test(
      'test delivery binds one explicit address, isolates the proof and deduplicates retries',
      async () => {
        const draft = {
          id: randomUUID(),
          audience: { scope: 'test', email: users[0].email.toUpperCase() },
          type: 'general',
          priority: 'normal',
          subject: 'Check',
          description: 'Synthetic',
          hours: 24,
          dismissible: true,
          language: 'ja',
          icon: 'update',
          button: { label: '更新情報', url: 'https://atomic-notes.devbehindyou.com/updates' },
        };
        const preview = (change: object, status: number) =>
          call('campaigns', { action: 'preview', draft: { ...draft, ...change } }, status);
        await preview({ audience: { ...draft.audience, ids: [b] } }, 400);
        await preview({ audience: { scope: 'test', email: 'missing@example.test' } }, 409);
        for (const change of [
          { hours: 72 },
          { type: 'update_required' },
          { dismissible: false },
          { subject: 'X'.repeat(94) },
          { priority: 'critical' },
          { starts_at: new Date().toISOString() },
        ])
          await preview(change, 409);
        const { proof, issued, recipients } = await preview({}, 200);
        assert.equal(recipients.length, 1);
        const send = { action: 'publish', draft, proof, issued };
        for (const audience of [
          { scope: 'test', email: users[1].email },
          { scope: 'selected', ids: [a] },
        ])
          await call('campaigns', { ...send, draft: { ...draft, audience } }, 409);
        process.env.CONTROLLER_PAUSE_PUBLISHING = 'true';
        try {
          await call('campaigns', send, 403);
        } finally {
          delete process.env.CONTROLLER_PAUSE_PUBLISHING;
        }
        await Promise.all([call('campaigns', send), call('campaigns', send)]);
        const notice = await collections.notifications(db).findOne({ _id: draft.id });
        assert.equal(notice?.subject, '[Test] Check');
        assert.equal(notice?.targetAudience, 'campaign');
        assert.deepEqual([notice?.language, notice?.icon, notice?.action, notice?.actionUrl, notice?.actionStyle],
          ['ja', 'update', '更新情報', draft.button.url, undefined]);
        assert.equal(+notice!.expiresAt! - +notice!.createdAt, 86400000);
        const rows = await collections
          .notificationRecipients(db)
          .find({ notificationId: draft.id })
          .toArray();
        assert.deepEqual(
          rows.map((r) => r.userId),
          [a],
        );
      },
    );
    await t.test('exact wallet filters omit expired, empty and revoked records', async () => {
      const id = users[20]._id;
      const now = new Date();
      await db
        .collection('atomic_users')
        .insertOne({ _id: id, username: 'Cohort', coinLotsVersion: 1, lastStandardSyncAt: now } as never);
      await collections
        .sessions(db)
        .insertOne({
          _id: randomUUID(),
          userId: id,
          createdAt: now,
          expiresAt: new Date(+now + 60000),
          revoked: true,
        });
      for (const [remaining, ms] of [
        [4, 60000],
        [6, 8 * 86400000],
        [12, -10000],
        [0, 70000],
      ]) {
        await collections
          .coinLots(db)
          .insertOne({
            _id: randomUUID(),
            userId: id,
            remaining,
            amount: 15,
            source: 'controller',
            creditedAt: now,
            expiresAt: new Date(+now + ms),
            operationId: randomUUID(),
          });
      }
      for (const filter of ['expiring_7', 'sync_7']) {
        for (const q of ['Cohort', users[20].email, id])
          assert.deepEqual(
            (await call('users', { filter, q })).rows.map((r) => r.user_id),
            [id],
          );
      }
      assert.equal((await call('users', { filter: 'active_session', q: 'Cohort' })).rows.length, 0);
      assert.equal((await call('insights', { user_id: id })).expiring_7, 4);
    });
    await t.test(
      'hourly and custom UTC comparisons partition boundaries and preserve correction direction',
      async () => {
        const metric = (date: string, coinsDelta: number) => ({
          _id: randomUUID(),
          userId: a,
          kind: 'admin_adjust' as const,
          reason: 'controller_reversal',
          createdAt: new Date(date),
          coinsDelta,
          energyDelta: 0,
          resultingCoins: 5,
          resultingEnergy: 0,
          note: 'private',
        });
        await collections
          .energyLedger(db)
          .insertMany([
            metric('2020-02-28T23:59:59.999Z', -9),
            metric('2020-02-29T00:00:00Z', 3),
            metric('2020-03-01T00:00:00Z', 11),
          ]);
        const report = await call('insights', { from: '2020-02-29', through: '2020-02-29' });
        assert.equal(report.rows[0].credited, 3);
        assert.equal(report.rows[0].restored, 3);
        assert.equal(report.previous[0].reclaimed, 9);
        assert.equal(report.through, '2020-02-29T23:59:59.999Z');
        const hourly = await call('insights', { hours: 24 });
        assert.equal(hourly.rows.length, 24);
        assert.equal(hourly.previous.length, 24);
        assert.equal(Date.parse(hourly.through) - Date.parse(hourly.previous_through), 86400000);
        assert.doesNotMatch(JSON.stringify(hourly), /private|example.test|userId/);
        for (const through of ['2019-01-01', '2020-04-01', '2999-01-01'])
          await call('insights', { from: '2020-01-01', through }, 409);
        await call('insights', { hours: 12 }, 400);
        await call('insights', { from: '2021-02-29', through: '2021-03-02' }, 400);
      },
    );
    await t.test('field search resolves normalized exact matches without mixing account columns', async () => {
      await ensureControllerIndexes(db);
      const source = users[0];
      await wallets.updateOne({ _id: b }, { $set: { username: source.email } });
      try {
        const cases = [
          { search_by: 'email', q: '  '+source.email.toUpperCase()+'  ', target: a },
          { search_by: 'username', q: source.email.toUpperCase(), target: b },
          { search_by: 'id', q: a.toUpperCase(), target: a },
        ];
        for (const { target, ...input } of cases)
          assert.deepEqual((await call('users', input)).rows.map(row => row.user_id), [target]);
        assert.equal((await call('users',{search_by:'email',q:'sample0'})).rows.length,0);
        assert.equal((await call('users',{search_by:'id',q:'not-an-id'})).rows.length,0);
        const indexed = await db.collection('users').find({email:source.email}, {
          collation: {locale:'en',strength:2,normalization:true}, hint:'controller_email_ci',
        }).limit(1).toArray();
        assert.equal(indexed[0]._id,a);
      } finally {
        await wallets.updateOne({ _id: b }, { $set: { username: 'Operator1' } });
      }
    });
    await t.test('activity keyset paging is stable and account scoped even with identical timestamps', async () => {
      const owner = users[25]._id;
      const when = new Date();
      await collections.energyLedger(db).insertMany(Array.from({length:22},(_,i)=>({
        _id:randomUUID(), userId:owner, kind:'admin_adjust', coinsDelta:i, energyDelta:0,
        resultingCoins:i, resultingEnergy:0, createdAt:when, note:'never expose admin text',
        reason:i===0?'controller_reversal':'private_reason',
      })));
      const first = await call('insights',{user_id:owner,activity_kind:'admin_adjust'});
      assert.equal(first.rows.length,20);
      assert.ok(first.activity_after);
      const second = await call('insights',{user_id:owner,activity_kind:'admin_adjust',activity_after:first.activity_after});
      assert.equal(second.rows.length,2);
      assert.equal(second.activity_after,null);
      assert.equal(new Set([...first.rows,...second.rows].map(row=>row.coinsDelta)).size,22);
      assert.equal((await call('insights',{user_id:owner,activity_kind:'daily_grant'})).rows.length,0);
      await call('insights',{user_id:a,activity_after:first.activity_after},409);
      assert.doesNotMatch(JSON.stringify([first,second]),/never expose|private_reason/);
    });
    await t.test('reports separate wallet activity and reconcile capacity debits against independently stored receipts', async () => {
      const owner = users[24]._id;
      const requestId = randomUUID();
      const wallet = {
        _id: owner, username: 'Receipt fixture', noteLimit: 30, coins: 1000, energy: 20, energyCap: 120,
        createdAt: new Date(), lastDailyGrantAt: null, lastStandardSyncAt: null,
      };
      await wallets.insertOne(wallet);
      const upgraded = await energyUpgradeNoteLimit(db, owner, 30, requestId);
      const debit = wallet.coins - upgraded.coins;
      const ledger = collections.energyLedger(db);
      const receipts = collections.coinOperations(db);
      const linked = await ledger.findOne({ userId: owner, kind: 'purchase' });
      assert.ok(linked?.coinOperationId);
      const reference = linked.coinOperationId;
      const receipt = await receipts.findOne({ _id: reference });
      assert.deepEqual(receipt?.capacity, { ledgerId: linked._id, coinsDebited: debit });
      assert.deepEqual(linked.createdAt, receipt.createdAt);
      const at = new Date('2021-06-15T12:00:00.000Z');
      await ledger.updateOne({ _id: linked._id }, { $set: { createdAt: at } });
      await receipts.updateOne({ _id: reference }, { $set: { createdAt: at } });
      const base = { userId: owner, createdAt: at, resultingCoins: 10, resultingEnergy: 55, note: null };
      const sample = (kind: typeof linked.kind, coinsDelta: number, energyDelta: number, reason?: string) => ({
        ...base, _id: randomUUID(), kind, coinsDelta, energyDelta, ...(reason && { reason }),
      });
      const entries = [
        sample('daily_grant', 0, 25), sample('admin_adjust', 3, 0), sample('admin_adjust', -2, 0),
        sample('spend', 0, -7), sample('convert', -1, 5), sample('admin_adjust', -1, 0, 'coin_expired'),
        sample('admin_adjust', 0, 3, 'sync_refund'), sample('admin_adjust', 6, 0, 'controller_reversal'),
        { ...sample('admin_adjust', 0, 9), note: 'Refund: sync failed before any note succeeded' },
        sample('admin_adjust', 0, 4, 'operator_adjustment'),
        sample('admin_adjust', 0, -4, 'operator_adjustment'),
        sample('admin_adjust', -2, 4, 'operator_adjustment'),
        sample('purchase', -2, 0),
      ];
      await ledger.insertMany(entries);
      const period = { from: '2021-06-15', through: '2021-06-15' };
      const report = await call('insights', period);
      const row = report.rows[0];
      assert.deepEqual([row.granted, row.deducted, row.burned, row.refunded, row.restored, row.upgrades],
        [3, 2, 7, 3, 6, debit + 2]);
      assert.equal(report.monetary_purchases, 'unavailable');
      assert.deepEqual(report.upgrade_receipts,
        { status: 'checked', confirmed: 1, confirmed_coins: debit, missing: 1, discrepant: 0 });
      assert.doesNotMatch(JSON.stringify(report), new RegExp(owner + '|' + requestId + '|Receipt fixture'));

      const classed = await call('insights', { user_id: owner });
      assert.deepEqual(new Set(classed.rows.map(entry => entry.event)),
        new Set(['grant', 'deduction', 'burn', 'conversion', 'upgrade', 'expiry', 'refund', 'reversal', 'adjustment', 'other']));
      assert.equal((await call('insights', { user_id: owner, activity_event: 'refund' })).rows.length, 1);
      assert.equal((await call('insights', { user_id: owner, activity_event: 'grant' })).rows.length, 3);
      assert.equal((await call('insights', { user_id: owner, activity_event: 'deduction' })).rows.length, 2);
      await call('insights', { user_id: owner, activity_event: 'refund', activity_kind: 'admin_adjust' }, 400);

      await receipts.updateOne({ _id: reference }, { $unset: { capacity: '' } });
      assert.deepEqual((await call('insights', period)).upgrade_receipts,
        { status: 'checked', confirmed: 0, confirmed_coins: 0, missing: 2, discrepant: 0 });
      await receipts.updateOne({ _id: reference }, { $set: { capacity: { ledgerId: linked._id, coinsDebited: debit + 1 } } });
      assert.deepEqual((await call('insights', period)).upgrade_receipts,
        { status: 'checked', confirmed: 0, confirmed_coins: 0, missing: 1, discrepant: 1 });
      await receipts.updateOne({ _id: reference }, { $set: { capacity: receipt.capacity, createdAt: linked.createdAt } });
      assert.deepEqual((await call('insights', period)).upgrade_receipts,
        { status: 'checked', confirmed: 0, confirmed_coins: 0, missing: 1, discrepant: 1 });
      await receipts.updateOne({ _id: reference }, { $set: { createdAt: at } });
      const missingLotId = randomUUID();
      await receipts.updateOne({ _id: reference }, {
        $set: { 'result.coinLotsVersion': 1, allocations: [{ lotId: missingLotId, amount: debit }] },
      });
      await ledger.updateOne({ _id: linked._id }, { $set: { lotIds: [missingLotId] } });
      assert.deepEqual((await call('insights', period)).upgrade_receipts,
        { status: 'checked', confirmed: 0, confirmed_coins: 0, missing: 1, discrepant: 1 });
      const allocations = Array.from({ length: 201 }, () => ({ lotId: randomUUID(), amount: 1 }));
      await receipts.updateOne({ _id: reference }, { $set: { allocations } });
      assert.deepEqual((await call('insights', period)).upgrade_receipts, { status: 'allocation_limit' });
      await receipts.updateOne({ _id: reference }, { $unset: { 'result.coinLotsVersion': '' }, $set: { allocations: [] } });
      await ledger.updateOne({ _id: linked._id }, { $set: { lotIds: [] } });
      const duplicate = randomUUID();
      await ledger.insertOne({ ...linked, _id: duplicate, createdAt: at });
      assert.deepEqual((await call('insights', period)).upgrade_receipts,
        { status: 'checked', confirmed: 1, confirmed_coins: debit, missing: 1, discrepant: 1 });
      await ledger.deleteOne({ _id: duplicate });

      // Legacy callers still retry via the previous limit, while successful
      // writes carry server-generated evidence. An idempotent retry adds no row.
      const legacyOwner = users[23]._id;
      await wallets.insertOne({ ...wallet, _id: legacyOwner });
      await energyUpgradeNoteLimit(db, legacyOwner, 30);
      await energyUpgradeNoteLimit(db, legacyOwner, 30);
      const legacyRows = await ledger.find({ userId: legacyOwner, kind: 'purchase' }).toArray();
      assert.equal(legacyRows.length, 1);
      assert.ok(legacyRows[0].coinOperationId);
      const legacyReceipt = await receipts.findOne({ _id: legacyRows[0].coinOperationId });
      assert.equal(legacyReceipt?.capacity?.ledgerId, legacyRows[0]._id);
      const bulk = Array.from({ length: 499 }, () => sample('purchase', -1, 0));
      await ledger.insertMany(bulk);
      assert.deepEqual((await call('insights', period)).upgrade_receipts, { status: 'window_too_large', limit: 500 });
      await ledger.deleteMany({ _id: { $in: bulk.map(r => r._id) } });
    });
    await t.test('period balance audit separates valid trails, differences and missing sequence rows', async () => {
      const ids = users.slice(26,30).map(u=>u._id);
      const item = (owner: string, time: string, delta: number, coins: number, sequence: number) => ({
        _id:randomUUID(), userId:owner, kind:'admin_adjust' as const, coinsDelta:delta, energyDelta:0,
        resultingCoins:coins, resultingEnergy:10, createdAt:new Date(time), note:'private audit text', historySequence:sequence,
      });
      const past = '2019-12-20';
      await collections.energyLedger(db).insertMany([
        item(ids[0],past+'T01:00:00Z',4,9,1),item(ids[0],past+'T02:00:00Z',-1,8,2),
        item(ids[1],past+'T01:00:00Z',5,10,1),item(ids[1],past+'T02:00:00Z',-1,7,2),
        item(ids[2],past+'T01:00:00Z',5,10,8),item(ids[2],past+'T02:00:00Z',-1,9,10),
        item(ids[3],past+'T02:00:00Z',-3,7,1),
      ]);
      const report = await call('insights',{reconcile:{from:past,through:past}});
      assert.equal(report.status,'ready');
      assert.deepEqual(report.summary,{
        owners:4, matched:2, discrepant:1, unknown:1, unattributed:0, entries:7,
        opening:{coins:15,energy:20}, net:{coins:0,energy:0}, closing:{coins:15,energy:20},
      });
      assert.equal(report.current,null);
      assert.doesNotMatch(JSON.stringify(report),/private audit text|userId|example.test/);
      const now=new Date().toISOString();
      await wallets.insertOne({_id:ids[0],coins:9,energy:10} as never);
      await collections.energyLedger(db).insertOne(item(ids[0],now,3,8,3));
      const recent=await call('insights',{reconcile:{hours:24}});
      assert.ok(recent.current && recent.current.discrepant>=1);
      await call('insights',{reconcile:{days:365}},400);
    });
    await t.test('coin audit records durable events, redacts receipts and separates known refusals from settlement', async () => {
      const authorKey = randomUUID();
      const staffKey = randomUUID();
      const make = (i: number) => ({ _id: randomUUID(), email: 'audit-' + i + '@example.test',
        displayName: null, createdAt: new Date(), updatedAt: new Date() });
      const people = [make(0), make(1), make(2)];
      const [funded, low, missing] = people.map(row => row._id);
      await collections.users(db).insertMany(people);
      await wallets.insertMany(people.slice(0, 2).map((row, i) => ({
        _id: row._id, username: '', noteLimit: 30, coins: i ? 1 : 50, energy: 20, energyCap: 120,
        createdAt: new Date(), lastDailyGrantAt: null, lastStandardSyncAt: null,
      })));
      const post = async (input: object, status = 200, key: string = authorKey) => {
        const r = await app.request('/admin/bulk', {
          method: 'POST', headers: { 'x-admin-api-key': key, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        });
        assert.equal(r.status, status);
        return (await r.json()) as {
          receipt: { planned: number; applied: number; skipped: number; net_coins: number;
            skip_reasons: Record<string,number> };
          events: { step: string; actor: string; code?: string }[];
          rows: { request_id: string }[];
          error?: string;
          source?: string;
          state?: string;
        };
      };
      const send = (id: string, action: string) => ({ action, request_id: id });
      const preview = (id: string, ids: string[], amount = 5) => ({
        action: 'preview', request_id: id, operation: 'deduct', scope: 'selected',
        user_ids: ids, amount, reason: 'private context audit@example.test',
      });
      const events = db.collection<{ _id: string }>('controller_coin_audit');
      const receipts = db.collection<{ _id: string; expires_at?: Date }>('controller_coin_batches');
      process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify([
        { id:'audit_author', role:'finance', key:authorKey, dailyCoins:100 },
        { id:'audit_peer', role:'finance', key:staffKey, dailyCoins:100 },
      ]);
      try {
        const id = randomUUID();
        await Promise.all([post(preview(id, [funded,low,missing])), post(preview(id, [funded,low,missing]))]);
        await Promise.all([post(send(id,'commit')), post(send(id,'commit'))]);
        const audit = await post(send(id,'audit_receipt'));
        assert.equal(audit.receipt.planned,3);
        assert.equal(audit.receipt.applied,1);
        assert.equal(audit.receipt.skipped,2);
        assert.equal(audit.receipt.net_coins,-5);
        assert.deepEqual(audit.receipt.skip_reasons,{no_wallet:1,insufficient_coins:1,other:0});
        assert.deepEqual(audit.events.map((event:{step:string})=>event.step),['previewed','settled']);
        assert.doesNotMatch(JSON.stringify(audit),/private context|example\.test|user_id/);
        await post(send(id,'audit_receipt'),409,staffKey);
        await post(send(id,'audit_receipt'),200,process.env.ADMIN_API_KEY);
        assert.equal((await post({action:'audit',mode:'history'},200,staffKey)).rows.length,0);
        assert.equal(await balance(funded),45);

        const reviewed = randomUUID();
        await post({ ...preview(reviewed, [funded, ...users.slice(0,10).map(user=>user._id)]),
          operation:'grant' });
        await post(send(reviewed,'submit'));
        await post(send(reviewed,'approve'),409);
        await Promise.all([
          post(send(reviewed,'approve'),200,staffKey),
          post(send(reviewed,'approve'),200,staffKey),
        ]);
        const decisions=await post(send(reviewed,'audit_receipt'));
        assert.deepEqual(decisions.events.map((event:{step:string})=>event.step),['previewed','submitted','approved']);
        assert.equal(decisions.events[2].actor,'audit_peer');
        assert.equal(decisions.receipt.applied,0);
        assert.equal(await balance(funded),45);

        const stale = randomUUID();
        await post(preview(stale,[funded]));
        await wallets.updateOne({_id:funded},{$set:{coins:41}});
        for(let i=0;i<2;i++) assert.equal((await post(send(stale,'commit'),409)).error,'stale_preview');
        const refused=await post(send(stale,'audit_receipt'));
        assert.deepEqual(refused.events.map((event:{step:string})=>event.step),['previewed','settlement_refused']);
        assert.equal(refused.events[1].code,'stale_preview');
        assert.equal(refused.receipt.applied,0);
        assert.equal(await balance(funded),41);
        const exceptions=await post({action:'audit',mode:'exceptions'});
        assert.ok(exceptions.rows.some((row:{request_id:string})=>row.request_id===stale));

        const absent = randomUUID();
        await post(preview(absent,[funded]));
        await receipts.deleteOne({_id:absent});
        assert.equal((await post(send(absent,'audit_receipt'))).source,'retained_events');
        await post(send(absent,'audit_receipt'),409,staffKey);

        const collision=randomUUID();
        await post(preview(collision,[funded]));
        await events.insertOne({_id:collision+':settled'});
        const failed=await app.request('/admin/bulk',{method:'POST',
          headers:{'x-admin-api-key':authorKey,'content-type':'application/json'},
          body:JSON.stringify(send(collision,'commit'))});
        assert.ok(failed.status>=400);
        assert.equal(await balance(funded),41);
        assert.equal((await post(send(collision,'status'))).state,'preview');
      } finally {
        delete process.env.CONTROLLER_ACCESS_KEYS;
      }
    });
    await t.test('operator history records policy observations, wallet limits, notice changes and session revocation', async () => {
      const ownerKey = process.env.ADMIN_API_KEY!;
      const financeKey = randomUUID();
      const campaignKey = randomUUID();
      const supportKey = randomUUID();
      const priorActivation = process.env.COIN_EXPIRY_ACTIVATED_AT;
      process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify([
        { id: 'audit_wallet', role: 'finance', key: financeKey, dailyCoins: 100 },
        { id: 'audit_notice', role: 'campaign', key: campaignKey },
        { id: 'audit_support', role: 'support', key: supportKey },
      ]);
      type Event = { id: string; actor: string; request_id: string; action: string; result: string; policy_version: string; facts: Record<string, unknown> };
      const send = async (path: string, input: object | undefined, status = 200, key = ownerKey, method = 'POST') => {
        const response = await app.request('/admin/' + path, {
          method, headers: { 'content-type': 'application/json', 'x-admin-api-key': key },
          body: input && JSON.stringify(input),
        });
        const data = await response.json();
        assert.equal(response.status, status);
        return data as { rows: Event[]; version: number; revision: number; active: { version: string };
          recorded: unknown; error: string; issued: number; proof: string; revoked_before: number };
      };
      const audit = (input: object = {}, key = ownerKey, status = 200) =>
        send('operator-audit', { action: 'list', ...input }, status, key);
      try {
        await audit({}, supportKey, 403);
        await send('operator-audit', { action: 'policy_state' }, 403, financeKey);
        const unauthenticated = await app.request('/admin/operator-audit', { method: 'POST', body: '{}' });
        assert.equal(unauthenticated.status, 401);
        const first = await send('operator-audit', { action: 'policy_state' });
        const checkpoint = { action: 'record_policy', request_id: randomUUID(), version: first.active.version, previous_revision: first.revision };
        await send('operator-audit', { ...checkpoint, version: '0000000000000000' }, 409);
        await send('operator-audit', checkpoint, 403, campaignKey);
        assert.equal((await send('operator-audit', checkpoint)).recorded, true);
        assert.equal((await send('operator-audit', checkpoint)).revision, 1);
        assert.equal((await send('operator-audit', { ...checkpoint, request_id: randomUUID(), previous_revision: 1 })).recorded, false);
        process.env.COIN_EXPIRY_ACTIVATED_AT = '2021-03-01T00:00:00.000Z';
        const changed = await send('operator-audit', { action: 'policy_state' });
        assert.notEqual(changed.active.version, first.active.version);
        const second = { ...checkpoint, request_id: randomUUID(), version: changed.active.version, previous_revision: changed.revision };
        await send('operator-audit', { ...second, previous_revision: 0 }, 409);
        assert.equal((await send('operator-audit', second)).revision, 2);
        const policyRows = (await audit({ kind: 'policy' })).rows;
        assert.deepEqual(policyRows.map(row => row.action), ['policy_change_recorded', 'policy_baseline_recorded']);
        assert.equal((policyRows[0].facts.previous as {version:string}).version, first.active.version);
        assert.equal((policyRows[0].facts.active as {version:string}).version, changed.active.version);
        delete process.env.COIN_EXPIRY_ACTIVATED_AT;

        const wallet = users[29]._id;
        const adjust = { user_id: wallet, request_id: randomUUID(), coins_delta: 3, energy_delta: 300,
          note: 'private-special@example.test' };
        await send('energy', adjust);
        await send('energy', adjust);
        const walletEvent = (await audit({ kind: 'wallet', request_id: adjust.request_id })).rows;
        assert.equal(walletEvent.length, 1);
        assert.equal(walletEvent[0].result, 'limited');
        assert.deepEqual(walletEvent[0].facts, {
          requested_coins: 3, applied_coins: 3, requested_energy: 300, applied_energy: 120, wallet_existed: false,
        });
        assert.equal((await audit({request_id: adjust.request_id},financeKey)).rows.length,0);
        const scoped = { ...adjust, request_id:randomUUID(), coins_delta:0,energy_delta:-1 };
        await send('energy', scoped, 200, financeKey);
        const mine = await audit({}, financeKey);
        assert.equal(mine.rows.length,1);
        assert.equal(mine.rows[0].request_id, scoped.request_id);
        assert.equal(mine.rows[0].facts.applied_energy,-1);

        const noticeId = randomUUID();
        await send('notifications', { id:noticeId, type:'general', subject:'private subject marker',
          description:'private body marker',target_user_id:wallet });
        await send('notifications', { id:noticeId, status:'expired' }, 200, ownerKey, 'PATCH');
        await send('notifications?id='+noticeId, undefined, 200, ownerKey, 'DELETE');
        await send('notifications?id='+noticeId, undefined, 200, ownerKey, 'DELETE');
        const draft = { id:randomUUID(), audience:{scope:'test',email:users[29].email}, type:'general', priority:'normal',
          subject:'private title marker', description:'private body marker',dismissible:true,hours:24 };
        const review=await send('campaigns',{action:'preview',draft},200,campaignKey);
        const publish={action:'publish',draft,issued:review.issued,proof:review.proof};
        await send('campaigns',publish,200,campaignKey);
        await send('campaigns',publish,200,campaignKey);
        const notices=(await audit({kind:'notification'})).rows.filter(row=>
          row.facts.notice_id===noticeId||row.facts.notice_id===draft.id);
        assert.equal(notices.length,4);
        assert.ok(notices.some(row=>row.action==='notice_withdrawn'&&row.facts.previous_status==='active'));
        const campaignEvents=(await audit({},campaignKey)).rows;
        assert.deepEqual(campaignEvents.map(row=>row.action),['inbox_test_published']);

        const at = Date.now();
        process.env.COIN_EXPIRY_ACTIVATED_AT = 'malformed fixture';
        await send('controller/session-epoch',{revoked_before:at});
        await send('controller/session-epoch',{revoked_before:at-1});
        delete process.env.COIN_EXPIRY_ACTIVATED_AT;
        const sessions=(await audit({kind:'session'})).rows;
        assert.equal(sessions.length,1);
        assert.equal(sessions[0].facts.new_epoch,at);
        assert.equal(sessions[0].policy_version,'unavailable');
        assert.doesNotMatch(JSON.stringify([notices,walletEvent,policyRows,sessions]), /example\.test|private body marker|private subject marker|user_id|api_key|proof/);

        const eventCollection = 'controller_operator_audit';
        await db.command({ collMod: eventCollection, validator: { action: { $ne: 'wallet_adjusted' } } });
        try {
          const before = await wallets.findOne({ _id: wallet });
          const txCount = await collections.energyLedger(db).countDocuments({ userId: wallet });
          const request_id = randomUUID();
          await send('energy', { ...scoped, request_id }, 500, financeKey);
          assert.equal((await wallets.findOne({ _id: wallet }))?.energy, before?.energy);
          assert.equal(await collections.energyLedger(db).countDocuments({ userId: wallet }), txCount);
          assert.equal((await audit({ request_id })).rows.length, 0);
        } finally {
          await db.command({ collMod: eventCollection, validator: {} });
        }
      } finally {
        if (priorActivation === undefined) delete process.env.COIN_EXPIRY_ACTIVATED_AT;
        else process.env.COIN_EXPIRY_ACTIVATED_AT = priorActivation;
        delete process.env.CONTROLLER_ACCESS_KEYS;
      }
    });
    await t.test('policy schedules validate, serialize, and record observed deployment and rollback', async () => {
      const { policy } = await import('../src/lib/controllerPolicy');
      const { changePolicySchedule, policyScheduleSchema, listPolicySchedule } =
        await import('../src/lib/controllerPolicySchedule');
      const { withTransaction } = await import('../src/db/mongo');
      const { owner } = await import('../src/lib/operatorPolicy');
      const active = policy();
      const asOf = new Date();
      const planned = new Date(asOf.getTime() + 600_000);
      const after = new Date(planned.getTime() + 1000);
      const rollbackAt = new Date(planned.getTime() + 3600_000);
      const afterRollback = new Date(rollbackAt.getTime() + 1000);
      const command = {
        request_id: randomUUID(), revision: 0, active_version: active.version,
        daily_grant: active.energy.dailyGrant + 1, app_evidence: 'a'.repeat(40), web_evidence: 'b'.repeat(40),
        planned_at: planned.toISOString(),
      };
      const makeRequest = (body: object, key = process.env.ADMIN_API_KEY) => app.request('/admin/policy-schedule', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { 'x-admin-api-key': key } : {}) },
        body: JSON.stringify(body),
      });
      async function send<T = { error: string; revision: number; plan_id: string }>(body: object, status = 200) {
        const response = await makeRequest(body);
        const result = await response.json();
        assert.equal(response.status, status, JSON.stringify(result));
        return result as T;
      }
      const initial = await send<Awaited<ReturnType<typeof listPolicySchedule>>>({ action: 'list' });
      assert.equal(initial.revision, 0);
      assert.deepEqual(initial.history, []);
      assert.equal((await makeRequest({ action: 'list' }, '')).status, 401);
      const key = randomUUID();
      process.env.CONTROLLER_ACCESS_KEYS = JSON.stringify([{ id: 'policy-reader', role: 'read', key }]);
      try {
        assert.equal((await makeRequest({ action: 'list' }, key)).status, 403);
      } finally {
        delete process.env.CONTROLLER_ACCESS_KEYS;
      }

      const preview = { action: 'validate', daily_grant: command.daily_grant, active_version: command.active_version,
        app_evidence: command.app_evidence, web_evidence: command.web_evidence };
      await send({ ...preview, app_evidence: 'not-a-commit' }, 400);
      await send({ ...preview, daily_grant: 1.5 }, 400);
      assert.equal((await send({ ...preview, daily_grant: active.energy.defaultEnergyCap + 1 }, 409)).error, 'daily_grant_above_cap');
      assert.equal((await send({ ...preview, daily_grant: active.energy.dailyGrant }, 409)).error, 'policy_unchanged');
      assert.equal((await send({ ...preview, active_version: 'f'.repeat(16) }, 409)).error, 'policy_version_changed');
      const { target } = await send<{ target: typeof active }>(preview);
      assert.deepEqual(target, { ...active, version: target.version, energy: { ...active.energy, dailyGrant: command.daily_grant } });
      assert.notEqual(target.version, active.version);
      const schedule = { action: 'schedule', ...command };
      await send({ ...schedule, expiryActivation: planned.toISOString() }, 400);
      await send({ ...schedule, planned_at: '2026-12-22T00:00:00.000+01:00' }, 400);
      assert.equal((await send({ ...schedule, planned_at: asOf.toISOString() }, 409)).error, 'policy_time_out_of_range');
      assert.equal((await send({ ...schedule, planned_at: new Date(asOf.getTime() + 91 * 86400000).toISOString() }, 409)).error, 'policy_time_out_of_range');

      const competing = { ...schedule, request_id: randomUUID() };
      const attempts = await Promise.all([makeRequest(schedule), makeRequest(competing)]);
      assert.deepEqual(attempts.map((res) => res.status).sort(), [200, 409]);
      const accepted = attempts[0].ok ? schedule : competing;
      const receipt = await (attempts[0].ok ? attempts[0] : attempts[1]).json() as { revision: number; plan_id: string };
      const duplicate = await send(accepted);
      assert.equal(receipt.revision, 1);
      assert.deepEqual(duplicate, receipt);
      assert.equal((await send({ ...accepted, daily_grant: command.daily_grant + 1 }, 409)).error, 'policy_schedule_changed');
      assert.equal((await send({ ...competing, request_id: randomUUID(), revision: 1 }, 409)).error, 'policy_schedule_exists');
      const pending = await send<Awaited<ReturnType<typeof listPolicySchedule>>>({ action: 'list' });
      assert.equal(pending.pending?.status, 'scheduled');
      assert.equal(pending.pending?.to.version, target.version);
      assert.deepEqual(policy(), active);

      const operation = { action: 'record_deployment', request_id: randomUUID(), revision: 1, active_version: target.version };
      assert.equal((await send({ ...operation, active_version: active.version }, 409)).error, 'policy_deployment_unconfirmed');
      function simulate(body: object, now: Date, deployment: typeof active) {
        const input = policyScheduleSchema.parse(body);
        assert.ok(input.action !== 'list' && input.action !== 'validate');
        return withTransaction(session => changePolicySchedule(db, session, input, owner, now, deployment));
      }
      await assert.rejects(simulate(operation, asOf, target), /policy_deployment_unconfirmed/);
      await assert.rejects(simulate({ ...operation, action: 'cancel' }, asOf, target), /policy_already_deployed/);
      const unrelated = { ...target, version: 'f'.repeat(16) };
      await assert.rejects(simulate({ ...operation, active_version: unrelated.version }, after, unrelated), /policy_deployment_unconfirmed/);
      assert.equal((await simulate(operation, after, target)).revision, 2);
      assert.equal((await send(operation)).revision, 2, 'lost response can be recovered after another deployment');
      const rollback = {
        action: 'schedule_rollback', request_id: randomUUID(), revision: 2,
        active_version: target.version, planned_at: rollbackAt.toISOString(),
      };
      assert.equal((await send({ ...rollback, active_version: active.version }, 409)).error, 'policy_rollback_unavailable');
      assert.equal((await simulate(rollback, after, target)).revision, 3);
      const roll = await send<Awaited<ReturnType<typeof listPolicySchedule>>>({ action: 'list' });
      assert.equal(roll.pending?.rollback_of, receipt.plan_id);
      assert.deepEqual(roll.pending?.to, active);
      assert.equal(roll.pending?.status, 'early');
      const settled = { ...operation, request_id: randomUUID(), revision: 3, active_version: active.version };
      assert.equal((await simulate(settled, afterRollback, active)).revision, 4);
      const history = await send<Awaited<ReturnType<typeof listPolicySchedule>>>({ action: 'list' });
      assert.equal(history.pending, null);
      assert.deepEqual(history.history.map(row => row.action), ['record_deployment', 'schedule_rollback', 'record_deployment', 'schedule']);
      assert.equal(history.history[0].plan.rollback_of, receipt.plan_id);
      for (let revision = 4; revision < 12; revision += 2) {
        await send({ ...schedule, request_id: randomUUID(), revision });
        await send({ action: 'cancel', request_id: randomUUID(), revision: revision + 1, active_version: active.version });
      }
      const newer = await send<Awaited<ReturnType<typeof listPolicySchedule>>>({ action: 'list' });
      assert.deepEqual(newer.history.map(row => row.revision), [12,11,10,9,8,7,6,5,4,3]);
      const older = await send<Awaited<ReturnType<typeof listPolicySchedule>>>({ action: 'list', before: newer.next });
      assert.deepEqual(older.history.map(row => row.revision), [2,1]);
      assert.equal(older.next, null);
      assert.deepEqual(policy(), active);

      const configuration = { energy: { ...active.energy, coinToEnergy: 16, dailyGrantWindowMs: 3600000,
        syncStandardCost: 4, syncInstantCost: 9, standardSyncIntervalMs: 300000, defaultEnergyCap: 110 },
        tiers: [active.tiers[0], { limit: 125, name: 'Custom', costCoins: 13 }] };
      const proposal = { ...preview, daily_grant: undefined, configuration };
      await send({ ...preview, configuration }, 400);
      await send({ ...proposal, configuration: undefined }, 400);
      await send({ ...proposal, configuration: { ...configuration, wallet: {} } }, 400);
      const verified = await send<{ target: typeof active }>(proposal);
      assert.deepEqual(verified.target.energy, configuration.energy);
      assert.deepEqual(verified.target.tiers, configuration.tiers);
      const plan = { ...proposal, action: 'schedule', revision: 12, request_id: randomUUID(),
        planned_at: planned.toISOString() };
      const saved = await send(plan);
      assert.deepEqual(await send(plan), saved);
      await send({ ...plan, configuration: { ...configuration, energy: active.energy } }, 409);
      const read = () => send<Awaited<ReturnType<typeof listPolicySchedule>>>({ action: 'list' });
      assert.deepEqual((await read()).pending?.to, verified.target);
      await simulate({ ...operation, request_id: randomUUID(), revision: 13, active_version: verified.target.version },
        after, verified.target);
      await simulate({ ...rollback, request_id: randomUUID(), revision: 14, active_version: verified.target.version },
        after, verified.target);
      const reverting = await read();
      assert.equal(reverting.pending?.rollback_of, saved.plan_id);
      assert.deepEqual(reverting.pending?.to, active);
      await simulate({ ...settled, request_id: randomUUID(), revision: 15 }, afterRollback, active);
      assert.equal((await read()).pending, null);
    });
  } finally {
    if (owned) await db.dropDatabase();
    await closeDb();
  }
});
