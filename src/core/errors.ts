import type { ApiErrorCode } from "../contract/client-api.ts";

/** Every `error.code` the CLI prints: the API's codes plus the CLI's own. */
export type CliErrorCode =
  | ApiErrorCode
  | "not_signed_in"
  | "no_focused_map"
  | "no_match"
  | "invalid_ref"
  | "usage"
  | "network"
  /** Some items of a batch did not go through. The envelope still has `data`. */
  | "partial_batch"
  /** A bug in the CLI itself. */
  | "internal";

export const EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  choice: 3,
  auth: 4,
  confirm: 5,
  rateLimited: 6,
  partial: 7,
  interrupted: 130,
} as const;

const EXIT_BY_CODE: Record<CliErrorCode, number> = {
  server_error: EXIT.failure,
  unavailable: EXIT.failure,
  network: EXIT.failure,
  internal: EXIT.failure,
  not_allowed: EXIT.failure,
  not_found: EXIT.failure,
  limit_reached: EXIT.failure,
  cli_outdated: EXIT.failure,
  token_suspended: EXIT.failure,
  insufficient_scope: EXIT.failure,
  not_open: EXIT.failure,
  idempotency_in_flight: EXIT.failure,
  idempotency_mismatch: EXIT.failure,
  usage: EXIT.usage,
  invalid_ref: EXIT.usage,
  invalid_request: EXIT.usage,
  ambiguous: EXIT.choice,
  no_match: EXIT.choice,
  no_focused_map: EXIT.choice,
  not_signed_in: EXIT.auth,
  invalid_token: EXIT.auth,
  confirmation_required: EXIT.confirm,
  confirm_mismatch: EXIT.confirm,
  rate_limited: EXIT.rateLimited,
  partial_batch: EXIT.partial,
};

export function exitCodeFor(code: string): number {
  return (EXIT_BY_CODE as Record<string, number | undefined>)[code] ?? EXIT.failure;
}

export interface DiasErrorOptions {
  /** One short next step, e.g. "Run: dias login". */
  hint?: string;
  /** Seconds, on `rate_limited`. */
  retryAfter?: number;
  /** HTTP status, when the error came from the server. */
  status?: number;
  /** Extra fields for the JSON envelope's `error` (candidates, planned, confirm_command, minimum, limit_reason). */
  details?: Record<string, unknown>;
  cause?: unknown;
}

/** The one error type commands throw. `message` is written for a person; agents branch on `code`. */
export class DiasError extends Error {
  readonly code: CliErrorCode;
  readonly hint: string | undefined;
  readonly retryAfter: number | undefined;
  readonly status: number | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: CliErrorCode, message: string, options: DiasErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DiasError";
    this.code = code;
    this.hint = options.hint;
    this.retryAfter = options.retryAfter;
    this.status = options.status;
    this.details = options.details;
  }
}

export function isDiasError(value: unknown): value is DiasError {
  return value instanceof DiasError;
}
