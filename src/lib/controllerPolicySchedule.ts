import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { policy, policySnapshot } from './controllerPolicy.js';
import { economyConfiguration, type EconomyConfiguration } from './energyPolicy.js';
import { auditGuid } from './controllerOperatorAudit.js';
import { httpError } from './httpError.js';
import type { Operator } from './operatorPolicy.js';

const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
const version = z.string().regex(/^[a-f0-9]{16}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/).refine(value => value !== '0'.repeat(40));
const instant = z.iso.datetime({ precision: 3 });
const proposal = {
  daily_grant: z.number().int().positive().optional(),
  configuration: economyConfiguration.optional(),
  app_evidence: commit,
  web_evidence: commit,
};
const change = { request_id: auditGuid, revision, active_version: version };
export const policyScheduleSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), before: revision.optional() }).strict(),
  z.object({ action: z.literal('validate'), active_version: version, ...proposal }).strict(),
  z.object({ action: z.literal('schedule'), ...change, ...proposal, planned_at: instant }).strict(),
  z.object({ action: z.literal('schedule_rollback'), ...change, planned_at: instant }).strict(),
  z.object({ action: z.literal('cancel'), ...change }).strict(),
  z.object({ action: z.literal('record_deployment'), ...change }).strict(),
]).refine(input => (input.action !== 'validate' && input.action !== 'schedule') ||
  (input.configuration === undefined) !== (input.daily_grant === undefined));
type Input = z.infer<typeof policyScheduleSchema>;
type Change = Exclude<Input, { action: 'list' | 'validate' }>;
type Policy = ReturnType<typeof policy>;
type Plan = {
  id: string;
  planned_at: string;
  from: Policy;
  to: Policy;
  app_evidence: string;
  web_evidence: string;
  rollback_of: string | null;
};
type Head = { _id: string; revision: number; pending: Plan | null; last_deployed: Plan | null };
type Event = { _id: number; actor: string; at: Date; command: Change; plan: Plan };
const heads = (db: Db) => db.collection<Head>('controller_policy_schedule');
const events = (db: Db) => db.collection<Event>('controller_policy_schedule_history');
const empty: Head = { _id: 'economy', revision: 0, pending: null, last_deployed: null };

export function validatePolicyProposal(input: {
  active_version: string;
  daily_grant?: number;
  configuration?: EconomyConfiguration;
}, active = policy()) {
  if (input.active_version !== active.version) throw httpError('policy_version_changed', 409);
  if (input.configuration !== undefined) {
    if (input.daily_grant !== undefined) throw httpError('invalid_policy', 409);
    const target = policySnapshot({ ...input.configuration, expiryActivation: active.expiryActivation });
    if (target.version === active.version) throw httpError('policy_unchanged', 409);
    return target;
  }
  if (input.daily_grant === undefined) throw httpError('invalid_policy', 409);
  if (input.daily_grant > active.energy.defaultEnergyCap) throw httpError('daily_grant_above_cap', 409);
  if (input.daily_grant === active.energy.dailyGrant) throw httpError('policy_unchanged', 409);
  return policySnapshot({
    energy: { ...active.energy, dailyGrant: input.daily_grant },
    tiers: active.tiers,
    expiryActivation: active.expiryActivation,
  });
}

function readiness(plan: Plan, active: Policy, now: Date) {
  if (active.version === plan.to.version) {
    return now.toISOString() >= plan.planned_at ? 'observed' : 'early';
  }
  if (active.version !== plan.from.version) return 'conflict';
  return now.toISOString() >= plan.planned_at ? 'ready' : 'scheduled';
}

export async function listPolicySchedule(db: Db, before?: number) {
  const active = policy();
  const now = new Date();
  const head = (await heads(db).findOne({ _id: 'economy' })) ?? empty;
  // Both history and head are committed together. Bound the page to the head
  // we read so a concurrent update cannot appear ahead of the displayed state.
  const rows = await events(db)
    .find({ _id: { $lte: head.revision, ...(before === undefined ? {} : { $lt: before }) } })
    .sort({ _id: -1 })
    .limit(11)
    .toArray();
  return {
    revision: head.revision,
    active,
    as_of: now.toISOString(),
    pending: head.pending ? { ...head.pending, status: readiness(head.pending, active, now) } : null,
    rollback: !head.pending && head.last_deployed?.to.version === active.version ? head.last_deployed : null,
    history: rows.slice(0, 10).map(({ _id, actor, at, command, plan }) => ({
      revision: _id, actor, at, action: command.action, request_id: command.request_id,
      active_version: command.active_version, plan,
    })),
    next: rows.length === 11 ? rows[9]._id : null,
  };
}

export async function changePolicySchedule(
  db: Db, session: ClientSession, input: Change, actor: Operator, now = new Date(), active = policy(),
) {
  const next = input.revision + 1;
  const prior = await events(db).findOne({ _id: next }, { session });
  if (prior) {
    if (prior.actor === actor.id && isDeepStrictEqual(prior.command, input)) {
      return { revision: next, plan_id: prior.plan.id };
    }
    throw httpError('policy_schedule_changed', 409);
  }
  const head = (await heads(db).findOne({ _id: 'economy' }, { session })) ?? empty;
  if (head.revision !== input.revision) throw httpError('policy_schedule_changed', 409);
  if (active.version !== input.active_version) throw httpError('policy_version_changed', 409);

  let plan: Plan;
  let pending = head.pending;
  let lastDeployed = head.last_deployed;
  if (input.action === 'schedule' || input.action === 'schedule_rollback') {
    if (pending) throw httpError('policy_schedule_exists', 409);
    const delay = Date.parse(input.planned_at) - now.getTime();
    if (!Number.isFinite(delay) || new Date(input.planned_at).toISOString() !== input.planned_at ||
        delay <= 0 || delay > 90 * 86_400_000)
      throw httpError('policy_time_out_of_range', 409);
    if (input.action === 'schedule') {
      plan = {
        id: randomUUID(), planned_at: input.planned_at, from: active,
        to: validatePolicyProposal(input, active), app_evidence: input.app_evidence,
        web_evidence: input.web_evidence, rollback_of: null,
      };
    } else {
      if (!lastDeployed || lastDeployed.to.version !== active.version)
        throw httpError('policy_rollback_unavailable', 409);
      plan = {
        id: randomUUID(), planned_at: input.planned_at, from: active, to: lastDeployed.from,
        app_evidence: lastDeployed.app_evidence, web_evidence: lastDeployed.web_evidence,
        rollback_of: lastDeployed.id,
      };
    }
    pending = plan;
  } else {
    if (!pending) throw httpError('policy_schedule_changed', 409);
    plan = pending;
    const status = readiness(plan, active, now);
    if (input.action === 'cancel') {
      if (status === 'early' || status === 'observed') throw httpError('policy_already_deployed', 409);
    } else {
      if (status !== 'observed') throw httpError('policy_deployment_unconfirmed', 409);
      lastDeployed = plan;
    }
    pending = null;
  }
  const result = await heads(db).updateOne(
    { _id: head._id, revision: head.revision },
    { $set: { revision: next, pending, last_deployed: lastDeployed } },
    { upsert: head === empty, session },
  );
  if (!result.matchedCount && !result.upsertedCount) throw httpError('policy_schedule_changed', 409);
  await events(db).insertOne({ _id: next, actor: actor.id, at: now, command: input, plan }, { session });
  return { revision: next, plan_id: plan.id };
}
