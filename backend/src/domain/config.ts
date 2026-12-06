import { DomainError } from './errors.ts';
import {
  DIRECTIONS,
  type Direction,
  type JunctionConfig,
  type PhaseConfig,
  type SchedulingWeights,
  type TimingConfig,
} from './types.ts';

/** Clearance timings are mandated by the safety spec and cannot be shortened per junction. */
export const MANDATORY_YELLOW_MS = 5000;
export const MANDATORY_ALL_RED_MS = 2000;

export const DEFAULT_TIMING: TimingConfig = {
  yellowMs: MANDATORY_YELLOW_MS,
  allRedMs: MANDATORY_ALL_RED_MS,
  minGreenMs: 8000,
  maxGreenMs: 40000,
  ackTimeoutMs: 3000,
  manualOverrideTtlMs: 120000,
  emergencyMaxHoldMs: 120000,
  starvationThresholdMs: 60000,
};

export const DEFAULT_WEIGHTS: SchedulingWeights = {
  queue: 10,
  priority: 4,
  waitPerSecond: 1,
  waitCapSeconds: 120,
  starvationBoost: 1000,
  hysteresis: 15,
};

export const DEFAULT_PHASES: PhaseConfig[] = [
  { id: 'NS', directions: ['NORTH', 'SOUTH'] },
  { id: 'EW', directions: ['EAST', 'WEST'] },
];

/** Priority weight used in scoring. An active EMERGENCY preempts instead of competing on score;
 * the weight only matters once its preemption hold has expired. */
export const PRIORITY_WEIGHT = { EMERGENCY: 5, TRUCK: 3, FORKLIFT: 2, EMPLOYEE_VEHICLE: 1 } as const;
/** Ordinal for display / tie-breaking: EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE. */
export const PRIORITY_RANK = { EMERGENCY: 4, TRUCK: 3, FORKLIFT: 2, EMPLOYEE_VEHICLE: 1 } as const;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function num(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a number between ${min} and ${max}`);
  }
  return v;
}

/** Validate + normalise a junction definition coming from the outside world. */
export function buildJunctionConfig(input: unknown): JunctionConfig {
  if (!input || typeof input !== 'object') throw new DomainError('VALIDATION_ERROR', 'Body must be an object');
  const raw = input as Record<string, any>;

  const id = raw.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new DomainError('VALIDATION_ERROR', 'id must match ' + ID_RE.source);
  }
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 100) : id;

  const phases: PhaseConfig[] = raw.phases === undefined ? DEFAULT_PHASES : validatePhases(raw.phases);

  const t = { ...DEFAULT_TIMING, ...(raw.timing ?? {}) };
  if (t.yellowMs !== MANDATORY_YELLOW_MS || t.allRedMs !== MANDATORY_ALL_RED_MS) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `Clearance timings are fixed by the safety spec (yellow ${MANDATORY_YELLOW_MS}ms, all-red ${MANDATORY_ALL_RED_MS}ms)`,
    );
  }
  const timing: TimingConfig = {
    yellowMs: MANDATORY_YELLOW_MS,
    allRedMs: MANDATORY_ALL_RED_MS,
    minGreenMs: num(t.minGreenMs, 'timing.minGreenMs', 1000, 300000),
    maxGreenMs: num(t.maxGreenMs, 'timing.maxGreenMs', 1000, 600000),
    ackTimeoutMs: num(t.ackTimeoutMs, 'timing.ackTimeoutMs', 200, 60000),
    manualOverrideTtlMs: num(t.manualOverrideTtlMs, 'timing.manualOverrideTtlMs', 5000, 3600000),
    emergencyMaxHoldMs: num(t.emergencyMaxHoldMs, 'timing.emergencyMaxHoldMs', 10000, 3600000),
    starvationThresholdMs: num(t.starvationThresholdMs, 'timing.starvationThresholdMs', 5000, 3600000),
  };
  if (timing.maxGreenMs < timing.minGreenMs) {
    throw new DomainError('VALIDATION_ERROR', 'timing.maxGreenMs must be >= timing.minGreenMs');
  }

  const w = { ...DEFAULT_WEIGHTS, ...(raw.weights ?? {}) };
  const weights: SchedulingWeights = {
    queue: num(w.queue, 'weights.queue', 0, 1000),
    priority: num(w.priority, 'weights.priority', 0, 1000),
    waitPerSecond: num(w.waitPerSecond, 'weights.waitPerSecond', 0, 1000),
    waitCapSeconds: num(w.waitCapSeconds, 'weights.waitCapSeconds', 0, 3600),
    starvationBoost: num(w.starvationBoost, 'weights.starvationBoost', 0, 100000),
    hysteresis: num(w.hysteresis, 'weights.hysteresis', 0, 10000),
  };

  return { id, name, phases, timing, weights };
}

function validatePhases(input: unknown): PhaseConfig[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 4) {
    throw new DomainError('VALIDATION_ERROR', 'phases must be an array of 2–4 phases');
  }
  const seenDirs = new Set<Direction>();
  const seenIds = new Set<string>();
  return input.map((p: any, i: number) => {
    if (!p || typeof p.id !== 'string' || !ID_RE.test(p.id)) {
      throw new DomainError('VALIDATION_ERROR', `phases[${i}].id is invalid`);
    }
    if (seenIds.has(p.id)) throw new DomainError('VALIDATION_ERROR', `duplicate phase id ${p.id}`);
    seenIds.add(p.id);
    if (!Array.isArray(p.directions) || p.directions.length === 0) {
      throw new DomainError('VALIDATION_ERROR', `phases[${i}].directions must be non-empty`);
    }
    for (const d of p.directions) {
      if (!DIRECTIONS.includes(d)) throw new DomainError('VALIDATION_ERROR', `unknown direction ${d}`);
      if (seenDirs.has(d)) {
        throw new DomainError('VALIDATION_ERROR', `direction ${d} appears in more than one phase`);
      }
      seenDirs.add(d);
    }
    return { id: p.id, directions: [...p.directions] };
  });
}

export function directionsOf(config: JunctionConfig): Direction[] {
  return config.phases.flatMap((p) => p.directions);
}

export function phaseOfDirection(config: JunctionConfig, d: Direction): PhaseConfig | undefined {
  return config.phases.find((p) => p.directions.includes(d));
}
