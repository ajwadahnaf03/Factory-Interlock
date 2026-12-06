import { useState } from 'react';
import { ApiError, api, newVehicleId, telemetryBody } from '../api';
import type { BehaviorMode, Direction, JunctionView, VehicleType } from '../types';

export type Notify = (kind: 'error' | 'ok' | 'warn', text: string) => void;
type Run = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

const fmtS = (ms: number) => `${Math.max(0, ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
const TYPE_LABEL: Record<VehicleType, string> = { EMERGENCY: 'Emergency', TRUCK: 'Truck', FORKLIFT: 'Forklift', EMPLOYEE_VEHICLE: 'Employee' };

function errText(e: unknown) {
  if (e instanceof ApiError) return `${e.code}: ${e.message}`;
  return String(e);
}

/* ------------------------------------------------------------------ status */

export function StatusPanel({ view, now, remainingMs }: { view: JunctionView; now: number; remainingMs: number | null }) {
  const pending = view.controller.pendingCommand;
  const ageMs = (t: number) => now - t;
  return (
    <section className="panel status">
      <div className="statusgrid">
        <div>
          <div className="k">Mode</div>
          <div className={`mode mode-${view.mode}`}>{view.mode}</div>
        </div>
        <div>
          <div className="k">Stage</div>
          <div className="v">
            {view.stage.kind === 'ALL_RED' ? 'ALL_RED' : `${view.stage.kind} ${view.stage.phaseId}`}
            {view.stage.nextPhaseId && <span className="muted"> → {view.stage.nextPhaseId}</span>}
          </div>
          <div className="sub">
            {view.stage.awaitingAck
              ? 'waiting for controller ACK'
              : view.stage.kind === 'ALL_RED' && remainingMs === 0
                ? 'clearance done · waiting for demand'
                : remainingMs !== null
                  ? `${fmtS(remainingMs)} left`
                  : `green for ${fmtS(view.stage.elapsedMs)}`}
          </div>
        </div>
        <div>
          <div className="k">Controller</div>
          <div className={`v link-${view.controller.link}`}>{view.controller.link}</div>
          <div className="sub">
            sim: {view.controllerBehavior?.mode ?? '—'}
            {view.controllerBehavior?.mode === 'AUTO_ACK' && ` (${view.controllerBehavior.ackDelayMs}ms)`}
          </div>
        </div>
        <div>
          <div className="k">Desired vs actual</div>
          <div className={view.inSync ? 'v ok' : 'v warn'}>{view.inSync ? 'IN SYNC' : view.actualSignals ? 'DIVERGED / PENDING' : 'UNKNOWN'}</div>
          <div className="sub">{pending ? `${pending.commandId} pending ${fmtS(ageMs(pending.issuedAt))}${pending.attempt > 1 ? ` · retry ${pending.attempt}` : ''}` : 'no pending command'}</div>
        </div>
      </div>

      {view.degraded && (
        <div className="callout danger">
          <strong>FAIL-SAFE:</strong> {view.degraded.reason} for {fmtS(ageMs(view.degraded.since))}. All signals held RED. Bring the controller back
          (ACK), then reset the fault.
        </div>
      )}
      {view.emergencies.length > 0 && (
        <div className="callout emergency">
          <strong>EMERGENCY PREEMPTION</strong> —{' '}
          {view.emergencies.map((e, i) => (
            <span key={e.vehicleId}>
              {i > 0 && ', then '}
              {e.vehicleId} from {e.direction}
            </span>
          ))}
        </div>
      )}
      {view.manual && (
        <div className="callout manual">
          <strong>MANUAL</strong> green {view.manual.phaseId} by {view.manual.operatorId} · expires in {fmtS(view.manual.expiresAt - now)}
          {view.mode === 'EMERGENCY' && ' (suspended by emergency)'}
        </div>
      )}

      <table className="scores">
        <thead>
          <tr>
            <th>Phase</th>
            <th>Queue</th>
            <th>Prio</th>
            <th>Wait</th>
            <th>Starv.</th>
            <th>Score</th>
          </tr>
        </thead>
        <tbody>
          {view.scores.map((s) => (
            <tr key={s.phaseId} className={view.stage.phaseId === s.phaseId && view.stage.kind === 'GREEN' ? 'active' : ''}>
              <td>{s.phaseId}</td>
              <td>{s.queue}</td>
              <td>{s.breakdown.priority}</td>
              <td>{s.oldestWaitSec.toFixed(0)}s</td>
              <td>{s.starving ? 'YES' : '—'}</td>
              <td className="num">{s.score.toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="foot muted">
        v{view.version} · score = 10·queue + 4·Σpriority + 1·wait(s) + 1000 if starving
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ traffic simulation */

export function TrafficPanel({ view, run, busy, notify }: { view: JunctionView; run: Run; busy: Record<string, boolean>; notify: Notify }) {
  const directions = view.config.phases.flatMap((p) => p.directions);
  const arrive = (d: Direction, t: VehicleType) =>
    run(`arr-${d}-${t}`, async () => {
      try {
        const vid = newVehicleId(t);
        const r = await api.sendTelemetry({ junctionId: view.id, eventType: 'VEHICLE_ARRIVED', vehicleId: vid, vehicleType: t, direction: d, sequenceNo: 1 });
        if (t === 'EMERGENCY') notify('warn', `Emergency ${vid} at ${d} → ${r.status}`);
      } catch (e) {
        notify('error', errText(e));
      }
    });
  const clearOldest = (d: Direction) =>
    run(`clr-${d}`, async () => {
      const v = view.queues[d]?.vehicles[0];
      if (!v) return;
      try {
        await api.sendTelemetry({ junctionId: view.id, eventType: 'VEHICLE_CLEARED', vehicleId: v.vehicleId, vehicleType: v.type, direction: d, sequenceNo: 2 });
      } catch (e) {
        notify('error', errText(e));
      }
    });
  return (
    <section className="panel">
      <h3>Telemetry simulation</h3>
      <div className="traffic">
        {directions.map((d) => (
          <div key={d} className="trow">
            <span className="tdir">{d}</span>
            {(['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as VehicleType[]).map((t) => (
              <button key={t} className="btn sm" disabled={busy[`arr-${d}-${t}`]} onClick={() => arrive(d, t)}>
                + {TYPE_LABEL[t]}
              </button>
            ))}
            <button className="btn sm danger" disabled={busy[`arr-${d}-EMERGENCY`]} onClick={() => arrive(d, 'EMERGENCY')}>
              + Emergency
            </button>
            <button className="btn sm ghost" disabled={!view.queues[d]?.count || busy[`clr-${d}`]} onClick={() => clearOldest(d)}>
              Clear oldest
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ operator commands */

export function OperatorPanel({
  view,
  run,
  busy,
  notify,
  operatorId,
  setOperatorId,
  accept,
}: {
  view: JunctionView;
  run: Run;
  busy: Record<string, boolean>;
  notify: Notify;
  operatorId: string;
  setOperatorId: (s: string) => void;
  accept: (v: JunctionView) => void;
}) {
  const [ttl, setTtl] = useState(120000);
  const [strict, setStrict] = useState(false);
  const degraded = view.mode === 'DEGRADED';
  const transitioning = view.stage.kind === 'YELLOW' || (view.stage.kind === 'ALL_RED' && (view.stage.awaitingAck || (view.stage.remainingMs ?? 0) > 0));
  const canReset = !degraded || (view.stage.kind === 'ALL_RED' && view.inSync && !view.controller.pendingCommand && view.controller.link === 'ONLINE');

  const send = (key: string, body: Parameters<typeof api.command>[1]) =>
    run(key, async () => {
      try {
        const r = await api.command(view.id, { ...body, ...(strict ? { expected_version: view.version } : {}) });
        accept(r.junction);
        notify('ok', `${body.type}: ${String(r.outcome.status)}`);
      } catch (e) {
        notify('error', errText(e));
      }
    });

  return (
    <section className="panel">
      <h3>Operator override</h3>
      <div className="row">
        <label>
          Operator ID
          <input value={operatorId} onChange={(e) => setOperatorId(e.target.value)} maxLength={64} />
        </label>
        <label>
          Override TTL
          <select value={ttl} onChange={(e) => setTtl(Number(e.target.value))}>
            <option value={30000}>30 s</option>
            <option value={120000}>2 min</option>
            <option value={300000}>5 min</option>
          </select>
        </label>
        <label className="check" title="Send expected_version; the server rejects the command if the junction changed since this view">
          <input type="checkbox" checked={strict} onChange={(e) => setStrict(e.target.checked)} /> Reject if stale
        </label>
      </div>
      <div className="row">
        {view.config.phases.map((p) => {
          const active = view.manual?.phaseId === p.id;
          return (
            <button
              key={p.id}
              className={`btn ${active ? 'active' : ''}`}
              disabled={degraded || !operatorId.trim() || busy[`man-${p.id}`]}
              title={degraded ? 'Blocked: junction is in fail-safe' : `Request green for ${p.directions.join(' + ')}`}
              onClick={() => send(`man-${p.id}`, { type: 'MANUAL_GREEN_REQUEST', operator_id: operatorId, phase_id: p.id, ttl_ms: ttl })}
            >
              {busy[`man-${p.id}`] ? 'Sending…' : active ? `Refresh ${p.id}` : `Green ${p.id}`}
              <span className="btnsub">{p.directions.map((d) => d[0]).join('+')}</span>
            </button>
          );
        })}
        <button
          className={`btn ${degraded ? 'warnbtn' : 'ghost'}`}
          disabled={!operatorId.trim() || busy.rta || (!degraded && !view.manual) || !canReset}
          title={!canReset ? 'Controller must be ONLINE and confirm ALL_RED first' : undefined}
          onClick={() => send('rta', { type: 'RETURN_TO_AUTOMATIC', operator_id: operatorId })}
        >
          {busy.rta ? 'Sending…' : degraded ? 'Reset fault → automatic' : 'Return to automatic'}
        </button>
      </div>
      {transitioning && !degraded && <div className="hint">Clearance in progress — new requests are queued behind the mandatory YELLOW → ALL_RED sequence.</div>}
      {degraded && !canReset && <div className="hint">Reset is locked until the controller confirms ALL_RED.</div>}
    </section>
  );
}

/* ------------------------------------------------------------------ controller simulation */

const BEHAVIOR_HELP: Record<BehaviorMode, string> = {
  AUTO_ACK: 'ACKs every command after the delay',
  MANUAL: 'Waits for you to press ACK/NACK',
  AUTO_NACK: 'Rejects every command',
  OFFLINE: 'Silently drops commands (→ timeout)',
  STUCK: 'ACKs but reports previous lamps (→ divergence)',
};

export function ControllerPanel({ view, run, busy, notify }: { view: JunctionView; run: Run; busy: Record<string, boolean>; notify: Notify }) {
  const [delay, setDelay] = useState(5000);
  const current = view.controllerBehavior?.mode ?? 'AUTO_ACK';
  const respond = (response: 'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK') =>
    run(`ack-${response}`, async () => {
      try {
        await api.controllerAck({ junction_id: view.id, response, ...(response === 'DELAYED_ACK' ? { delay_ms: delay } : {}) });
        notify(response === 'ACK' ? 'ok' : 'warn', `Controller ${response}${response === 'DELAYED_ACK' ? ` in ${delay}ms` : ''}`);
      } catch (e) {
        notify('error', errText(e));
      }
    });
  const setMode = (mode: BehaviorMode) =>
    run('behavior', async () => {
      try {
        await api.setBehavior(view.id, { mode });
      } catch (e) {
        notify('error', errText(e));
      }
    });
  const pending = view.controller.pendingCommand;
  return (
    <section className="panel">
      <h3>PLC controller simulator</h3>
      <div className="segmented" role="radiogroup" aria-label="Controller behaviour">
        {(Object.keys(BEHAVIOR_HELP) as BehaviorMode[]).map((m) => (
          <button key={m} role="radio" aria-checked={current === m} className={current === m ? 'seg on' : 'seg'} disabled={busy.behavior} onClick={() => setMode(m)} title={BEHAVIOR_HELP[m]}>
            {m.replace('_', ' ')}
          </button>
        ))}
      </div>
      <div className="hint">{BEHAVIOR_HELP[current]}</div>
      <div className="row">
        <button className="btn sm" disabled={!pending || busy['ack-ACK']} onClick={() => respond('ACK')}>
          ACK
        </button>
        <button className="btn sm warnbtn" disabled={!pending || busy['ack-NACK']} onClick={() => respond('NACK')}>
          NACK
        </button>
        <button className="btn sm danger" disabled={busy['ack-OFFLINE']} onClick={() => respond('OFFLINE')}>
          Go OFFLINE
        </button>
        <button className="btn sm ghost" disabled={!pending || busy['ack-DELAYED_ACK']} onClick={() => respond('DELAYED_ACK')}>
          Delayed ACK
        </button>
        <input className="narrow" type="number" min={0} max={60000} step={500} value={delay} onChange={(e) => setDelay(Number(e.target.value))} aria-label="Delay ms" />
        <span className="muted">ms</span>
      </div>
      <div className="hint">
        {pending ? `Pending ${pending.commandId} → ${Object.entries(pending.signals).map(([d, c]) => `${d[0]}:${c![0]}`).join(' ')}` : 'No command awaiting acknowledgement.'} ACK timeout{' '}
        {view.config.timing.ackTimeoutMs}ms.
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ stress test */

interface StressRow {
  label: string;
  status: number | string;
  outcome: string;
  ms: number;
}

/**
 * Fires conflicting requests in the same tick. The backend serialises them through the junction's
 * actor; the result table + audit log let you verify nothing was lost, duplicated or applied unsafely.
 */
export function StressTest({ view, operatorId, notify }: { view: JunctionView; operatorId: string; notify: Notify }) {
  const [rows, setRows] = useState<StressRow[] | null>(null);
  const [running, setRunning] = useState(false);
  const phases = view.config.phases;
  const dirA = phases[0].directions[0];
  const dirB = phases[1].directions[0];

  const go = async () => {
    setRunning(true);
    setRows(null);
    const truck = newVehicleId('TRUCK');
    const amb = newVehicleId('EMERGENCY');
    const ghost = newVehicleId('FORKLIFT');
    const truckEvent = telemetryBody({ junctionId: view.id, eventType: 'VEHICLE_ARRIVED', vehicleId: truck, vehicleType: 'TRUCK', direction: dirA, sequenceNo: 1 });
    const op = operatorId.trim() || 'stress';
    const jobs: [string, () => Promise<unknown>][] = [
      [`Truck arrives ${dirA}`, () => api.sendTelemetryRaw(truckEvent)],
      [`Emergency arrives ${dirB}`, () => api.sendTelemetry({ junctionId: view.id, eventType: 'VEHICLE_ARRIVED', vehicleId: amb, vehicleType: 'EMERGENCY', direction: dirB, sequenceNo: 1 })],
      [`Manual green ${phases[0].id} (${op}-1)`, () => api.command(view.id, { type: 'MANUAL_GREEN_REQUEST', operator_id: `${op}-1`, phase_id: phases[0].id })],
      [`Manual green ${phases[1].id} (${op}-2)`, () => api.command(view.id, { type: 'MANUAL_GREEN_REQUEST', operator_id: `${op}-2`, phase_id: phases[1].id })],
      ['Duplicate truck event (same event_id)', () => api.sendTelemetryRaw(truckEvent)],
      [`Out-of-order: CLEARED seq 2 before ARRIVED seq 1`, () => api.sendTelemetry({ junctionId: view.id, eventType: 'VEHICLE_CLEARED', vehicleId: ghost, vehicleType: 'FORKLIFT', direction: dirA, sequenceNo: 2 })],
      [`…then the late ARRIVED seq 1`, () => api.sendTelemetry({ junctionId: view.id, eventType: 'VEHICLE_ARRIVED', vehicleId: ghost, vehicleType: 'FORKLIFT', direction: dirA, sequenceNo: 1 })],
    ];
    const t0 = performance.now();
    const settled = await Promise.allSettled(jobs.map(([, fn]) => fn()));
    const out = settled.map((s, i): StressRow => {
      const ms = Math.round(performance.now() - t0);
      if (s.status === 'fulfilled') {
        const v = s.value as any;
        const status = v?.outcome?.status ?? v?.status ?? 'ok';
        return { label: jobs[i][0], status: 'OK', outcome: String(status), ms };
      }
      const e = s.reason as ApiError;
      return { label: jobs[i][0], status: e.status ?? 'ERR', outcome: `${e.code}: ${e.message}`, ms };
    });
    setRows(out);
    setRunning(false);
    notify('ok', `Stress test: ${jobs.length} requests fired concurrently — see results and audit log`);
  };

  return (
    <section className="panel stress">
      <div className="row between">
        <h3>Concurrent stress test</h3>
        <button className="btn primary" disabled={running} onClick={go}>
          {running ? 'Firing…' : '⚡ Run stress test'}
        </button>
      </div>
      <p className="hint">
        Fires 7 requests in the same tick: truck + emergency + two conflicting manual overrides + a duplicate event + an out-of-order pair. Expected: EMERGENCY wins
        (manual from the later operator is kept but deferred), the duplicate is deduplicated, the late ARRIVED is ignored as stale, queue grows by exactly 2.
      </p>
      {rows && (
        <table className="results">
          <thead>
            <tr>
              <th>Request</th>
              <th>HTTP</th>
              <th>Server outcome</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td>{r.label}</td>
                <td className={r.status === 'OK' ? 'ok' : 'warn'}>{r.status}</td>
                <td className="mono">{r.outcome}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
