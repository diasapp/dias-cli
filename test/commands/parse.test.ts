import assert from "node:assert/strict";
import { test } from "node:test";
import { findCommand, literalOutputFlags, parseArgv, usageLine } from "../../src/commands/parse.ts";
import { isDiasError } from "../../src/core/errors.ts";
import type { CommandDef } from "../../src/core/types.ts";
import { NO_GLOBALS } from "../helpers.ts";

function def(path: string, extra: Partial<CommandDef> = {}): CommandDef {
  return {
    path: path.split(" "),
    summary: path,
    auth: false,
    run: async () => ({ data: null, message: path }),
    ...extra,
  };
}

const VISIBILITY = ["draft", "unlisted", "public"] as const;
const near = { name: "near", type: "string", value: "<lat,lng>", description: "" } as const;

const COMMANDS: CommandDef[] = [
  def("login"),
  def("map"),
  def("map list", { flags: [{ name: "role", type: "string", choices: ["owner", "editor"], description: "" }] }),
  def("map create", {
    args: [{ name: "title", description: "", required: true }],
    flags: [
      { name: "visibility", type: "string", choices: VISIBILITY, description: "" },
      { name: "use", type: "boolean", description: "" },
    ],
  }),
  def("add", {
    args: [{ name: "ref|query", description: "", variadic: true }],
    flags: [
      { name: "dry-run", short: "n", type: "boolean", description: "" },
      { name: "file", type: "string", value: "<f>", description: "" },
      near,
    ],
  }),
  def("add spot", {
    args: [{ name: "name", description: "", required: true }],
    flags: [{ name: "at", type: "string", value: "<lat,lng>", description: "" }],
  }),
  def("secret", { hidden: true }),
];

const parse = (...argv: string[]) => parseArgv(argv, COMMANDS);

function usage(argv: string[], message: string, hint: string): void {
  assert.throws(
    () => parseArgv(argv, COMMANDS),
    (error) => {
      assert.ok(isDiasError(error));
      assert.deepEqual([error.code, error.message, error.hint], ["usage", message, hint]);
      return true;
    },
  );
}

test("the longest path wins", () => {
  for (const [argv, path, args] of [
    [["map"], "map", []],
    [["map", "list"], "map list", []],
    [["add", "Kyoto", "Osaka"], "add", ["Kyoto", "Osaka"]],
    [["add", "spot", "Joe's"], "add spot", ["Joe's"]],
    [["add", "spot/7d2b"], "add", ["spot/7d2b"]],
  ] as const) {
    const parsed = parse(...argv);
    assert.equal(parsed.command?.path.join(" "), path);
    assert.deepEqual(parsed.input.args, args);
    assert.deepEqual(parsed.rest, args);
  }
});

test("nothing to run", () => {
  assert.deepEqual(parse(), {
    globals: NO_GLOBALS,
    command: null,
    input: { args: [], flags: {} },
    help: false,
    version: false,
    rest: [],
  });
  assert.equal(parse("--json").command, null);
});

test("global flags work before, inside and after the command", () => {
  for (const argv of [
    ["--map", "japan", "--json", "map", "list"],
    ["map", "--map", "japan", "--json", "list"],
    ["map", "list", "--json", "--map=japan"],
  ]) {
    const parsed = parse(...argv);
    assert.equal(parsed.command?.path.join(" "), "map list");
    assert.deepEqual(parsed.globals, { ...NO_GLOBALS, json: true, map: "japan" });
    assert.deepEqual(parsed.input.flags, {});
  }
  assert.deepEqual(parse("-yqv", "--no-input", "--no-color", "--debug", "--format", "jsonl").globals, {
    json: false,
    format: "jsonl",
    map: undefined,
    yes: true,
    noInput: true,
    noColor: true,
    quiet: true,
    verbose: true,
    debug: true,
  });
});

test("a command's own flags", () => {
  assert.deepEqual(parse("map", "create", "Japan", "--use", "--visibility", "public").input, {
    args: ["Japan"],
    flags: { visibility: "public", use: true },
  });
  assert.deepEqual(parse("add", "-n", "Kyoto").input, { args: ["Kyoto"], flags: { "dry-run": true } });
});

test("a flag's value is never read as a command word", () => {
  const parsed = parse("add", "--file", "spot", "Kyoto");
  assert.equal(parsed.command?.path.join(" "), "add");
  assert.deepEqual(parsed.input, { args: ["Kyoto"], flags: { file: "spot" } });
});

test("southern and western coordinates need no equals sign", () => {
  assert.equal(parse("add", "Sydney", "--near", "-33.8,151.2").input.flags.near, "-33.8,151.2");
  assert.equal(parse("add", "spot", "X", "--at", "-.5,-1").input.flags.at, "-.5,-1");
});

test("stdin marker and everything after --", () => {
  assert.deepEqual(parse("add", "-").input.args, ["-"]);
  assert.equal(parse("add", "--file", "-").input.flags.file, "-");
  const parsed = parse("add", "--", "spot", "--json");
  assert.equal(parsed.command?.path.join(" "), "add");
  assert.deepEqual(parsed.input.args, ["spot", "--json"]);
  assert.equal(parsed.globals.json, false);
});

test("help and version skip the argument checks", () => {
  const help = parse("map", "create", "-h");
  assert.equal(help.help, true);
  assert.equal(help.command?.path.join(" "), "map create");
  assert.equal(parse("--help").command, null);
  assert.equal(parse("--version").version, true);
});

test("unknown commands", () => {
  usage(["frobnicate"], 'Unknown command "frobnicate"', "Run: dias help");
  usage(["logn"], 'Unknown command "logn"', "Did you mean: dias login");
  usage(["mpa", "list"], 'Unknown command "mpa"', "Did you mean: dias map list");
  usage(["map", "lst"], 'Unknown command "map lst"', "Did you mean: dias map list");
  usage(["map", "frobnicate"], 'Unknown command "map frobnicate"', "Run: dias help");
  usage(["secre"], 'Unknown command "secre"', "Run: dias help");
  usage(["--", "map"], 'Unknown command "map"', "Run: dias help");
});

test("flag errors", () => {
  usage(["map", "list", "--bogus"], 'Unknown flag "--bogus"', "Run: dias help map list");
  usage(["add", "x", "--dry-rnu"], 'Unknown flag "--dry-rnu"', "Did you mean: --dry-run");
  usage(["-z"], 'Unknown flag "-z"', "Run: dias help");
  usage(["map", "--map"], "--map needs a value", "Try: --map <map>");
  usage(["map", "--map", "--json"], "--map needs a value", "Try: --map=<value> when the value starts with a dash");
  usage(["map", "--json=1"], "--json takes no value", "Run: dias help map");
  usage(
    ["map", "create", "X", "--visibility", "secret"],
    "--visibility must be draft, unlisted or public",
    "Run: dias help map create",
  );
  usage(["map", "list", "--role", "x"], "--role must be owner or editor", "Run: dias help map list");
  usage(["--format", "xml"], "--format must be text, json or jsonl", "Run: dias help");
});

test("argument errors", () => {
  const line = "Usage: dias map create <title> [--visibility <draft|unlisted|public>] [--use]";
  usage(["map", "create"], "Missing <title>", line);
  usage(["map", "create", "Japan", "Trip"], 'Unexpected argument "Trip"', line);
  usage(["login", "now"], 'Unexpected argument "now"', "Usage: dias login");
});

test("an echoed argument carries no escape sequences", () => {
  usage(["\u001b[31mred"], 'Unknown command "red"', "Run: dias help");
});

test("usageLine", () => {
  const line = (path: string) => usageLine(COMMANDS.find((c) => c.path.join(" ") === path) as CommandDef);
  assert.equal(line("map create"), "dias map create <title> [--visibility <draft|unlisted|public>] [--use]");
  assert.equal(line("add"), "dias add [<ref|query>…] [--dry-run] [--file <f>] [--near <lat,lng>]");
  assert.equal(line("map"), "dias map");
});

test("findCommand and literalOutputFlags read an argv that does not parse", () => {
  assert.equal(findCommand(["map", "list", "--bogus"], COMMANDS)?.path.join(" "), "map list");
  assert.equal(findCommand(["nope"], COMMANDS), null);
  assert.deepEqual(literalOutputFlags(["x", "--json", "--no-color", "--format", "jsonl"]), {
    json: true,
    format: "jsonl",
    noColor: true,
    debug: false,
  });
  assert.equal(literalOutputFlags(["--format=text"]).format, "text");
  assert.equal(literalOutputFlags(["--format", "xml"]).format, undefined);
  assert.equal(literalOutputFlags(["--", "--json"]).json, false);
});
