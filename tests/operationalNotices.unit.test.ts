import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  canResolveOperationalState,
  emptyOperationalState,
  evaluateOperationalVisibility,
  operationalNoticeCommand,
  operationalNoticeQuery,
} from '../src/lib/operationalNotices.js';

test('evaluateOperationalVisibility enforces exact UTC window boundaries', () => {
  const base = emptyOperationalState('sync');
  assert.deepEqual(evaluateOperationalVisibility(base, new Date('2026-12-25T00:00:00.000Z')), {
    visible: false,
    phase: 'none',
  });

  const maint = {
    kind: 'maintenance' as const,
    surface: 'sync' as const,
    title: 'Planned sync maintenance',
    message: 'Local saves continue normally.',
    severity: 'warning' as const,
    announce_at: '2026-12-25T01:00:00.000Z',
    starts_at: '2026-12-25T02:00:00.000Z',
    ends_at: '2026-12-25T04:00:00.000Z',
  };
  assert.deepEqual(evaluateOperationalVisibility(maint, new Date('2026-12-25T00:59:59.999Z')), {
    visible: false,
    phase: 'before_window',
  });
  assert.deepEqual(evaluateOperationalVisibility(maint, new Date('2026-12-25T01:00:00.000Z')), {
    visible: true,
    phase: 'scheduled',
  });
  assert.deepEqual(evaluateOperationalVisibility(maint, new Date('2026-12-25T01:59:59.999Z')), {
    visible: true,
    phase: 'scheduled',
  });
  assert.deepEqual(evaluateOperationalVisibility(maint, new Date('2026-12-25T02:00:00.000Z')), {
    visible: true,
    phase: 'active',
  });
  assert.deepEqual(evaluateOperationalVisibility(maint, new Date('2026-12-25T03:59:59.999Z')), {
    visible: true,
    phase: 'active',
  });
  assert.deepEqual(evaluateOperationalVisibility(maint, new Date('2026-12-25T04:00:00.000Z')), {
    visible: false,
    phase: 'expired',
  });

  const openIncident = {
    kind: 'incident' as const,
    surface: 'web' as const,
    title: 'Sync latency',
    message: 'Edits stay saved locally.',
    severity: 'critical' as const,
    announce_at: null,
    starts_at: '2026-12-25T02:00:00.000Z',
    ends_at: null,
  };
  assert.deepEqual(evaluateOperationalVisibility(openIncident, new Date('2026-12-25T01:59:59.999Z')), {
    visible: false,
    phase: 'before_window',
  });
  assert.deepEqual(evaluateOperationalVisibility(openIncident, new Date('2026-12-25T02:00:00.000Z')), {
    visible: true,
    phase: 'active',
  });
  assert.deepEqual(evaluateOperationalVisibility(openIncident, new Date('2027-01-01T00:00:00.000Z')), {
    visible: true,
    phase: 'active',
  });

  const resolved = {
    kind: 'resolved' as const,
    surface: 'web' as const,
    title: 'Service restored',
    message: 'Queued sync retries are processing.',
    severity: 'info' as const,
    announce_at: null,
    starts_at: '2026-12-25T03:00:00.000Z',
    ends_at: '2026-12-26T03:00:00.000Z',
  };
  assert.deepEqual(evaluateOperationalVisibility(resolved, new Date('2026-12-25T03:00:00.000Z')), {
    visible: true,
    phase: 'resolved',
  });
  assert.deepEqual(evaluateOperationalVisibility(resolved, new Date('2026-12-26T03:00:00.000Z')), {
    visible: false,
    phase: 'expired',
  });
});

test('operationalNoticeCommand validates strict UTC ISO, plain text, and target surfaces', () => {
  const valid = operationalNoticeCommand.parse({
    action: 'schedule',
    request_id: randomUUID(),
    surface: 'sync',
    expected_revision: 0,
    title: '  Scheduled window  ',
    message: 'Keep notes saved locally.',
    starts_at: '2026-12-25T02:00:00Z',
    ends_at: '2026-12-25T04:00:00.000Z',
  });
  assert.equal(valid.action, 'schedule');
  assert.equal(valid.title, 'Scheduled window');
  assert.equal(valid.severity, 'warning');

  assert.throws(() => operationalNoticeCommand.parse({
    action: 'schedule',
    request_id: randomUUID(),
    surface: 'sync',
    expected_revision: 0,
    title: 'Offset rejected',
    message: 'Should use UTC Z only.',
    starts_at: '2026-12-25T02:00:00+05:30',
    ends_at: '2026-12-25T04:00:00Z',
  }));
  assert.throws(() => operationalNoticeCommand.parse({
    action: 'publish_incident',
    request_id: randomUUID(),
    surface: 'sync',
    expected_revision: 0,
    title: 'Bad\0text',
    message: 'NUL rejected.',
  }));
  assert.throws(() => operationalNoticeCommand.parse({
    action: 'read',
    surface: 'unknown',
  }));
  assert.throws(() => operationalNoticeCommand.parse({
    action: 'rollback',
    request_id: randomUUID(),
    surface: 'sync',
    expected_revision: 2,
    target_revision: 0,
  }));
  assert.deepEqual(operationalNoticeQuery.parse({}), {});
  assert.deepEqual(operationalNoticeQuery.parse({ surface: 'android' }), { surface: 'android' });
  assert.throws(() => operationalNoticeQuery.parse({ surface: 'ios_invalid' }));
});

test('canResolveOperationalState enforces exact maintenance start boundary', () => {
  const maint = {
    kind: 'maintenance' as const,
    surface: 'sync' as const,
    title: 'Planned maintenance',
    message: 'Starts at 02:00 UTC.',
    severity: 'warning' as const,
    announce_at: '2026-12-25T01:00:00.000Z',
    starts_at: '2026-12-25T02:00:00.000Z',
    ends_at: '2026-12-25T04:00:00.000Z',
  };
  assert.deepEqual(canResolveOperationalState(maint, new Date('2026-12-25T01:59:59.999Z')), {
    ok: false,
    error: 'maintenance_not_started',
  });
  assert.deepEqual(canResolveOperationalState(maint, new Date('2026-12-25T02:00:00.000Z')), { ok: true });
  assert.deepEqual(canResolveOperationalState({ ...maint, starts_at: null }, new Date('2026-12-25T02:00:00.000Z')), {
    ok: false,
    error: 'maintenance_not_started',
  });
  assert.deepEqual(canResolveOperationalState({ ...maint, kind: 'incident', starts_at: '2026-12-25T02:00:00.000Z', ends_at: null }, new Date('2026-12-25T02:00:00.000Z')), { ok: true });
  assert.deepEqual(canResolveOperationalState(emptyOperationalState('sync'), new Date('2026-12-25T02:00:00.000Z')), {
    ok: false,
    error: 'nothing_to_resolve',
  });
  assert.deepEqual(canResolveOperationalState({ ...maint, kind: 'resolved' }, new Date('2026-12-25T02:00:00.000Z')), {
    ok: false,
    error: 'nothing_to_resolve',
  });
});
