import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from '../api';
import type { AuditItem, Direction, Mode } from '../types';

const MODES: Mode[] = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];

function tone(type: string) {
  if (/DEGRADED|TIMEOUT|NACK|OFFLINE|DIVERGENCE|CONFLICT|REJECTED|ALARM|BLOCKED|VIOLATION/.test(type)) return 'bad';
  if (/EMERGENCY/.test(type)) return 'emg';
  if (/MANUAL/.test(type)) return 'man';
  if (/STALE|UNKNOWN|IGNORED|RETRY|RECOVERY/.test(type)) return 'warn';
  return '';
}

function summary(a: AuditItem): string {
  const d = a.details ?? {};
  if (a.type === 'STAGE_CHANGED') return `${d.from} → ${d.to} (${d.reason})`;
  if (a.type === 'MODE_CHANGED') return `${d.from} → ${d.to}`;
  if (a.type === 'COMMAND_ISSUED') return `${d.commandId}${Number(d.attempt) > 1 ? ` attempt ${d.attempt}` : ''}`;
  if (a.type === 'COMMAND_ACKED') return `${d.commandId} in ${d.latencyMs}ms`;
  if (a.type.startsWith('VEHICLE')) return `${d.vehicle_type ?? ''} seq ${d.sequence_no ?? ''}`;
  if (a.type === 'DEGRADED_ENTERED') return String(d.reason);
  if (a.type === 'COMMAND_REJECTED') return String(d.message);
  if (a.type === 'TELEMETRY_STALE_IGNORED') return `seq ${d.sequence_no} ≤ last ${d.last_applied}`;
  return Object.keys(d).length ? JSON.stringify(d).slice(0, 90) : '';
}

/** Server-side filtered, cursor-paginated view of the immutable audit log. */
export function AuditLog({ junctionId, version, directions }: { junctionId: string; version: number; directions: Direction[] }) {
  const [type, setType] = useState('');
  const [direction, setDirection] = useState('');
  const [mode, setMode] = useState('');
  const [hideNoise, setHideNoise] = useState(true);
  const [items, setItems] = useState<AuditItem[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const reqId = useRef(0);

  const noise = ['COMMAND_ISSUED', 'COMMAND_ACKED'];
  const typeParam = type || (hideNoise ? types.filter((t) => !noise.includes(t)).join(',') : '');

  const load = useCallback(
    async (append: boolean) => {
      const id = ++reqId.current;
      setLoading(true);
      try {
        const r = await api.history(junctionId, {
          type: typeParam,
          direction,
          mode,
          limit: 60,
          before_id: append ? (cursor ?? undefined) : undefined,
        });
        if (id !== reqId.current) return; // a newer request superseded this one
        setTypes(r.availableTypes);
        setItems((prev) => (append ? [...prev, ...r.items] : r.items));
        setCursor(r.nextCursor);
        setError(null);
      } catch (e) {
        if (id === reqId.current) setError(e instanceof ApiError ? e.message : String(e));
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [junctionId, typeParam, direction, mode, cursor],
  );

  // Reload the first page when filters change or the junction version moves (debounced).
  useEffect(() => {
    const t = setTimeout(() => void load(false), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [junctionId, typeParam, direction, mode, Math.floor(version / 3)]);

  useEffect(() => {
    setItems([]);
    setType('');
    setDirection('');
    setMode('');
  }, [junctionId]);

  return (
    <section className="panel audit">
      <div className="row between">
        <h3>Audit log</h3>
        <span className="muted">{loading ? 'loading…' : `${items.length} shown`}</span>
      </div>
      <div className="row filters">
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Event type">
          <option value="">All event types</option>
          {types.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <select value={direction} onChange={(e) => setDirection(e.target.value)} aria-label="Direction">
          <option value="">Any direction</option>
          {directions.map((d) => (
            <option key={d}>{d}</option>
          ))}
        </select>
        <select value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Mode">
          <option value="">Any mode</option>
          {MODES.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <label className="check">
          <input type="checkbox" checked={hideNoise} disabled={!!type} onChange={(e) => setHideNoise(e.target.checked)} /> Hide command ACK chatter
        </label>
      </div>
      {error && <div className="callout danger">Could not load history: {error}</div>}
      <div className="auditlist">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Time</th>
              <th>Event</th>
              <th>Mode</th>
              <th>Dir / phase</th>
              <th>Actor</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.id} className={`t-${tone(a.type)}`} onClick={() => setExpanded(expanded === a.id ? null : a.id)}>
                <td className="mono muted">{a.id}</td>
                <td className="mono">{new Date(a.at).toLocaleTimeString([], { hour12: false })}</td>
                <td className="mono evt">{a.type}</td>
                <td>{a.mode}</td>
                <td>{a.direction ?? a.phaseId ?? ''}</td>
                <td className="muted">{a.actor ?? ''}</td>
                <td className="details">{expanded === a.id ? <pre>{JSON.stringify(a.details, null, 2)}</pre> : summary(a)}</td>
              </tr>
            ))}
            {!items.length && !loading && (
              <tr>
                <td colSpan={7} className="muted center">
                  No matching events.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {cursor !== null && (
        <button className="btn ghost sm" disabled={loading} onClick={() => load(true)}>
          Load older
        </button>
      )}
    </section>
  );
}
