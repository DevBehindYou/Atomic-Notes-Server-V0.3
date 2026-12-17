import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import type { Credentials } from 'google-auth-library';
import { withTransaction } from '../db/mongo.js';
import { collections } from '../db/collections.js';
import { acquireOperationLock } from './operationLock.js';
import { decryptToken, encryptToken } from './crypto.js';
import { fetchGoogleProfile, type getOAuthClient } from './googleOAuth.js';
import { ensureAppFolders } from './googleDrive.js';
import { energyEnsure } from './energy.js';

/**
 * Google's verifier puts the raw ID token or its decoded claims (subject, email, name) in its
 * error messages, and the global error handler logs a thrown error's stack. A rejected token is
 * therefore answered as null (`invalid_id_token`), and a failed certificate fetch is rethrown as a
 * fresh error without the original message: it stays a server failure, never an invalid credential.
 */
async function verifiedIdTokenClaims(client: Pick<ReturnType<typeof getOAuthClient>, 'verifyIdToken'>, idToken: string) {
  try {
    return (await client.verifyIdToken({ idToken, audience: process.env.GOOGLE_CLIENT_ID! })).getPayload() ?? null;
  } catch (error) {
    if ((error as { config?: unknown } | null)?.config !== undefined) throw new Error('id_token_certificates_unavailable');
    return null;
  }
}

/** users.email is unique, but accounts link by Google subject only, never by email. */
function isEmailHeldByAnotherAccount(error: unknown) {
  const e = error as { code?: unknown; keyPattern?: Record<string, unknown> } | null;
  return e?.code === 11000 && e.keyPattern?.email !== undefined;
}

/** Verify Google identity and provision the shared account and Drive storage. */
export async function completeGoogleAccount<T>(
  db: Db, client: Pick<ReturnType<typeof getOAuthClient>, 'verifyIdToken'>, tokens: Credentials,
  onReady: (user: { id: string; email: string }, returning: boolean) => Promise<T>,
  setupFolders = ensureAppFolders, profileOf = fetchGoogleProfile,
  admitEmail?: (email: string) => boolean,
) {
  if (!tokens.access_token) return { error: 'incomplete_token_response' as const };
  // Older exchanges may omit scope metadata. Reject only an explicit grant list
  // without Drive write access, before identity lookup or any account mutation.
  if (tokens.scope !== undefined) {
    const scopes = new Set(tokens.scope.split(/\s+/));
    // Full Drive is accepted for existing grants; new consent still requests drive.file only.
    if (!scopes.has('https://www.googleapis.com/auth/drive.file') && !scopes.has('https://www.googleapis.com/auth/drive')) {
      return { error: 'drive_permission_required' as const,
        hint: 'Allow access to the specific Google Drive files used with this app, then sign in again.' };
    }
  }
  // The ID token is the normal source of identity. If Google left it out of the exchange, the
  // userinfo endpoint answers for the access token this Server itself just obtained with its secret.
  const payload = tokens.id_token
    ? await verifiedIdTokenClaims(client, tokens.id_token)
    : await profileOf(tokens.access_token);
  if (!payload && !tokens.id_token) return { error: 'incomplete_token_response' as const };
  if (!payload?.email || !payload.sub || payload.email_verified !== true) return { error: 'invalid_id_token' as const };
  const email = payload.email.toLowerCase();
  if (admitEmail && !admitEmail(email)) return { error: 'browser_pilot_account_required' as const };
  const googleAccountId = payload.sub;
  const release = await acquireOperationLock(db, `google:${googleAccountId}`);
  try {
    const existing = await collections.googleAccounts(db).findOne({ googleAccountId });
    const refreshToken = tokens.refresh_token || (existing ? decryptToken(existing.encryptedRefreshToken) : null);
    if (!refreshToken) return { error: 'refresh_token_required' as const, hint: 'Grant offline Drive access, then sign in again.' };
    const now = new Date();
    const userId = existing?.userId ?? randomUUID();
    try {
      await withTransaction(async (session) => {
        // Link by Google's stable subject, never by an email that might change owners.
        await collections.users(db).updateOne({ _id: userId }, {
          $set: { email, displayName: payload.name ?? null, updatedAt: now },
          $setOnInsert: { createdAt: now },
        }, { upsert: true, session });
        await collections.googleAccounts(db).updateOne({ googleAccountId }, {
          $set: { encryptedAccessToken: encryptToken(tokens.access_token!), encryptedRefreshToken: encryptToken(refreshToken),
            tokenExpiry: new Date(tokens.expiry_date ?? Date.now() + 3600000) },
          $setOnInsert: { _id: randomUUID(), userId, googleAccountId, driveRootFolderId: null, createdAt: now },
        }, { upsert: true, session });
      });
    } catch (error) {
      // Another account still holds this verified address (a reassigned Workspace address, a recreated
      // Google account, or this account's Google email moved onto it). The transaction wrote nothing.
      // Refuse without merging; the duplicate-key message names the email, so it must not reach the log.
      if (isEmailHeldByAnotherAccount(error)) {
        return { error: 'account_email_conflict' as const,
          hint: 'This Google account\'s email address is already used by another Atomic Notes account.' };
      }
      throw error;
    }
    if (!existing?.driveRootFolderId) {
      const folders = await setupFolders(tokens.access_token, refreshToken);
      await collections.googleAccounts(db).updateOne({ googleAccountId, userId }, { $set: { driveRootFolderId: folders.notesId } });
    }
    await energyEnsure(db, userId);
    return await onReady({ id: userId, email }, !!existing);
  } finally { await release(); }
}
