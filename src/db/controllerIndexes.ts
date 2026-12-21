import type { Db } from 'mongodb';

export const directoryCollation = { locale: 'en', strength: 2, normalization: true } as const;

export async function ensureControllerIndexes(db: Db) {
  await db.collection('controller_rewards').createIndex({ 'command.recipients': 1, 'command.ends_at': 1, _id: 1 });
  await db.collection('controller_rewards').createIndex({ createdAt: -1, _id: -1 });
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

export async function ensureOperatorAuditIndexes(db: Db) {
  const audit = db.collection('controller_operator_audit');
  await audit.createIndex({ at: -1, _id: -1 }, { name: 'controller_operator_audit_recent' });
  await audit.createIndex({ actor: 1, at: -1, _id: -1 }, { name: 'controller_operator_audit_actor' });
  await audit.createIndex({ request_id: 1, at: -1, _id: -1 }, { name: 'controller_operator_audit_request' });
}
