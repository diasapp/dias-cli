import { parseArgs, type ParseArgsConfig } from "node:util";
import { DiasError } from "../core/errors.ts";
import type { ArgSpec, CommandDef, CommandInput, FlagSpec, FlagValues, GlobalFlags, OutputMode } from "../core/types.ts";
import { cleanText } from "../output/style.ts";

export interface ParsedArgv {
  globals: GlobalFlags;
  command: CommandDef | null;
  input: CommandInput;
  help: boolean;
  version: boolean;
  /** The arguments after the command's own words. */
  rest: string[];
}

const FORMATS = ["text", "json", "jsonl"] as const satisfies readonly OutputMode[];

/** Accepted before and after every command. */
export const GLOBAL_FLAGS: readonly FlagSpec[] = [
  { name: "json", type: "boolean", description: "Print JSON" },
  { name: "format", type: "string", value: "<text|json|jsonl>", choices: FORMATS, description: "Pick the output format" },
  { name: "map", type: "string", value: "<map>", description: "Use this map for one command" },
  { name: "yes", short: "y", type: "boolean", description: "Answer yes to every question" },
  { name: "no-input", type: "boolean", description: "Never ask, fail instead" },
  { name: "no-color", type: "boolean", description: "Print without colour" },
  { name: "quiet", short: "q", type: "boolean", description: "Hide progress" },
  { name: "verbose", short: "v", type: "boolean", description: "Print one line per request on stderr" },
  { name: "debug", type: "boolean", description: "Print requests and stacks on stderr" },
  { name: "help", short: "h", type: "boolean", description: "Show help" },
  { name: "version", type: "boolean", description: "Show the version" },
];

type Options = NonNullable<ParseArgsConfig["options"]>;

function toOptions(flags: readonly FlagSpec[]): Options {
  const options: Options = {};
  for (const flag of flags) options[flag.name] = { type: flag.type, ...(flag.short ? { short: flag.short } : {}) };
  return options;
}

/**
 * Joins a string flag and a negative number into one argument (`--at
 * -33.8,151.2` → `--at=-33.8,151.2`): parseArgs refuses a separate value that
 * starts with a dash, and every southern latitude does.
 */
function joinNegativeNumbers(argv: readonly string[], options: Options): string[] {
  const joined: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] as string;
    if (word === "--") return [...joined, ...argv.slice(i)];
    const next = argv[i + 1];
    if (word.startsWith("--") && options[word.slice(2)]?.type === "string" && next !== undefined) {
      if (/^-\.?\d/.test(next)) joined.push(`${word}=${next}`);
      else joined.push(word, next);
      i++;
    } else joined.push(word);
  }
  return joined;
}

function lenient(argv: readonly string[], options: Options) {
  return parseArgs({
    args: joinNegativeNumbers(argv, options),
    options,
    strict: false,
    allowPositionals: true,
    tokens: true,
  }).tokens;
}

/** The longest command path that starts `words`. */
export function matchCommand(words: readonly string[], commands: readonly CommandDef[]): CommandDef | null {
  let best: CommandDef | null = null;
  for (const command of commands) {
    if (command.path.length <= (best?.path.length ?? 0)) continue;
    if (command.path.every((word, i) => words[i] === word)) best = command;
  }
  return best;
}

/** The arguments that can name a command: positionals before a `--`. */
function commandWords(argv: readonly string[], commands: readonly CommandDef[]): string[] {
  // Every command's flags are known here, so a flag's value is never read as a command word.
  const tokens = lenient(argv, toOptions([...commands.flatMap((c) => c.flags ?? []), ...GLOBAL_FLAGS]));
  const words: string[] = [];
  for (const token of tokens) {
    if (token.kind === "option-terminator") break;
    if (token.kind === "positional") words.push(token.value);
  }
  return words;
}

/** The command an argv names, without checking anything else. */
export function findCommand(argv: readonly string[], commands: readonly CommandDef[]): CommandDef | null {
  return matchCommand(commandWords(argv, commands), commands);
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1);
      next.push(Math.min(substitution, (row[j] as number) + 1, (next[j - 1] as number) + 1));
    }
    row = next;
  }
  return row[b.length] as number;
}

/** The candidate closest to what was typed, within two edits. */
function closest(candidates: { typed: string; name: string }[]): string | null {
  let best: { name: string; distance: number } | null = null;
  for (const { typed, name } of candidates) {
    const distance = editDistance(typed, name);
    if (distance > 2) continue;
    if (!best || distance < best.distance || (distance === best.distance && name.length > best.name.length))
      best = { name, distance };
  }
  return best?.name ?? null;
}

/** For words that name no command, or a word after a command that takes no arguments (`map lst`). */
export function unknownCommand(words: readonly string[], commands: readonly CommandDef[]): DiasError {
  const matched = matchCommand(words, commands)?.path.length ?? 0;
  const typed = words.slice(0, matched + 1).join(" ");
  const suggestion = closest(
    commands
      .filter((c) => !c.hidden && c.path.length > matched)
      .map((c) => ({ typed: words.slice(0, c.path.length).join(" "), name: c.path.join(" ") })),
  );
  return new DiasError("usage", `Unknown command "${cleanText(typed)}"`, {
    hint: suggestion ? `Did you mean: dias ${suggestion}` : "Run: dias help",
  });
}

function helpHint(command: CommandDef | null): string {
  return `Run: dias help${command ? ` ${command.path.join(" ")}` : ""}`;
}

/** Why strict parsing refused these arguments, in our words. */
function flagError(argv: readonly string[], flags: readonly FlagSpec[], command: CommandDef | null): DiasError {
  for (const token of lenient(argv, toOptions(flags))) {
    if (token.kind !== "option") continue;
    const spec = flags.find((flag) => flag.name === token.name);
    if (!spec) {
      const near = token.rawName.startsWith("--")
        ? closest(flags.map((flag) => ({ typed: token.name, name: flag.name })))
        : null;
      return new DiasError("usage", `Unknown flag "${cleanText(token.rawName)}"`, {
        hint: near ? `Did you mean: --${near}` : helpHint(command),
      });
    }
    if (spec.type === "boolean" && token.value !== undefined)
      return new DiasError("usage", `--${spec.name} takes no value`, { hint: helpHint(command) });
    if (spec.type === "string" && token.value === undefined)
      return new DiasError("usage", `--${spec.name} needs a value`, { hint: `Try: ${flagUsage(spec)}` });
    if (spec.type === "string" && !token.inlineValue && token.value?.startsWith("-") && token.value !== "-")
      return new DiasError("usage", `--${spec.name} needs a value`, {
        hint: `Try: --${spec.name}=<value> when the value starts with a dash`,
      });
  }
  return new DiasError("usage", "The arguments could not be read", { hint: helpHint(command) });
}

function listChoices(choices: readonly string[]): string {
  return choices.length < 2 ? choices.join("") : `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`;
}

function checkChoices(flags: readonly FlagSpec[], values: FlagValues, command: CommandDef | null): void {
  for (const { name, choices } of flags) {
    const value = values[name];
    if (choices && typeof value === "string" && !choices.includes(value))
      throw new DiasError("usage", `--${name} must be ${listChoices(choices)}`, { hint: helpHint(command) });
  }
}

function checkArgs(command: CommandDef, args: readonly string[], commands: readonly CommandDef[]): void {
  const specs = command.args ?? [];
  const missing = specs.find((spec, i) => spec.required && args[i] === undefined);
  if (missing) throw new DiasError("usage", `Missing <${missing.name}>`, { hint: `Usage: ${usageLine(command)}` });
  if (args.length <= specs.length || specs.some((spec) => spec.variadic)) return;
  const isGroup = commands.some(
    (other) => other.path.length > command.path.length && command.path.every((word, i) => other.path[i] === word),
  );
  if (specs.length === 0 && isGroup) throw unknownCommand([...command.path, ...args], commands);
  throw new DiasError("usage", `Unexpected argument "${cleanText(args[specs.length] as string)}"`, {
    hint: `Usage: ${usageLine(command)}`,
  });
}

function argUsage(arg: ArgSpec): string {
  const name = `<${arg.name}>${arg.variadic ? "…" : ""}`;
  return arg.required ? name : `[${name}]`;
}

/** `--at <lat,lng>`, `--use`. */
export function flagUsage(flag: FlagSpec): string {
  if (flag.type === "boolean") return `--${flag.name}`;
  return `--${flag.name} ${flag.value ?? `<${flag.choices?.join("|") ?? flag.name}>`}`;
}

export function usageLine(def: CommandDef): string {
  return [
    "dias",
    ...def.path,
    ...(def.args ?? []).map(argUsage),
    ...(def.flags ?? []).map((flag) => (flag.required ? flagUsage(flag) : `[${flagUsage(flag)}]`)),
  ].join(" ");
}

export function parseArgv(argv: string[], commands: readonly CommandDef[]): ParsedArgv {
  const words = commandWords(argv, commands);
  const command = matchCommand(words, commands);
  if (!command && words.length > 0) throw unknownCommand(words, commands);

  const own = command?.flags ?? [];
  const flags = [...GLOBAL_FLAGS, ...own];
  const options = toOptions(flags);
  let values: FlagValues;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: joinNegativeNumbers(argv, options),
      options,
      strict: true,
      allowPositionals: true,
    });
    values = parsed.values as FlagValues;
    positionals = parsed.positionals;
  } catch {
    throw flagError(argv, flags, command);
  }

  const help = values.help === true;
  const version = values.version === true;
  const args = positionals.slice(command?.path.length ?? 0);
  // Help and the version answer whatever else is on the line.
  if (!help && !version) {
    checkChoices(flags, values, command);
    if (command) checkArgs(command, args, commands);
    else if (args.length > 0) throw unknownCommand(args, commands);
  }

  const input: CommandInput = { args, flags: {} };
  for (const { name } of own) if (values[name] !== undefined) input.flags[name] = values[name];

  const format = FORMATS.find((name) => name === values.format);
  return {
    globals: {
      json: values.json === true,
      format,
      map: typeof values.map === "string" ? values.map : undefined,
      yes: values.yes === true,
      noInput: values["no-input"] === true,
      noColor: values["no-color"] === true,
      quiet: values.quiet === true,
      verbose: values.verbose === true,
      debug: values.debug === true,
    },
    command,
    input,
    help,
    version,
    rest: args,
  };
}

/** The output flags that appear in an argv `parseArgv` refused, so its error still prints in the format asked for. */
export function literalOutputFlags(argv: readonly string[]): Pick<GlobalFlags, "json" | "format" | "noColor" | "debug"> {
  const end = argv.indexOf("--");
  const words = end === -1 ? argv : argv.slice(0, end);
  let format: OutputMode | undefined;
  words.forEach((word, i) => {
    const value = word === "--format" ? words[i + 1] : word.startsWith("--format=") ? word.slice(9) : undefined;
    format = FORMATS.find((name) => name === value) ?? format;
  });
  return {
    json: words.includes("--json"),
    format,
    noColor: words.includes("--no-color"),
    debug: words.includes("--debug"),
  };
}
