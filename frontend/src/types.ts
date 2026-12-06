export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export const DIRECTIONS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export const VEHICLE_TYPES: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
export type SignalColor = 'GREEN' | 'YELLOW' | 'RED';
export type SignalMap = Partial<Record<Direction, SignalColor>>;
export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type BehaviorMode = 'AUTO_ACK' | 'MANUAL' | 'AUTO_NACK' | 'OFFLINE' | 'STUCK';

export interface PhaseScore {
  phaseId: string;
  score: number;
  queue: number;
  priority: number;
  oldestWaitSec: number;
  starving: boolean;
  breakdown: { queue: number; priority: number; wait: number; starvation: number };
}

export interface JunctionView {
  id: string;
  name: string;
  version: number;
  mode: Mode;
  serverTime: number;
  stage: {
    kind: 'GREEN' | 'YELLOW' | 'ALL_RED';
    phaseId: string | null;
    nextPhaseId: string | null;
    since: number;
    elapsedMs: number;
    confirmedAt: number | null;
    awaitingAck: boolean;
    remainingMs: number | null;
  };
  desiredSignals: SignalMap;
  actualSignals: SignalMap | null;
  inSync: boolean;
  controller: {
    link: 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
    pendingCommand: { commandId: string; signals: SignalMap; issuedAt: number; attempt: number } | null;
    lastAckAt: number | null;
  };
  controllerBehavior?: { mode: BehaviorMode; ackDelayMs: number };
  queues: Partial<Record<Direction, { count: number; byType: Partial<Record<VehicleType, number>>; vehicles: { vehicleId: string; type: VehicleType; waitingMs: number }[] }>>;
  totalQueued: number;
  emergencies: { vehicleId: string; direction: Direction; arrivedAt: number }[];
  manual: { phaseId: string; operatorId: string; requestedAt: number; expiresAt: number } | null;
  degraded: { reason: string; since: number } | null;
  scores: PhaseScore[];
  config: {
    id: string;
    name: string;
    phases: { id: string; directions: Direction[] }[];
    timing: Record<string, number>;
  };
}

export interface AuditItem {
  id: number;
  at: number;
  type: string;
  mode: Mode;
  direction?: Direction;
  phaseId?: string;
  actor?: string;
  stateVersion: number;
  details?: Record<string, unknown>;
}
