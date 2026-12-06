import { useState, type FormEvent } from 'react';
import { ApiError, api } from '../api';
import type { Direction, JunctionView } from '../types';

const LAYOUTS: Record<string, { label: string; phases: { id: string; directions: Direction[] }[] }> = {
  two: { label: '4-way, 2 phases (N+S / E+W)', phases: [{ id: 'NS', directions: ['NORTH', 'SOUTH'] }, { id: 'EW', directions: ['EAST', 'WEST'] }] },
  four: {
    label: '4-way, single-lane (each approach alone)',
    phases: [
      { id: 'N', directions: ['NORTH'] },
      { id: 'E', directions: ['EAST'] },
      { id: 'S', directions: ['SOUTH'] },
      { id: 'W', directions: ['WEST'] },
    ],
  },
  tee: { label: 'T-junction (N+S / E)', phases: [{ id: 'NS', directions: ['NORTH', 'SOUTH'] }, { id: 'E', directions: ['EAST'] }] },
};

export function CreateJunction({ onClose, onCreated }: { onClose: () => void; onCreated: (v: JunctionView) => void }) {
  const [id, setId] = useState('junction-b');
  const [name, setName] = useState('Junction B');
  const [layout, setLayout] = useState('two');
  const [minGreen, setMinGreen] = useState(8);
  const [maxGreen, setMaxGreen] = useState(40);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<{ message: string; details?: unknown } | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const v = await api.createJunction({
        id: id.trim(),
        name: name.trim(),
        phases: LAYOUTS[layout].phases,
        timing: { minGreenMs: minGreen * 1000, maxGreenMs: maxGreen * 1000 },
      });
      onCreated(v);
    } catch (err) {
      setError(err instanceof ApiError ? { message: `${err.code}: ${err.message}`, details: err.details } : { message: String(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h3>New junction</h3>
        <label>
          ID <input value={id} onChange={(e) => setId(e.target.value)} pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}" required autoFocus />
        </label>
        <label>
          Display name <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
        </label>
        <label>
          Layout
          <select value={layout} onChange={(e) => setLayout(e.target.value)}>
            {Object.entries(LAYOUTS).map(([k, l]) => (
              <option key={k} value={k}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
        <div className="row">
          <label>
            Min green (s)
            <input type="number" min={1} max={300} value={minGreen} onChange={(e) => setMinGreen(Number(e.target.value))} />
          </label>
          <label>
            Max green (s)
            <input type="number" min={1} max={600} value={maxGreen} onChange={(e) => setMaxGreen(Number(e.target.value))} />
          </label>
        </div>
        <p className="hint">Clearance is fixed by the safety spec: YELLOW 5s, ALL_RED 2s.</p>
        {error && (
          <div className="callout danger">
            {error.message}
            {Array.isArray(error.details) && (
              <ul>
                {(error.details as string[]).map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="row end">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={submitting}>
            {submitting ? 'Creating…' : 'Create junction'}
          </button>
        </div>
      </form>
    </div>
  );
}
