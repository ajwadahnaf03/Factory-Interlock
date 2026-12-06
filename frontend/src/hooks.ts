import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { API_BASE, ApiError, api } from './api';
import type { JunctionView } from './types';

export type LinkStatus = 'connecting' | 'live' | 'polling' | 'offline';

interface StreamState {
  view: JunctionView | null;
  status: LinkStatus;
  receivedAt: number;
  error: string | null;
}

type StreamAction =
  | { type: 'reset' }
  | { type: 'snapshot'; view: JunctionView }
  | { type: 'status'; status: LinkStatus; error?: string | null };

/** Snapshots can arrive out of order (SSE vs. command responses); never go back in version. */
function streamReducer(s: StreamState, a: StreamAction): StreamState {
  switch (a.type) {
    case 'reset':
      return { view: null, status: 'connecting', receivedAt: 0, error: null };
    case 'snapshot':
      if (s.view && s.view.id === a.view.id && a.view.version < s.view.version) return s;
      return { ...s, view: a.view, receivedAt: Date.now(), error: null };
    case 'status':
      return { ...s, status: a.status, error: a.error === undefined ? s.error : a.error };
  }
}

/**
 * Live junction state: Server-Sent Events first; if the stream drops we fall back to 1s polling
 * and keep trying to re-open the stream every 10s.
 */
export function useJunctionStream(junctionId: string | null) {
  const [state, dispatch] = useReducer(streamReducer, { view: null, status: 'connecting', receivedAt: 0, error: null });

  useEffect(() => {
    dispatch({ type: 'reset' });
    if (!junctionId) return;
    let es: EventSource | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const stopPolling = () => {
      if (poll) clearInterval(poll);
      poll = null;
    };
    const pollOnce = async () => {
      try {
        const v = await api.getJunction(junctionId);
        if (closed) return;
        dispatch({ type: 'snapshot', view: v });
        dispatch({ type: 'status', status: 'polling', error: null });
      } catch (e) {
        if (closed) return;
        dispatch({ type: 'status', status: 'offline', error: e instanceof ApiError ? e.message : String(e) });
      }
    };
    const openStream = () => {
      if (closed || typeof EventSource === 'undefined') return;
      es = new EventSource(`${API_BASE}/api/stream?junction_id=${encodeURIComponent(junctionId)}`);
      es.addEventListener('snapshot', (ev) => {
        stopPolling();
        dispatch({ type: 'snapshot', view: JSON.parse((ev as MessageEvent).data) });
        dispatch({ type: 'status', status: 'live', error: null });
      });
      es.onerror = () => {
        es?.close();
        es = null;
        if (closed) return;
        if (!poll) {
          void pollOnce();
          poll = setInterval(pollOnce, 1000);
        }
        retry = setTimeout(openStream, 10000);
      };
    };
    openStream();
    if (typeof EventSource === 'undefined') {
      void pollOnce();
      poll = setInterval(pollOnce, 1000);
    }
    return () => {
      closed = true;
      es?.close();
      stopPolling();
      if (retry) clearTimeout(retry);
    };
  }, [junctionId]);

  const accept = useCallback((v: JunctionView) => dispatch({ type: 'snapshot', view: v }), []);
  return { ...state, accept };
}

/** Re-render every `ms` so countdowns interpolate between server snapshots. */
export function useNow(ms = 200) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Track in-flight actions by key so buttons can show a busy/disabled state. */
export function useBusy() {
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const ref = useRef(busy);
  ref.current = busy;
  const run = useCallback(async <T,>(key: string, fn: () => Promise<T>): Promise<T> => {
    setBusy((b) => ({ ...b, [key]: true }));
    try {
      return await fn();
    } finally {
      setBusy((b) => {
        const { [key]: _, ...rest } = b;
        return rest;
      });
    }
  }, []);
  return { busy, run };
}
