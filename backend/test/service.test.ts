import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { JunctionService } from '../src/app/junctionService.ts';
import { SimulatedController } from '../src/controller/simulatedController.ts';
import { Store } from '../src/persistence/store.ts';
import { createHttpServer } from '../src/transport/http.ts';

function setup(dbPath = join(mkdtempSync(join(tmpdir(), 'interlock-')), 'test.db')) {
  let now = 1_700_000_000_000;
  const store = new Store(dbPath);
  const controller = new SimulatedController({ mode: 'MANUAL', ackDelayMs: 0 });
  const service = new JunctionService(store, controller, { clock: () => now });
  controller.onResponse((id, r) => void service.controllerResponse(id, r));
  return {
    store,
    controller,
    service,
    dbPath,
    advance: async (ms: number) => {
      for (let t = 0; t < ms; t += 100) {
        now += 100;
        await service.tickAll();
      }
    },
    ack: () => service.controllerResponse('A', { kind: 'ACK' }),
    get now() {
      return now;
    },
  };
}

let n = 0;
const ev = (over: Record<string, unknown> = {}) => ({
  event_id: `evt-${++n}`,
  junction_id: 'A',
  event_type: 'VEHICLE_ARRIVED',
  vehicle_id: `veh-${n}`,
  vehicle_type: 'FORKLIFT',
  direction: 'NORTH',
  sequence_no: 1,
  timestamp: new Date().toISOString(),
  ...over,
});

describe('concurrency (per-junction actor)', () => {
  test('300 events fired in the same tick: exact queue counts, contiguous versions, no lost updates', async () => {
    const t = setup();
    await t.service.createJunction({ id: 'A' });
    await t.ack();
    const startVersion = t.service.view('A').version;
    const dirs = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    const events = Array.from({ length: 300 }, (_, i) => ev({ direction: dirs[i % 4] }));
    const results = await Promise.all(events.map((e) => t.service.ingestTelemetry(e)));
    assert.ok(results.every((r: any) => r.status === 'accepted'));
    const v = t.service.view('A');
    assert.equal(v.totalQueued, 300);
    for (const d of dirs) assert.equal((v.queues as any)[d].count, 75);
    const versions = results.map((r: any) => r.version).sort((a, b) => a - b);
    assert.equal(new Set(versions).size, 300, 'every message saw a distinct version');
    assert.ok(versions[0] > startVersion);
    // Durable state equals in-memory state.
    const persisted = t.store.loadJunctions()[0].state;
    assert.equal(Object.keys(persisted.vehicles).length, 300);
    assert.equal(persisted.version, v.version);
  });

  test('same event delivered 25 times concurrently is applied exactly once', async () => {
    const t = setup();
    await t.service.createJunction({ id: 'A' });
    const e = ev({ vehicle_type: 'TRUCK' });
    const results = await Promise.all(Array.from({ length: 25 }, () => t.service.ingestTelemetry({ ...e })));
    assert.equal(results.filter((r: any) => r.status === 'accepted').length, 1);
    assert.equal(results.filter((r: any) => r.status === 'duplicate').length, 24);
    assert.equal(t.service.view('A').totalQueued, 1);
  });

  test('truck + emergency + manual override + clear racing: final state is consistent and safe', async () => {
    const t = setup();
    await t.service.createJunction({ id: 'A' });
    await t.ack();
    const ops = [
      t.service.ingestTelemetry(ev({ vehicle_type: 'TRUCK', direction: 'NORTH', vehicle_id: 'truck' })),
      t.service.ingestTelemetry(ev({ vehicle_type: 'EMERGENCY', direction: 'EAST', vehicle_id: 'amb' })),
      t.service.command('A', { type: 'MANUAL_GREEN_REQUEST', operatorId: 'op1', phaseId: 'NS' }),
      t.service.command('A', { type: 'MANUAL_GREEN_REQUEST', operatorId: 'op2', phaseId: 'EW' }),
      t.service.ingestTelemetry(ev({ event_type: 'VEHICLE_CLEARED', vehicle_id: 'ghost', sequence_no: 9 })),
    ];
    await Promise.allSettled(ops);
    const v = t.service.view('A');
    assert.equal(v.mode, 'EMERGENCY');
    assert.equal(v.manual!.operatorId, 'op2', 'last writer wins for manual');
    assert.equal(v.totalQueued, 2);
    for (let i = 0; i < 40; i++) {
      await t.advance(500);
      if (t.service.view('A').controller.pendingCommand) await t.ack();
    }
    assert.equal(t.service.view('A').stage.phaseId, 'EW');
  });

  test('stale expected_version is rejected with VERSION_CONFLICT and audited', async () => {
    const t = setup();
    await t.service.createJunction({ id: 'A' });
    const v = t.service.view('A').version;
    await t.service.ingestTelemetry(ev());
    await assert.rejects(
      t.service.command('A', { type: 'MANUAL_GREEN_REQUEST', operatorId: 'op', phaseId: 'NS', expectedVersion: v }),
      /changed since you loaded it/,
    );
    const h = t.service.history('A', { types: ['COMMAND_REJECTED'] });
    assert.equal(h.items.length, 1);
  });
});

describe('persistence & crash recovery', () => {
  test('state, queues, manual mode and audit survive a restart; recovery re-clears through YELLOW', async () => {
    const a = setup();
    await a.service.createJunction({ id: 'A' });
    await a.ack();
    await a.service.ingestTelemetry(ev({ vehicle_type: 'TRUCK', direction: 'EAST' }));
    await a.service.command('A', { type: 'MANUAL_GREEN_REQUEST', operatorId: 'op', phaseId: 'EW', ttlMs: 600000 });
    await a.advance(2100);
    await a.ack();
    assert.equal(a.service.view('A').stage.kind, 'GREEN');
    const auditBefore = a.service.history('A', { limit: 500 }).items.length;
    // "kill -9": drop the process objects without any shutdown hook.
    const b = setup(a.dbPath);
    await b.service.boot();
    const v = b.service.view('A');
    assert.equal(v.stage.kind, 'YELLOW', 'GREEN may still be lit physically -> clear through YELLOW');
    assert.equal(v.stage.phaseId, 'EW');
    assert.equal(v.actualSignals, null, 'actual is unknown until the controller confirms');
    assert.equal(v.totalQueued, 1);
    assert.equal(v.mode, 'MANUAL');
    const hist = b.service.history('A', { limit: 500 }).items;
    assert.ok(hist.length > auditBefore);
    assert.ok(hist.some((h) => h.type === 'RECOVERY_STARTED'));
  });

  test('audit log is append-only at the database level', async () => {
    const t = setup();
    await t.service.createJunction({ id: 'A' });
    assert.throws(() => t.store.db.exec("UPDATE audit_log SET type = 'X'"), /append-only/);
    assert.throws(() => t.store.db.exec('DELETE FROM audit_log'), /append-only/);
  });

  test('history filters by type, direction and mode with cursor pagination', async () => {
    const t = setup();
    await t.service.createJunction({ id: 'A' });
    for (let i = 0; i < 5; i++) await t.service.ingestTelemetry(ev({ direction: i % 2 ? 'EAST' : 'NORTH' }));
    const east = t.service.history('A', { types: ['VEHICLE_ARRIVED'], direction: 'EAST' });
    assert.equal(east.items.length, 2);
    const page1 = t.service.history('A', { limit: 3 });
    const page2 = t.service.history('A', { limit: 3, beforeId: page1.nextCursor! });
    assert.ok(page2.items.every((i) => i.id < page1.items.at(-1)!.id));
    assert.ok(t.service.history('A', { mode: 'AUTOMATIC' }).items.length > 0);
  });

  test('junctions are created dynamically and are independent', async () => {
    const t = setup();
    await t.service.createJunction({ id: 'A' });
    await t.service.createJunction({ id: 'B', name: 'Junction B', phases: [{ id: 'N', directions: ['NORTH'] }, { id: 'S', directions: ['SOUTH'] }] });
    await assert.rejects(t.service.createJunction({ id: 'B' }), /already exists/);
    await t.service.ingestTelemetry(ev({ junction_id: 'B', direction: 'SOUTH' }));
    assert.equal(t.service.view('B').totalQueued, 1);
    assert.equal(t.service.view('A').totalQueued, 0);
  });
});

describe('HTTP transport', () => {
  test('status codes and contract', async () => {
    const t = setup();
    await t.service.createJunction({ id: 'A' });
    const server = createHttpServer({ service: t.service, controller: t.controller });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (p: string, body: unknown) =>
      fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      assert.equal((await post('/api/telemetry/events', ev())).status, 202);
      assert.equal((await post('/api/telemetry/events', { event_id: 'x' })).status, 422);
      assert.equal((await post('/api/telemetry/events', ev({ junction_id: 'nope' }))).status, 404);
      const bad = await fetch(base + '/api/telemetry/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
      assert.equal(bad.status, 400);
      const raw = await post('/api/junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', operator_id: 'o', signals: { NORTH: 'GREEN' } });
      assert.equal(raw.status, 422, 'raw signal writes are refused');
      const ok = await post('/api/junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', operator_id: 'o', direction: 'EAST' });
      assert.equal(ok.status, 200);
      assert.equal(((await ok.json()) as any).junction.mode, 'MANUAL');
      assert.equal((await post('/api/junctions', { id: 'B' })).status, 201);
      assert.equal((await post('/api/junctions', { id: 'B' })).status, 409);
      assert.equal((await post('/api/controller/ack', { junction_id: 'A', response: 'MAYBE' })).status, 422);
      assert.equal((await post('/api/controller/ack', { junction_id: 'A', response: 'ACK' })).status, 202);
      const hist = await fetch(base + '/api/junctions/A/history?type=VEHICLE_ARRIVED');
      assert.equal(((await hist.json()) as any).items.length, 1);
    } finally {
      server.close();
    }
  });
});
