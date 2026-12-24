import { versionCommand } from "./commands/account.ts";
import { helpCommand } from "./commands/help.ts";
import { findCommand, literalOutputFlags, parseArgv, type ParsedArgv } from "./commands/parse.ts";
import { COMMANDS } from "./commands/registry.ts";
import { DiasError, EXIT, isDiasError } from "./core/errors.ts";
import type {
  CommandContext,
  CommandDef,
  CommandInput,
  CredentialStore,
  GlobalFlags,
  Output,
  Runtime,
} from "./core/types.ts";
import { printError, printResult } from "./output/envelope.ts";
import { createOutput } from "./output/mode.ts";
import { createConfigStore } from "./runtime/config.ts";
import { createCredentialStore } from "./runtime/credentials.ts";
import { createApiClient } from "./runtime/http.ts";
import { createSession } from "./runtime/session.ts";
import { newerRelease, printUpdateNotice } from "./runtime/update.ts";
import { loggedFetch } from "./runtime/verbose.ts";
import { runInteractive } from "./ui/interactive.ts";
import { createPrompter } from "./ui/prompt.ts";

export interface MainOptions {
  commands?: readonly CommandDef[];
  /** Replaces the keychain. */
  credentials?: CredentialStore;
}

const DEFAULT_GLOBALS: GlobalFlags = {
  json: false,
  format: undefined,
  map: undefined,
  yes: false,
  noInput: false,
  noColor: false,
  quiet: false,
  verbose: false,
  debug: false,
};

function createContext(plain: Runtime, out: Output, globals: GlobalFlags, options: MainOptions): CommandContext {
  // Read from `out` at each call: the home screen puts its own `warn` there while it is up.
  const warn = (line: string) => out.warn(line);
  const rt = globals.verbose ? { ...plain, fetch: loggedFetch(plain, warn) } : plain;
  const config = createConfigStore(rt);
  const session = createSession(rt, options.credentials ?? createCredentialStore(rt, config, warn), warn);
  return {
    rt,
    session,
    api: createApiClient(rt, session, out),
    config,
    out,
    prompter: createPrompter(rt, out.style),
    globals,
    commands: options.commands ?? COMMANDS,
  };
}

/** What to run. Null = the home screen. */
function choose(parsed: ParsedArgv, out: Output): { command: CommandDef; input: CommandInput } | null {
  const { command, input } = parsed;
  if (parsed.help) return { command: helpCommand, input: { args: [...(command?.path ?? [])], flags: {} } };
  if (parsed.version) return { command: versionCommand, input: { args: [], flags: {} } };
  if (command) return { command, input };
  return out.interactive ? null : { command: helpCommand, input: { args: [], flags: {} } };
}

/** Runs one `dias` command line and resolves to its exit code. `options` is for tests. */
export async function main(rt: Runtime, argv: string[], options: MainOptions = {}): Promise<number> {
  const commands = options.commands ?? COMMANDS;
  let parsed: ParsedArgv;
  try {
    parsed = parseArgv(argv, commands);
  } catch (error) {
    const out = createOutput(rt, { ...DEFAULT_GLOBALS, ...literalOutputFlags(argv) });
    return printError(rt, out, findCommand(argv, commands)?.path.join(" ") ?? "dias", error);
  }

  const out = createOutput(rt, parsed.globals);
  const chosen = choose(parsed, out);
  const name = chosen?.command.path.join(" ") ?? "dias";
  let update: Promise<string | null> | undefined;
  let exit: number;
  try {
    const ctx = createContext(rt, out, parsed.globals, options);
    update = newerRelease(ctx.rt, out, ctx.config);
    exit = await run(ctx, chosen, name);
  } catch (error) {
    exit = printError(rt, out, name, error);
    // That message already says how to upgrade.
    if (isDiasError(error) && error.code === "cli_outdated") return exit;
  }
  // Last, under what the command printed. Ctrl-C leaves without it.
  const latest = exit === EXIT.interrupted ? null : await update;
  if (latest) printUpdateNotice(rt, out, latest);
  return exit;
}

async function run(ctx: CommandContext, chosen: ReturnType<typeof choose>, name: string): Promise<number> {
  if (!chosen) return runInteractive(ctx);
  if (chosen.command.auth && (await ctx.session.source()) === null)
    throw new DiasError("not_signed_in", "Not signed in", { hint: "Run: dias login" });
  return printResult(ctx.rt, ctx.out, name, await chosen.command.run(ctx, chosen.input));
}
