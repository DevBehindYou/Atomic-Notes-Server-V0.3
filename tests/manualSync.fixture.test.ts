import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FIXTURE_TOKENS, startClientFixture } from './clientFixture.js';

const stateSchema = z.object({ writes: z.number(), users: z.array(z.object({ userId: z.string(), energy: z.number(), notes: z.number(), ledger: z.array(z.unknown()) })) });

test('manual sync includes only planned IDs, caps three batches and makes unchanged retries free', { timeout: 60000 }, async t => {
  const fixture = await startClientFixture(process.env.MONGODB_URI, process.env.MONGODB_DB_NAME);
  t.after(fixture.close);
  const call = (body: object, path = 'manual-push', token: string = FIXTURE_TOKENS.batch) =>
    fetch(fixture.origin + '/api/notes/' + path, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
  const getState = async () => stateSchema.parse(await (await fetch(fixture.origin + '/__fixture/state',
    { headers: { authorization: 'Bearer ' + FIXTURE_TOKENS.batch } })).json());
  const initial = (await getState()).users.find(u => u.userId === fixture.batchOwner)!;
  const rows = Array.from({ length: 30 }, () => ({ id: randomUUID(), kind: 'text', title: 'Sample',
    body: 'Fixture', items: [], pinned: false, deleted: false, enc_v: 0, payload: null,
    base_version: 0, created_at: new Date().toISOString() }));
  const ids = rows.map(r => r.id);
  const inventory = async () => (await call({ ids }, 'manual-inventory')).json();
  assert.deepEqual(await inventory(), { version: 1, missing: ids });
  const root = randomUUID();
  const first = { mode: 'instant', requestId: root, manualRoot: root, plan: ids, rows: rows.slice(0, 10) };
  const second = { mode: 'instant', requestId: randomUUID(), manualRoot: root, rows: rows.slice(10, 21) };
  const third = { ...second, requestId: randomUUID(), rows: rows.slice(21) };
  const send = async (body: object, cost: number) => {
    const response = await call(body);
    const data = await response.json() as { charged: number; refunded: number; results: { ok: boolean }[] };
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.charged, cost);
    assert.equal(data.refunded, 0);
    assert.ok(data.results.every(r => r.ok));
    return data;
  };
  assert.equal((await call(second)).status, 409);
  assert.equal((await call({ ...first, mode: 'standard' })).status, 400);
  assert.equal((await call(first, 'push')).status, 400);
  const original = await send(first, 10);
  assert.deepEqual(await send(first, 10), original);
  assert.equal((await call(second, 'manual-push', FIXTURE_TOKENS.a)).status, 409);
  assert.equal((await call({ ...second, rows: [{ ...rows[0], id: randomUUID() }] })).status, 409);
  const next = await send(second, 0);
  assert.deepEqual(await send(second, 0), next);
  assert.equal((await call({ ...second, requestId: randomUUID() })).status, 409);
  await send(third, 0);
  assert.deepEqual(await inventory(), { version: 1, missing: [] });
  const noop = randomUUID();
  await send({ ...first, requestId: noop, manualRoot: noop, rows: rows.map((r, i) => ({ ...r, base_version: i + 1 })) }, 0);
  const state = await getState();
  const wallet = state.users.find(u => u.userId === fixture.batchOwner)!;
  assert.equal(wallet.notes, 30);
  assert.equal(wallet.energy, initial.energy - 10);
  assert.equal(wallet.ledger.length, initial.ledger.length + 1);
  assert.equal(state.writes, 30);
  const deletion = randomUUID();
  await send({ ...first, requestId: deletion, manualRoot: deletion, plan: [ids[0]],
    rows: [{ ...rows[0], base_version: 1, deleted: true }] }, 10);
  assert.deepEqual(await inventory(), { version: 1, missing: [] });

  // An unchanged row cannot mask a failed write and retain the charge.
  const failed = randomUUID();
  const arm = await fetch(fixture.origin + '/__fixture/fail-writes', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + FIXTURE_TOKENS.a },
    body: JSON.stringify({ ids: [ids[2]] }),
  });
  assert.equal(arm.status, 200);
  const mixed = { ...first, requestId: failed, manualRoot: failed, plan: [ids[1], ids[2], ids[3]],
    rows: [{ ...rows[1], base_version: 2 }, { ...rows[2], base_version: 3, title: 'changed' }] };
  const failure = await call(mixed);
  assert.equal(failure.status, 502);
  const refund = await failure.json() as { charged: number; refunded: number };
  assert.equal(refund.charged - refund.refunded, 0);
  assert.deepEqual(await (await call(mixed)).json(), refund);
  assert.equal((await call({ ...second, requestId: randomUUID(), manualRoot: failed,
    rows: [{ ...rows[3], base_version: 4, title: 'different' }] })).status, 409);
});
