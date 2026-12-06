/**
 * Domain types. This module (and everything under src/domain) is framework-agnostic:
 * no HTTP, no database, no timers, no Date.now(). Time is always passed in as `now` (epoch ms).
 */

export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export type SignalColor = 'GREEN' | 'YELLOW' | 'RED';
/** Per-direction signal aspect. Only directions configured on the junction are present. */
export type SignalMap = Partial<Record<Direction, SignalColor>>;

export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';

export interface PhaseConfig {
  /** e.g. "NS" */
  id: string;
  /** Directions that receive GREEN together. Directions in different phases conflict. */
  directions: Direction[];
}

export interface TimingConfig {
  yellowMs: number; // mandatory 5000
  allRedMs: number; // mandatory 2000
  minGreenMs: number;
  maxGreenMs: number;
  ackTimeoutMs: number;
  manualOverrideTtlMs: number;
  emergencyMaxHoldMs: number;
  starvationThresholdMs: number;
}

export interface SchedulingWeights {
  queue: number;
  priority: number;
  waitPerSecond: number;
  waitCapSeconds: number;
  starvationBoost: number;
  hysteresis: number;
}

export interface JunctionConfig {
  id: string;
  name: string;
  phases: PhaseConfig[];
  timing: TimingConfig;
  weights: SchedulingWeights;
}

/**
 * `since` = when the engine entered the stage (desired state changed).
 * `confirmedAt` = when the controller ACKed the signals for this stage. Clearance timers
 * (YELLOW 5s, ALL_RED 2s) are measured from confirmation, so a slow controller can only
 * make clearance LONGER, never shorter.
 * `nextPhaseId` = phase the scheduler committed to when it started clearing (AUTOMATIC mode).
 */
export type Stage =
  | { kind: 'GREEN'; phaseId: string; since: number; confirmedAt?: number }
  | { kind: 'YELLOW'; phaseId: string; since: number; confirmedAt?: number; nextPhaseId?: string }
  | { kind: 'ALL_RED'; since: number; confirmedAt?: number; nextPhaseId?: string };

export interface ControllerCommand {
  commandId: string;
  junctionId: string;
  signals: SignalMap;
  issuedAt: number;
  /** Retries of a fail-safe command while DEGRADED. */
  attempt: number;
}

export type ControllerLink = 'ONLINE' | 'OFFLINE' | 'UNKNOWN';

export interface VehicleRecord {
  vehicleId: string;
  type: VehicleType;
  direction: Direction;
  arrivedAt: number;
}

export interface ManualOverride {
  phaseId: string;
  operatorId: string;
  requestedAt: number;
  expiresAt: number;
}

export interface DegradedInfo {
  reason: string;
  since: number;
}

export interface JunctionState {
  junctionId: string;
  /** Monotonic version, bumped on every committed change (optimistic locking). */
  version: number;
  mode: Mode;
  stage: Stage;
  desired: SignalMap;
  /** Last state the controller confirmed. null = unknown (e.g. after boot). */
  actual: SignalMap | null;
  controllerLink: ControllerLink;
  pendingCommand: ControllerCommand | null;
  lastAckAt: number | null;
  lastCommandAt: number | null;
  commandSeq: number;
  vehicles: Record<string, VehicleRecord>;
  /** Highest sequence_no seen per vehicle (out-of-order protection, survives clearance). */
  vehicleSeq: Record<string, number>;
  /** When each phase last turned GREEN (starvation protection). */
  lastGreenAt: Record<string, number>;
  manual: ManualOverride | null;
  degraded: DegradedInfo | null;
  /** Emergency vehicles whose hold timed out; they no longer preempt (alarm raised). */
  expiredEmergencies: string[];
}

/* ---------------- Inputs ---------------- */

export interface TelemetryEvent {
  event_id: string;
  junction_id: string;
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  timestamp: string;
}

export type OperatorCommand =
  | {
      type: 'MANUAL_GREEN_REQUEST';
      operatorId: string;
      phaseId?: string;
      direction?: Direction;
      ttlMs?: number;
      expectedVersion?: number;
    }
  | { type: 'RETURN_TO_AUTOMATIC'; operatorId: string; expectedVersion?: number };

export type ControllerResponse =
  | { kind: 'ACK'; commandId?: string; reportedSignals?: SignalMap }
  | { kind: 'NACK'; commandId?: string; reason?: string }
  | { kind: 'OFFLINE' };

export type DomainInput =
  | { kind: 'TELEMETRY'; event: TelemetryEvent }
  | { kind: 'COMMAND'; command: OperatorCommand }
  | { kind: 'CONTROLLER'; response: ControllerResponse }
  | { kind: 'TICK' }
  | { kind: 'RECOVER' };

/* ---------------- Outputs ---------------- */

export interface AuditEntry {
  type: string;
  at: number;
  mode: Mode;
  direction?: Direction;
  phaseId?: string;
  actor?: string;
  details?: Record<string, unknown>;
}

export interface DomainResult {
  state: JunctionState;
  audit: AuditEntry[];
  /** Commands to hand to the controller adapter AFTER the state has been persisted. */
  commands: ControllerCommand[];
  /** Outcome for the caller (HTTP response body). */
  outcome: { status: string; [k: string]: unknown };
  /** Whether anything changed (if false the caller may skip persistence). */
  changed: boolean;
}
