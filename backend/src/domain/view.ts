import { directionsOf } from './config.ts';
import { activeEmergencies, deriveMode } from './engine.ts';
import { scorePhases } from './scheduler.ts';
import type { Direction, JunctionConfig, JunctionState, VehicleType } from './types.ts';

/** Read model sent to clients. Pure function of (config, state, now). */
export function junctionView(config: JunctionConfig, s: JunctionState, now: number) {
  const st = s.stage;
  const duration = st.kind === 'YELLOW' ? config.timing.yellowMs : st.kind === 'ALL_RED' ? config.timing.allRedMs : null;
  const queues = {} as Record<Direction, { count: number; byType: Partial<Record<VehicleType, number>>; vehicles: unknown[] }>;
  for (const d of directionsOf(config)) queues[d] = { count: 0, byType: {}, vehicles: [] };
  for (const v of Object.values(s.vehicles).sort((a, b) => a.arrivedAt - b.arrivedAt)) {
    const q = queues[v.direction];
    if (!q) continue;
    q.count += 1;
    q.byType[v.type] = (q.byType[v.type] ?? 0) + 1;
    q.vehicles.push({ vehicleId: v.vehicleId, type: v.type, waitingMs: now - v.arrivedAt });
  }
  return {
    id: config.id,
    name: config.name,
    version: s.version,
    mode: deriveMode(config, s, now),
    serverTime: now,
    stage: {
      kind: st.kind,
      phaseId: st.kind === 'ALL_RED' ? null : st.phaseId,
      nextPhaseId: st.kind === 'GREEN' ? null : (st.nextPhaseId ?? null),
      since: st.since,
      elapsedMs: now - st.since,
      confirmedAt: st.confirmedAt ?? null,
      awaitingAck: st.confirmedAt === undefined,
      remainingMs:
        duration === null ? null : st.confirmedAt === undefined ? duration : Math.max(0, duration - (now - st.confirmedAt)),
    },
    desiredSignals: s.desired,
    actualSignals: s.actual,
    inSync: s.actual !== null && JSON.stringify(sortKeys(s.actual)) === JSON.stringify(sortKeys(s.desired)),
    controller: {
      link: s.controllerLink,
      pendingCommand: s.pendingCommand,
      lastAckAt: s.lastAckAt,
    },
    queues,
    totalQueued: Object.keys(s.vehicles).length,
    emergencies: activeEmergencies(s).map((v) => ({ vehicleId: v.vehicleId, direction: v.direction, arrivedAt: v.arrivedAt })),
    manual: s.manual,
    degraded: s.degraded,
    scores: scorePhases(config, s, now),
    config,
  };
}

function sortKeys(o: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}

export type JunctionView = ReturnType<typeof junctionView>;
