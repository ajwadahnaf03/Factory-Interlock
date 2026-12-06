/**
 * Controller adapter. In production this would speak Modbus/OPC-UA/MQTT to a PLC; here it
 * simulates one. The domain never talks to it directly: the service hands it commands only
 * AFTER they have been persisted, and feeds its responses back in as domain inputs.
 */
import type { ControllerCommand, ControllerResponse, SignalMap } from '../domain/types.ts';

export interface ControllerAdapter {
  send(cmd: ControllerCommand): void;
}

export type ResponseSink = (junctionId: string, response: ControllerResponse) => void;

export const BEHAVIORS = ['AUTO_ACK', 'MANUAL', 'AUTO_NACK', 'OFFLINE', 'STUCK'] as const;
export type BehaviorMode = (typeof BEHAVIORS)[number];

export interface Behavior {
  /**
   * AUTO_ACK  – acknowledge every command after ackDelayMs
   * MANUAL    – do nothing; an operator answers via POST /api/controller/ack
   * AUTO_NACK – reject every command after ackDelayMs
   * OFFLINE   – silently drop commands (the engine will time out)
   * STUCK     – ACK but report the previous signals (relay stuck → divergence)
   */
  mode: BehaviorMode;
  ackDelayMs: number;
}

export class SimulatedController implements ControllerAdapter {
  private behaviors = new Map<string, Behavior>();
  private lastApplied = new Map<string, SignalMap>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private sink: ResponseSink = () => {};
  readonly sent: ControllerCommand[] = [];

  private readonly defaults: Behavior;

  constructor(defaults: Behavior = { mode: 'AUTO_ACK', ackDelayMs: 250 }) {
    this.defaults = defaults;
  }

  onResponse(sink: ResponseSink): void {
    this.sink = sink;
  }

  getBehavior(junctionId: string): Behavior {
    return this.behaviors.get(junctionId) ?? { ...this.defaults };
  }

  setBehavior(junctionId: string, b: Partial<Behavior>): Behavior {
    const next = { ...this.getBehavior(junctionId), ...b };
    this.behaviors.set(junctionId, next);
    return next;
  }

  send(cmd: ControllerCommand): void {
    this.sent.push(cmd);
    if (this.sent.length > 200) this.sent.shift();
    const b = this.getBehavior(cmd.junctionId);
    switch (b.mode) {
      case 'AUTO_ACK':
        this.later(b.ackDelayMs, () => {
          this.lastApplied.set(cmd.junctionId, cmd.signals);
          this.sink(cmd.junctionId, { kind: 'ACK', commandId: cmd.commandId, reportedSignals: cmd.signals });
        });
        break;
      case 'AUTO_NACK':
        this.later(b.ackDelayMs, () =>
          this.sink(cmd.junctionId, { kind: 'NACK', commandId: cmd.commandId, reason: 'SIMULATED_NACK' }),
        );
        break;
      case 'STUCK': {
        const previous = this.lastApplied.get(cmd.junctionId) ?? cmd.signals;
        const reported = Object.fromEntries(Object.keys(cmd.signals).map((d) => [d, (previous as any)[d] ?? 'RED']));
        this.later(b.ackDelayMs, () =>
          this.sink(cmd.junctionId, { kind: 'ACK', commandId: cmd.commandId, reportedSignals: reported }),
        );
        break;
      }
      case 'MANUAL':
      case 'OFFLINE':
        break;
    }
  }

  /** Manual responses from the operator console. Never blocks: delays are timers. */
  respond(
    junctionId: string,
    kind: 'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK',
    opts: { commandId?: string; delayMs?: number; reportedSignals?: SignalMap; reason?: string } = {},
  ): void {
    if (kind === 'OFFLINE') {
      this.setBehavior(junctionId, { mode: 'OFFLINE' });
      this.sink(junctionId, { kind: 'OFFLINE' });
      return;
    }
    if (kind === 'NACK') {
      this.sink(junctionId, { kind: 'NACK', commandId: opts.commandId, reason: opts.reason ?? 'OPERATOR_NACK' });
      return;
    }
    const ack = () => this.sink(junctionId, { kind: 'ACK', commandId: opts.commandId, reportedSignals: opts.reportedSignals });
    if (kind === 'DELAYED_ACK') this.later(opts.delayMs ?? 4000, ack);
    else ack();
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
