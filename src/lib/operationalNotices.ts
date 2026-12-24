import { createHash } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { appendOperatorEvent } from './controllerOperatorAudit.js';
import { httpError } from './httpError.js';
import type { Operator } from './operatorPolicy.js';

export const OPERATIONAL_SURFACES = ['all', 'sync', 'android', 'web', 'gateway', 'community'] as const;
export type OperationalSurface = (typeof OPERATIONAL_SURFACES)[number];
export const operationalSurface = z.enum(OPERATIONAL_SURFACES);
export const operationalSeverity = z.enum(['info', 'warning', 'critical']);
export type OperationalSeverity = z.output<typeof operationalSeverity>;
export type OperationalKind = 'none' | 'maintenance' | 'incident' | 'resolved';
export type OperationalPhase = 'none' | 'before_window' | 'scheduled' | 'active' | 'resolved' | 'expired';

const MAX_WINDOW_MS = 14 * 86_400_000;
const MAX_ANNOUNCE_LEAD_MS = 30 * 86_400_000;
const DEFAULT_RESOLVED_TTL_MS = 24 * 3_600_000;
const REVISION_LIMIT = 25;

const plainText = (max: number) =>
  z.string().trim().min(1).max(max).regex(/^[^\0]*$/);
const isoUtc = z.iso.datetime({ offset: false });
const revisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
const targetRevisionSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1);
const optionalReason = z.string().trim().min(1).max(300).regex(/^[^\0]*$/).optional();

export const operationalNoticeQuery = z.strictObject({
  surface: operationalSurface.optional(),
});

export const operationalNoticeCommand = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('read'),
    surface: operationalSurface,
  }),
  z.strictObject({
    action: z.literal('preview'),
    surface: operationalSurface,
    kind: z.enum(['maintenance', 'incident', 'resolved']),
    title: plainText(100),
    message: plainText(1000),
    severity: operationalSeverity.optional(),
    announce_at: isoUtc.optional(),
    starts_at: isoUtc.optional(),
    ends_at: isoUtc.nullable().optional(),
    at: isoUtc.optional(),
  }),
  z.strictObject({
    action: z.literal('schedule'),
    request_id: z.guid(),
    surface: operationalSurface,
    expected_revision: revisionSchema,
    title: plainText(100),
    message: plainText(1000),
    severity: operationalSeverity.default('warning'),
    announce_at: isoUtc.optional(),
    starts_at: isoUtc,
    ends_at: isoUtc,
    reason: optionalReason,
  }),
  z.strictObject({
    action: z.literal('publish_incident'),
    request_id: z.guid(),
    surface: operationalSurface,
    expected_revision: revisionSchema,
    title: plainText(100),
    message: plainText(1000),
    severity: z.enum(['warning', 'critical']).default('critical'),
    ends_at: isoUtc.nullable().optional(),
    reason: optionalReason,
  }),
  z.strictObject({
    action: z.literal('resolve'),
    request_id: z.guid(),
    surface: operationalSurface,
    expected_revision: revisionSchema,
    title: plainText(100),
    message: plainText(1000),
    ends_at: isoUtc.optional(),
    reason: optionalReason,
  }),
  z.strictObject({
    action: z.literal('clear'),
    request_id: z.guid(),
    surface: operationalSurface,
    expected_revision: revisionSchema,
    reason: optionalReason,
  }),
  z.strictObject({
    action: z.literal('rollback'),
    request_id: z.guid(),
    surface: operationalSurface,
    expected_revision: revisionSchema,
    target_revision: targetRevisionSchema,
    reason: optionalReason,
  }),
]);

export type OperationalNoticeCommand = z.output<typeof operationalNoticeCommand>;
export type OperationalNoticeWrite = Exclude<OperationalNoticeCommand, { action: 'read' | 'preview' }>;

export type OperationalNoticeState = {
  kind: OperationalKind;
  surface: OperationalSurface;
  title: string | null;
  message: string | null;
  severity: OperationalSeverity | null;
  announce_at: string | null;
  starts_at: string | null;
  ends_at: string | null;
};

type HeadDoc = {
  _id: OperationalSurface;
  revision: number;
  state: OperationalNoticeState;
  updatedAt: Date;
  updatedBy: string;
};

type RevisionDoc = {
  _id: string;
  surface: OperationalSurface;
  revision: number;
  action: OperationalNoticeWrite['action'];
  request_id: string;
  actor: string;
  at: Date;
  reason: string | null;
  restored_from_revision: number | null;
  state: OperationalNoticeState;
};

type WriteResponse = {
  surface: OperationalSurface;
  revision: number;
  action: OperationalNoticeWrite['action'];
  restored_from_revision: number | null;
  current: OperationalNoticeState;
  visibility: { visible: boolean; phase: OperationalPhase };
  server_time: string;
  replayed?: true;
};

type ReceiptDoc = {
  _id: string;
  actor: string;
  digest: string;
  response: Omit<WriteResponse, 'replayed'>;
  at: Date;
};

const heads = (db: Db) => db.collection<HeadDoc>('operational_notices');
const revisions = (db: Db) => db.collection<RevisionDoc>('operational_notice_revisions');
const receipts = (db: Db) => db.collection<ReceiptDoc>('operational_notice_receipts');
const majority = { writeConcern: { w: 'majority' as const } };

export class PublishingPausedError extends Error {
  constructor() {
    super('publishing_paused');
    this.name = 'PublishingPausedError';
  }
}

export function emptyOperationalState(surface: OperationalSurface): OperationalNoticeState {
  return {
    kind: 'none',
    surface,
    title: null,
    message: null,
    severity: null,
    announce_at: null,
    starts_at: null,
    ends_at: null,
  };
}

export function evaluateOperationalVisibility(
  state: OperationalNoticeState,
  now: Date,
): { visible: boolean; phase: OperationalPhase } {
  if (state.kind === 'none') return { visible: false, phase: 'none' };
  const nowMs = now.getTime();
  const startsMs = state.starts_at ? Date.parse(state.starts_at) : NaN;
  if (!Number.isFinite(startsMs)) return { visible: false, phase: 'none' };
  const endsMs = state.ends_at ? Date.parse(state.ends_at) : null;
  if (endsMs !== null && !Number.isFinite(endsMs)) return { visible: false, phase: 'expired' };
  if (endsMs !== null && nowMs >= endsMs) return { visible: false, phase: 'expired' };

  if (state.kind === 'maintenance') {
    const announceMs = state.announce_at ? Date.parse(state.announce_at) : startsMs;
    if (!Number.isFinite(announceMs) || nowMs < announceMs) {
      return { visible: false, phase: 'before_window' };
    }
    if (nowMs < startsMs) return { visible: true, phase: 'scheduled' };
    return { visible: true, phase: 'active' };
  }

  if (state.kind === 'incident') {
    if (nowMs < startsMs) return { visible: false, phase: 'before_window' };
    return { visible: true, phase: 'active' };
  }

  if (nowMs < startsMs) return { visible: false, phase: 'before_window' };
  return { visible: true, phase: 'resolved' };
}

export function canResolveOperationalState(
  state: OperationalNoticeState,
  now: Date,
): { ok: true } | { ok: false; error: 'nothing_to_resolve' | 'maintenance_not_started' } {
  if (state.kind === 'incident') return { ok: true };
  if (state.kind !== 'maintenance') return { ok: false, error: 'nothing_to_resolve' };
  const startsMs = state.starts_at ? Date.parse(state.starts_at) : NaN;
  if (!Number.isFinite(startsMs) || now.getTime() < startsMs) {
    return { ok: false, error: 'maintenance_not_started' };
  }
  return { ok: true };
}

function defaultSeverity(kind: 'maintenance' | 'incident' | 'resolved'): OperationalSeverity {
  if (kind === 'incident') return 'critical';
  if (kind === 'maintenance') return 'warning';
  return 'info';
}

function parseUtcMs(value: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw httpError('invalid_operational_window', 409);
  return ms;
}

function buildStateFromDraft(
  draft: {
    surface: OperationalSurface;
    kind: 'maintenance' | 'incident' | 'resolved';
    title: string;
    message: string;
    severity?: OperationalSeverity;
    announce_at?: string;
    starts_at?: string;
    ends_at?: string | null;
  },
  serverNow: Date,
  options: { requireFutureEnd: boolean },
): OperationalNoticeState {
  const nowMs = serverNow.getTime();
  if (draft.kind === 'maintenance') {
    if (!draft.starts_at || !draft.ends_at) throw httpError('invalid_operational_window', 409);
    const startsMs = parseUtcMs(draft.starts_at);
    const endsMs = parseUtcMs(draft.ends_at);
    const announceMs = draft.announce_at ? parseUtcMs(draft.announce_at) : startsMs;
    if (endsMs <= startsMs || endsMs - startsMs > MAX_WINDOW_MS) {
      throw httpError('invalid_operational_window', 409);
    }
    if (announceMs > startsMs || startsMs - announceMs > MAX_ANNOUNCE_LEAD_MS) {
      throw httpError('invalid_operational_window', 409);
    }
    if (options.requireFutureEnd && endsMs <= nowMs) {
      throw httpError('invalid_operational_window', 409);
    }
    return {
      kind: 'maintenance',
      surface: draft.surface,
      title: draft.title,
      message: draft.message,
      severity: draft.severity ?? defaultSeverity('maintenance'),
      announce_at: new Date(announceMs).toISOString(),
      starts_at: new Date(startsMs).toISOString(),
      ends_at: new Date(endsMs).toISOString(),
    };
  }

  if (draft.kind === 'incident') {
    const startsMs = options.requireFutureEnd ? nowMs : (draft.starts_at ? parseUtcMs(draft.starts_at) : nowMs);
    const endsMs = draft.ends_at ? parseUtcMs(draft.ends_at) : null;
    if (endsMs !== null && (endsMs <= startsMs || endsMs - startsMs > MAX_WINDOW_MS)) {
      throw httpError('invalid_operational_window', 409);
    }
    if (options.requireFutureEnd && endsMs !== null && endsMs <= nowMs) {
      throw httpError('invalid_operational_window', 409);
    }
    return {
      kind: 'incident',
      surface: draft.surface,
      title: draft.title,
      message: draft.message,
      severity: draft.severity === 'warning' ? 'warning' : 'critical',
      announce_at: null,
      starts_at: new Date(startsMs).toISOString(),
      ends_at: endsMs !== null ? new Date(endsMs).toISOString() : null,
    };
  }

  const startsMs = options.requireFutureEnd ? nowMs : (draft.starts_at ? parseUtcMs(draft.starts_at) : nowMs);
  const endsMs = draft.ends_at ? parseUtcMs(draft.ends_at) : startsMs + DEFAULT_RESOLVED_TTL_MS;
  if (endsMs <= startsMs || endsMs - startsMs > MAX_WINDOW_MS) {
    throw httpError('invalid_operational_window', 409);
  }
  if (options.requireFutureEnd && endsMs <= nowMs) {
    throw httpError('invalid_operational_window', 409);
  }
  return {
    kind: 'resolved',
    surface: draft.surface,
    title: draft.title,
    message: draft.message,
    severity: 'info',
    announce_at: null,
    starts_at: new Date(startsMs).toISOString(),
    ends_at: new Date(endsMs).toISOString(),
  };
}

function commandDigest(command: OperationalNoticeWrite): string {
  const canonical = JSON.stringify({
    action: command.action,
    surface: command.surface,
    expected_revision: command.expected_revision,
    title: 'title' in command ? command.title : null,
    message: 'message' in command ? command.message : null,
    severity: 'severity' in command ? command.severity : null,
    announce_at: 'announce_at' in command ? (command.announce_at ?? null) : null,
    starts_at: 'starts_at' in command ? (command.starts_at ?? null) : null,
    ends_at: 'ends_at' in command ? (command.ends_at ?? null) : null,
    target_revision: 'target_revision' in command ? command.target_revision : null,
    reason: command.reason ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function wireRevision(row: RevisionDoc) {
  return {
    surface: row.surface,
    revision: row.revision,
    action: row.action,
    actor: row.actor,
    at: row.at.toISOString(),
    reason: row.reason,
    restored_from_revision: row.restored_from_revision,
    state: row.state,
  };
}

function auditAction(action: OperationalNoticeWrite['action']) {
  switch (action) {
    case 'schedule': return 'operational_notice_scheduled' as const;
    case 'publish_incident': return 'operational_notice_incident' as const;
    case 'resolve': return 'operational_notice_resolved' as const;
    case 'clear': return 'operational_notice_cleared' as const;
    case 'rollback': return 'operational_notice_rolled_back' as const;
  }
}

export async function readOperationalNotice(db: Db, surface: OperationalSurface, now = new Date()) {
  const [head, history] = await Promise.all([
    heads(db).findOne({ _id: surface }),
    revisions(db)
      .find({ surface })
      .sort({ revision: -1 })
      .limit(REVISION_LIMIT)
      .toArray(),
  ]);
  const current = head?.state ?? emptyOperationalState(surface);
  return {
    surface,
    revision: head?.revision ?? 0,
    current,
    visibility: evaluateOperationalVisibility(current, now),
    revisions: history.map(wireRevision),
    server_time: now.toISOString(),
  };
}

export async function listPublicOperationalNotices(
  db: Db,
  surface?: OperationalSurface,
  now = new Date(),
) {
  const filter = surface && surface !== 'all'
    ? { _id: { $in: [surface, 'all'] as OperationalSurface[] } }
    : {};
  const docs = await heads(db).find(filter).toArray();
  const severityRank: Record<OperationalSeverity, number> = { critical: 0, warning: 1, info: 2 };
  const phaseRank: Record<OperationalPhase, number> = {
    active: 0,
    scheduled: 1,
    resolved: 2,
    before_window: 3,
    expired: 4,
    none: 5,
  };
  const notices = docs
    .map((doc) => {
      const visibility = evaluateOperationalVisibility(doc.state, now);
      return { doc, visibility };
    })
    .filter(({ visibility }) => visibility.visible)
    .sort((a, b) => {
      const phaseDiff = phaseRank[a.visibility.phase] - phaseRank[b.visibility.phase];
      if (phaseDiff !== 0) return phaseDiff;
      const sevDiff =
        severityRank[a.doc.state.severity ?? 'info'] - severityRank[b.doc.state.severity ?? 'info'];
      if (sevDiff !== 0) return sevDiff;
      return (b.doc.state.starts_at ?? '').localeCompare(a.doc.state.starts_at ?? '') ||
        a.doc._id.localeCompare(b.doc._id);
    })
    .map(({ doc, visibility }) => ({
      surface: doc._id,
      revision: doc.revision,
      kind: doc.state.kind,
      phase: visibility.phase,
      severity: doc.state.severity ?? 'info',
      title: doc.state.title ?? '',
      message: doc.state.message ?? '',
      announce_at: doc.state.announce_at,
      starts_at: doc.state.starts_at,
      ends_at: doc.state.ends_at,
      informational: true as const,
      channel: 'in_app_operational' as const,
    }));

  return {
    server_time: now.toISOString(),
    notices,
  };
}

function isPublishingBlocked(action: OperationalNoticeWrite['action'], targetKind: OperationalKind): boolean {
  if (action === 'schedule' || action === 'publish_incident') return true;
  if (action === 'rollback' && (targetKind === 'maintenance' || targetKind === 'incident')) return true;
  return false;
}

async function applyWrite(
  db: Db,
  session: ClientSession,
  command: OperationalNoticeWrite,
  actor: Operator,
  publishingPaused: boolean,
  serverNow: Date,
): Promise<WriteResponse> {
  const digest = commandDigest(command);
  const existing = await receipts(db).findOne({ _id: command.request_id }, { session });
  if (existing) {
    if (existing.actor !== actor.id || existing.digest !== digest) {
      throw httpError('request_id_conflict', 409);
    }
    return { ...existing.response, replayed: true };
  }

  if (publishingPaused && (command.action === 'schedule' || command.action === 'publish_incident')) {
    throw new PublishingPausedError();
  }

  const head = await heads(db).findOne({ _id: command.surface }, { session });
  const currentRevision = head?.revision ?? 0;
  const currentState = head?.state ?? emptyOperationalState(command.surface);
  if (command.expected_revision !== currentRevision) {
    throw httpError('operational_notice_revision_conflict', 409);
  }

  let nextState: OperationalNoticeState;
  let restoredFrom: number | null = null;
  if (command.action === 'schedule') {
    if (publishingPaused) throw new PublishingPausedError();
    nextState = buildStateFromDraft({ ...command, kind: 'maintenance' }, serverNow, { requireFutureEnd: true });
  } else if (command.action === 'publish_incident') {
    if (publishingPaused) throw new PublishingPausedError();
    nextState = buildStateFromDraft({ ...command, kind: 'incident' }, serverNow, { requireFutureEnd: true });
  } else if (command.action === 'resolve') {
    const allowed = canResolveOperationalState(currentState, serverNow);
    if (!allowed.ok) throw httpError(allowed.error, 409);
    nextState = buildStateFromDraft({ ...command, kind: 'resolved' }, serverNow, { requireFutureEnd: true });
  } else if (command.action === 'clear') {
    if (currentState.kind === 'none') throw httpError('nothing_to_clear', 409);
    nextState = emptyOperationalState(command.surface);
  } else {
    if (command.target_revision >= currentRevision) {
      throw httpError('invalid_rollback_target', 409);
    }
    const target = await revisions(db).findOne(
      { _id: `${command.surface}:${command.target_revision}` },
      { session },
    );
    if (!target) throw httpError('operational_notice_not_found', 409);
    if (publishingPaused && isPublishingBlocked('rollback', target.state.kind)) {
      throw new PublishingPausedError();
    }
    nextState = { ...target.state, surface: command.surface };
    restoredFrom = target.revision;
  }

  const nextRevision = currentRevision + 1;
  const revisionDoc: RevisionDoc = {
    _id: `${command.surface}:${nextRevision}`,
    surface: command.surface,
    revision: nextRevision,
    action: command.action,
    request_id: command.request_id,
    actor: actor.id,
    at: serverNow,
    reason: command.reason ?? null,
    restored_from_revision: restoredFrom,
    state: nextState,
  };
  await revisions(db).insertOne(revisionDoc, { session });

  if (command.expected_revision === 0) {
    await heads(db).insertOne(
      { _id: command.surface, revision: nextRevision, state: nextState, updatedAt: serverNow, updatedBy: actor.id },
      { session },
    );
  } else {
    const updated = await heads(db).updateOne(
      { _id: command.surface, revision: command.expected_revision },
      { $set: { revision: nextRevision, state: nextState, updatedAt: serverNow, updatedBy: actor.id } },
      { session },
    );
    if (updated.matchedCount !== 1) throw httpError('operational_notice_revision_conflict', 409);
  }

  const response: Omit<WriteResponse, 'replayed'> = {
    surface: command.surface,
    revision: nextRevision,
    action: command.action,
    restored_from_revision: restoredFrom,
    current: nextState,
    visibility: evaluateOperationalVisibility(nextState, serverNow),
    server_time: serverNow.toISOString(),
  };

  await receipts(db).insertOne(
    { _id: command.request_id, actor: actor.id, digest, response, at: serverNow },
    { session },
  );

  await appendOperatorEvent(
    db,
    session,
    actor.id,
    {
      kind: 'notification',
      action: auditAction(command.action),
      scope: command.surface,
      facts: {
        surface: command.surface,
        previous_kind: currentState.kind,
        next_kind: nextState.kind,
        revision: nextRevision,
        restored_from_revision: restoredFrom,
      },
    },
    command.request_id,
    serverNow,
  );

  return response;
}

export async function manageOperationalNotices(
  db: Db,
  command: OperationalNoticeCommand,
  actor: Operator,
  publishingPaused: boolean,
  serverNow = new Date(),
) {
  if (command.action === 'read') return readOperationalNotice(db, command.surface, serverNow);
  if (command.action === 'preview') {
    const preview = buildStateFromDraft(command, serverNow, { requireFutureEnd: false });
    const evalTime = command.at ? new Date(parseUtcMs(command.at)) : serverNow;
    return {
      surface: command.surface,
      preview,
      visibility: evaluateOperationalVisibility(preview, evalTime),
      evaluated_at: evalTime.toISOString(),
      server_time: serverNow.toISOString(),
    };
  }

  try {
    const { withTransaction } = await import('../db/mongo.js');
    return await withTransaction(
      (session) => applyWrite(db, session, command, actor, publishingPaused, serverNow),
      { readConcern: { level: 'snapshot' }, ...majority },
    );
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const committed = await receipts(db).findOne({ _id: command.request_id });
      if (committed) {
        if (committed.actor === actor.id && committed.digest === commandDigest(command)) {
          return { ...committed.response, replayed: true as const };
        }
        throw httpError('request_id_conflict', 409);
      }
      throw httpError('operational_notice_revision_conflict', 409);
    }
    throw error;
  }
}
