import type { Db } from 'mongodb';

export const directoryCollation = { locale: 'en', strength: 2, normalization: true } as const;

export async function ensureControllerIndexes(db: Db) {
  await db.collection('users').createIndex(
    { email: 1 },
    {
      name: 'controller_email_ci',
      collation: directoryCollation,
    },
  );
  await db.collection('atomic_users').createIndex(
    { username: 1 },
    {
      name: 'controller_username_ci',
      collation: directoryCollation,
    },
  );
  await db.collection('energy_ledger').createIndex(
    { createdAt: 1 },
    {
      name: 'controller_ledger_period',
    },
  );
}
