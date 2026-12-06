import type { Direction, JunctionView, SignalColor, VehicleType } from '../types';

const LAMP: Record<SignalColor | 'UNKNOWN', string> = {
  GREEN: 'var(--sig-green)',
  YELLOW: 'var(--sig-yellow)',
  RED: 'var(--sig-red)',
  UNKNOWN: 'var(--sig-off)',
};

const VEHICLE_FILL: Record<VehicleType, string> = {
  EMERGENCY: 'var(--v-emergency)',
  TRUCK: 'var(--v-truck)',
  FORKLIFT: 'var(--v-forklift)',
  EMPLOYEE_VEHICLE: 'var(--v-employee)',
};

const SHORT: Record<VehicleType, string> = { EMERGENCY: 'EMG', TRUCK: 'TRK', FORKLIFT: 'FLT', EMPLOYEE_VEHICLE: 'EMP' };

/** Geometry for each approach in a 520×520 canvas. Vehicles queue away from the box. */
type Anchor = 'start' | 'middle' | 'end';
const GEO: Record<Direction, { head: [number, number]; queue: (i: number) => [number, number]; label: [number, number]; anchor: Anchor; vertical: boolean }> = {
  NORTH: { head: [150, 150], queue: (i) => [232, 176 - i * 30], label: [330, 22], anchor: 'start', vertical: true },
  SOUTH: { head: [370, 370], queue: (i) => [288, 344 + i * 30], label: [190, 508], anchor: 'end', vertical: true },
  EAST: { head: [370, 150], queue: (i) => [344 + i * 30, 232], label: [512, 186], anchor: 'end', vertical: false },
  WEST: { head: [150, 370], queue: (i) => [176 - i * 30, 288], label: [8, 344], anchor: 'start', vertical: false },
};

/** Road arm rectangles, hatched out when the approach is not configured on this junction. */
const ARM: Record<Direction, [number, number, number, number]> = {
  NORTH: [200, 0, 120, 200],
  SOUTH: [200, 320, 120, 200],
  EAST: [320, 200, 200, 120],
  WEST: [0, 200, 200, 120],
};

export function Intersection({ view, remainingMs }: { view: JunctionView; remainingMs: number | null }) {
  const configured = new Set(view.config.phases.flatMap((p) => p.directions));
  const stageLabel = view.stage.kind === 'ALL_RED' ? 'ALL RED' : `${view.stage.kind} · ${view.stage.phaseId}`;
  return (
    <svg viewBox="0 0 520 520" className="intersection" role="img" aria-label={`Junction ${view.name}: ${stageLabel}`}>
      <defs>
        <pattern id="hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="8" stroke="var(--hatch)" strokeWidth="3" />
        </pattern>
      </defs>
      <rect x="0" y="0" width="520" height="520" fill="var(--floor)" />
      {/* corridors */}
      <rect x="200" y="0" width="120" height="520" fill={configured.has('NORTH') || configured.has('SOUTH') ? 'var(--road)' : 'url(#hatch)'} />
      <rect x="0" y="200" width="520" height="120" fill={configured.has('EAST') || configured.has('WEST') ? 'var(--road)' : 'url(#hatch)'} />
      <rect x="200" y="200" width="120" height="120" fill="var(--box)" />
      {/* lane centre lines */}
      <line x1="260" y1="0" x2="260" y2="196" className="laneline" />
      <line x1="260" y1="324" x2="260" y2="520" className="laneline" />
      <line x1="0" y1="260" x2="196" y2="260" className="laneline" />
      <line x1="324" y1="260" x2="520" y2="260" className="laneline" />
      {/* stop lines */}
      <line x1="200" y1="196" x2="260" y2="196" className="stopline" />
      <line x1="260" y1="324" x2="320" y2="324" className="stopline" />
      <line x1="324" y1="200" x2="324" y2="260" className="stopline" />
      <line x1="196" y1="260" x2="196" y2="320" className="stopline" />

      {(['NORTH', 'SOUTH', 'EAST', 'WEST'] as Direction[]).map((d) => {
        const g = GEO[d];
        if (!configured.has(d)) {
          const [ax, ay, aw, ah] = ARM[d];
          return (
            <g key={d}>
              <rect x={ax} y={ay} width={aw} height={ah} fill="var(--floor)" />
              <rect x={ax} y={ay} width={aw} height={ah} fill="url(#hatch)" />
              <text x={g.label[0]} y={g.label[1]} className="dirlabel muted" textAnchor={g.anchor}>
                {d} · not configured
              </text>
            </g>
          );
        }
        const q = view.queues[d];
        const vehicles = q?.vehicles ?? [];
        const shown = vehicles.slice(0, 5);
        const desired = view.desiredSignals[d] ?? 'RED';
        const actual = view.actualSignals ? (view.actualSignals[d] ?? 'UNKNOWN') : 'UNKNOWN';
        const mismatch = view.actualSignals && desired !== actual;
        return (
          <g key={d}>
            <text x={g.label[0]} y={g.label[1]} className="dirlabel" textAnchor={g.anchor}>
              {d} · {q?.count ?? 0} queued
            </text>
            {shown.map((v, i) => {
              const [x, y] = g.queue(i);
              const w = g.vertical ? 22 : 26;
              const h = g.vertical ? 26 : 22;
              return (
                <g key={v.vehicleId} className={v.type === 'EMERGENCY' ? 'veh emergency' : 'veh'}>
                  <rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx="4" fill={VEHICLE_FILL[v.type]} />
                  <text x={x} y={y + 3} textAnchor="middle" className="vehtext">
                    {SHORT[v.type]}
                  </text>
                  <title>{`${v.vehicleId} (${v.type}) waiting ${Math.round(v.waitingMs / 1000)}s`}</title>
                </g>
              );
            })}
            {vehicles.length > 5 && (
              <text x={g.queue(5)[0]} y={g.queue(5)[1] + 4} textAnchor="middle" className="more">
                +{vehicles.length - 5}
              </text>
            )}
            <g transform={`translate(${g.head[0] - 20}, ${g.head[1] - 22})`} className={mismatch ? 'head mismatch' : 'head'}>
              <rect width="40" height="44" rx="6" className="headbox" />
              <text x="20" y="-5" textAnchor="middle" className="headlabel">{d}</text>
              <circle cx="11" cy="16" r="8" fill={LAMP[desired]} className={desired === 'GREEN' ? 'lamp on' : 'lamp'} />
              <circle cx="29" cy="16" r="8" fill={LAMP[actual as SignalColor | 'UNKNOWN']} className="lamp" />
              <text x="11" y="37" textAnchor="middle" className="lamplabel">CMD</text>
              <text x="29" y="37" textAnchor="middle" className="lamplabel">ACT</text>
              <title>{`${d}: desired ${desired}, actual ${actual}`}</title>
            </g>
          </g>
        );
      })}

      <text x="260" y="252" textAnchor="middle" className="boxtext">
        {stageLabel}
      </text>
      <text x="260" y="276" textAnchor="middle" className="boxcount">
        {view.stage.awaitingAck && view.stage.kind !== 'GREEN'
          ? 'awaiting ACK'
          : view.stage.kind === 'ALL_RED' && remainingMs === 0 && view.totalQueued === 0
            ? 'idle · no demand'
            : remainingMs !== null
            ? `${(remainingMs / 1000).toFixed(1)}s`
            : `${Math.floor(view.stage.elapsedMs / 1000)}s`}
      </text>
    </svg>
  );
}
