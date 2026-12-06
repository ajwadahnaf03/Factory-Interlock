import {
  apply,
  buildJunctionConfig,
  createJunctionState,
  type ControllerCommand,
  type Direction,
  type DomainInput,
  type DomainResult,
  type JunctionConfig,
  type JunctionState,
  type VehicleType,
} from '../src/domain/index.ts';

/** Drives the pure engine with a fake clock and an auto-ACKing fake controller. */
export class Harness {
  config: JunctionConfig;
  state: JunctionState;
  now = 1_700_000_000_000;
  last!: DomainResult;
  commands: ControllerCommand[] = [];
  audit: DomainResult['audit'] = [];
  autoAck = true;
  private seq = new Map<string, number>();
  private evt = 0;

  constructor(overrides: Record<string, unknown> = {}) {
    this.config = buildJunctionConfig({ id: 'J1', ...overrides });
    const r = createJunctionState(this.config, this.now);
    this.state = r.state;
    this.record(r);
    if (this.autoAck) this.ack();
  }

  private record(r: DomainResult) {
    this.last = r;
    this.commands.push(...r.commands);
    this.audit.push(...r.audit);
  }

  input(i: DomainInput): DomainResult {
    const r = apply(this.config, this.state, i, this.now);
    this.state = r.state;
    this.record(r);
    if (this.autoAck && r.commands.length) this.ack();
    return r;
  }

  ack(extra: { commandId?: string; reportedSignals?: any } = {}) {
    const r = apply(this.config, this.state, { kind: 'CONTROLLER', response: { kind: 'ACK', ...extra } }, this.now);
    this.state = r.state;
    this.record(r);
    return r;
  }

  /** Advance the clock in small ticks, like the real 100ms ticker. */
  advance(ms: number, step = 100) {
    const end = this.now + ms;
    while (this.now < end) {
      this.now = Math.min(end, this.now + step);
      this.input({ kind: 'TICK' });
    }
  }

  arrive(vehicleId: string, type: VehicleType, direction: Direction) {
    return this.telemetry('VEHICLE_ARRIVED', vehicleId, type, direction);
  }

  clear(vehicleId: string, type: VehicleType, direction: Direction) {
    return this.telemetry('VEHICLE_CLEARED', vehicleId, type, direction);
  }

  telemetry(eventType: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED', vehicleId: string, type: VehicleType, direction: Direction, seqNo?: number) {
    const seq = seqNo ?? (this.seq.get(vehicleId) ?? 0) + 1;
    this.seq.set(vehicleId, Math.max(seq, this.seq.get(vehicleId) ?? 0));
    return this.input({
      kind: 'TELEMETRY',
      event: {
        event_id: `ev-${++this.evt}`,
        junction_id: this.config.id,
        event_type: eventType,
        vehicle_id: vehicleId,
        vehicle_type: type,
        direction,
        sequence_no: seq,
        timestamp: new Date(this.now).toISOString(),
      },
    });
  }

  get stage() {
    const s = this.state.stage;
    return s.kind === 'ALL_RED' ? 'ALL_RED' : `${s.kind}(${s.phaseId})`;
  }

  stageChanges() {
    return this.audit.filter((a) => a.type === 'STAGE_CHANGED').map((a) => a.details!.to as string);
  }
}
