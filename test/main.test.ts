import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { accountCommands } from "../src/commands/account.ts";
import { helpCommands } from "../src/commands/help.ts";
import { DiasError } from "../src/core/errors.ts";
import type { CommandContext, CommandDef, CredentialStore, Runtime } from "../src/core/types.ts";
import { main } from "../src/main.ts";
import { fakeRuntime } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "dias-main-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const EMPTY_STORE: CredentialStore = {
  backend: () => "file",
  load: async () => null,
  save: async () => {},
  clear: async () => false,
  withLock: (_server, fn) => fn(),
};

let seen: CommandContext | undefined;
const COMMANDS: CommandDef[] = [
  ...accountCommands,
  ...helpCommands,
  {
    path: ["map"],
    summary: "Needs a member",
    auth: true,
    run: async () => ({ data: null, message: "ran" }),
  },
  {
    path: ["map", "list"],
    summary: "Works",
    auth: false,
    async run(ctx) {
      seen = ctx;
      return { data: { maps: [] }, message: "0 maps", exitCode: 7 };
    },
  },
  {
    path: ["crash"],
    summary: "Throws",
    auth: false,
    run: async () => {
      throw new TypeError("boom");
    },
  },
  {
    path: ["refuse"],
    summary: "Throws a DiasError",
    auth: false,
    run: async () => {
      throw new DiasError("rate_limited", "Too many requests. Try again in 12 s.", { retryAfter: 12 });
    },
  },
];

async function dias(argv: string[], overrides: Partial<Runtime> & { tty?: boolean } = {}) {
  const { env, ...rest } = overrides;
  const rt = fakeRuntime({ homedir: dir, env: { DIAS_CONFIG_DIR: dir, ...env }, ...rest });
  const exit = await main(rt, argv, { commands: COMMANDS, credentials: EMPTY_STORE });
  return { exit, stdout: rt.out.text(), stderr: rt.err.text() };
}

/** The one envelope on stdout. */
function envelope(stdout: string) {
  assert.match(stdout, /^[^\n]+\n$/, "exactly one line on stdout");
  return JSON.parse(stdout);
}

test("bare dias off a terminal prints the help and succeeds", async () => {
  const { exit, stdout } = await dias([]);
  const body = envelope(stdout);
  assert.equal(exit, 0);
  assert.deepEqual([body.ok, body.command, body.message, body.data.name], [true, "help", "dias 0.1.0", "dias"]);

  const text = await dias(["--format", "text"]);
  assert.equal(text.exit, 0);
  assert.match(text.stdout, /^dias · search places/);
});

test("a command runs with its context, and its exit code is kept", async () => {
  const { exit, stdout, stderr } = await dias(["map", "list", "--map", "japan"]);
  assert.equal(exit, 7);
  assert.deepEqual(envelope(stdout), {
    ok: true,
    v: 1,
    command: "map list",
    data: { maps: [] },
    message: "0 maps",
  });
  assert.equal(stderr, "");
  assert.equal(seen?.globals.map, "japan");
  assert.equal(seen?.commands, COMMANDS);
});

test("a command that needs a member fails before it runs", async () => {
  const { exit, stdout } = await dias(["map"]);
  assert.equal(exit, 4);
  const body = envelope(stdout);
  assert.equal(body.command, "map");
  assert.deepEqual(body.error, { code: "not_signed_in", message: "Not signed in", hint: "Run: dias login" });
});

test("a usage error keeps the format asked for", async () => {
  const json = await dias(["map", "list", "--bogus", "--json"], { tty: true });
  assert.equal(json.exit, 2);
  assert.equal(json.stderr, "");
  const body = envelope(json.stdout);
  assert.deepEqual([body.ok, body.command, body.error.code], [false, "map list", "usage"]);

  const text = await dias(["nope", "--no-color"], { tty: true });
  assert.equal(text.exit, 2);
  assert.equal(text.stdout, "");
  assert.match(text.stderr, /Unknown command "nope"/);

  assert.equal(envelope((await dias(["nope"])).stdout).command, "dias");
});

test("a crash is an internal error without its message", async () => {
  const { exit, stdout, stderr } = await dias(["crash"]);
  assert.equal(exit, 1);
  assert.equal(envelope(stdout).error.code, "internal");
  assert.equal(stderr, "");
  assert.ok(!stdout.includes("boom"));
});

test("a DiasError keeps its code, exit code and details", async () => {
  const { exit, stdout } = await dias(["refuse"]);
  assert.equal(exit, 6);
  assert.deepEqual(envelope(stdout).error, {
    code: "rate_limited",
    message: "Too many requests. Try again in 12 s.",
    retry_after: 12,
  });
});

test("a bad DIAS_API_URL is reported, not thrown", async () => {
  const { exit, stdout } = await dias(["status"], { env: { DIAS_API_URL: "http://example.com" } });
  assert.equal(exit, 2);
  assert.equal(envelope(stdout).error.code, "usage");
});

test("-h and --version run the help and version commands", async () => {
  const help = envelope((await dias(["map", "list", "-h"])).stdout);
  assert.deepEqual([help.command, help.message], ["help", "dias map list"]);
  assert.deepEqual(help.data.command.path, ["map", "list"]);

  const version = await dias(["--version"]);
  assert.equal(version.exit, 0);
  const body = envelope(version.stdout);
  assert.deepEqual([body.command, body.message, body.data.supported], ["version", "dias 0.1.0", null]);
});

test("status signed out succeeds", async () => {
  const { exit, stdout } = await dias(["status"]);
  assert.equal(exit, 0);
  assert.equal(envelope(stdout).data.signed_in, false);
});
