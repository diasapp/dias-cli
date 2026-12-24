import { DiasError, EXIT, exitCodeFor, isDiasError } from "../core/errors.ts";
import type { CommandResult, Output, Runtime } from "../core/types.ts";
import { hideSecrets } from "./mode.ts";
import { cleanText, colorDepth, createStyle, stripAnsi } from "./style.ts";

export const ENVELOPE_VERSION = 1;

/**
 * `cleanText` for text that may be a list: messages can quote server strings,
 * so escapes and control characters go, but line breaks and alignment stay.
 */
function cleanBlock(text: string): string {
  return stripAnsi(text)
    .split(/(\n| +)/)
    .map((part) => (part.trim() === "" ? part.replace(/[^\n ]/g, "") : cleanText(part)))
    .join("");
}

/**
 * One line of JSON. `JSON.stringify` leaves C1 controls, bidi overrides and the
 * Unicode line breaks as they are, and a terminal or a line reader may act on
 * them, so they are written as escapes: the decoded value is the same.
 */
function jsonLine(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function isAbort(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

/** `ok` is true only when the exit code is 0, on every line. */
export function printResult(rt: Runtime, out: Output, command: string, result: CommandResult): number {
  const { message, lists, exitCode = EXIT.ok } = result;
  if (out.mode === "text") {
    const lines = result.lines ?? (message === "" ? [] : [cleanBlock(message)]);
    if (lines.length > 0) rt.stdout.write(`${lines.join("\n")}\n`);
    return exitCode;
  }

  const write = (envelope: object) => void rt.stdout.write(`${jsonLine(envelope)}\n`);
  const head = { ok: exitCode === EXIT.ok, v: ENVELOPE_VERSION, command };
  const partial = (hint: string) =>
    head.ok ? {} : { error: { code: "partial_batch", message, hint: result.partialHint ?? hint } };

  if (out.mode === "jsonl" && lists) {
    const rest = { ...(result.data as Record<string, unknown>) };
    for (const name of lists) {
      for (const item of (rest[name] as unknown[] | undefined) ?? []) write({ ...head, data: item, message });
      delete rest[name];
    }
    // `summary` tells this line from an item's: the rest of `data` is where `--json` has it.
    write({
      ...head,
      summary: true,
      data: rest,
      message,
      ...partial("Read the lines before this one: each item has its own status"),
    });
  } else if (head.ok) write({ ...head, data: result.data ?? null, message });
  else write({ ...head, data: result.data ?? null, ...partial("Read data.items: each item has its own status") });
  return exitCode;
}

/** Ctrl-C prints nothing. The stack of an unknown error goes to `out.debug`, which is silent without `--debug`. */
export function printError(rt: Runtime, out: Output, command: string, error: unknown): number {
  if (isAbort(error)) return EXIT.interrupted;

  let failure: DiasError;
  if (isDiasError(error)) {
    failure = error;
  } else {
    failure = new DiasError("internal", "Something went wrong in dias", { hint: "Run again with --debug and report it" });
    out.debug(error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error));
  }

  // An error may quote what was typed (`Unexpected argument "…"`), and a token is sometimes
  // typed where it doesn't belong: nothing shaped like one is repeated.
  if (out.mode === "text") {
    rt.stderr.write(`${hideSecrets(cleanBlock(failure.message))}\n`);
    if (failure.hint) {
      // `--no-color` reaches this function only as an uncoloured `out.style`.
      const style = createStyle(colorDepth(rt, rt.stderr, out.style.depth === 0));
      rt.stderr.write(`${style.dim(hideSecrets(cleanBlock(failure.hint)))}\n`);
    }
  } else {
    const { code: _code, message: _message, ...details } = failure.details ?? {};
    const envelope = {
      ok: false,
      v: ENVELOPE_VERSION,
      command,
      error: {
        code: failure.code,
        message: failure.message,
        ...(failure.hint === undefined ? {} : { hint: failure.hint }),
        ...(failure.retryAfter === undefined ? {} : { retry_after: failure.retryAfter }),
        ...details,
      },
    };
    rt.stdout.write(`${hideSecrets(jsonLine(envelope))}\n`);
  }
  return exitCodeFor(failure.code);
}
