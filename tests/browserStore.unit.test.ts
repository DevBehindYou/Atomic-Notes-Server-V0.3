import assert from 'node:assert/strict';
import test from 'node:test';
import type { Db } from 'mongodb';
import { claimBrowserQuotaRefusal, createMongoBrowserStore, ensureBrowserIndex, hashBrowserValue, randomBrowserCredential } from '../src/db/browserStore.js';

const syntheticOwner = '11036ba6-24df-4ddc-8839-9dfa3cb28500';
const now = new Date('2026-12-16T00:00:00.000Z');
const fromNow = (ms: number) => new Date(now.getTime() + ms);
const minute = 60_000;
const ttl = { name: 'browser_expiry', key: { expiresAt: 1 }, expireAfterSeconds: 0 };
const majority = { writeConcern: { w: 'majority' } };

function fixture() {
  let indexes: object[] = [{ name: '_id_', key: { _id: 1 } }, ttl];
  const retentionIndexes = new Map<string, object[]>([
    ['notes', [{ name: '_id_', key: { _id: 1 } }]],
    ['sync_operations', [{ name: '_id_', key: { _id: 1 } }]],
  ]);
  const calls: unknown[][] = [];
  const inserted = new Set<string>();
  const db = {
    collection(name: string) {
      assert.ok(name === 'browser_security' || retentionIndexes.has(name));
      return {
        async createIndex(...args: unknown[]) { calls.push(['createIndex', ...args]); },
        listIndexes: (...args: unknown[]) => {
          calls.push(['listIndexes', name, ...args]);
          return { toArray: async () => retentionIndexes.get(name) ?? indexes };
        },
        async insertOne(doc: { _id: string }, options: unknown) {
          calls.push(['insertOne', doc, options]);
          if (inserted.has(doc._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
          inserted.add(doc._id);
        },
        async findOneAndDelete(...args: unknown[]) { calls.push(['findOneAndDelete', ...args]); return null; },
        async findOne(...args: unknown[]) { calls.push(['findOne', ...args]); return null; },
        async findOneAndUpdate(...args: unknown[]) { calls.push(['findOneAndUpdate', ...args]); return null; },
        async deleteOne(...args: unknown[]) { calls.push(['deleteOne', ...args]); return { deletedCount: 0 }; },
      };
    },
  } as unknown as Db;
  return { db, store: createMongoBrowserStore(db), calls, setIndexes: (values: object[]) => { indexes = values; },
    setRetentionIndexes: (name: string, values: object[]) => retentionIndexes.set(name, values) };
}

test('storage readiness requires a full expiry TTL index and the built-in unique ID index', async () => {
  const f = fixture();
  await ensureBrowserIndex(f.db);
  assert.deepEqual(f.calls[0], ['createIndex', { expiresAt: 1 },
    { name: ttl.name, expireAfterSeconds: 0, ...majority }]);
  assert.equal(await f.store.ready(), true);
  assert.deepEqual(f.calls.slice(1), ['browser_security', 'notes', 'sync_operations'].map(
    name => ['listIndexes', name, { readPreference: 'primary' }]));
  for (const index of [
    { ...ttl, expireAfterSeconds: 1 }, { ...ttl, key: { expiresAt: 1, origin: 1 } },
    { ...ttl, partialFilterExpression: { ownerId: { $exists: true } } },
  ]) {
    f.setIndexes([{ name: '_id_', key: { _id: 1 } }, index]);
    assert.equal(await f.store.ready(), false);
  }
  f.setIndexes([{ name: '_id_', key: { _id: 1 } }, ttl]);
  for (const [name, index] of [
    ['notes', { name: 'tombstone_ttl', key: { updatedAt: 1 }, partialFilterExpression: { deleted: true } }],
    ['sync_operations', { name: 'createdAt_1', key: { createdAt: 1 } }],
  ] as const) {
    f.setRetentionIndexes(name, [{ ...index, expireAfterSeconds: 2_592_000 }]);
    assert.equal(await f.store.ready(), false);
    f.setRetentionIndexes(name, [{ name: '_id_', key: { _id: 1 } }]);
    assert.equal(await f.store.ready(), true);
  }
  f.setIndexes([ttl]);
  assert.equal(await f.store.ready(), false);
});

test('nonce claims are unique writes; state and handoff consumption match binding, origin and deadline atomically', async () => {
  const f = fixture();
  const nonce = 'synthetic-nonce';
  const state = randomBrowserCredential();
  const binding = randomBrowserCredential();
  const ticket = randomBrowserCredential();
  const digest = hashBrowserValue(binding);
  const origin = 'https://example.test';
  assert.deepEqual(await Promise.all([f.store.claimNonce(nonce, fromNow(minute)), f.store.claimNonce(nonce, fromNow(minute))]),
    [true, false]);
  await f.store.saveState(state, binding, origin, fromNow(10 * minute));
  await f.store.consumeState(state, origin, now);
  await f.store.saveHandoff(ticket, digest, origin, syntheticOwner, fromNow(minute));
  await f.store.consumeHandoff(ticket, binding, origin, now);
  const stateId = 'state:' + hashBrowserValue(state);
  const ticketId = 'handoff:' + hashBrowserValue(ticket);
  assert.deepEqual(f.calls.slice(2), [
    ['insertOne', { _id: stateId, bindingHash: digest, origin, expiresAt: fromNow(10 * minute) }, majority],
    ['findOneAndDelete', { _id: stateId, origin, expiresAt: { $gt: now } }, majority],
    ['insertOne', { _id: ticketId, bindingHash: digest, origin, ownerId: syntheticOwner, expiresAt: fromNow(minute) }, majority],
    ['findOneAndDelete', { _id: ticketId, bindingHash: digest, origin, expiresAt: { $gt: now } }, majority],
  ]);
});

test('session touches are monotonic and capped by the absolute expiry; revocation remains owner-bound', async () => {
  const f = fixture();
  const token = randomBrowserCredential();
  await f.store.createSession(token, syntheticOwner, now);
  await f.store.readOwner(token, now);
  await f.store.touchSession(token, now);
  await f.store.revokeSession(token, syntheticOwner, now);
  const _id = 'session:' + hashBrowserValue(token);
  const active = { _id, expiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now } };
  const idle = fromNow(30 * minute);
  assert.deepEqual(f.calls, [
    ['insertOne', { _id, ownerId: syntheticOwner, expiresAt: idle, absoluteExpiresAt: fromNow(12 * 60 * minute) }, majority],
    ['findOne', active, { readPreference: 'primary', projection: { ownerId: 1 } }],
    ['findOneAndUpdate', active, [{ $set: { expiresAt: { $min: ['$absoluteExpiresAt', { $max: ['$expiresAt', idle] }] } } }],
      { ...majority, projection: { ownerId: 1 } }],
    ['deleteOne', { ...active, ownerId: syntheticOwner }, majority],
  ]);
});

test('quota refusal reservations share a bounded majority-written TTL counter across instances', async () => {
  const counters = new Map<string, { count: number; expiresAt: Date }>();
  let simulateInsertRace = true;
  const connect = () => ({
    collection(name: string) {
      assert.equal(name, 'browser_security');
      return {
        async updateOne(filter: { _id: string; count: { $lt: number } },
          update: { $inc: { count: number }; $setOnInsert: { expiresAt: Date } },
          options: { upsert?: boolean }) {
          assert.deepEqual(options, options.upsert ? { ...majority, upsert: true } : majority);
          assert.deepEqual(filter.count, { $lt: 4 });
          assert.deepEqual(update.$inc, { count: 1 });
          const entry = counters.get(filter._id);
          if (entry && entry.count < filter.count.$lt) {
            entry.count += update.$inc.count;
            return { matchedCount: 1 };
          }
          if (!options.upsert) return { matchedCount: 0 };
          const duplicate = Object.assign(new Error('duplicate'), { code: 11000 });
          if (entry) throw duplicate;
          if (simulateInsertRace) {
            // An independent writer won the insert while this instance tried to upsert.
            simulateInsertRace = false;
            counters.set(filter._id, { count: 1, expiresAt: update.$setOnInsert.expiresAt });
            throw duplicate;
          }
          counters.set(filter._id, { count: 1, expiresAt: update.$setOnInsert.expiresAt });
          return { upsertedCount: 1 };
        },
      };
    },
  }) as unknown as Db;

  const first = connect();
  const second = connect();
  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    claimBrowserQuotaRefusal(i % 2 === 0 ? first : second, syntheticOwner, now)));
  assert.equal(claims.filter(value => value === null).length, 3);
  assert.deepEqual(claims.filter(value => value !== null), [900, 900, 900, 900, 900]);
  assert.equal(counters.size, 1);
  assert.deepEqual([...counters.values()], [{ count: 4, expiresAt: fromNow(30 * minute) }]);
  assert.equal(await claimBrowserQuotaRefusal(second, syntheticOwner, fromNow(15 * minute - 1)), 1);
  assert.equal(await claimBrowserQuotaRefusal(second, syntheticOwner, fromNow(15 * minute)), null);
  assert.equal(await claimBrowserQuotaRefusal(first, 'other-synthetic-owner', now), null);
  assert.equal(counters.size, 3);
});
