import { createHash, randomBytes } from 'node:crypto';
import type { Db } from 'mongodb';

const COLLECTION = 'browser_security';
const TTL_INDEX = 'browser_expiry';
const MAJORITY = { writeConcern: { w: 'majority' as const } };
const PRIMARY = { readPreference: 'primary' as const };
const IDLE_MS = 30 * 60_000;
const ABSOLUTE_MS = 12 * 60 * 60_000;
const QUOTA_REFUSALS_PER_WINDOW = 4;
const QUOTA_REFUSAL_WINDOW_MS = 15 * 60_000;

export const randomBrowserCredential = () => randomBytes(32).toString('base64url');
export const hashBrowserValue = (value: string) => createHash('sha256').update(value).digest('hex');

type Expiring = { _id: string; expiresAt: Date };
type QuotaRefusalWindow = Expiring & { count: number };
type Session = Expiring & { ownerId: string; absoluteExpiresAt: Date };
type State = Expiring & { bindingHash: string; origin: string };
type Handoff = State & { ownerId: string };

export interface BrowserStore {
  ready(): Promise<boolean>;
  claimNonce(nonce: string, expiresAt: Date): Promise<boolean>;
  saveState(state: string, binding: string, origin: string, expiresAt: Date): Promise<void>;
  consumeState(state: string, origin: string, now: Date): Promise<{ bindingHash: string } | null>;
  saveHandoff(ticket: string, bindingHash: string, origin: string, ownerId: string, expiresAt: Date): Promise<void>;
  consumeHandoff(ticket: string, binding: string, origin: string, now: Date): Promise<{ ownerId: string } | null>;
  createSession(token: string, ownerId: string, now: Date): Promise<void>;
  readOwner(token: string, now: Date): Promise<string | null>;
  touchSession(token: string, now: Date): Promise<string | null>;
  revokeSession(token: string, ownerId: string, now: Date): Promise<boolean>;
}

export async function ensureBrowserIndex(db: Db) {
  await db.collection(COLLECTION).createIndex({ expiresAt: 1 },
    { name: TTL_INDEX, expireAfterSeconds: 0, ...MAJORITY });
}

/** Reserve a slot before creating a permanent receipt. Null means the slot was reserved. */
export async function claimBrowserQuotaRefusal(db: Db, ownerId: string, now = new Date()): Promise<number | null> {
  const counters = db.collection<QuotaRefusalWindow>(COLLECTION);
  const window = Math.floor(now.getTime() / QUOTA_REFUSAL_WINDOW_MS);
  const windowEnd = (window + 1) * QUOTA_REFUSAL_WINDOW_MS;
  const filter = {
    _id: `quota-refusal:${hashBrowserValue(ownerId)}:${window}`,
    count: { $lt: QUOTA_REFUSALS_PER_WINDOW },
  };
  // Keep an ended bucket briefly so delayed or skewed instances cannot recreate it at rollover.
  const update = { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(windowEnd + QUOTA_REFUSAL_WINDOW_MS) } };
  try {
    await counters.updateOne(filter, update, { ...MAJORITY, upsert: true });
    return null;
  } catch (error) {
    if ((error as { code?: number } | null)?.code !== 11000) throw error;
    // The bucket is at capacity or another writer created it. Retry without an insert.
    if ((await counters.updateOne(filter, update, MAJORITY)).matchedCount === 1) return null;
    return Math.ceil((windowEnd - now.getTime()) / 1000);
  }
}

export function createMongoBrowserStore(db: Db): BrowserStore {
  const nonces = db.collection<Expiring>(COLLECTION);
  const states = db.collection<State>(COLLECTION);
  const handoffs = db.collection<Handoff>(COLLECTION);
  const sessions = db.collection<Session>(COLLECTION);
  const id = (kind: string, value: string) => `${kind}:${hashBrowserValue(value)}`;
  const activeSession = (token: string, now: Date) => ({
    _id: id('session', token), expiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now },
  });

  return {
    async ready() {
      const indexes = await nonces.listIndexes(PRIMARY).toArray();
      if (!indexes.some(index => index.name === '_id_' && index.key?._id === 1 && Object.keys(index.key).length === 1) ||
          !indexes.some(index => index.name === TTL_INDEX && index.expireAfterSeconds === 0 &&
            index.key?.expiresAt === 1 && Object.keys(index.key).length === 1 && !index.partialFilterExpression)) return false;
      // Both tombstones and terminal sync receipts must outlive a browser's frozen envelope.
      const retentionIndexes = await Promise.all(['notes', 'sync_operations'].map(
        name => db.collection(name).listIndexes(PRIMARY).toArray()));
      return retentionIndexes.every(indexes => indexes.every(index => index.expireAfterSeconds === undefined));
    },
    async claimNonce(nonce, expiresAt) {
      try {
        await nonces.insertOne({ _id: id('nonce', nonce), expiresAt }, MAJORITY);
        return true;
      } catch (error) {
        if ((error as { code?: number } | null)?.code === 11000) return false;
        throw error;
      }
    },
    async saveState(state, binding, origin, expiresAt) {
      await states.insertOne({ _id: id('state', state), bindingHash: hashBrowserValue(binding), origin, expiresAt }, MAJORITY);
    },
    consumeState(state, origin, now) {
      return states.findOneAndDelete({ _id: id('state', state), origin, expiresAt: { $gt: now } }, MAJORITY);
    },
    async saveHandoff(ticket, bindingHash, origin, ownerId, expiresAt) {
      await handoffs.insertOne({ _id: id('handoff', ticket), bindingHash, origin, ownerId, expiresAt }, MAJORITY);
    },
    consumeHandoff(ticket, binding, origin, now) {
      return handoffs.findOneAndDelete({
        _id: id('handoff', ticket), bindingHash: hashBrowserValue(binding), origin, expiresAt: { $gt: now },
      }, MAJORITY);
    },
    async createSession(token, ownerId, now) {
      await sessions.insertOne({
        _id: id('session', token), ownerId, expiresAt: new Date(now.getTime() + IDLE_MS),
        absoluteExpiresAt: new Date(now.getTime() + ABSOLUTE_MS),
      }, MAJORITY);
    },
    async readOwner(token, now) {
      return (await sessions.findOne(activeSession(token, now), { ...PRIMARY, projection: { ownerId: 1 } }))?.ownerId ?? null;
    },
    async touchSession(token, now) {
      const result = await sessions.findOneAndUpdate(activeSession(token, now), [{
        // Concurrent requests cannot shorten the idle window or extend the absolute deadline.
        $set: { expiresAt: { $min: ['$absoluteExpiresAt', { $max: ['$expiresAt', new Date(now.getTime() + IDLE_MS)] }] } },
      }], { ...MAJORITY, projection: { ownerId: 1 } });
      return result?.ownerId ?? null;
    },
    async revokeSession(token, ownerId, now) {
      return (await sessions.deleteOne({ ...activeSession(token, now), ownerId }, MAJORITY)).deletedCount === 1;
    },
  };
}
