import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DomainError,
  buildJunctionConfig,
  decideWhileGreen,
  parseTelemetryEvent,
  scorePhases,
  type JunctionState,
} from '../src/domain/index.ts';
import { Harness } from './helpers.ts';

const valid = {
  event_id: 'e-1',
  junction_id: 'J1',
  event_type: 'VEHICLE_ARRIVED',
  vehicle_id: 'v-1',
  vehicle_type: 'TRUCK',
  direction: 'NORTH',
  sequence_no: 1,
  timestamp: '2026-12-06T10:00:00Z',
};

describe('telemetry validation', () => {
  test('accepts a well-formed event', () => {
    assert.equal(parseTelemetryEvent(valid).vehicle_id, 'v-1');
  });
  for (const [field, value] of [
    ['event_id', ''],
    ['vehicle_type', 'BICYCLE'],
    ['direction', 'UP'],
    ['sequence_no', -1],
    ['sequence_no', 1.5],
    ['sequence_no', '3'],
    ['timestamp', 'yesterday'],
    ['timestamp', '2026-12-06T10:00:00'], // no timezone
    ['event_type', 'VEHICLE_TELEPORTED'],
  ] as const) {
    test(`rejects ${field}=${JSON.stringify(value)}`, () => {
      assert.throws(() => parseTelemetryEvent({ ...valid, [field]: value }), (e: DomainError) => e.code === 'VALIDATION_ERROR');
    });
  }
  test('rejects non-objects', () => {
    for (const v of [null, 'x', 42, [valid]]) assert.throws(() => parseTelemetryEvent(v));
  });
});

describe('queues & out-of-order events', () => {
  test('queue never drops below zero on unknown / repeated clears', () => {
    const h = new Harness();
    assert.equal(h.clear('ghost', 'TRUCK', 'NORTH').outcome.status, 'ignored_not_in_queue');
    h.arrive('a', 'TRUCK', 'NORTH');
    h.clear('a', 'TRUCK', 'NORTH');
    assert.equal(h.clear('a', 'TRUCK', 'NORTH').outcome.status, 'ignored_not_in_queue');
    assert.equal(Object.keys(h.state.vehicles).length, 0);
  });

  test('CLEARED (seq 2) arriving before ARRIVED (seq 1) leaves no phantom vehicle', () => {
    const h = new Harness();
    h.telemetry('VEHICLE_CLEARED', 'x', 'FORKLIFT', 'EAST', 2);
    const late = h.telemetry('VEHICLE_ARRIVED', 'x', 'FORKLIFT', 'EAST', 1);
    assert.equal(late.outcome.status, 'stale');
    assert.equal(Object.keys(h.state.vehicles).length, 0);
  });

  test('replayed lower sequence is ignored but audited', () => {
    const h = new Harness();
    h.telemetry('VEHICLE_ARRIVED', 'x', 'TRUCK', 'EAST', 5);
    const r = h.telemetry('VEHICLE_CLEARED', 'x', 'TRUCK', 'EAST', 4);
    assert.equal(r.outcome.status, 'stale');
    assert.equal(Object.keys(h.state.vehicles).length, 1);
    assert.ok(r.audit.some((a) => a.type === 'TELEMETRY_STALE_IGNORED'));
  });

  test('direction not configured on the junction is rejected', () => {
    const h = new Harness({ phases: [{ id: 'N', directions: ['NORTH'] }, { id: 'S', directions: ['SOUTH'] }] });
    assert.throws(() => h.arrive('a', 'TRUCK', 'EAST'), /not configured/);
  });
});

describe('scheduling', () => {
  test('score = 10·queue + 4·Σpriority + 1·wait(s) + starvation', () => {
    const h = new Harness();
    h.arrive('t', 'TRUCK', 'NORTH');
    h.arrive('f', 'FORKLIFT', 'SOUTH');
    h.arrive('e', 'EMPLOYEE_VEHICLE', 'EAST');
    h.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', operatorId: 'x', phaseId: 'EW' } });
    h.now += 10_000;
    const ns = scorePhases(h.config, h.state, h.now).find((s) => s.phaseId === 'NS')!;
    assert.equal(ns.queue, 2);
    assert.equal(ns.breakdown.queue, 20);
    assert.equal(ns.breakdown.priority, 4 * (3 + 2));
    assert.equal(ns.breakdown.wait, 10);
    assert.equal(ns.score, 50);
  });

  test('min green respected, then higher score wins (with hysteresis)', () => {
    const h = new Harness();
    const base = (vehicles: JunctionState['vehicles'], green: string) =>
      ({ ...h.state, vehicles, stage: { kind: 'GREEN', phaseId: green, since: 0 }, lastGreenAt: {} }) as JunctionState;
    const v = (id: string, dir: any, type: any = 'TRUCK') => ({ vehicleId: id, type, direction: dir, arrivedAt: 0 });
    const st = base({ a: v('a', 'NORTH'), b: v('b', 'EAST'), c: v('c', 'WEST'), d: v('d', 'EAST') }, 'NS');
    const scores = scorePhases(h.config, st, 1000);
    assert.equal(decideWhileGreen(h.config, scores, 'NS', 1000).reason, 'MIN_GREEN');
    assert.equal(decideWhileGreen(h.config, scores, 'NS', 9000).target, 'EW');
    assert.equal(decideWhileGreen(h.config, scores, 'NS', 9000).reason, 'HIGHER_SCORE');
  });

  test('max green forces rotation even when current phase keeps scoring higher', () => {
    const h = new Harness({ timing: { minGreenMs: 2000, maxGreenMs: 10000 } });
    for (let i = 0; i < 6; i++) h.arrive(`n${i}`, 'TRUCK', 'NORTH');
    h.arrive('e', 'EMPLOYEE_VEHICLE', 'EAST');
    h.advance(2100);
    assert.equal(h.stage, 'GREEN(NS)');
    h.advance(10_000);
    assert.equal(h.stage, 'YELLOW(NS)');
    assert.equal(h.audit.filter((a) => a.type === 'STAGE_CHANGED').at(-1)!.details!.reason, 'MAX_GREEN');
  });

  test('deterministic: identical inputs produce identical histories', () => {
    const run = () => {
      const h = new Harness();
      h.arrive('a', 'FORKLIFT', 'WEST');
      h.arrive('b', 'TRUCK', 'NORTH');
      h.advance(30_000);
      h.clear('a', 'FORKLIFT', 'WEST');
      h.advance(30_000);
      return JSON.stringify(h.audit);
    };
    assert.equal(run(), run());
  });

  test('rests in ALL_RED when there is no demand', () => {
    const h = new Harness();
    h.advance(10_000);
    assert.equal(h.stage, 'ALL_RED');
  });
});

describe('emergency preemption', () => {
  test('cuts current green short via YELLOW -> ALL_RED -> GREEN(emergency phase), ignoring min green', () => {
    const h = new Harness({ timing: { minGreenMs: 30000 } });
    h.arrive('t', 'TRUCK', 'NORTH');
    h.advance(2100);
    assert.equal(h.stage, 'GREEN(NS)');
    h.arrive('amb', 'EMERGENCY', 'WEST');
    assert.equal(h.stage, 'YELLOW(NS)');
    assert.equal(h.state.mode, 'EMERGENCY');
    h.advance(7200);
    assert.equal(h.stage, 'GREEN(EW)');
    assert.deepEqual(h.stageChanges().slice(-3), ['YELLOW(NS)', 'ALL_RED', 'GREEN(EW)']);
  });

  test('holds the emergency green until the vehicle clears, then returns to automatic', () => {
    const h = new Harness();
    h.arrive('amb', 'EMERGENCY', 'EAST');
    h.arrive('t', 'TRUCK', 'NORTH');
    h.advance(60_000);
    assert.equal(h.stage, 'GREEN(EW)', 'truck starving is irrelevant during emergency');
    h.clear('amb', 'EMERGENCY', 'EAST');
    assert.equal(h.state.mode, 'AUTOMATIC');
    h.advance(1000);
    assert.equal(h.stage, 'YELLOW(EW)');
  });

  test('EMERGENCY during MANUAL wins; MANUAL resumes afterwards if not expired', () => {
    const h = new Harness();
    h.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', operatorId: 'op', phaseId: 'NS' } });
    h.advance(3000);
    assert.equal(h.stage, 'GREEN(NS)');
    h.arrive('amb', 'EMERGENCY', 'EAST');
    assert.equal(h.state.mode, 'EMERGENCY');
    h.advance(7500);
    assert.equal(h.stage, 'GREEN(EW)');
    h.clear('amb', 'EMERGENCY', 'EAST');
    assert.equal(h.state.mode, 'MANUAL');
    h.advance(7500);
    assert.equal(h.stage, 'GREEN(NS)');
  });

  test('two emergencies from conflicting directions are served first-come-first-served', () => {
    const h = new Harness();
    h.arrive('a1', 'EMERGENCY', 'NORTH');
    h.now += 10;
    h.arrive('a2', 'EMERGENCY', 'EAST');
    h.advance(3000);
    assert.equal(h.stage, 'GREEN(NS)');
    h.clear('a1', 'EMERGENCY', 'NORTH');
    h.advance(7500);
    assert.equal(h.stage, 'GREEN(EW)');
  });

  test('emergency hold expires with an alarm after emergencyMaxHoldMs', () => {
    const h = new Harness({ timing: { emergencyMaxHoldMs: 20000 } });
    h.arrive('amb', 'EMERGENCY', 'EAST');
    h.advance(21_000);
    assert.equal(h.state.mode, 'AUTOMATIC');
    assert.ok(h.audit.some((a) => a.type === 'EMERGENCY_HOLD_EXPIRED_ALARM'));
  });
});

describe('manual override', () => {
  const manual = (h: Harness, phaseId: string, extra: Record<string, unknown> = {}) =>
    h.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', operatorId: 'op', phaseId, ...extra } as any });

  test('safe transition to requested phase and automatic expiry', () => {
    const h = new Harness();
    manual(h, 'EW', { ttlMs: 20000 });
    h.advance(2100);
    assert.equal(h.stage, 'GREEN(EW)');
    h.advance(18_000);
    assert.equal(h.state.mode, 'AUTOMATIC');
    assert.ok(h.audit.some((a) => a.type === 'MANUAL_OVERRIDE_EXPIRED'));
  });

  test('conflicting operator commands: last writer wins, supersession is audited', () => {
    const h = new Harness();
    manual(h, 'NS');
    const r = manual(h, 'EW');
    assert.equal(h.state.manual!.phaseId, 'EW');
    assert.ok(r.audit.some((a) => a.type === 'MANUAL_OVERRIDE_SUPERSEDED'));
  });

  test('expected_version mismatch is rejected (stale operator view)', () => {
    const h = new Harness();
    const v = h.state.version;
    h.arrive('x', 'TRUCK', 'EAST'); // bumps version
    assert.throws(() => manual(h, 'NS', { expectedVersion: v }), (e: DomainError) => e.code === 'VERSION_CONFLICT');
  });

  test('unknown phase rejected', () => {
    const h = new Harness();
    assert.throws(() => manual(h, 'DIAGONAL'), /phase_id or direction/);
  });

  test('RETURN_TO_AUTOMATIC releases override', () => {
    const h = new Harness();
    manual(h, 'NS');
    h.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operatorId: 'op' } });
    assert.equal(h.state.mode, 'AUTOMATIC');
  });
});

describe('controller desired vs actual', () => {
  const greenNS = () => {
    const h = new Harness();
    h.arrive('t', 'TRUCK', 'NORTH');
    h.advance(2100);
    assert.equal(h.stage, 'GREEN(NS)');
    return h;
  };

  test('ACK timeout -> DEGRADED -> clears through YELLOW -> holds ALL_RED', () => {
    const h = greenNS();
    h.autoAck = false;
    h.arrive('e', 'TRUCK', 'EAST');
    h.clear('t', 'TRUCK', 'NORTH');
    h.advance(14_000); // the yellow command is never ACKed
    assert.equal(h.state.mode, 'DEGRADED');
    assert.equal(h.state.degraded!.reason, 'ACK_TIMEOUT');
    h.advance(5_000); // fail-safe clearance is time-based (controller untrusted)
    assert.equal(h.stage, 'ALL_RED');
    h.advance(60_000);
    assert.equal(h.stage, 'ALL_RED', 'never green while degraded');
    assert.ok(h.audit.some((a) => a.type === 'COMMAND_RETRY'));
  });

  test('NACK -> DEGRADED', () => {
    const h = greenNS();
    h.autoAck = false;
    h.arrive('e', 'TRUCK', 'EAST');
    h.clear('t', 'TRUCK', 'NORTH');
    h.advance(9000);
    h.input({ kind: 'CONTROLLER', response: { kind: 'NACK' } });
    assert.equal(h.state.degraded!.reason, 'COMMAND_NACK');
  });

  test('divergent actual state -> DEGRADED', () => {
    const h = greenNS();
    h.autoAck = false;
    h.arrive('e', 'TRUCK', 'EAST');
    h.clear('t', 'TRUCK', 'NORTH');
    h.advance(9000);
    h.ack({ reportedSignals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' } });
    assert.equal(h.state.degraded!.reason, 'STATE_DIVERGENCE');
  });

  test('controller reporting conflicting greens -> DEGRADED', () => {
    const h = greenNS();
    h.autoAck = false;
    h.arrive('e', 'TRUCK', 'EAST');
    h.clear('t', 'TRUCK', 'NORTH');
    h.advance(9000);
    h.ack({ reportedSignals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'GREEN' } });
    assert.equal(h.state.degraded!.reason, 'CONTROLLER_REPORTED_CONFLICT');
  });

  test('stale ACK for a superseded command is ignored', () => {
    const h = greenNS();
    const r = h.ack({ commandId: 'J1-c1' });
    assert.equal(r.outcome.status, 'ignored_no_pending_command');
  });

  test('cannot leave DEGRADED until controller confirmed ALL_RED; manual is rejected while degraded', () => {
    const h = greenNS();
    h.input({ kind: 'CONTROLLER', response: { kind: 'OFFLINE' } });
    h.autoAck = false;
    h.advance(6000);
    assert.equal(h.stage, 'ALL_RED');
    assert.throws(
      () => h.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', operatorId: 'o', phaseId: 'EW' } }),
      (e: DomainError) => e.code === 'COMMAND_REJECTED',
    );
    assert.throws(
      () => h.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operatorId: 'o' } }),
      (e: DomainError) => e.code === 'COMMAND_REJECTED',
    );
    h.ack(); // controller back, confirms ALL_RED
    h.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operatorId: 'o' } });
    assert.equal(h.state.mode, 'AUTOMATIC');
  });

  test('emergency while DEGRADED stays blocked (no green), served after fault reset', () => {
    const h = greenNS();
    h.input({ kind: 'CONTROLLER', response: { kind: 'OFFLINE' } });
    h.advance(6000);
    h.arrive('amb', 'EMERGENCY', 'EAST');
    assert.equal(h.state.mode, 'DEGRADED');
    assert.ok(h.audit.some((a) => a.type === 'EMERGENCY_BLOCKED_BY_FAULT'));
    h.advance(4000);
    h.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operatorId: 'o' } });
    assert.equal(h.state.mode, 'EMERGENCY');
    h.advance(2500);
    assert.equal(h.stage, 'GREEN(EW)');
  });
});

describe('crash recovery (domain)', () => {
  test('restart while GREEN re-clears through YELLOW -> ALL_RED before any new green', () => {
    const h = new Harness();
    h.arrive('t', 'TRUCK', 'NORTH');
    h.advance(2100);
    assert.equal(h.stage, 'GREEN(NS)');
    h.input({ kind: 'RECOVER' });
    assert.equal(h.stage, 'YELLOW(NS)');
    assert.equal(h.state.actual === null || h.state.actual.NORTH === 'YELLOW', true);
    h.advance(7200);
    assert.ok(['GREEN(NS)', 'ALL_RED'].includes(h.stage));
    assert.deepEqual(h.stageChanges().slice(-3, -1), ['YELLOW(NS)', 'ALL_RED']);
  });
});

describe('config', () => {
  test('clearance timings cannot be shortened', () => {
    assert.throws(() => buildJunctionConfig({ id: 'X', timing: { yellowMs: 1000 } }), /fixed by the safety spec/);
  });
  test('a direction may not appear in two phases', () => {
    assert.throws(
      () => buildJunctionConfig({ id: 'X', phases: [{ id: 'A', directions: ['NORTH'] }, { id: 'B', directions: ['NORTH'] }] }),
      /more than one phase/,
    );
  });
});
