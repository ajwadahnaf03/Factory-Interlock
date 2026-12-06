/** Errors raised by the domain. The transport layer maps `code` to an HTTP status. */
export type DomainErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'COMMAND_REJECTED'
  | 'INVARIANT_VIOLATION';

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly details?: unknown;
  constructor(code: DomainErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

/** Thrown when a computed state would break a hard safety invariant. Never committed. */
export class InvariantViolation extends DomainError {
  constructor(message: string, details?: unknown) {
    super('INVARIANT_VIOLATION', message, details);
    this.name = 'InvariantViolation';
  }
}
