import type { AuditItem, BehaviorMode, Direction, JunctionView, SignalMap, VehicleType } from './types';

export const API_BASE: string = (import.meta as any).env?.VITE_API_BASE ?? '';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
  get offline() {
    return this.status === 0;
  }
}

async function request<T>(method: string, path: string, body?: unknown, timeoutMs = 8000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'Backend unreachable — is the API running?');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    const err = data?.error ?? {};
    throw new ApiError(res.status, err.code ?? 'HTTP_' + res.status, err.message ?? res.statusText, err.details);
  }
  return data as T;
}

function safeJson(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

let evtCounter = 0;
const uid = () =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`).slice(0, 36);

export interface TelemetryInput {
  junctionId: string;
  eventType: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicleId: string;
  vehicleType: VehicleType;
  direction: Direction;
  sequenceNo: number;
  eventId?: string;
}

export function telemetryBody(t: TelemetryInput) {
  return {
    event_id: t.eventId ?? `ui-${uid()}-${++evtCounter}`,
    junction_id: t.junctionId,
    event_type: t.eventType,
    vehicle_id: t.vehicleId,
    vehicle_type: t.vehicleType,
    direction: t.direction,
    sequence_no: t.sequenceNo,
    timestamp: new Date().toISOString(),
  };
}

export const newVehicleId = (type: VehicleType) => `${type.slice(0, 3).toLowerCase()}-${uid().slice(0, 8)}`;

export const api = {
  listJunctions: () => request<{ items: JunctionView[] }>('GET', '/api/junctions'),
  getJunction: (id: string) => request<JunctionView>('GET', `/api/junctions/${encodeURIComponent(id)}`),
  createJunction: (body: unknown) => request<JunctionView>('POST', '/api/junctions', body),
  sendTelemetryRaw: (body: unknown) => request<Record<string, unknown>>('POST', '/api/telemetry/events', body),
  sendTelemetry: (t: TelemetryInput) => request<Record<string, unknown>>('POST', '/api/telemetry/events', telemetryBody(t)),
  command: (
    junctionId: string,
    body: { type: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC'; operator_id: string; phase_id?: string; ttl_ms?: number; expected_version?: number },
  ) => request<{ outcome: Record<string, unknown>; junction: JunctionView }>('POST', `/api/junctions/${encodeURIComponent(junctionId)}/commands`, body),
  controllerAck: (body: { junction_id: string; response: 'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK'; delay_ms?: number; reported_signals?: SignalMap }) =>
    request<Record<string, unknown>>('POST', '/api/controller/ack', body),
  setBehavior: (junctionId: string, body: { mode?: BehaviorMode; ack_delay_ms?: number }) =>
    request<{ behavior: { mode: BehaviorMode; ackDelayMs: number } }>('PUT', `/api/controller/${encodeURIComponent(junctionId)}/behavior`, body),
  history: (junctionId: string, params: Record<string, string | number | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
    return request<{ items: AuditItem[]; nextCursor: number | null; availableTypes: string[] }>(
      'GET',
      `/api/junctions/${encodeURIComponent(junctionId)}/history?${q}`,
    );
  },
};
