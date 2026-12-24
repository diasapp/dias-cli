import type { GlobalFlags, Output, OutputMode, Runtime } from "../core/types.ts";
import { colorDepth, createStyle, wrappedRows } from "./style.ts";

const AGENT_VARIABLES = ["CLAUDECODE", "CODEX_SANDBOX", "CURSOR_AGENT", "GEMINI_CLI", "AI_AGENT"] as const;

// Every shape a Dias credential takes: opaque tokens and codes, JWTs, and
// whatever follows "Bearer" (an invalid header value is quoted in fetch errors).
const SECRETS = /dias_(?:pat|rt|ac)_[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]*|(?<=\bBearer\s+)[^\s"']+/gi;

/** Text that may quote what someone typed or what a library reported, with anything shaped like a credential taken out. */
export function hideSecrets(text: string): string {
  return text.replace(SECRETS, "[hidden]");
}

export function detectAgent(env: Runtime["env"]): boolean {
  return AGENT_VARIABLES.some((name) => Boolean(env[name]));
}

export function outputMode(rt: Runtime, globals: GlobalFlags): OutputMode {
  if (globals.format) return globals.format;
  if (globals.json || !rt.stdout.isTTY || detectAgent(rt.env)) return "json";
  return "text";
}

/** `text` ending in exactly one newline. */
function asLine(text: string): string {
  return `${text.replace(/[\r\n]+$/, "")}\n`;
}

export function createOutput(rt: Runtime, globals: GlobalFlags): Output {
  const mode = outputMode(rt, globals);
  const text = mode === "text";
  const errStyle = createStyle(colorDepth(rt, rt.stderr, globals.noColor));
  const interactive =
    text && Boolean(rt.stdin.isTTY) && Boolean(rt.stdout.isTTY) && !globals.noInput && !detectAgent(rt.env);
  const erasable = interactive && Boolean(rt.stderr.isTTY) && rt.env.TERM !== "dumb";

  /** Lines on screen that come off with the next one, or when their time is up. */
  let held: string[] = [];
  const takeBack = (rowsBelow = 0) => {
    if (held.length === 0) return;
    // Counted at the width of now: a window resized since has wrapped the lines again.
    const columns = rt.stderr.columns || 80;
    const rows = held.reduce((sum, line) => sum + wrappedRows(line, columns), rowsBelow);
    held = [];
    rt.stderr.write(`\r\u001b[${rows}A\u001b[J`);
  };
  const write = (line: string) => {
    takeBack();
    rt.stderr.write(asLine(line));
  };

  return {
    mode,
    style: createStyle(text ? colorDepth(rt, rt.stdout, globals.noColor) : 0),
    interactive,
    progress(line) {
      if (text && !globals.quiet) write(errStyle.dim(line.replace(/[\r\n]+$/, "")));
    },
    warn: write,
    notice: write,
    hold(lines) {
      for (const line of lines) write(line);
      if (erasable) held = lines;
      return takeBack;
    },
    debug(line) {
      // Callers never pass a token; the mask covers stacks and messages written by libraries.
      if (globals.debug) write(`debug: ${hideSecrets(line)}`);
    },
  };
}
