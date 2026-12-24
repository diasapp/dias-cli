import { DiasError, EXIT, exitCodeFor, isDiasError } from "../core/errors.ts";
import type { CommandResult, Output, Runtime } from "../core/types.ts";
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

function isAbort(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

export function printResult(rt: Runtime, out: Output, command: string, result: CommandResult): number {
  if (out.mode === "text") {
    const lines = result.lines ?? (result.message === "" ? [] : [cleanBlock(result.message)]);
    if (lines.length > 0) rt.stdout.write(`${lines.join("\n")}\n`);
  } else {
    const documents = out.mode === "jsonl" && result.rows ? result.rows : [result.data];
    for (const data of documents) {
      const envelope = { ok: true, v: ENVELOPE_VERSION, command, data: data ?? null, message: result.message };
      rt.stdout.write(`${JSON.stringify(envelope)}\n`);
    }
  }
  return result.exitCode ?? EXIT.ok;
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

  if (out.mode === "text") {
    rt.stderr.write(`${cleanBlock(failure.message)}\n`);
    if (failure.hint) {
      // `--no-color` reaches this function only as an uncoloured `out.style`.
      const style = createStyle(colorDepth(rt, rt.stderr, out.style.depth === 0));
      rt.stderr.write(`${style.dim(cleanBlock(failure.hint))}\n`);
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
    rt.stdout.write(`${JSON.stringify(envelope)}\n`);
  }
  return exitCodeFor(failure.code);
}
