import { useCallback, useEffect, useReducer, useState } from 'react';
import { ApiError, api } from './api';
import { AuditLog } from './components/AuditLog';
import { CreateJunction } from './components/CreateJunction';
import { Intersection } from './components/Intersection';
import { ControllerPanel, OperatorPanel, StatusPanel, StressTest, TrafficPanel, type Notify } from './components/Panels';
import { useBusy, useJunctionStream, useNow, type LinkStatus } from './hooks';
import type { JunctionView } from './types';

interface Banner {
  id: number;
  kind: 'error' | 'ok' | 'warn';
  text: string;
}

interface UiState {
  junctions: { id: string; name: string; mode: string }[];
  selected: string | null;
  listError: string | null;
  loadingList: boolean;
  banners: Banner[];
  creating: boolean;
}

type UiAction =
  | { type: 'list/loading' }
  | { type: 'list/loaded'; items: JunctionView[] }
  | { type: 'list/failed'; error: string }
  | { type: 'select'; id: string }
  | { type: 'banner/add'; banner: Banner }
  | { type: 'banner/remove'; id: number }
  | { type: 'create/open' | 'create/close' };

function uiReducer(s: UiState, a: UiAction): UiState {
  switch (a.type) {
    case 'list/loading':
      return { ...s, loadingList: true };
    case 'list/loaded': {
      const junctions = a.items.map((j) => ({ id: j.id, name: j.name, mode: j.mode }));
      const selected = s.selected && junctions.some((j) => j.id === s.selected) ? s.selected : (junctions[0]?.id ?? null);
      return { ...s, junctions, selected, listError: null, loadingList: false };
    }
    case 'list/failed':
      return { ...s, listError: a.error, loadingList: false };
    case 'select':
      return { ...s, selected: a.id };
    case 'banner/add':
      return { ...s, banners: [...s.banners.slice(-4), a.banner] };
    case 'banner/remove':
      return { ...s, banners: s.banners.filter((b) => b.id !== a.id) };
    case 'create/open':
      return { ...s, creating: true };
    case 'create/close':
      return { ...s, creating: false };
  }
}

const LINK_LABEL: Record<LinkStatus, string> = { connecting: 'Connecting…', live: 'Live (SSE)', polling: 'Polling', offline: 'Backend offline' };
let bannerSeq = 0;

export default function App() {
  const [ui, dispatch] = useReducer(uiReducer, {
    junctions: [],
    selected: localStorage.getItem('interlock.junction'),
    listError: null,
    loadingList: true,
    banners: [],
    creating: false,
  });
  const [operatorId, setOperatorId] = useState(() => localStorage.getItem('interlock.operator') ?? 'operator-1');
  const stream = useJunctionStream(ui.selected);
  const { busy, run } = useBusy();
  const tick = useNow(200);

  const notify: Notify = useCallback((kind, text) => {
    const id = ++bannerSeq;
    dispatch({ type: 'banner/add', banner: { id, kind, text } });
    if (kind !== 'error') setTimeout(() => dispatch({ type: 'banner/remove', id }), 4000);
  }, []);

  const loadList = useCallback(async () => {
    dispatch({ type: 'list/loading' });
    try {
      const r = await api.listJunctions();
      dispatch({ type: 'list/loaded', items: r.items });
    } catch (e) {
      dispatch({ type: 'list/failed', error: e instanceof ApiError ? e.message : String(e) });
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);
  // Keep the junction list (mode badges) fresh, and retry automatically if the backend was down.
  useEffect(() => {
    const t = setInterval(loadList, ui.listError ? 3000 : 5000);
    return () => clearInterval(t);
  }, [loadList, ui.listError]);
  useEffect(() => {
    if (ui.selected) localStorage.setItem('interlock.junction', ui.selected);
  }, [ui.selected]);
  useEffect(() => {
    localStorage.setItem('interlock.operator', operatorId);
  }, [operatorId]);

  const view = stream.view && stream.view.id === ui.selected ? stream.view : null;
  const sinceSnapshot = Math.max(0, tick - stream.receivedAt);
  const serverNow = view ? view.serverTime + sinceSnapshot : tick;
  const remainingMs =
    view && view.stage.remainingMs !== null ? (view.stage.awaitingAck ? view.stage.remainingMs : Math.max(0, view.stage.remainingMs - sinceSnapshot)) : null;
  const backendDown = stream.status === 'offline' || (!!ui.listError && !view);

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="logo" aria-hidden>
            ▣
          </span>
          <div>
            <h1>Bay Interlock Console</h1>
            <div className="muted">Factory logistics · signal interlock</div>
          </div>
        </div>
        <nav className="tabs" aria-label="Junctions">
          {ui.junctions.map((j) => (
            <button key={j.id} className={j.id === ui.selected ? 'tab on' : 'tab'} onClick={() => dispatch({ type: 'select', id: j.id })}>
              {j.name}
              <span className={`dot mode-${j.mode}`} title={j.mode} />
            </button>
          ))}
          <button className="tab add" onClick={() => dispatch({ type: 'create/open' })}>
            + New junction
          </button>
        </nav>
        <div className={`linkpill link-${stream.status}`}>{LINK_LABEL[stream.status]}</div>
      </header>

      <div className="banners" aria-live="polite">
        {backendDown && (
          <div className="banner error sticky">
            Backend unreachable{stream.error ? ` — ${stream.error}` : ''}. Showing last known state; retrying automatically.
          </div>
        )}
        {ui.banners.map((b) => (
          <div key={b.id} className={`banner ${b.kind}`}>
            <span>{b.text}</span>
            <button aria-label="Dismiss" onClick={() => dispatch({ type: 'banner/remove', id: b.id })}>
              ×
            </button>
          </div>
        ))}
      </div>

      {!view ? (
        <main className="empty">
          {ui.loadingList || stream.status === 'connecting' ? (
            <div className="skeleton">
              <div className="spinner" /> Loading junction state…
            </div>
          ) : ui.junctions.length === 0 && !ui.listError ? (
            <div>
              No junctions yet.{' '}
              <button className="btn primary" onClick={() => dispatch({ type: 'create/open' })}>
                Create one
              </button>
            </div>
          ) : (
            <div className="muted">Waiting for the backend…</div>
          )}
        </main>
      ) : (
        <main className={`grid ${stream.status === 'offline' ? 'stale' : ''}`}>
          <div className="col-left">
            <section className={`panel canvas mode-border-${view.mode}`}>
              <div className="row between">
                <h2>{view.name}</h2>
                <span className="muted mono">{view.id}</span>
              </div>
              <Intersection view={view} remainingMs={remainingMs} />
              <div className="legend">
                <span>
                  <i className="sw" style={{ background: 'var(--v-emergency)' }} /> Emergency
                </span>
                <span>
                  <i className="sw" style={{ background: 'var(--v-truck)' }} /> Truck
                </span>
                <span>
                  <i className="sw" style={{ background: 'var(--v-forklift)' }} /> Forklift
                </span>
                <span>
                  <i className="sw" style={{ background: 'var(--v-employee)' }} /> Employee
                </span>
                <span className="muted">CMD = desired · ACT = controller-confirmed</span>
              </div>
            </section>
            <StatusPanel view={view} now={serverNow} remainingMs={remainingMs} />
          </div>
          <div className="col-right">
            <StressTest view={view} operatorId={operatorId} notify={notify} />
            <TrafficPanel view={view} run={run} busy={busy} notify={notify} />
            <OperatorPanel view={view} run={run} busy={busy} notify={notify} operatorId={operatorId} setOperatorId={setOperatorId} accept={stream.accept} />
            <ControllerPanel view={view} run={run} busy={busy} notify={notify} />
          </div>
          <div className="col-full">
            <AuditLog junctionId={view.id} version={view.version} directions={view.config.phases.flatMap((p) => p.directions)} />
          </div>
        </main>
      )}

      {ui.creating && (
        <CreateJunction
          onClose={() => dispatch({ type: 'create/close' })}
          onCreated={(v) => {
            dispatch({ type: 'create/close' });
            notify('ok', `Created ${v.name}`);
            void loadList().then(() => dispatch({ type: 'select', id: v.id }));
          }}
        />
      )}
    </div>
  );
}
