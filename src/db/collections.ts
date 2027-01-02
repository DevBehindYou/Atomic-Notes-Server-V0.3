import { z } from 'zod';
import type { Db } from 'mongodb';
import { ensureBrowserIndex } from './browserStore.js';
import { ensureControllerIndexes, ensureOperatorAuditIndexes } from './controllerIndexes.js';
import { ensureCoinAuditIndexes } from '../lib/controllerCoinAudit.js';
import { refundCreditMetadataSchema } from '../lib/refundCredit.js';

// Every schema below is annotated with the real Supabase/Postgres column names
// it replaces (read directly from the live app's lib/database and lib/security
// source — not guessed). Field names here are camelCase/Mongo-idiomatic; the
// comments are the mapping table for whoever eventually touches the Flutter
// client's data layer.

// ---------------------------------------------------------------------------
// users — new in this backend; Supabase auth.users had no equivalent app table
// ---------------------------------------------------------------------------
export const userSchema = z.object({
  _id: z.guid(),
  email: z.string().email(),
  displayName: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type UserDoc = z.infer<typeof userSchema>;

// ---------------------------------------------------------------------------
// google_accounts — new in this backend; holds what auth used to not need to
// think about, because Supabase's own auth.users handled sign-in
// ---------------------------------------------------------------------------
export const googleAccountSchema = z.object({
  _id: z.guid(),
  userId: z.guid(),
  googleAccountId: z.string(),
  encryptedAccessToken: z.string(),
  encryptedRefreshToken: z.string(),
  tokenExpiry: z.date(),
  driveRootFolderId: z.string().nullable(),
  createdAt: z.date(),
});
export type GoogleAccountDoc = z.infer<typeof googleAccountSchema>;

// ---------------------------------------------------------------------------
// sessions — explicitly requested: "store the client session" in MongoDB.
// Replaces the stateless-JWT approach from the first pass of this backend —
// a session that lives in the DB can actually be revoked (logout, "sign out
// other devices"), which a bare JWT can't do without a matching DB anyway.
// The stored token is a SHA-256 hash, not the raw token, so a DB read/leak
// doesn't hand over a live bearer token.
// ---------------------------------------------------------------------------
export const sessionSchema = z.object({
  _id: z.string(), // hex-encoded SHA-256 of the raw session token
  userId: z.guid(),
  createdAt: z.date(),
  expiresAt: z.date(),
  revoked: z.boolean().default(false),
  userAgent: z.string().nullable().optional(),
  logoutAttemptId: z.string().optional(),
  logoutAttemptRevision: z.number().refine(Number.isInteger).nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type SessionDoc = z.infer<typeof sessionSchema>;

// ---------------------------------------------------------------------------
// atomic_users — mirrors the real `atomicuser` table. Confirmed against
// TESTING.md's RLS review (its exact words: "note_limit, coins, energy,
// energy_cap, last_daily_grant_at, last_standard_sync_at have client
// insert/update revoked"), not just inferred from client reads — the
// live app's RLS audit lists the full protected-column set, including two
// this backend's first pass missed entirely:
//
//   Supabase column          -> Mongo field
//   user_id (PK)              -> userId (used as _id here)
//   username                  -> username
//   note_limit                -> noteLimit        (default 30 — see note_quota.dart's
//                                                   freeLimit; per-user override is the
//                                                   hook for a future paid-tier)
//   coins                     -> coins             (new wallet starts at 5, a one-time
//                                                   "welcome gift" per TESTING.md I-3 —
//                                                   NOT 0, which this backend's first
//                                                   pass assumed)
//   energy                    -> energy
//   energy_cap                -> energyCap        (default 120)
//   last_daily_grant_at       -> lastDailyGrantAt
//   last_standard_sync_at     -> lastStandardSyncAt  (this backend's first pass
//                                                      guessed `lastStandardSyncChargeAt`
//                                                      — corrected to the real name)
// ---------------------------------------------------------------------------
export const atomicUserSchema = refundCreditMetadataSchema.safeExtend({
  _id: z.guid(), // == userId
  username: z.string().default(''),
  noteLimit: z.number().refine(Number.isInteger).default(30),
  noteLimitExpiresAt: z.date().optional(),
  // Absent on legacy wallets. Never infer tier identity from 50 alone.
  capacityVersion: z.literal(2).optional(),
  autoConvertThreshold: z.number().int().min(40).max(80).optional(),
  autoConvertRevision: z.guid().optional(),
  historyRetentionVersion: z.literal(1).optional(),
  historySequence: z.number().refine(Number.isInteger).nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  historyRevision: z.number().refine(Number.isInteger).nonnegative().optional(),
  coinLotsVersion: z.literal(1).optional(),
  coinMutationRevision: z.number().refine(Number.isInteger).optional(),
  coinPolicyActivatedAt: z.date().optional(),
  coins: z.number().refine(Number.isInteger).default(5), // welcome gift, new wallets only
  energy: z.number().refine(Number.isInteger).default(0),
  logoutFundingRevision: z.number().refine(Number.isInteger).nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  energyCap: z.number().refine(Number.isInteger).default(120),
  lastDailyGrantAt: z.date().nullable().default(null),
  lastWorkerGrantAt: z.date().optional(),
  lastStandardSyncAt: z.date().nullable().default(null),
  createdAt: z.date(), // needed for the Controller dashboard's "new in 7 days" stat — missing in this backend's first pass
});
export type AtomicUserDoc = z.infer<typeof atomicUserSchema>;

// ---------------------------------------------------------------------------
// Keep the original kind values for installed clients. Server-issued reason
// metadata distinguishes sync refunds, expiries and reversals in reports.
//
//   Supabase column   -> Mongo field
//   id                 -> _id
//   user_id            -> userId
//   kind               -> kind
//   coins_delta        -> coinsDelta
//   energy_delta       -> energyDelta
//   resulting_coins    -> resultingCoins
//   resulting_energy   -> resultingEnergy
//   note               -> note
//   created_at         -> createdAt
// ---------------------------------------------------------------------------
export const energyTxKind = z.enum(['daily_grant', 'convert', 'spend', 'purchase', 'admin_adjust']);
export const energyLedgerSchema = z.object({
  historySequence: z.number().refine(Number.isInteger).positive().max(Number.MAX_SAFE_INTEGER).optional(),
  _id: z.guid(),
  userId: z.guid(),
  kind: energyTxKind,
  coinsDelta: z.number().refine(Number.isInteger),
  energyDelta: z.number().refine(Number.isInteger),
  resultingCoins: z.number().refine(Number.isInteger),
  resultingEnergy: z.number().refine(Number.isInteger),
  note: z.string().nullable(),
  reason: z.string().optional(),
  coinOperationId: z.string().optional(),
  reversesCoinOperationId: z.string().optional(),
  lotIds: z.array(z.string()).optional(),
  createdAt: z.date(),
});
export type EnergyLedgerDoc = z.infer<typeof energyLedgerSchema>;

// ---------------------------------------------------------------------------
// vaults — mirrors the real `vault` table exactly (from vault.dart's
// createVault/unlock). No salt column: the salt is
// SHA-256("atomic-notes-vault-v1|<user id>"), computed, never stored — that's
// deliberate in the original design and preserved here. The server NEVER sees
// the recovery phrase or the derived key, only this verifier blob — unlock is
// entirely client-side; see routes/vault.ts.
//
//   Supabase column     -> Mongo field
//   user_id (PK)         -> userId (used as _id here)
//   verifier             -> verifier
//   kdf                  -> kdf            ('argon2id')
//   kdf_memory           -> kdfMemory
//   kdf_iterations       -> kdfIterations
//   kdf_parallelism      -> kdfParallelism
//   enc_v                -> encV
// ---------------------------------------------------------------------------
export const vaultSchema = z.object({
  generation: z.string().optional(),
  _id: z.guid(), // == userId
  verifier: z.string(),
  kdf: z.literal('argon2id'),
  kdfMemory: z.number().refine(Number.isInteger),
  kdfIterations: z.number().refine(Number.isInteger),
  kdfParallelism: z.number().refine(Number.isInteger),
  encV: z.number().refine(Number.isInteger),
  createdAt: z.date(),
});
export type VaultDoc = z.infer<typeof vaultSchema>;

// ---------------------------------------------------------------------------
// notes — mirrors the real `note` table's METADATA columns. title/body/items
// (and the encrypted `payload` when enc_v >= 1) are deliberately NOT stored
// here — per the brief's ownership principle, that content lives in the
// user's Drive as the `.atomic` file (see types/atomicFile.ts). driveFileId/
// driveRevisionId/localVersion/syncStatus are new, added to make that
// Drive linkage possible; everything else is a direct carry-over.
//
//   Supabase column   -> Mongo field
//   id                 -> _id
//   user_id            -> userId
//   kind               -> kind          ('text' | 'todo')
//   pinned             -> pinned
//   deleted            -> deleted        (tombstone)
//   created_at         -> createdAt
//   updated_at         -> updatedAt      (server-set, not client-set — see
//                                         routes/notes.ts)
//   enc_v              -> encV
//   (title/body/items/payload live in Drive, not here)
// ---------------------------------------------------------------------------
export const noteSchema = z.object({
  _id: z.guid(),
  userId: z.guid(),
  folderId: z.guid().nullable(),
  kind: z.enum(['text', 'todo']),
  pinned: z.boolean().default(false),
  important: z.boolean().optional(),
  deleted: z.boolean().default(false),
  encV: z.union([z.literal(0), z.literal(1)]).default(0),
  driveFileId: z.string(),
  driveRevisionId: z.string().nullable(),
  localVersion: z.number().refine(Number.isInteger).default(1),
  syncSequence: z.number().refine(Number.isInteger).optional(),
  // Fingerprint of the content last written to Drive (see lib/contentHash.ts). Absent on notes written before it existed.
  contentHash: z.string().optional(),
  generationFormat: z.literal(1).optional(),
  syncStatus: z.enum(['synced', 'pending', 'conflict', 'error']).default('synced'),
  createdAt: z.date(),
  updatedAt: z.date(),
  lastSyncedAt: z.date().nullable(),
});
export type NoteDoc = z.infer<typeof noteSchema>;

// ---------------------------------------------------------------------------
// folders — no direct Supabase equivalent was found in the live app (it
// appears to be flat/unfoldered today); kept from the original brief for the
// Drive folder-organization feature described there.
// ---------------------------------------------------------------------------
export const folderSchema = z.object({
  _id: z.guid(),
  userId: z.guid(),
  driveFolderId: z.string(),
  name: z.string(),
  parentId: z.guid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type FolderDoc = z.infer<typeof folderSchema>;

// ---------------------------------------------------------------------------
// logs — explicitly requested. A minimal audit trail, not a full logging
// platform: security/account-relevant events, queryable by user or event type.
// ---------------------------------------------------------------------------
export const logSchema = z.object({
  _id: z.guid(),
  userId: z.guid().nullable(),
  event: z.string(),
  level: z.enum(['info', 'warn', 'error']).default('info'),
  meta: z.record(z.string(), z.any()).default({}),
  createdAt: z.date(),
});
export type LogDoc = z.infer<typeof logSchema>;

// ---------------------------------------------------------------------------
// notifications — mirrors the real `notifications` table (migrations 008 +
// 012). Global rows the Controller admin panel manages; the App and the public
// site only ever read them, scoped by targetAudience/targetUserId/version range.
// Per-user read/dismiss state lives in `notification_states`; who an Active or
// Inactive notification reached is fixed at publish time in
// `notification_recipients` (see lib/notificationFeed.ts).
// ---------------------------------------------------------------------------
export const notificationSchema = z.object({
  _id: z.guid(),
  type: z.string(),
  subject: z.string(),
  description: z.string(),
  priority: z.enum(['low', 'normal', 'high', 'critical']).default('normal'),
  status: z.enum(['active', 'scheduled', 'resolved', 'expired']).default('active'),
  startsAt: z.date().optional(),
  action: z.string().nullable().default(null),
  actionUrl: z.string().nullable().default(null),
  actionStyle: z.literal('link').optional(),
  icon: z.string().nullable().default(null),
  language: z.enum(['en', 'hi', 'ar', 'ja']).optional(),
  targetAudience: z.string().nullable().default('all'),
  targetUserId: z.guid().nullable().default(null),
  minAppVersion: z.string().nullable().default(null),
  maxAppVersion: z.string().nullable().default(null),
  dismissible: z.boolean().default(true),
  requiresAcknowledgment: z.literal(true).optional(),
  createdAt: z.date(),
  expiresAt: z.date().nullable().default(null),
});
export type NotificationDoc = z.infer<typeof notificationSchema>;

/** One user's read/dismiss state for one notification. `_id` is `${userId}:${notificationId}`. */
export type NotificationStateDoc = {
  _id: string;
  userId: string;
  notificationId: string;
  readAt: Date | null;
  dismissedAt: Date | null;
  acknowledgedAt?: Date;
  openedAt?: Date;
};

/** A user an Active/Inactive notification was published to. `_id` is `${notificationId}:${userId}`. */
export type NotificationRecipientDoc = { _id: string; notificationId: string; userId: string };

/** Controller sign-in failures per client (hashed IP), for throttling. */
export type ControllerLoginAttemptDoc = {
  _id: string;
  failures: number;
  windowStart: Date;
  lockedUntil: Date | null;
  expiresAt: Date;
};

/** Small named settings, such as the Controller's session revocation time. */
export type AdminSettingDoc = { _id: string; value: number; updatedAt: Date };

/** Monetary records have no TTL: expiry removes spending power, not audit evidence. */
export type CoinLotDoc = {
  _id: string; userId: string; source: 'legacy' | 'welcome' | 'controller';
  creditedAt: Date; expiresAt: Date | null; amount: number; remaining: number; operationId: string;
};
export type CoinAllocation = { lotId: string; amount: number };
export type CoinOperationDoc = {
  _id: string; userId: string; requestId: string; fingerprint: string; createdAt: Date;
  allocations: CoinAllocation[]; result: AtomicUserDoc;
  capacity?: { ledgerId: string; coinsDebited: number };
};

// ---------------------------------------------------------------------------
// Collection getters
// ---------------------------------------------------------------------------
export const collections = {
  users: (db: Db) => db.collection<UserDoc>('users'),
  googleAccounts: (db: Db) => db.collection<GoogleAccountDoc>('google_accounts'),
  sessions: (db: Db) => db.collection<SessionDoc>('sessions'),
  coinLots: (db: Db) => db.collection<CoinLotDoc>('coin_lots'),
  coinOperations: (db: Db) => db.collection<CoinOperationDoc>('coin_operations'),
  atomicUsers: (db: Db) => db.collection<AtomicUserDoc>('atomic_users'),
  energyLedger: (db: Db) => db.collection<EnergyLedgerDoc>('energy_ledger'),
  vaults: (db: Db) => db.collection<VaultDoc>('vaults'),
  notes: (db: Db) => db.collection<NoteDoc>('notes'),
  folders: (db: Db) => db.collection<FolderDoc>('folders'),
  logs: (db: Db) => db.collection<LogDoc>('logs'),
  notifications: (db: Db) => db.collection<NotificationDoc>('notifications'),
  notificationStates: (db: Db) => db.collection<NotificationStateDoc>('notification_states'),
  notificationRecipients: (db: Db) => db.collection<NotificationRecipientDoc>('notification_recipients'),
  controllerLoginAttempts: (db: Db) => db.collection<ControllerLoginAttemptDoc>('controller_login_attempts'),
  adminSettings: (db: Db) => db.collection<AdminSettingDoc>('admin_settings'),
};

/** Call once at startup (or via a one-off script) — indexes are not auto-created. */
export async function ensureIndexes(db: Db) {
  if (process.env.ATOMIC_BROWSER_ENABLED === 'true') await ensureBrowserIndex(db);
  await collections.coinLots(db).createIndex({ userId: 1, expiresAt: 1, creditedAt: 1, _id: 1 });
  await collections.coinLots(db).createIndex({ userId: 1, creditedAt: -1, _id: -1 });
  await collections.coinOperations(db).createIndex({ userId: 1, requestId: 1 }, { unique: true });
  await db.collection("sync_operations").createIndex({ userId: 1, status: 1 });
  // Keep pending charges and completed replay receipts for long-offline clients.
  // Existing TTL indexes require the separate, explicitly applied retention transition.
  await db.collection("oauth_states").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection("operation_locks").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await collections.users(db).createIndex({ email: 1 }, { unique: true });
  await collections.googleAccounts(db).createIndex({ googleAccountId: 1 }, { unique: true });
  await collections.googleAccounts(db).createIndex({ userId: 1 });
  await collections.sessions(db).createIndex({ userId: 1 });
  await collections.sessions(db).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // TTL cleanup
  await collections.energyLedger(db).createIndex({ userId: 1, createdAt: -1 });
  await collections.notes(db).createIndex({ userId: 1, deleted: 1 });
  await collections.notes(db).createIndex({ userId: 1, updatedAt: 1 });
  await collections.notes(db).createIndex({ userId: 1, syncSequence: 1 });
  // Retain tombstones independently of Drive trash lifetime: an offline device may
  // still need the deletion and its conflict version. Explicit cloud wipe is unchanged.
  await collections.sessions(db).createIndex({ userId: 1, createdAt: -1 });
  await collections.folders(db).createIndex({ userId: 1 });
  await collections.logs(db).createIndex({ userId: 1, createdAt: -1 });
  // Log rows are for diagnosis, not for keeping: one is written per push, sign-in, wipe and so on, so without
  // an expiry they are the biggest thing that grows on the free Atlas cluster (512 MB). Balance and purchase
  // history lives in energy_ledger, which is not touched.
  await collections.logs(db).createIndex({ createdAt: 1 }, { name: 'logs_ttl', expireAfterSeconds: 30 * 24 * 60 * 60 });
  await collections.notifications(db).createIndex({ status: 1, createdAt: -1 });
  await collections.notifications(db).createIndex({ targetUserId: 1 });
  await collections.notificationStates(db).createIndex({ userId: 1, notificationId: 1 });
  await collections.notificationStates(db).createIndex({ notificationId: 1 });
  await collections.notificationRecipients(db).createIndex({ userId: 1 });
  await collections.notificationRecipients(db).createIndex({ notificationId: 1 });
  await collections.controllerLoginAttempts(db).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await ensureControllerIndexes(db);
  await ensureCoinAuditIndexes(db);
  await ensureOperatorAuditIndexes(db);
}
