import { directionsOf } from './config.ts';
import { InvariantViolation } from './errors.ts';
import type { JunctionConfig, SignalMap, Stage } from './types.ts';

/** Derive the per-direction aspects implied by a stage. This is the ONLY way signals are produced. */
export function signalsForStage(config: JunctionConfig, stage: Stage): SignalMap {
  const out: SignalMap = {};
  for (const d of directionsOf(config)) out[d] = 'RED';
  if (stage.kind === 'GREEN' || stage.kind === 'YELLOW') {
    const phase = config.phases.find((p) => p.id === stage.phaseId);
    if (!phase) throw new InvariantViolation(`Unknown phase ${stage.phaseId}`);
    for (const d of phase.directions) out[d] = stage.kind;
  }
  return out;
}

export function allRed(config: JunctionConfig): SignalMap {
  return signalsForStage(config, { kind: 'ALL_RED', since: 0 });
}

export function signalsEqual(a: SignalMap | null, b: SignalMap | null): boolean {
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a as any)[k] !== (b as any)[k]) return false;
  return true;
}

/**
 * Invariant 1 (generalised): at most ONE phase may show a non-RED aspect at any moment.
 * With the default phases this means NORTH+SOUTH and EAST+WEST are never GREEN (or YELLOW)
 * at the same time. Returns a list of violations (empty = safe).
 */
export function conflictViolations(config: JunctionConfig, signals: SignalMap): string[] {
  const active = config.phases.filter((p) => p.directions.some((d) => signals[d] && signals[d] !== 'RED'));
  const problems: string[] = [];
  if (active.length > 1) {
    problems.push(`Conflicting phases active simultaneously: ${active.map((p) => p.id).join(' + ')}`);
  }
  for (const p of config.phases) {
    const colours = new Set(p.directions.map((d) => signals[d] ?? 'RED'));
    if (colours.size > 1) problems.push(`Phase ${p.id} has mixed aspects`);
  }
  return problems;
}

export function assertNoConflicts(config: JunctionConfig, signals: SignalMap): void {
  const v = conflictViolations(config, signals);
  if (v.length) throw new InvariantViolation(v.join('; '), { signals });
}

/**
 * Invariant 2: the only legal stage transitions are
 *   GREEN(p) -> YELLOW(p) -> ALL_RED -> GREEN(q)
 * A stage may also be "re-entered" (same kind + phase) — that is not a transition.
 * Recovery may enter YELLOW(p) directly when the controller could still be showing GREEN(p).
 */
export function assertLegalTransition(from: Stage, to: Stage, opts: { recovery?: boolean } = {}): void {
  if (from.kind === to.kind && (from as any).phaseId === (to as any).phaseId) return;
  const ok =
    (from.kind === 'GREEN' && to.kind === 'YELLOW' && from.phaseId === to.phaseId) ||
    (from.kind === 'YELLOW' && to.kind === 'ALL_RED') ||
    (from.kind === 'ALL_RED' && to.kind === 'GREEN') ||
    (opts.recovery === true && to.kind === 'YELLOW' && (from as any).phaseId === to.phaseId) ||
    (opts.recovery === true && from.kind === 'ALL_RED' && to.kind === 'ALL_RED');
  if (!ok) {
    throw new InvariantViolation(`Illegal stage transition ${describe(from)} -> ${describe(to)}`);
  }
}

export function describe(stage: Stage): string {
  return stage.kind === 'ALL_RED' ? 'ALL_RED' : `${stage.kind}(${stage.phaseId})`;
}
