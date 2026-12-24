import assert from "node:assert/strict";
import { test } from "node:test";
import { accountCommands } from "../../src/commands/account.ts";
import { AGENT_GUIDE } from "../../src/commands/agent-guide.ts";
import { helpCommands, renderHelp } from "../../src/commands/help.ts";
import type { CommandDef } from "../../src/core/types.ts";
import { fakeContext } from "../helpers.ts";

function def(path: string, extra: Partial<CommandDef> = {}): CommandDef {
  return {
    path: path.split(" "),
    summary: `Does ${path}`,
    auth: true,
    run: async () => ({ data: null, message: path }),
    ...extra,
  };
}

const CREATE = def("map create", {
  description: "Creates a map.\nIt starts as a draft.",
  args: [{ name: "title", description: "The map's title", required: true }],
  flags: [
    { name: "visibility", type: "string", choices: ["draft", "public"], description: "Who can see it" },
    { name: "use", short: "u", type: "boolean", description: "Put it in focus" },
  ],
  examples: ['dias map create "Japan Trip"'],
});

// Deliberately not in the help's order.
const COMMANDS: CommandDef[] = [
  def("novelty"),
  def("remove"),
  def("add spot"),
  def("add"),
  CREATE,
  def("map list"),
  def("map"),
  def("map secret", { hidden: true }),
  ...accountCommands,
  ...helpCommands,
];

const context = () => fakeContext({ commands: COMMANDS });

function run(name: string, args: string[] = []) {
  const command = helpCommands.find((c) => c.path[0] === name);
  assert.ok(command);
  return command.run(context(), { args, flags: {} });
}

test("the top level lists the groups in order", () => {
  const lines = renderHelp(context());
  assert.deepEqual(lines.slice(0, 5), [
    "dias · search places and add them to your Dias maps",
    "",
    "Usage: dias <command> [flags]",
    "",
    "Account",
  ]);
  const titles = ["Account", "Maps", "Places", "More", "Global flags"];
  assert.deepEqual(lines.filter((line) => titles.includes(line)), titles);

  const section = (title: string) => {
    const start = lines.indexOf(title) + 1;
    return lines.slice(start, lines.indexOf("", start)).map((line) => line.trim().split(/\s{2,}/)[0]);
  };
  assert.deepEqual(section("Account"), ["login", "logout", "whoami", "status"]);
  assert.deepEqual(section("Maps"), ["map", "map list", "map create"]);
  assert.deepEqual(section("Places"), ["add", "add spot", "remove"]);
  assert.deepEqual(section("More"), ["help", "commands", "version", "novelty"]);
  assert.ok(section("Global flags").includes("-y, --yes"));

  assert.ok(
    lines
      .join(" ")
      .endsWith(
        "Run dias on its own for the home screen. dias help <command> for details. dias help agents for AI agents.",
      ),
  );
  assert.ok(lines.every((line) => line.length <= 80), "fits 80 columns");
});

test("a command's help", () => {
  assert.deepEqual(renderHelp(context(), CREATE), [
    "Usage: dias map create <title> [--visibility <draft|public>] [--use]",
    "",
    "Creates a map.",
    "It starts as a draft.",
    "",
    "Arguments",
    "  <title>  The map's title",
    "",
    "Flags",
    "  --visibility <draft|public>  Who can see it",
    "  -u, --use                    Put it in focus",
    "",
    "Examples",
    '  dias map create "Japan Trip"',
    "",
    "Global flags: dias help",
  ]);
});

test("a command with subcommands lists them", () => {
  const lines = renderHelp(context(), COMMANDS.find((c) => c.path.join(" ") === "map"));
  assert.deepEqual(lines.slice(lines.indexOf("Commands"), -2), [
    "Commands",
    "  map create  Does map create",
    "  map list    Does map list",
  ]);
});

test("help <command>", async () => {
  const result = await run("help", ["map", "create"]);
  assert.equal(result.message, "dias map create <title> [--visibility <draft|public>] [--use]");
  assert.deepEqual(result.data, {
    command: {
      path: ["map", "create"],
      summary: "Does map create",
      description: "Creates a map.\nIt starts as a draft.",
      usage: result.message,
      args: [{ name: "title", description: "The map's title", required: true, variadic: false }],
      flags: [
        { name: "visibility", type: "string", description: "Who can see it", choices: ["draft", "public"] },
        { name: "use", short: "u", type: "boolean", description: "Put it in focus" },
      ],
      auth: true,
    },
  });
  await assert.rejects(run("help", ["map", "lsit"]), {
    code: "usage",
    message: 'Unknown command "map lsit"',
    hint: "Did you mean: dias map list",
  });
  await assert.rejects(run("help", ["login", "x"]), { code: "usage", message: 'Unknown command "login x"' });
});

test("help agents", async () => {
  const result = await run("help", ["agents"]);
  assert.deepEqual(result.data, { guide: AGENT_GUIDE });
  assert.equal(result.lines?.join("\n"), AGENT_GUIDE.trimEnd());
});

test("commands prints the whole tree", async () => {
  const result = await run("commands");
  const data = result.data as {
    name: string;
    version: string;
    commands: { path: string[] }[];
    global_flags: { name: string }[];
    exit_codes: Record<string, string>;
    error_codes: { code: string; exit: number }[];
    environment: { name: string }[];
  };
  assert.equal(result.message, "dias 0.1.0");
  assert.deepEqual([data.name, data.version], ["dias", "0.1.0"]);
  assert.deepEqual(
    data.commands.map((c) => c.path),
    COMMANDS.filter((c) => !c.hidden).map((c) => c.path),
  );
  assert.deepEqual(Object.keys(data.exit_codes), ["0", "1", "2", "3", "4", "5", "6", "7", "130"]);
  assert.equal(data.exit_codes["0"], "success");
  assert.deepEqual(data.error_codes.find((entry) => entry.code === "rate_limited"), { code: "rate_limited", exit: 6 });
  assert.deepEqual(data.error_codes.find((entry) => entry.code === "partial_batch"), { code: "partial_batch", exit: 7 });
  assert.ok(data.global_flags.some((flag) => flag.name === "no-input"));
  assert.deepEqual(
    data.environment.map((variable) => variable.name),
    ["DIAS_TOKEN", "DIAS_API_URL", "DIAS_CONFIG_DIR", "DIAS_NO_KEYCHAIN", "DIAS_NO_UPDATE_NOTIFIER", "NO_COLOR"],
  );
  assert.deepEqual(JSON.parse(result.lines?.join("\n") ?? ""), data);
  assert.deepEqual((await run("help")).data, data);
});
