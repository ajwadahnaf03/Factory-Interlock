import { PRIORITY_WEIGHT } from './config.ts';
import type { JunctionConfig, JunctionState, VehicleRecord } from './types.ts';

export interface PhaseScore {
  phaseId: string;
  score: number;
  queue: number;
  priority: number;
  oldestWaitSec: number;
  starving: boolean;
  breakdown: { queue: number; priority: number; wait: number; starvation: number };
}

/** Vehicles waiting on a phase that still compete on score (emergencies preempt instead). */
export function vehiclesForPhase(config: JunctionConfig, state: JunctionState, phaseId: string): VehicleRecord[] {
  const phase = config.phases.find((p) => p.id === phaseId);
  if (!phase) return [];
  return Object.values(state.vehicles).filter((v) => phase.directions.includes(v.direction));
}

/**
 * score(p) = Wq·Q + Wp·P + Ww·min(W, Wcap) + S
 *   Q = vehicles waiting on the phase
 *   P = Σ priority weight (TRUCK 3, FORKLIFT 2, EMPLOYEE_VEHICLE 1)
 *   W = oldest wait on the phase, seconds
 *   S = starvationBoost if the phase has demand and hasn't been GREEN for > starvationThreshold
 * A phase with no demand scores 0. Ties are broken by phase order in the config (deterministic).
 */
export function scorePhases(config: JunctionConfig, state: JunctionState, now: number): PhaseScore[] {
  const w = config.weights;
  return config.phases.map((p) => {
    const vs = vehiclesForPhase(config, state, p.id);
    const queue = vs.length;
    const priority = vs.reduce((s, v) => s + PRIORITY_WEIGHT[v.type], 0);
    const oldestArrival = vs.reduce((m, v) => Math.min(m, v.arrivedAt), Number.POSITIVE_INFINITY);
    const oldestWaitSec = queue ? Math.max(0, (now - oldestArrival) / 1000) : 0;
    const lastGreen = state.lastGreenAt[p.id];
    const redSince = lastGreen ?? oldestArrival;
    const isCurrentGreen = state.stage.kind === 'GREEN' && state.stage.phaseId === p.id;
    const starving =
      queue > 0 && !isCurrentGreen && now - Math.max(redSince, oldestArrival) > config.timing.starvationThresholdMs;
    const breakdown = {
      queue: w.queue * queue,
      priority: w.priority * priority,
      wait: w.waitPerSecond * Math.min(oldestWaitSec, w.waitCapSeconds),
      starvation: starving ? w.starvationBoost : 0,
    };
    const score = round(breakdown.queue + breakdown.priority + breakdown.wait + breakdown.starvation);
    return { phaseId: p.id, score, queue, priority, oldestWaitSec: round(oldestWaitSec), starving, breakdown };
  });
}

/** Highest-scoring phase with demand, excluding `exclude`. Deterministic tie-break on config order. */
export function bestPhase(scores: PhaseScore[], exclude?: string): PhaseScore | null {
  let best: PhaseScore | null = null;
  for (const s of scores) {
    if (s.phaseId === exclude || s.queue === 0) continue;
    if (!best || s.score > best.score) best = s;
  }
  return best;
}

/**
 * AUTOMATIC-mode decision while GREEN(current) has run for `elapsedMs`.
 * Returns the phase that should be served next (=== current means "hold").
 */
export function decideWhileGreen(
  config: JunctionConfig,
  scores: PhaseScore[],
  current: string,
  elapsedMs: number,
): { target: string; reason: string } {
  const challenger = bestPhase(scores, current);
  if (!challenger) return { target: current, reason: 'NO_COMPETING_DEMAND' };
  if (elapsedMs < config.timing.minGreenMs) return { target: current, reason: 'MIN_GREEN' };
  const cur = scores.find((s) => s.phaseId === current)!;
  if (challenger.starving) return { target: challenger.phaseId, reason: 'STARVATION' };
  if (elapsedMs >= config.timing.maxGreenMs) return { target: challenger.phaseId, reason: 'MAX_GREEN' };
  if (cur.queue === 0) return { target: challenger.phaseId, reason: 'GAP_OUT' };
  if (challenger.score > cur.score + config.weights.hysteresis) {
    return { target: challenger.phaseId, reason: 'HIGHER_SCORE' };
  }
  return { target: current, reason: 'CURRENT_STILL_BEST' };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
