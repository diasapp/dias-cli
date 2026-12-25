// How a rate limit reads, wherever it came from: the API, `/me` during a sign-in, or OAuth.
import { DiasError } from "./errors.ts";

/** True for every limit: a burst, a day's allowance, a shared pool or limited searching. */
const FALLBACK = "Dias is limiting requests right now.";

/** "45 s", "4 min", "9 h 30 min". Rounded up, so nobody is told to come back too early. */
export function waitText(seconds: number): string {
  const whole = Math.max(1, Math.ceil(seconds));
  if (whole < 90) return `${whole} s`;
  const minutes = Math.ceil(whole / 60);
  if (minutes < 90) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest === 0 ? "" : ` ${rest} min`}`;
}

export interface Refusal {
  /** The server's sentence. */
  message?: string | undefined;
  /** The server's hint. It repeats the message for older versions of dias, so it only stands in for a missing one. */
  hint?: string | undefined;
  /** Seconds. */
  retryAfter?: number | undefined;
  status?: number;
  details?: Record<string, unknown> | undefined;
}

/** The server says why, and the hint says how long. Nothing here says what lifts a limit. */
export function rateLimited({ message, hint, retryAfter, status = 429, details }: Refusal): DiasError {
  return new DiasError("rate_limited", message ?? hint ?? FALLBACK, {
    hint: retryAfter === undefined ? undefined : `Try again in ${waitText(retryAfter)}.`,
    retryAfter,
    status,
    details,
  });
}
