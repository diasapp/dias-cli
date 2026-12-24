import { EXIT, exitCodeFor, type CliErrorCode } from "../core/errors.ts";
import type { CommandContext, CommandDef, CommandInput, CommandResult, FlagSpec } from "../core/types.ts";
import { AGENT_GUIDE } from "./agent-guide.ts";
import { flagUsage, GLOBAL_FLAGS, matchCommand, unknownCommand, usageLine } from "./parse.ts";

const OTHER_GROUP = "More";

/** Groups and commands in the order the help lists them. A path that is not here follows its first word's group. */
const GROUPS: readonly (readonly [title: string, paths: readonly string[]])[] = [
  ["Account", ["login", "logout", "whoami", "status"]],
  [
    "Maps",
    [
      "map",
      "map list",
      "map use",
      "map create",
      "map rename",
      "map visibility",
      "map duplicate",
      "map show",
      "map delete",
    ],
  ],
  ["Places", ["search", "resolve", "add", "add spot", "remove"]],
  [OTHER_GROUP, ["help", "commands", "version"]],
];

const EXIT_MEANINGS: Record<keyof typeof EXIT, string> = {
  ok: "success",
  failure: "the request failed",
  usage: "wrong arguments",
  choice: "a choice is needed: a place or a map",
  auth: "not signed in, or the token no longer works",
  confirm: "a delete needs confirming",
  rateLimited: "too many requests, retry later",
  partial: "some items of a batch failed or were not sent",
  interrupted: "interrupted",
};

// A record, so a code added to CliErrorCode without a line here fails the typecheck.
const ERROR_CODES: Record<CliErrorCode, true> = {
  usage: true,
  invalid_ref: true,
  invalid_request: true,
  not_signed_in: true,
  invalid_token: true,
  insufficient_scope: true,
  token_suspended: true,
  not_open: true,
  not_found: true,
  not_allowed: true,
  no_focused_map: true,
  no_match: true,
  ambiguous: true,
  confirmation_required: true,
  confirm_mismatch: true,
  limit_reached: true,
  rate_limited: true,
  partial_batch: true,
  idempotency_in_flight: true,
  idempotency_mismatch: true,
  cli_outdated: true,
  network: true,
  unavailable: true,
  server_error: true,
  internal: true,
};

const ENVIRONMENT = [
  { name: "DIAS_TOKEN", description: "A personal access token, used before any stored sign-in" },
  { name: "DIAS_API_URL", description: "Another Dias server" },
  { name: "DIAS_CONFIG_DIR", description: "Where the CLI keeps its files" },
  { name: "DIAS_NO_KEYCHAIN", description: "Keep the sign-in in a private file, not the system keychain" },
  { name: "DIAS_NO_UPDATE_NOTIFIER", description: "Never look for a newer version" },
  { name: "NO_COLOR", description: "Print without colour" },
] as const;

function flagJson(flag: FlagSpec) {
  return {
    name: flag.name,
    ...(flag.short ? { short: flag.short } : {}),
    type: flag.type,
    ...(flag.value ? { value: flag.value } : {}),
    description: flag.description,
    ...(flag.choices ? { choices: [...flag.choices] } : {}),
    ...(flag.required ? { required: true } : {}),
  };
}

function commandJson(def: CommandDef) {
  return {
    path: [...def.path],
    summary: def.summary,
    ...(def.description ? { description: def.description } : {}),
    usage: usageLine(def),
    args: (def.args ?? []).map((arg) => ({
      name: arg.name,
      description: arg.description,
      required: arg.required ?? false,
      variadic: arg.variadic ?? false,
    })),
    flags: (def.flags ?? []).map(flagJson),
    auth: def.auth,
  };
}

function commandTree(ctx: CommandContext) {
  return {
    name: "dias",
    version: ctx.rt.version,
    commands: ctx.commands.filter((def) => !def.hidden).map(commandJson),
    global_flags: GLOBAL_FLAGS.map(flagJson),
    exit_codes: Object.fromEntries(
      (Object.keys(EXIT) as (keyof typeof EXIT)[]).map((key) => [String(EXIT[key]), EXIT_MEANINGS[key]]),
    ),
    error_codes: Object.keys(ERROR_CODES).map((code) => ({ code, exit: exitCodeFor(code) })),
    environment: ENVIRONMENT.map((variable) => ({ ...variable })),
  };
}

function groupCommands(commands: readonly CommandDef[]): [title: string, defs: CommandDef[]][] {
  const groups = new Map<string, { def: CommandDef; order: number }[]>(GROUPS.map(([title]) => [title, []]));
  for (const def of commands) {
    if (def.hidden) continue;
    const [title, paths] = GROUPS.find(([, listed]) => listed.includes(def.path[0] ?? "")) ?? [OTHER_GROUP, []];
    const index = paths.indexOf(def.path.join(" "));
    groups.get(title)?.push({ def, order: index === -1 ? Infinity : index });
  }
  return [...groups]
    .filter(([, entries]) => entries.length > 0)
    .map(([title, entries]) => [
      title,
      // Two unlisted commands keep the registry's order (Infinity - Infinity is NaN, so compare instead).
      entries.sort((a, b) => (a.order === b.order ? 0 : a.order < b.order ? -1 : 1)).map(({ def }) => def),
    ]);
}

function wrapWords(text: string, columns: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > columns) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, line];
}

function flagLabel(flag: FlagSpec): string {
  return `${flag.short ? `-${flag.short}, ` : ""}${flagUsage(flag)}`;
}

function renderTopLevel(ctx: CommandContext): string[] {
  const { style } = ctx.out;
  const sections: [title: string, rows: string[][]][] = groupCommands(ctx.commands).map(([title, defs]) => [
    title,
    defs.map((def) => [`  ${def.path.join(" ")}`, style.dim(def.summary)]),
  ]);
  // One table for every group, so the summaries line up down the page.
  const table = style.table(sections.flatMap(([, rows]) => rows));
  const lines = [
    `${style.bold("dias")}${style.dim(" · search places and add them to your Dias maps")}`,
    "",
    "Usage: dias <command> [flags]",
  ];
  let next = 0;
  for (const [title, rows] of sections) {
    lines.push("", style.dim(title), ...table.slice(next, next + rows.length));
    next += rows.length;
  }
  const flagRows = GLOBAL_FLAGS.map((flag) => [`  ${flagLabel(flag)}`, style.dim(flag.description)]);
  lines.push("", style.dim("Global flags"), ...style.table(flagRows));
  const footer =
    "Run dias on its own for the home screen. dias help <command> for details. dias help agents for AI agents.";
  lines.push("", ...wrapWords(footer, ctx.rt.stdout.columns || 80).map(style.dim));
  return lines;
}

function renderCommand(ctx: CommandContext, def: CommandDef): string[] {
  const { style } = ctx.out;
  const section = (title: string, rows: string[][]) =>
    rows.length === 0
      ? []
      : ["", style.dim(title), ...style.table(rows.map(([first = "", ...cells]) => [`  ${first}`, ...cells]))];
  const children = ctx.commands.filter(
    (other) =>
      !other.hidden && other.path.length > def.path.length && def.path.every((word, i) => other.path[i] === word),
  );

  return [
    `Usage: ${usageLine(def)}`,
    "",
    ...(def.description ?? def.summary)
      .split("\n")
      .flatMap((paragraph) => wrapWords(paragraph, ctx.rt.stdout.columns || 80)),
    ...section(
      "Arguments",
      (def.args ?? []).map((arg) => [`<${arg.name}>`, style.dim(arg.description)]),
    ),
    ...section(
      "Flags",
      (def.flags ?? []).map((flag) => [flagLabel(flag), style.dim(flag.description)]),
    ),
    ...section(
      "Commands",
      children.map((child) => [child.path.join(" "), style.dim(child.summary)]),
    ),
    ...section(
      "Examples",
      (def.examples ?? []).map((example) => [example]),
    ),
    "",
    style.dim("Global flags: dias help"),
  ];
}

export function renderHelp(ctx: CommandContext, def?: CommandDef): string[] {
  return def ? renderCommand(ctx, def) : renderTopLevel(ctx);
}

async function help(ctx: CommandContext, { args }: CommandInput): Promise<CommandResult> {
  if (args.length === 0)
    return { data: commandTree(ctx), message: `dias ${ctx.rt.version}`, lines: renderHelp(ctx) };
  if (args.length === 1 && args[0] === "agents")
    return { data: { guide: AGENT_GUIDE }, message: "Guide for AI agents", lines: AGENT_GUIDE.trimEnd().split("\n") };
  const def = matchCommand(args, ctx.commands);
  if (!def || def.path.length < args.length) throw unknownCommand(args, ctx.commands);
  return { data: { command: commandJson(def) }, message: usageLine(def), lines: renderHelp(ctx, def) };
}

export const helpCommand: CommandDef = {
  path: ["help"],
  summary: "Show help for a command, or the guide for AI agents",
  args: [{ name: "command", description: 'A command, or "agents"', variadic: true }],
  examples: ["dias help map create", "dias help agents"],
  auth: false,
  run: help,
};

export const helpCommands: CommandDef[] = [
  helpCommand,
  {
    path: ["commands"],
    summary: "Print every command, flag and exit code as JSON",
    auth: false,
    async run(ctx) {
      const data = commandTree(ctx);
      return { data, message: `dias ${ctx.rt.version}`, lines: [JSON.stringify(data, null, 2)] };
    },
  },
];
