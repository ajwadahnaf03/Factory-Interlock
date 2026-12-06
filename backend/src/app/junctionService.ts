/**
 * Application service: glues the pure domain engine to persistence, the controller adapter and
 * the clock. It owns one Actor per junction; ALL state changes go through that actor.
 *
 * Message lifecycle (inside the actor, so never interleaved with another message for the junction):
 *   1. read in-memory state (authoritative cache of the DB row)
 *   2. apply(config, state, input, now)  -> new state + audit + controller commands  (pure)
 *   3. persist state + audit (+ idempotency row) in ONE SQLite transaction (optimistic version check)
 *   4. swap in-memory state, THEN dispatch controller commands (write-ahead), THEN notify listeners
 * If 2 or 3 throws, nothing is committed and the in-memory state is untouched.
 */
import { EventEmitter } from 'node:events';
import {
  DomainError,
  InvariantViolation,
  apply,
  buildJunctionConfig,
  createJunctionState,
  eventFingerprint,
  junctionView,
  parseTelemetryEvent,
  type ControllerResponse,
  type DomainInput,
  type DomainResult,
  type JunctionConfig,
  type JunctionState,
  type OperatorCommand,
} from '../domain/index.ts';
import type { ControllerAdapter } from '../controller/simulatedController.ts';
import type { HistoryFilter, Store } from '../persistence/store.ts';
import { Actor } from './actor.ts';

interface Entry {
  config: JunctionConfig;
  state: JunctionState;
  actor: Actor;
  tickQueued: boolean;
}

export interface ServiceOptions {
  clock?: () => number;
  tickMs?: number;
}

export class JunctionService extends EventEmitter {
  private readonly entries = new Map<string, Entry>();
  private readonly clock: () => number;
  private readonly tickMs: number;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private readonly store: Store;
  private readonly controller: ControllerAdapter;

  constructor(store: Store, controller: ControllerAdapter, opts: ServiceOptions = {}) {
    super();
    this.store = store;
    this.controller = controller;
    this.clock = opts.clock ?? Date.now;
    this.tickMs = opts.tickMs ?? 100;
    this.setMaxListeners(1000);
  }

  /** Load every junction from disk and run the crash-recovery protocol on each. */
  async boot(): Promise<void> {
    for (const { config, state } of this.store.loadJunctions()) {
      this.entries.set(config.id, { config, state, actor: new Actor(), tickQueued: false });
    }
    await Promise.all([...this.entries.keys()].map((id) => this.dispatch(id, { kind: 'RECOVER' })));
  }

  startTicker(): void {
    if (this.ticker) return;
    // Non-blocking timers: a tick is just another message in each junction's mailbox.
    this.ticker = setInterval(() => this.tickAll(), this.tickMs);
    this.ticker.unref?.();
  }

  stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  tickAll(): Promise<unknown> {
    const runs: Promise<unknown>[] = [];
    for (const [id, e] of this.entries) {
      if (e.tickQueued) continue; // coalesce: never let ticks pile up behind slow work
      e.tickQueued = true;
      runs.push(
        this.dispatch(id, { kind: 'TICK' })
          .catch((err) => console.error(`[tick ${id}]`, err))
          .finally(() => (e.tickQueued = false)),
      );
    }
    return Promise.all(runs);
  }

  /* ------------------------------------------------------------------ queries */

  list() {
    const now = this.clock();
    return [...this.entries.values()].map((e) => junctionView(e.config, e.state, now));
  }

  view(id: string) {
    const e = this.get(id);
    return junctionView(e.config, e.state, this.clock());
  }

  history(id: string, filter: HistoryFilter) {
    this.get(id);
    return this.store.history(id, filter);
  }

  auditTypes(id: string) {
    this.get(id);
    return this.store.auditTypes(id);
  }

  queueDepth(id: string): number {
    return this.get(id).actor.queueDepth;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /* ------------------------------------------------------------------ commands */

  async createJunction(input: unknown) {
    const config = buildJunctionConfig(input);
    if (this.entries.has(config.id)) throw new DomainError('CONFLICT', `Junction ${config.id} already exists`);
    const now = this.clock();
    const result = createJunctionState(config, now);
    this.store.insertJunction(config, result.state, result.audit, now);
    this.entries.set(config.id, { config, state: result.state, actor: new Actor(), tickQueued: false });
    this.afterCommit(config.id, result);
    return this.view(config.id);
  }

  async ingestTelemetry(raw: unknown) {
    const event = parseTelemetryEvent(raw); // validation happens before touching any junction
    const entry = this.get(event.junction_id);
    const fingerprint = eventFingerprint(event);
    return entry.actor.submit(() => {
      // Idempotency check runs inside the actor, so two copies of the same event cannot both pass it.
      const seen = this.store.findProcessedEvent(event.event_id);
      if (seen) {
        if (seen.fingerprint !== fingerprint) {
          throw new DomainError('IDEMPOTENCY_CONFLICT', `event_id ${event.event_id} was already used with a different payload`);
        }
        return { status: 'duplicate', original: seen.outcome };
      }
      return this.process(entry, { kind: 'TELEMETRY', event }, (outcome) => ({
        eventId: event.event_id,
        junctionId: event.junction_id,
        fingerprint,
        outcome,
      }));
    });
  }

  command(junctionId: string, command: OperatorCommand) {
    return this.dispatch(junctionId, { kind: 'COMMAND', command });
  }

  controllerResponse(junctionId: string, response: ControllerResponse) {
    if (!this.entries.has(junctionId)) return Promise.resolve({ status: 'unknown_junction' });
    return this.dispatch(junctionId, { kind: 'CONTROLLER', response });
  }

  dispatch(junctionId: string, input: DomainInput): Promise<Record<string, unknown>> {
    const entry = this.get(junctionId);
    return entry.actor.submit(() => this.process(entry, input, null));
  }

  /* ------------------------------------------------------------------ core */

  private process(
    entry: Entry,
    input: DomainInput,
    idempotency: ((outcome: Record<string, unknown>) => import('../persistence/store.ts').ProcessedEventRow) | null,
  ) {
    const now = this.clock();
    const before = entry.state;
    let result: DomainResult;
    try {
      result = apply(entry.config, before, input, now);
    } catch (err) {
      this.recordRejection(entry, input, err, now);
      throw err;
    }
    const processed = idempotency ? idempotency(result.outcome) : null;
    if (result.changed || processed) {
      this.store.commit(entry.config.id, before.version, result.state, result.audit, processed, now);
    }
    entry.state = result.state;
    this.afterCommit(entry.config.id, result);
    return { ...result.outcome, version: result.state.version, mode: result.state.mode };
  }

  private afterCommit(id: string, result: DomainResult) {
    for (const cmd of result.commands) {
      try {
        this.controller.send(cmd);
      } catch (err) {
        // Transport failure: the engine will see no ACK and time out into DEGRADED.
        console.error(`[controller ${id}] send failed`, err);
      }
    }
    if (result.changed) this.emit('change', id);
  }

  /** Rejected operator commands and blocked invariant violations are audited too. */
  private recordRejection(entry: Entry, input: DomainInput, err: unknown, now: number) {
    if (!(err instanceof DomainError)) return;
    if (input.kind !== 'COMMAND' && !(err instanceof InvariantViolation)) return;
    try {
      this.store.appendAudit(entry.config.id, entry.state.version, [
        {
          type: err instanceof InvariantViolation ? 'INVARIANT_VIOLATION_BLOCKED' : 'COMMAND_REJECTED',
          at: now,
          mode: entry.state.mode,
          actor: input.kind === 'COMMAND' ? `operator:${input.command.operatorId}` : 'system',
          phaseId: input.kind === 'COMMAND' && 'phaseId' in input.command ? input.command.phaseId : undefined,
          details: { code: err.code, message: err.message, input: input.kind === 'COMMAND' ? input.command : input.kind },
        },
      ]);
      this.emit('change', entry.config.id);
    } catch (e) {
      console.error('failed to audit rejection', e);
    }
  }

  private get(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new DomainError('NOT_FOUND', `Junction ${id} not found`);
    return e;
  }

  shutdown() {
    this.stopTicker();
  }
}
