import { DomainError } from './errors.ts';
import { DIRECTIONS, VEHICLE_TYPES, type TelemetryEvent } from './types.ts';

const EVENT_TYPES = ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] as const;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** Strict validation of an inbound telemetry payload. Unknown fields are ignored. */
export function parseTelemetryEvent(input: unknown): TelemetryEvent {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DomainError('VALIDATION_ERROR', 'Event must be a JSON object');
  }
  const e = input as Record<string, unknown>;
  const errors: string[] = [];

  const str = (k: string) => {
    const v = e[k];
    if (typeof v !== 'string' || !ID_RE.test(v)) errors.push(`${k} must be a non-empty identifier string`);
    return v as string;
  };
  const event_id = str('event_id');
  const junction_id = str('junction_id');
  const vehicle_id = str('vehicle_id');

  const event_type = e.event_type as TelemetryEvent['event_type'];
  if (!EVENT_TYPES.includes(event_type as any)) errors.push(`event_type must be one of ${EVENT_TYPES.join(', ')}`);

  const vehicle_type = e.vehicle_type as TelemetryEvent['vehicle_type'];
  if (!VEHICLE_TYPES.includes(vehicle_type as any)) {
    errors.push(`vehicle_type must be one of ${VEHICLE_TYPES.join(', ')}`);
  }

  const direction = e.direction as TelemetryEvent['direction'];
  if (!DIRECTIONS.includes(direction as any)) errors.push(`direction must be one of ${DIRECTIONS.join(', ')}`);

  const sequence_no = e.sequence_no as number;
  if (!Number.isSafeInteger(sequence_no) || sequence_no < 0) {
    errors.push('sequence_no must be a non-negative integer');
  }

  const timestamp = e.timestamp as string;
  if (typeof timestamp !== 'string' || !ISO_RE.test(timestamp) || Number.isNaN(Date.parse(timestamp))) {
    errors.push('timestamp must be an ISO-8601 date-time with timezone');
  }

  if (errors.length) throw new DomainError('VALIDATION_ERROR', 'Malformed telemetry event', errors);
  return { event_id, junction_id, event_type, vehicle_id, vehicle_type, direction, sequence_no, timestamp };
}

/** Canonical fingerprint of an event, used to detect an event_id reused with a different body. */
export function eventFingerprint(e: TelemetryEvent): string {
  return JSON.stringify([
    e.junction_id,
    e.event_type,
    e.vehicle_id,
    e.vehicle_type,
    e.direction,
    e.sequence_no,
    e.timestamp,
  ]);
}
