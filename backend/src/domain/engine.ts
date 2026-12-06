/**
 * The junction state machine. Pure: apply(config, state, input, now) -> DomainResult.
 * No I/O, no clocks, no timers — deterministic and unit-testable without HTTP or a database.
 *
 * Stage cycle (the only legal one):   GREEN(p) -> YELLOW(p) [5s] -> ALL_RED [2s] -> GREEN(q)
 * Mode precedence (derived each step): DEGRADED > EMERGENCY > MANUAL > AUTOMATIC
 */
import { directionsOf, phaseOfDirection } from './config.ts';
import { DomainError, InvariantViolation } from './errors.ts';
import { decideWhileGreen, scorePhases, bestPhase } from './scheduler.ts';
import {
  allRed,
  assertLegalTransition,
  assertNoConflicts,
  conflictViolations,
  describe,
  signalsEqual,
  signalsForStage,
} from './signals.ts';
import type {
  AuditEntry,
  ControllerCommand,
  ControllerResponse,
  DomainInput,
  DomainResult,
  JunctionConfig,
  JunctionState,
  Mode,
  OperatorCommand,
  Stage,
  TelemetryEvent,
  VehicleRecord,
} from './types.ts';

const MIN_MANUAL_TTL = 5000;
const MAX_MANUAL_TTL = 3600000;

/** Fresh junction: rests in ALL_RED and immediately asks the controller to confirm it. */
export function createJunctionState(config: JunctionConfig, now: number): DomainResult {
  const base: JunctionState = {
    junctionId: config.id,
    version: 0,
    mode: 'AUTOMATIC',
    stage: { kind: 'ALL_RED', since: now },
    desired: allRed(config),
    actual: null,
    controllerLink: 'UNKNOWN',
    pendingCommand: null,
    lastAckAt: null,
    lastCommandAt: null,
    commandSeq: 0,
    vehicles: {},
    vehicleSeq: {},
    lastGreenAt: {},
    manual: null,
    degraded: null,
    expiredEmergencies: [],
  };
  const ctx = new Ctx(config, base, now);
  ctx.audit('JUNCTION_CREATED', { details: { name: config.name, phases: config.phases } });
  ctx.issueCommand();
  return ctx.finish({ status: 'created' }, true);
}

export function apply(config: JunctionConfig, state: JunctionState, input: DomainInput, now: number): DomainResult {
  const ctx = new Ctx(config, structuredClone(state), now);
  let outcome: DomainResult['outcome'] = { status: 'ok' };
  switch (input.kind) {
    case 'TELEMETRY':
      outcome = ctx.onTelemetry(input.event);
      break;
    case 'COMMAND':
      outcome = ctx.onCommand(input.command);
      break;
    case 'CONTROLLER':
      outcome = ctx.onController(input.response);
      break;
    case 'RECOVER':
      outcome = ctx.onRecover();
      break;
    case 'TICK':
      break;
  }
  ctx.step();
  return ctx.finish(outcome, JSON.stringify(stripVersion(state)) !== JSON.stringify(stripVersion(ctx.s)));
}

/** Mode is derived, never set directly. */
export function deriveMode(config: JunctionConfig, s: JunctionState, now: number): Mode {
  if (s.degraded) return 'DEGRADED';
  if (activeEmergencies(s).length) return 'EMERGENCY';
  if (s.manual && s.manual.expiresAt > now) return 'MANUAL';
  return 'AUTOMATIC';
}

export function activeEmergencies(s: JunctionState): VehicleRecord[] {
  return Object.values(s.vehicles)
    .filter((v) => v.type === 'EMERGENCY' && !s.expiredEmergencies.includes(v.vehicleId))
    .sort((a, b) => a.arrivedAt - b.arrivedAt || a.vehicleId.localeCompare(b.vehicleId));
}

function stripVersion(s: JunctionState) {
  const { version, ...rest } = s;
  return rest;
}

/** Mutable working copy for a single input. Discarded if anything throws. */
class Ctx {
  readonly auditLog: AuditEntry[] = [];
  readonly commands: ControllerCommand[] = [];
  readonly config: JunctionConfig;
  readonly s: JunctionState;
  readonly now: number;
  private readonly startMode: Mode;

  constructor(config: JunctionConfig, s: JunctionState, now: number) {
    this.config = config;
    this.s = s;
    this.now = now;
    this.startMode = s.mode;
  }

  audit(type: string, extra: Partial<Omit<AuditEntry, 'type' | 'at' | 'mode'>> = {}) {
    this.auditLog.push({ type, at: this.now, mode: deriveMode(this.config, this.s, this.now), ...extra });
  }

  /* ------------------------------------------------------------------ telemetry */

  onTelemetry(e: TelemetryEvent): DomainResult['outcome'] {
    const s = this.s;
    if (e.junction_id !== this.config.id) {
      throw new DomainError('VALIDATION_ERROR', `Event is for junction ${e.junction_id}, not ${this.config.id}`);
    }
    if (!phaseOfDirection(this.config, e.direction)) {
      throw new DomainError('VALIDATION_ERROR', `Direction ${e.direction} is not configured on ${this.config.id}`);
    }
    const base = { direction: e.direction, actor: `vehicle:${e.vehicle_id}` };
    const last = s.vehicleSeq[e.vehicle_id];
    if (last !== undefined && e.sequence_no <= last) {
      // Out-of-order / replayed: a newer event for this vehicle has already been applied.
      this.audit('TELEMETRY_STALE_IGNORED', {
        ...base,
        details: { event_id: e.event_id, event_type: e.event_type, sequence_no: e.sequence_no, last_applied: last },
      });
      return { status: 'stale', last_applied_sequence_no: last };
    }
    s.vehicleSeq[e.vehicle_id] = e.sequence_no;
    const details = { event_id: e.event_id, vehicle_type: e.vehicle_type, sequence_no: e.sequence_no };

    if (e.event_type === 'VEHICLE_ARRIVED') {
      const existing = s.vehicles[e.vehicle_id];
      s.vehicles[e.vehicle_id] = {
        vehicleId: e.vehicle_id,
        type: e.vehicle_type,
        direction: e.direction,
        arrivedAt: existing && existing.direction === e.direction ? existing.arrivedAt : this.now,
      };
      this.audit('VEHICLE_ARRIVED', { ...base, details });
      if (e.vehicle_type === 'EMERGENCY') {
        this.audit(s.degraded ? 'EMERGENCY_BLOCKED_BY_FAULT' : 'EMERGENCY_PREEMPTION_REQUESTED', {
          ...base,
          phaseId: phaseOfDirection(this.config, e.direction)!.id,
          details,
        });
      }
      return { status: existing ? 'updated' : 'accepted' };
    }

    // VEHICLE_CLEARED
    if (!s.vehicles[e.vehicle_id]) {
      // Clear for a vehicle we never saw (or already cleared): queues can never go below zero.
      this.audit('VEHICLE_CLEARED_UNKNOWN', { ...base, details });
      return { status: 'ignored_not_in_queue' };
    }
    delete s.vehicles[e.vehicle_id];
    s.expiredEmergencies = s.expiredEmergencies.filter((id) => id !== e.vehicle_id);
    this.audit('VEHICLE_CLEARED', { ...base, details });
    return { status: 'accepted' };
  }

  /* ------------------------------------------------------------------ operator commands */

  onCommand(c: OperatorCommand): DomainResult['outcome'] {
    const s = this.s;
    if (c.expectedVersion !== undefined && c.expectedVersion !== s.version) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Junction changed since you loaded it (expected v${c.expectedVersion}, now v${s.version}). Refresh and retry.`,
        { currentVersion: s.version },
      );
    }
    const actor = `operator:${c.operatorId}`;

    if (c.type === 'RETURN_TO_AUTOMATIC') {
      if (s.degraded) {
        const confirmed =
          s.stage.kind === 'ALL_RED' && s.pendingCommand === null && signalsEqual(s.actual, s.desired);
        if (!confirmed || s.controllerLink !== 'ONLINE') {
          throw new DomainError(
            'COMMAND_REJECTED',
            'Cannot leave DEGRADED until the controller is ONLINE and has confirmed ALL_RED',
          );
        }
        this.audit('FAULT_CLEARED', { actor, details: { previousReason: s.degraded.reason } });
        s.degraded = null;
        s.manual = null;
        return { status: 'fault_cleared' };
      }
      if (s.manual) {
        this.audit('MANUAL_OVERRIDE_RELEASED', { actor, phaseId: s.manual.phaseId });
        s.manual = null;
        return { status: 'released' };
      }
      return { status: 'noop', message: 'Already automatic' };
    }

    // MANUAL_GREEN_REQUEST
    let phaseId = c.phaseId;
    if (!phaseId && c.direction) phaseId = phaseOfDirection(this.config, c.direction)?.id;
    if (!phaseId || !this.config.phases.some((p) => p.id === phaseId)) {
      throw new DomainError('VALIDATION_ERROR', 'MANUAL_GREEN_REQUEST needs a valid phase_id or direction');
    }
    if (s.degraded) {
      throw new DomainError('COMMAND_REJECTED', 'Junction is DEGRADED; reset the fault before manual control');
    }
    const ttl = Math.min(MAX_MANUAL_TTL, Math.max(MIN_MANUAL_TTL, c.ttlMs ?? this.config.timing.manualOverrideTtlMs));
    const prev = s.manual && s.manual.expiresAt > this.now ? s.manual : null;
    s.manual = { phaseId, operatorId: c.operatorId, requestedAt: this.now, expiresAt: this.now + ttl };

    let status = 'accepted';
    if (prev && prev.phaseId === phaseId) {
      status = 'refreshed';
      this.audit('MANUAL_OVERRIDE_REFRESHED', { actor, phaseId, details: { expiresAt: s.manual.expiresAt } });
    } else {
      if (prev) {
        this.audit('MANUAL_OVERRIDE_SUPERSEDED', {
          actor,
          phaseId,
          details: { previousPhase: prev.phaseId, previousOperator: prev.operatorId },
        });
      }
      this.audit('MANUAL_OVERRIDE_SET', { actor, phaseId, details: { ttlMs: ttl, expiresAt: s.manual.expiresAt } });
    }
    if (activeEmergencies(s).length) {
      status = 'deferred_emergency_active';
      this.audit('MANUAL_OVERRIDE_DEFERRED', { actor, phaseId, details: { reason: 'EMERGENCY in progress' } });
    }
    return { status, expiresAt: s.manual.expiresAt, phaseId };
  }

  /* ------------------------------------------------------------------ controller feedback */

  onController(r: ControllerResponse): DomainResult['outcome'] {
    const s = this.s;
    if (r.kind === 'OFFLINE') {
      s.controllerLink = 'OFFLINE';
      s.actual = null; // cannot vouch for lamps we can no longer see
      this.audit('CONTROLLER_OFFLINE', { actor: 'controller' });
      this.degrade('CONTROLLER_OFFLINE');
      return { status: 'degraded' };
    }
    const pending = s.pendingCommand;
    if (!pending) {
      this.audit('CONTROLLER_RESPONSE_IGNORED', { actor: 'controller', details: { kind: r.kind, reason: 'no pending command' } });
      return { status: 'ignored_no_pending_command' };
    }
    if (r.commandId && r.commandId !== pending.commandId) {
      this.audit('CONTROLLER_RESPONSE_STALE', {
        actor: 'controller',
        details: { kind: r.kind, commandId: r.commandId, pending: pending.commandId },
      });
      return { status: 'stale', pendingCommandId: pending.commandId };
    }
    s.controllerLink = 'ONLINE';
    s.lastAckAt = this.now;
    s.pendingCommand = null;

    if (r.kind === 'NACK') {
      this.audit('COMMAND_NACKED', { actor: 'controller', details: { commandId: pending.commandId, reason: r.reason } });
      this.degrade('COMMAND_NACK');
      return { status: 'degraded' };
    }

    const reported = r.reportedSignals ?? pending.signals;
    s.actual = { ...reported };
    this.audit('COMMAND_ACKED', {
      actor: 'controller',
      details: { commandId: pending.commandId, latencyMs: this.now - pending.issuedAt, actual: s.actual },
    });
    const conflicts = conflictViolations(this.config, s.actual);
    if (conflicts.length) {
      this.audit('CONTROLLER_REPORTED_CONFLICT', { actor: 'controller', details: { conflicts, actual: s.actual } });
      this.degrade('CONTROLLER_REPORTED_CONFLICT');
      return { status: 'degraded' };
    }
    if (!signalsEqual(s.actual, s.desired)) {
      this.audit('STATE_DIVERGENCE', { actor: 'controller', details: { desired: s.desired, actual: s.actual } });
      this.degrade('STATE_DIVERGENCE');
      return { status: 'degraded' };
    }
    if (s.stage.confirmedAt === undefined) s.stage.confirmedAt = this.now;
    return { status: 'acknowledged' };
  }

  /* ------------------------------------------------------------------ crash recovery */

  onRecover(): DomainResult['outcome'] {
    const s = this.s;
    const before = describe(s.stage);
    this.audit('RECOVERY_STARTED', {
      details: { lastStage: before, hadPendingCommand: s.pendingCommand?.commandId ?? null },
    });
    // We cannot know what the physical controller is showing: forget actual + any in-flight command.
    s.pendingCommand = null;
    s.actual = null;
    s.controllerLink = 'UNKNOWN';
    const st = s.stage;
    // If GREEN(p) may still be lit, we must still clear through YELLOW(p) -> ALL_RED.
    const next: Stage =
      st.kind === 'ALL_RED' ? { kind: 'ALL_RED', since: this.now } : { kind: 'YELLOW', phaseId: st.phaseId, since: this.now };
    this.setStage(next, { recovery: true, reason: 'RECOVERY' });
    return { status: 'recovering', from: before };
  }

  /* ------------------------------------------------------------------ the scheduler step */

  step(): void {
    const s = this.s;
    const now = this.now;
    const t = this.config.timing;

    // 1. Expiries.
    if (s.manual && s.manual.expiresAt <= now) {
      this.audit('MANUAL_OVERRIDE_EXPIRED', { phaseId: s.manual.phaseId, actor: `operator:${s.manual.operatorId}` });
      s.manual = null;
    }
    for (const v of activeEmergencies(s)) {
      if (now - v.arrivedAt > t.emergencyMaxHoldMs) {
        s.expiredEmergencies.push(v.vehicleId);
        this.audit('EMERGENCY_HOLD_EXPIRED_ALARM', { direction: v.direction, actor: `vehicle:${v.vehicleId}` });
      }
    }

    // 2. Controller ACK timeout.
    if (s.pendingCommand && now - s.pendingCommand.issuedAt > t.ackTimeoutMs) {
      const cmd = s.pendingCommand;
      // The PLC may or may not have applied the command: what it shows is now unknown.
      s.actual = null;
      if (s.degraded) {
        this.audit('COMMAND_RETRY', { details: { timedOut: cmd.commandId, attempt: cmd.attempt + 1 } });
        this.issueCommand(cmd.attempt + 1);
      } else {
        this.audit('COMMAND_TIMEOUT', { details: { commandId: cmd.commandId, ackTimeoutMs: t.ackTimeoutMs } });
        s.pendingCommand = null;
        if (s.controllerLink === 'ONLINE') s.controllerLink = 'UNKNOWN';
        this.degrade('ACK_TIMEOUT');
      }
    }

    // 3. Stage progression.
    if (s.degraded) return this.stepDegraded();

    const mode = deriveMode(this.config, s, now);
    const st = s.stage;
    const confirmedFor = (ms: number) => st.confirmedAt !== undefined && now - st.confirmedAt >= ms;

    if (st.kind === 'GREEN') {
      let target = st.phaseId;
      let reason = '';
      if (mode === 'EMERGENCY' || mode === 'MANUAL') {
        target = this.overrideTarget(mode)!;
        reason = mode === 'EMERGENCY' ? 'EMERGENCY_PREEMPTION' : 'MANUAL_OVERRIDE';
      } else {
        const d = decideWhileGreen(this.config, scorePhases(this.config, s, now), st.phaseId, now - st.since);
        target = d.target;
        reason = d.reason;
      }
      if (target !== st.phaseId) {
        this.setStage({ kind: 'YELLOW', phaseId: st.phaseId, since: now, nextPhaseId: target }, { reason });
      }
      return;
    }

    if (st.kind === 'YELLOW') {
      if (confirmedFor(t.yellowMs)) {
        this.setStage({ kind: 'ALL_RED', since: now, nextPhaseId: st.nextPhaseId }, { reason: 'CLEARANCE' });
      }
      return;
    }

    // ALL_RED
    if (!confirmedFor(t.allRedMs)) return;
    let target: string | null = null;
    if (mode === 'EMERGENCY' || mode === 'MANUAL') {
      target = this.overrideTarget(mode);
    } else {
      const scores = scorePhases(this.config, s, now);
      const committed = st.nextPhaseId && scores.find((x) => x.phaseId === st.nextPhaseId && x.queue > 0);
      target = committed ? st.nextPhaseId! : bestPhase(scores)?.phaseId ?? null;
    }
    if (target) {
      this.setStage({ kind: 'GREEN', phaseId: target, since: now }, { reason: mode });
    }
  }

  /** In DEGRADED: finish any clearance (time-based, controller is untrusted), then hold ALL_RED. */
  private stepDegraded(): void {
    const s = this.s;
    const st = s.stage;
    if (st.kind === 'GREEN') {
      this.setStage({ kind: 'YELLOW', phaseId: st.phaseId, since: this.now }, { reason: 'FAIL_SAFE' });
    } else if (st.kind === 'YELLOW' && this.now - st.since >= this.config.timing.yellowMs) {
      this.setStage({ kind: 'ALL_RED', since: this.now }, { reason: 'FAIL_SAFE' });
    } else if (
      !s.pendingCommand &&
      !signalsEqual(s.actual, s.desired) &&
      (s.lastCommandAt === null || this.now - s.lastCommandAt >= this.config.timing.ackTimeoutMs)
    ) {
      this.audit('COMMAND_RETRY', { details: { reason: 'fail-safe state not confirmed' } });
      this.issueCommand(2);
    }
  }

  private overrideTarget(mode: Mode): string | null {
    if (mode === 'EMERGENCY') {
      const first = activeEmergencies(this.s)[0];
      return phaseOfDirection(this.config, first.direction)!.id;
    }
    return this.s.manual?.phaseId ?? null;
  }

  degrade(reason: string): void {
    const s = this.s;
    if (s.degraded) {
      this.audit('FAULT_REPEATED', { details: { reason, activeReason: s.degraded.reason } });
      return;
    }
    s.degraded = { reason, since: this.now };
    this.audit('DEGRADED_ENTERED', { details: { reason } });
  }

  /* ------------------------------------------------------------------ primitives */

  setStage(next: Stage, opts: { reason: string; recovery?: boolean }): void {
    const s = this.s;
    assertLegalTransition(s.stage, next, { recovery: opts.recovery });
    const desired = signalsForStage(this.config, next);
    assertNoConflicts(this.config, desired);
    if (next.kind === 'GREEN') {
      if (s.degraded) throw new InvariantViolation('GREEN is forbidden while DEGRADED');
      s.lastGreenAt[next.phaseId] = this.now;
    }
    const from = describe(s.stage);
    s.stage = next;
    s.desired = desired;
    this.audit('STAGE_CHANGED', {
      phaseId: next.kind === 'ALL_RED' ? next.nextPhaseId : next.phaseId,
      details: { from, to: describe(next), reason: opts.reason, desired },
    });
    this.issueCommand();
  }

  /** Write-ahead: the command is part of the state that gets persisted BEFORE dispatch. */
  issueCommand(attempt = 1): void {
    const s = this.s;
    s.commandSeq += 1;
    const cmd: ControllerCommand = {
      commandId: `${s.junctionId}-c${s.commandSeq}`,
      junctionId: s.junctionId,
      signals: { ...s.desired },
      issuedAt: this.now,
      attempt,
    };
    s.pendingCommand = cmd;
    s.lastCommandAt = this.now;
    this.commands.push(cmd);
    this.audit('COMMAND_ISSUED', { details: { commandId: cmd.commandId, signals: cmd.signals, attempt } });
  }

  finish(outcome: DomainResult['outcome'], changed: boolean): DomainResult {
    const s = this.s;
    // Final safety net: re-verify every invariant on the state we are about to hand back.
    assertNoConflicts(this.config, s.desired);
    if (!signalsEqual(s.desired, signalsForStage(this.config, s.stage))) {
      throw new InvariantViolation('desired signals do not match stage');
    }
    if (s.degraded && s.stage.kind === 'GREEN') throw new InvariantViolation('GREEN while DEGRADED');
    for (const d of Object.keys(s.desired)) {
      if (!directionsOf(this.config).includes(d as any)) throw new InvariantViolation(`unknown direction ${d}`);
    }

    const mode = deriveMode(this.config, s, this.now);
    if (mode !== this.startMode) {
      s.mode = mode;
      this.auditLog.push({ type: 'MODE_CHANGED', at: this.now, mode, details: { from: this.startMode, to: mode } });
      changed = true;
    }
    if (changed || this.auditLog.length) s.version += 1;
    return {
      state: s,
      audit: this.auditLog,
      commands: this.commands,
      outcome,
      changed: changed || this.auditLog.length > 0,
    };
  }
}
