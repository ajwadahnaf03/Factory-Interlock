/**
 * SQLite persistence (Node's built-in node:sqlite — no native addon to compile).
 * - junctions: config + latest state snapshot + version (optimistic lock)
 * - audit_log: append-only (UPDATE/DELETE blocked by triggers)
 * - processed_events: idempotency ledger for telemetry event_ids
 * Every domain step is committed in ONE transaction: state + audit rows + idempotency row.
 */
import { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../domain/errors.ts';
import type { AuditEntry, JunctionConfig, JunctionState } from '../domain/types.ts';

export interface ProcessedEventRow {
  eventId: string;
  junctionId: string;
  fingerprint: string;
  outcome: Record<string, unknown>;
}

export interface HistoryFilter {
  types?: string[];
  direction?: string;
  mode?: string;
  actor?: string;
  since?: number;
  until?: number;
  beforeId?: number;
  limit?: number;
}

export interface AuditRow extends AuditEntry {
  id: number;
  junctionId: string;
  stateVersion: number;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS junctions (
  id          TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  state_json  TEXT NOT NULL,
  version     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  junction_id   TEXT NOT NULL REFERENCES junctions(id),
  at            INTEGER NOT NULL,
  type          TEXT NOT NULL,
  mode          TEXT NOT NULL,
  direction     TEXT,
  phase_id      TEXT,
  actor         TEXT,
  state_version INTEGER NOT NULL,
  details_json  TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_junction ON audit_log(junction_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_log(junction_id, type);

CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

CREATE TABLE IF NOT EXISTS processed_events (
  event_id     TEXT PRIMARY KEY,
  junction_id  TEXT NOT NULL,
  fingerprint  TEXT NOT NULL,
  outcome_json TEXT NOT NULL,
  received_at  INTEGER NOT NULL
);
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  loadJunctions(): { config: JunctionConfig; state: JunctionState }[] {
    const rows = this.db.prepare('SELECT config_json, state_json FROM junctions ORDER BY created_at, id').all() as any[];
    return rows.map((r) => ({ config: JSON.parse(r.config_json), state: JSON.parse(r.state_json) }));
  }

  junctionExists(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM junctions WHERE id = ?').get(id);
  }

  insertJunction(config: JunctionConfig, state: JunctionState, audit: AuditEntry[], now: number): void {
    this.tx(() => {
      if (this.junctionExists(config.id)) {
        throw new DomainError('CONFLICT', `Junction ${config.id} already exists`);
      }
      this.db
        .prepare('INSERT INTO junctions (id, config_json, state_json, version, created_at, updated_at) VALUES (?,?,?,?,?,?)')
        .run(config.id, JSON.stringify(config), JSON.stringify(state), state.version, now, now);
      this.insertAudit(config.id, state.version, audit);
    });
  }

  /**
   * Commit one domain step atomically. Optimistic lock: the row must still be at `expectedVersion`,
   * otherwise someone else (another process) wrote it and we refuse to overwrite.
   */
  commit(
    junctionId: string,
    expectedVersion: number,
    state: JunctionState,
    audit: AuditEntry[],
    processed: ProcessedEventRow | null,
    now: number,
  ): void {
    this.tx(() => {
      if (processed) {
        this.db
          .prepare(
            'INSERT INTO processed_events (event_id, junction_id, fingerprint, outcome_json, received_at) VALUES (?,?,?,?,?)',
          )
          .run(processed.eventId, processed.junctionId, processed.fingerprint, JSON.stringify(processed.outcome), now);
      }
      if (state.version !== expectedVersion) {
        const res = this.db
          .prepare('UPDATE junctions SET state_json = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?')
          .run(JSON.stringify(state), state.version, now, junctionId, expectedVersion);
        if (Number(res.changes) !== 1) {
          throw new DomainError('VERSION_CONFLICT', `Junction ${junctionId} was modified concurrently`);
        }
      }
      this.insertAudit(junctionId, state.version, audit);
    });
  }

  appendAudit(junctionId: string, stateVersion: number, audit: AuditEntry[]): void {
    this.tx(() => this.insertAudit(junctionId, stateVersion, audit));
  }

  private insertAudit(junctionId: string, stateVersion: number, audit: AuditEntry[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO audit_log (junction_id, at, type, mode, direction, phase_id, actor, state_version, details_json)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    for (const a of audit) {
      stmt.run(
        junctionId,
        a.at,
        a.type,
        a.mode,
        a.direction ?? null,
        a.phaseId ?? null,
        a.actor ?? null,
        stateVersion,
        a.details ? JSON.stringify(a.details) : null,
      );
    }
  }

  findProcessedEvent(eventId: string): ProcessedEventRow | null {
    const r = this.db.prepare('SELECT * FROM processed_events WHERE event_id = ?').get(eventId) as any;
    if (!r) return null;
    return { eventId: r.event_id, junctionId: r.junction_id, fingerprint: r.fingerprint, outcome: JSON.parse(r.outcome_json) };
  }

  history(junctionId: string, f: HistoryFilter): { items: AuditRow[]; nextCursor: number | null } {
    const where = ['junction_id = ?'];
    const args: (string | number)[] = [junctionId];
    if (f.types?.length) {
      where.push(`type IN (${f.types.map(() => '?').join(',')})`);
      args.push(...f.types);
    }
    if (f.direction) (where.push('direction = ?'), args.push(f.direction));
    if (f.mode) (where.push('mode = ?'), args.push(f.mode));
    if (f.actor) (where.push('actor LIKE ?'), args.push(`%${f.actor}%`));
    if (f.since !== undefined) (where.push('at >= ?'), args.push(f.since));
    if (f.until !== undefined) (where.push('at <= ?'), args.push(f.until));
    if (f.beforeId !== undefined) (where.push('id < ?'), args.push(f.beforeId));
    const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
    const rows = this.db
      .prepare(`SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...args, limit + 1) as any[];
    const items = rows.slice(0, limit).map((r) => ({
      id: r.id,
      junctionId: r.junction_id,
      at: r.at,
      type: r.type,
      mode: r.mode,
      direction: r.direction ?? undefined,
      phaseId: r.phase_id ?? undefined,
      actor: r.actor ?? undefined,
      stateVersion: r.state_version,
      details: r.details_json ? JSON.parse(r.details_json) : undefined,
    }));
    return { items, nextCursor: rows.length > limit ? items[items.length - 1].id : null };
  }

  auditTypes(junctionId: string): string[] {
    return (this.db.prepare('SELECT DISTINCT type FROM audit_log WHERE junction_id = ? ORDER BY type').all(junctionId) as any[]).map(
      (r) => r.type,
    );
  }
}
