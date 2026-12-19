import type { ClientSession, Db, Filter } from 'mongodb';
import { z } from 'zod';
import { httpError } from './httpError.js';
import type { Operator } from './operatorPolicy.js';

const maxPage = 25;
const day = 86_400_000;
const cursor = z
  .object({
    created: z.iso.datetime({ precision: 3 }),
    id: z.guid(),
    as_of: z.iso.datetime({ precision: 3 }),
  })
  .strict();
export const auditList = z
  .object({
    action: z.literal('audit'),
    mode: z.enum(['history', 'exceptions']),
    after: cursor.optional(),
  })
  .strict();
export const auditLookup = z.object({ action: z.literal('audit_receipt'), request_id: z.guid() }).strict();

type Scope = 'selected' | 'filtered' | 'all';
type Receipt = {
  _id: string;
  operator?: string;
  created: Date;
  expires_at: Date;
  completed?: Date;
  submitted?: Date;
  reviewed?: Date;
  reviewer?: string;
  decision?: 'approved' | 'rejected';
  operation: 'grant' | 'deduct';
  scope: Scope;
  amount: number;
  total: number;
  state: 'preview' | 'completed';
  rows: { skip: string | null }[];
  preview_only: boolean;
  policyVersion?: string;
  reversalOf?: string;
  directRequest?: string;
  settlementRefused?: Refusal;
};
export const settlementRefusals = [
  'preview_expired',
  'independent_approval_required',
  'all_deductions_preview_only',
  'daily_coin_budget_exceeded',
  'stale_preview',
  'no_eligible_users',
  'reversal_not_safe',
  'reversal_unavailable',
  'request_id_conflict',
] as const;
export type Refusal = (typeof settlementRefusals)[number];
type Step =
  | 'previewed'
  | 'submitted'
  | 'approved'
  | 'rejected'
  | 'settled'
  | 'direct_adjustment'
  | 'settlement_refused';
type Previous = 'none' | 'preview' | 'awaiting_review' | 'approved';
type Result = ReturnType<typeof summarize>;
type Event = {
  _id: string;
  request_id: string;
  author: string;
  at: Date;
  step: Step;
  actor: string;
  previous: Previous;
  code?: Refusal;
  result: Result;
};

function summarize(receipt: Receipt, asOf: Date) {
  const skipped = { no_wallet: 0, insufficient_coins: 0, other: 0 };
  for (const row of receipt.rows) {
    if (row.skip === 'no_wallet' || row.skip === 'insufficient_coins') skipped[row.skip]++;
    else if (row.skip) skipped.other++;
  }
  const planned = receipt.rows.length;
  const skippedCount = skipped.no_wallet + skipped.insufficient_coins + skipped.other;
  const eligible = planned - skippedCount;
  const completed = receipt.state === 'completed';
  const exceptions: string[] = [];
  if (skippedCount) exceptions.push('skipped_recipients');
  if (!eligible) exceptions.push('no_eligible_wallets');
  if (!completed && receipt.expires_at <= asOf) exceptions.push('expired_preview');
  if (receipt.preview_only) exceptions.push('preview_only');
  if (receipt.decision === 'rejected') exceptions.push('rejected_review');
  if (receipt.settlementRefused) exceptions.push('settlement_refused');
  return {
    request_id: receipt._id,
    author: receipt.operator ?? 'owner',
    created_at: receipt.created,
    expires_at: receipt.expires_at,
    completed_at: receipt.completed ?? null,
    scope: receipt.scope,
    operation: receipt.operation,
    amount: receipt.amount,
    reversal_of: receipt.reversalOf ?? null,
    direct_request: receipt.directRequest ?? null,
    policy_version: receipt.policyVersion ?? null,
    state: receipt.state,
    decision: receipt.decision ?? null,
    planned,
    eligible,
    applied: completed ? eligible : 0,
    unapplied: completed ? 0 : eligible,
    skipped: skippedCount,
    skip_reasons: skipped,
    net_coins: completed ? (receipt.operation === 'grant' ? receipt.total : -receipt.total) : 0,
    exceptions,
  };
}

function event(
  receipt: Receipt,
  step: Step,
  actor: string,
  at: Date,
  previous: Previous,
  code?: Refusal,
): Event {
  return {
    _id: receipt._id + ':' + step + (code ? ':' + code : ''),
    request_id: receipt._id,
    author: receipt.operator ?? 'owner',
    actor,
    step,
    at,
    previous,
    ...(code && { code }),
    result: summarize(receipt, at),
  };
}

const receiptStore = (db: Db) => db.collection<Receipt>('controller_coin_batches');
const eventStore = (db: Db) => db.collection<Event>('controller_coin_audit');

export async function ensureCoinAuditIndexes(db: Db) {
  const receipts = receiptStore(db);
  await receipts.createIndex({ created: -1, _id: -1 }, { name: 'controller_audit_recent' });
  await receipts.createIndex({ operator: 1, created: -1, _id: -1 }, { name: 'controller_audit_author' });
}

export async function appendCoinAudit(
  db: Db,
  session: ClientSession,
  receipt: Receipt,
  step: Step,
  actor: Operator,
  at: Date,
  previous: Previous,
) {
  await eventStore(db).insertOne(event(receipt, step, actor.id, at, previous), { session });
}

export async function recordCoinRefusal(
  db: Db,
  session: ClientSession,
  id: string,
  actor: Operator,
  code: Refusal,
  at: Date,
) {
  const store = receiptStore(db);
  const receipt = await store.findOne({ _id: id }, { session });
  if (!receipt || receipt.state !== 'preview' || (receipt.operator ?? 'owner') !== actor.id) return;
  const row = event(
    { ...receipt, settlementRefused: code },
    'settlement_refused',
    actor.id,
    at,
    receipt.decision === 'approved' ? 'approved' : receipt.submitted ? 'awaiting_review' : 'preview',
    code,
  );
  if (await eventStore(db).findOne({ _id: row._id }, { session, projection: { _id: 1 } })) return;
  await eventStore(db).insertOne(row, { session });
  await store.updateOne({ _id: id, state: 'preview' }, { $set: { settlementRefused: code } }, { session });
}

const summaryProjection = {
  _id: 1,
  operator: 1,
  created: 1,
  expires_at: 1,
  completed: 1,
  submitted: 1,
  reviewed: 1,
  reviewer: 1,
  decision: 1,
  operation: 1,
  scope: 1,
  amount: 1,
  total: 1,
  state: 1,
  'rows.skip': 1,
  preview_only: 1,
  policyVersion: 1,
  reversalOf: 1,
  directRequest: 1,
  settlementRefused: 1,
} as const;

export async function listCoinAudit(db: Db, actor: Operator, input: z.infer<typeof auditList>) {
  const now = Date.now();
  const asOf = input.after ? new Date(input.after.as_of) : new Date(now);
  const from = new Date(+asOf - 30 * day);
  const filters: Filter<Receipt>[] = [{ created: { $gte: from, $lte: asOf } }];
  if (+asOf > now || +asOf < now - 15 * 60_000) throw httpError('audit_cursor_expired', 409);
  if (actor.role !== 'owner') filters.push({ operator: actor.id });
  if (input.after) {
    const created = new Date(input.after.created);
    if (created < from || created > asOf) throw httpError('invalid_cursor', 409);
    filters.push({ $or: [{ created: { $lt: created } }, { created, _id: { $lt: input.after.id } }] });
  }
  if (input.mode === 'exceptions') {
    filters.push({
      $or: [
        { 'rows.skip': { $type: 'string' } },
        { 'rows.0': { $exists: false } },
        { state: 'preview', expires_at: { $lte: asOf } },
        { preview_only: true },
        { decision: 'rejected' },
        { settlementRefused: { $exists: true } },
      ],
    });
  }
  const rows = await receiptStore(db)
    .find({ $and: filters }, { projection: summaryProjection, maxTimeMS: 5000 })
    .sort({ created: -1, _id: -1 })
    .limit(maxPage + 1)
    .toArray();
  const last = rows[maxPage - 1];
  return {
    rows: rows.slice(0, maxPage).map((row) => summarize(row, asOf)),
    as_of: asOf,
    from,
    next:
      rows.length > maxPage
        ? {
            created: last.created.toISOString(),
            id: last._id,
            as_of: asOf.toISOString(),
          }
        : null,
  };
}

export async function readCoinAudit(db: Db, session: ClientSession, actor: Operator, id: string) {
  const now = new Date();
  const permission = actor.role === 'owner' ? {} : { author: actor.id };
  const receipt = await receiptStore(db).findOne(
    {
      _id: id,
      ...(actor.role === 'owner' ? {} : { operator: actor.id }),
    },
    { session, projection: summaryProjection, maxTimeMS: 5000 },
  );
  // Fixed-format event IDs keep one batch contiguous in the primary index.
  const events = await eventStore(db)
    .find(
      { _id: { $gte: id + ':', $lt: id + ';' }, ...permission },
      {
        session,
        maxTimeMS: 5000,
      },
    )
    .limit(20)
    .toArray();
  if (!receipt && !events.length) throw httpError('audit_receipt_not_found', 409);
  const storedSteps = new Set(events.map((row) => row.step));
  const timeline = events.map(({ _id: _eventId, ...row }) => ({ ...row, source: 'event' as const }));
  // Older receipts have recorded timestamps. Present those as evidence with
  // fewer fields and no invented actor, transition or outcome.
  const fromReceipt: { step: Step; at: Date; actor: string | null; source: 'receipt' }[] = [];
  function checkpoint(step: Step, at: Date | undefined, operator: string | null) {
    if (at && !storedSteps.has(step)) fromReceipt.push({ step, at, actor: operator, source: 'receipt' });
  }
  if (receipt) {
    const author = receipt.operator ?? 'owner';
    if (receipt.directRequest) checkpoint('direct_adjustment', receipt.completed, author);
    else {
      checkpoint('previewed', receipt.created, author);
      checkpoint('submitted', receipt.submitted, author);
      if (receipt.decision) checkpoint(receipt.decision, receipt.reviewed, receipt.reviewer ?? null);
      checkpoint('settled', receipt.completed, author);
    }
  }
  // Wall clock ties do not establish order. Use the known lifecycle for ties.
  const order: Step[] = [
    'previewed',
    'submitted',
    'approved',
    'rejected',
    'settlement_refused',
    'settled',
    'direct_adjustment',
  ];
  const ordered = [...timeline, ...fromReceipt].sort(
    (a, b) => +a.at - +b.at || order.indexOf(a.step) - order.indexOf(b.step),
  );
  const saved = [...events].sort((a, b) => +b.at - +a.at || order.indexOf(b.step) - order.indexOf(a.step))[0];
  return {
    as_of: now,
    receipt: receipt ? summarize(receipt, now) : saved.result,
    source: receipt ? 'receipt' : 'retained_events',
    events: ordered,
  };
}
