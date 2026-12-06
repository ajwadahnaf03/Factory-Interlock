import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conflictViolations, signalsForStage, type Direction, type SignalMap, type VehicleType } from '../src/domain/index.ts';
import { Harness } from './helpers.ts';

const DIRS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const TYPES: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const phaseOf = (m: SignalMap, colour: string) =>
  [...new Set(Object.entries(m).filter(([, c]) => c === colour).map(([d]) => (d === 'NORTH' || d === 'SOUTH' ? 'NS' : 'EW')))];

/**
 * Property test: thousands of random inputs (arrivals, clears, emergencies, manual commands,
 * ACK/NACK/OFFLINE/timeouts, time jumps). After EVERY input we check the hard invariants against
 * the state AND against the stream of commands actually sent to the controller.
 */
for (const seed of [1, 7, 42, 1234, 99999]) {
  test(`safety invariants hold under random input (seed ${seed})`, () => {
    const r = rng(seed);
    const h = new Harness({ timing: { minGreenMs: 3000, maxGreenMs: 15000, ackTimeoutMs: 1500 } });
    const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
    const vehicles: { id: string; type: VehicleType; dir: Direction }[] = [];
    let n = 0;

    for (let i = 0; i < 2000; i++) {
      const roll = r();
      h.autoAck = r() > 0.05; // sometimes the controller goes quiet
      try {
        if (roll < 0.25) {
          const v = { id: `v${++n}`, type: pick(TYPES.slice(r() < 0.1 ? 0 : 1)), dir: pick(DIRS) };
          vehicles.push(v);
          h.arrive(v.id, v.type, v.dir);
        } else if (roll < 0.45 && vehicles.length) {
          const v = vehicles.splice(Math.floor(r() * vehicles.length), 1)[0];
          h.clear(v.id, v.type, v.dir);
        } else if (roll < 0.5) {
          h.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', operatorId: 'op', direction: pick(DIRS) } });
        } else if (roll < 0.53) {
          h.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operatorId: 'op' } });
        } else if (roll < 0.545) {
          h.input({ kind: 'CONTROLLER', response: { kind: 'NACK' } });
        } else if (roll < 0.55) {
          h.input({ kind: 'CONTROLLER', response: { kind: 'OFFLINE' } });
        } else if (roll < 0.56) {
          h.input({ kind: 'RECOVER' });
        } else if (roll < 0.6 && h.state.pendingCommand) {
          h.ack();
        } else {
          h.advance(Math.floor(r() * 3000));
        }
      } catch (e: any) {
        // Business rejections are fine; invariant violations are not.
        assert.notEqual(e.code, 'INVARIANT_VIOLATION', e.message);
      }

      const s = h.state;
      assert.deepEqual(conflictViolations(h.config, s.desired), [], 'desired signals conflict');
      assert.deepEqual(s.desired, signalsForStage(h.config, s.stage), 'desired != stage');
      if (s.degraded) assert.notEqual(s.stage.kind, 'GREEN', 'GREEN while DEGRADED');
      for (const v of Object.values(s.vehicles)) assert.ok(v, 'queue entry');
    }

    // Command stream sent to the controller: GREEN may only follow ALL_RED; YELLOW(p) only GREEN(p)/YELLOW(p).
    for (let i = 1; i < h.commands.length; i++) {
      const prev = h.commands[i - 1].signals;
      const cur = h.commands[i].signals;
      assert.deepEqual(conflictViolations(h.config, cur), []);
      const g = phaseOf(cur, 'GREEN');
      if (g.length && phaseOf(prev, 'GREEN').join() !== g.join()) {
        assert.equal(phaseOf(prev, 'GREEN').length + phaseOf(prev, 'YELLOW').length, 0, `GREEN without ALL_RED at cmd ${i}`);
      }
      const y = phaseOf(cur, 'YELLOW');
      if (y.length) {
        const ok = phaseOf(prev, 'GREEN').join() === y.join() || phaseOf(prev, 'YELLOW').join() === y.join();
        assert.ok(ok, `YELLOW(${y}) not preceded by GREEN/YELLOW of same phase at cmd ${i}`);
      }
    }
    // Stage sequence from the audit log must follow the legal cycle.
    const stages = h.stageChanges();
    for (let i = 1; i < stages.length; i++) {
      const [a, b] = [stages[i - 1], stages[i]];
      if (b.startsWith('GREEN')) assert.equal(a, 'ALL_RED', `${a} -> ${b}`);
      if (b === 'ALL_RED') assert.ok(a.startsWith('YELLOW') || a === 'ALL_RED', `${a} -> ${b}`);
    }
    assert.ok(stages.filter((s) => s.startsWith('GREEN')).length > 10, 'fuzz run should exercise many cycles');
  });
}

test('clearance timers: YELLOW lasts >= 5s and ALL_RED >= 2s, measured from controller confirmation', () => {
  const h = new Harness({ timing: { minGreenMs: 1000 } });
  h.arrive('a', 'TRUCK', 'NORTH');
  h.advance(2100);
  assert.equal(h.stage, 'GREEN(NS)');
  h.arrive('b', 'TRUCK', 'EAST');
  h.clear('a', 'TRUCK', 'NORTH');
  h.advance(1000); // min green elapses, then gap-out
  assert.equal(h.stage, 'YELLOW(NS)');
  const yellowAt = h.state.stage.confirmedAt!;
  h.advance(yellowAt + 4900 - h.now);
  assert.equal(h.stage, 'YELLOW(NS)', 'still yellow before 5s');
  h.advance(200);
  assert.equal(h.stage, 'ALL_RED');
  assert.ok(h.now - yellowAt >= 5000);
  h.advance(h.state.stage.confirmedAt! + 1900 - h.now);
  assert.equal(h.stage, 'ALL_RED', 'still all-red before 2s');
  h.advance(200);
  assert.equal(h.stage, 'GREEN(EW)');
});

test('slow controller makes clearance longer, never shorter', () => {
  const h = new Harness({ timing: { minGreenMs: 1000, ackTimeoutMs: 10000 } });
  h.arrive('a', 'TRUCK', 'NORTH');
  h.advance(2100);
  h.arrive('b', 'TRUCK', 'EAST');
  h.clear('a', 'TRUCK', 'NORTH');
  h.autoAck = false;
  h.advance(1000);
  assert.equal(h.stage, 'YELLOW(NS)');
  h.advance(6000); // yellow command not yet ACKed
  assert.equal(h.stage, 'YELLOW(NS)', 'cannot leave YELLOW until the controller confirmed it');
  h.ack();
  h.advance(4900);
  assert.equal(h.stage, 'YELLOW(NS)');
  h.advance(200);
  assert.equal(h.stage, 'ALL_RED');
});
