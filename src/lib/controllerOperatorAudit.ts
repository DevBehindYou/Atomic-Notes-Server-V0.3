import { randomUUID } from 'node:crypto';
import type { ClientSession, Db, Filter } from 'mongodb';
import { z } from 'zod';
import { policy } from './controllerPolicy.js';
import { httpError } from './httpError.js';
import type { Operator } from './operatorPolicy.js';

const kinds = ['policy', 'wallet', 'notification', 'session'] as const;
type Kind = (typeof kinds)[number];
type CurrentPolicy = ReturnType<typeof policy>;
type WalletFacts = {
  requested_coins: number;
  requested_energy: number;
  applied_coins: number;
  applied_energy: number;
  wallet_existed: boolean;
};
type NoticeFacts = {
  notice_id: string | null;
  previous_status: string | null;
  status: string | null;
  recipients: number | null;
};
type OperationalNoticeFacts = {
  surface: string;
  previous_kind: string | null;
  next_kind: string;
  revision: number;
  restored_from_revision: number | null;
};
type SessionFacts = { prior_epoch: number | null; new_epoch: number };
type PolicyFacts = { previous: CurrentPolicy | null; active: CurrentPolicy; revision: number };
type Facts =
  | { kind: 'wallet'; action: 'wallet_adjusted'; scope: 'account'; facts: WalletFacts }
  | {
      kind: 'notification';
      action:
        | 'notice_created'
        | 'notice_updated'
        | 'notice_withdrawn'
        | 'notice_deleted'
        | 'campaign_published'
        | 'inbox_test_published';
      scope: string;
      facts: NoticeFacts;
    }
  | {
      kind: 'notification';
      action:
        | 'operational_notice_scheduled'
        | 'operational_notice_incident'
        | 'operational_notice_resolved'
        | 'operational_notice_cleared'
        | 'operational_notice_rolled_back';
      scope: string;
      facts: OperationalNoticeFacts;
    }
  | { kind: 'session'; action: 'controller_sessions_revoked'; scope: 'controller'; facts: SessionFacts }
  | {
      kind: 'policy';
      action: 'policy_baseline_recorded' | 'policy_change_recorded';
      scope: 'economy';
      facts: PolicyFacts;
    };
type Event = Facts & {
  _id: string;
  request_id: string;
  actor: string;
  at: Date;
  policy_version: string;
  result: 'recorded' | 'applied' | 'limited';
  reason: 'deployed_policy' | 'manual_adjustment' | 'balance_limit' | 'notice_operation' | 'global_revocation';
};

export const auditGuid = z.guid();
const timestamp = z.iso.datetime({ precision: 3 });
export const operatorAuditSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('list'),
      kind: z.enum(kinds).optional(),
      request_id: auditGuid.optional(),
      after: z.object({ at: timestamp, id: auditGuid }).strict().optional(),
    })
    .strict(),
  z.object({ action: z.literal('policy_state') }).strict(),
  z
    .object({
      action: z.literal('record_policy'),
      request_id: auditGuid,
      version: z.string().regex(/^[a-f0-9]{16}$/),
      previous_revision: z.number().int().min(0),
    })
    .strict(),
]);
export type OperatorAuditInput = z.infer<typeof operatorAuditSchema>;

const events = (db: Db) => db.collection<Event>('controller_operator_audit');
const policyHead = (db: Db) =>
  db.collection<{ _id: string; revision: number; snapshot: CurrentPolicy }>('controller_policy_observation');
const walletResult = (row: WalletFacts) =>
  row.requested_energy !== row.applied_energy || row.requested_coins !== row.applied_coins
    ? 'limited'
    : 'applied';

function auditReason(data: Facts): Event['reason'] {
  switch (data.kind) {
    case 'wallet': return walletResult(data.facts) === 'limited' ? 'balance_limit' : 'manual_adjustment';
    case 'policy': return 'deployed_policy';
    case 'notification': return 'notice_operation';
    case 'session': return 'global_revocation';
  }
}

function policyVersionForAudit() {
  try {
    return policy().version;
  } catch {
    // Emergency notice withdrawal and session revocation must stay available
    // if the unrelated economy configuration fails validation.
    return 'unavailable';
  }
}

export async function appendOperatorEvent(
  db: Db,
  session: ClientSession,
  actor: string,
  data: Facts,
  requestId: string = randomUUID(),
  now = new Date(),
  policyVersion = policyVersionForAudit(),
) {
  const row: Event = {
    _id: randomUUID(),
    request_id: requestId,
    actor,
    at: now,
    policy_version: policyVersion,
    reason: auditReason(data),
    ...data,
    result:
      data.kind === 'policy' ? 'recorded' : data.kind === 'wallet' ? walletResult(data.facts) : 'applied',
  };
  await events(db).insertOne(row, { session });
}

const statuses = new Set(['draft', 'active', 'scheduled', 'resolved', 'expired']);
export function noticeFacts(
  id: string,
  before: string | null,
  after: string | null,
  recipients: number | null,
): NoticeFacts {
  return {
    notice_id: auditGuid.safeParse(id).success ? id : null,
    previous_status: before && statuses.has(before) ? before : null,
    status: after && statuses.has(after) ? after : null,
    recipients,
  };
}

export function noticeScope(value: string | null | undefined, direct = false) {
  if (direct) return 'account';
  switch (value) {
    case 'all':
    case 'active':
    case 'inactive':
    case 'new':
    case 'selected':
    case 'filtered':
    case 'test':
    case 'campaign':
      return value;
    case 'user':
      return 'account';
    default:
      return 'unknown';
  }
}

export async function listOperatorEvents(
  db: Db,
  input: Extract<OperatorAuditInput, { action: 'list' }>,
  actor: Operator,
) {
  // A scoped finance or campaign operator can only audit their own events.
  // Every page recomputes that boundary from the authenticated Server role.
  const filter: Filter<Event> = {};
  if (actor.role !== 'owner') filter.actor = actor.id;
  if (input.kind) filter.kind = input.kind;
  if (input.request_id) filter.request_id = input.request_id;
  else filter.at = { $gte: new Date(Date.now() - 90 * 86_400_000) };
  if (input.after) {
    const at = new Date(input.after.at);
    filter.$or = [{ at: { $lt: at } }, { at, _id: { $lt: input.after.id } }];
  }
  const rows = await events(db)
    .find(filter, {
      maxTimeMS: 5000,
      projection: {
        _id: 1,
        request_id: 1,
        actor: 1,
        at: 1,
        policy_version: 1,
        kind: 1,
        scope: 1,
        action: 1,
        facts: 1,
        result: 1,
        reason: 1,
      },
    })
    .sort({ at: -1, _id: -1 })
    .limit(26)
    .toArray();
  const tail = rows[24];
  return {
    rows: rows.slice(0, 25).map(({ _id: id, ...row }) => ({ id, ...row })),
    next: rows.length === 26 ? { at: tail.at.toISOString(), id: tail._id } : null,
  };
}

export async function observedPolicy(db: Db) {
  const head = await policyHead(db).findOne({ _id: 'economy' });
  return { revision: head?.revision ?? 0, recorded: head?.snapshot ?? null, active: policy() };
}

export async function recordOperatorPolicy(
  db: Db,
  session: ClientSession,
  input: Extract<OperatorAuditInput, { action: 'record_policy' }>,
  actor: Operator,
) {
  const head = await policyHead(db).findOne({ _id: 'economy' }, { session });
  const active = policy();
  const replay = await events(db).findOne({ request_id: input.request_id, kind: 'policy' }, { session });
  if (replay) {
    if (
      replay.kind !== 'policy' ||
      replay.actor !== actor.id ||
      replay.facts.active.version !== input.version ||
      replay.facts.revision !== input.previous_revision + 1
    )
      throw httpError('request_id_conflict', 409);
    return { recorded: true, revision: replay.facts.revision };
  }
  if (active.version !== input.version || (head?.revision ?? 0) !== input.previous_revision)
    throw httpError('audit_policy_changed', 409);
  if (head?.snapshot.version === active.version) return { recorded: false, revision: head.revision };
  const revision = input.previous_revision + 1;
  const result = await policyHead(db).updateOne(
    { _id: 'economy', revision: input.previous_revision },
    { $set: { snapshot: active, revision } },
    { session, upsert: !head },
  );
  if (!result.matchedCount && !result.upsertedCount) throw httpError('audit_policy_changed', 409);
  await appendOperatorEvent(
    db,
    session,
    actor.id,
    {
      kind: 'policy',
      action: head ? 'policy_change_recorded' : 'policy_baseline_recorded',
      scope: 'economy',
      facts: { previous: head?.snapshot ?? null, active, revision },
    },
    input.request_id,
    new Date(),
    active.version,
  );
  return { recorded: true, revision };
}
