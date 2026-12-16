import assert from 'node:assert/strict';
import test from 'node:test';
import type { Db } from 'mongodb';
import { createMongoBrowserStore, ensureBrowserIndex, hashBrowserValue, randomBrowserCredential } from '../src/db/browserStore.js';

const syntheticOwner = '11036ba6-24df-4ddc-8839-9dfa3cb28500';
const now = new Date('2026-12-16T00:00:00.000Z');
const fromNow = (ms: number) => new Date(now.getTime() + ms);
const minute = 60_000;
const ttl = { name: 'browser_expiry', key: { expiresAt: 1 }, expireAfterSeconds: 0 };
const majority = { writeConcern: { w: 'majority' } };

function fixture() {
  let indexes: object[] = [{ name: '_id_', key: { _id: 1 } }, ttl];
  let receiptIndexes: object[] = [{ name: '_id_', key: { _id: 1 } }];
  const calls: unknown[][] = [];
  const inserted = new Set<string>();
  const db = {
    collection(name: string) {
      assert.ok(name === 'browser_security' || name === 'sync_operations');
      return {
        async createIndex(...args: unknown[]) { calls.push(['createIndex', ...args]); },
        listIndexes: (...args: unknown[]) => {
          calls.push(['listIndexes', ...args]);
          return { toArray: async () => name === 'sync_operations' ? receiptIndexes : indexes };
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
    setReceiptIndexes: (values: object[]) => { receiptIndexes = values; } };
}

test('storage readiness requires a full expiry TTL index and the built-in unique ID index', async () => {
  const f = fixture();
  await ensureBrowserIndex(f.db);
  assert.deepEqual(f.calls[0], ['createIndex', { expiresAt: 1 },
    { name: ttl.name, expireAfterSeconds: 0, ...majority }]);
  assert.equal(await f.store.ready(), true);
  assert.deepEqual(f.calls[1], ['listIndexes', { readPreference: 'primary' }]);
  for (const index of [
    { ...ttl, expireAfterSeconds: 1 }, { ...ttl, key: { expiresAt: 1, origin: 1 } },
    { ...ttl, partialFilterExpression: { ownerId: { $exists: true } } },
  ]) {
    f.setIndexes([{ name: '_id_', key: { _id: 1 } }, index]);
    assert.equal(await f.store.ready(), false);
  }
  f.setReceiptIndexes([{ name: 'createdAt_1', key: { createdAt: 1 }, expireAfterSeconds: 2_592_000 }]);
  assert.equal(await f.store.ready(), false);
  f.setReceiptIndexes([{ name: '_id_', key: { _id: 1 } }]);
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
