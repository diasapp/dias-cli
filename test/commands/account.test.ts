import assert from "node:assert/strict";
import { test } from "node:test";
import { accountCommands, isOlder, runVersion } from "../../src/commands/account.ts";
import type { CommandContext, FlagValues, SignInOptions, SignOutResult } from "../../src/core/types.ts";
import { fakeContext, fakeOutput, fakeRuntime, ME, memoryConfig, NO_PROMPTS } from "../helpers.ts";

const SERVER = "https://dias.travel";
const USER = { id: ME.id, username: "julian", display_name: "Julian" };
const FOCUS = { map_id: "m1", ref: "@julian/japan-trip", title: "Japan Trip" };

function run(name: string, ctx: CommandContext, flags: FlagValues = {}) {
  const command = accountCommands.find((c) => c.path.join(" ") === name);
  assert.ok(command);
  return command.run(ctx, { args: [], flags });
}

function focusedConfig() {
  const config = memoryConfig();
  config.setFocus(SERVER, ME.id, FOCUS);
  return config;
}

test("login through the browser", async () => {
  let options: SignInOptions | undefined;
  const ctx = fakeContext({
    session: {
      signIn: async (given) => {
        options = given;
        given.onUrl("https://dias.travel/oauth/authorize?x=1", "loopback");
        return ME;
      },
    },
  });
  const result = await run("login", ctx);
  assert.equal(options?.noBrowser, false);
  assert.deepEqual(result.data, { user: USER, token_source: "oauth" });
  assert.equal(result.message, "Signed in as @julian");
  assert.deepEqual(result.lines, ["✦ Signed in as @julian", "Next: dias map list"]);
  assert.equal(
    ctx.rt.err.text(),
    "Opening your browser to sign in. If it doesn't open, go to:\nhttps://dias.travel/oauth/authorize?x=1\n",
  );
});

test("login says nothing about the next step when a map is in focus", async () => {
  assert.deepEqual((await run("login", fakeContext({ config: focusedConfig() }))).lines, ["✦ Signed in as @julian"]);
});

test("login --no-browser asks for the code on a terminal only", async () => {
  const signIn = async (given: SignInOptions) => {
    assert.equal(given.noBrowser, true);
    given.onUrl("https://dias.travel/a", "paste");
    assert.equal(await given.readCode(), "the-code");
    return ME;
  };
  const rt = fakeRuntime({ tty: true });
  const prompter = {
    ...NO_PROMPTS,
    input: async (label: string) => {
      assert.equal(label, "Code");
      return "the-code";
    },
  };
  await run("login", fakeContext({ rt, out: fakeOutput(rt, "text", true), prompter, session: { signIn } }), {
    "no-browser": true,
  });
  assert.equal(rt.err.text(), "Open this link, approve, then paste the code here:\nhttps://dias.travel/a\n");

  await assert.rejects(run("login", fakeContext({ session: { signIn } }), { "no-browser": true }), {
    code: "not_signed_in",
    message: "This sign-in needs a terminal",
    hint: "Set DIAS_TOKEN to a personal access token instead",
  });
});

test("login --with-token reads piped stdin", async () => {
  let token = "";
  const ctx = fakeContext({
    session: {
      signInWithToken: async (pat) => {
        token = pat;
        return ME;
      },
    },
  });
  ctx.rt.in.write("  a-test-");
  ctx.rt.in.end("token\n");
  const result = await run("login", ctx, { "with-token": true });
  assert.equal(token, "a-test-token");
  assert.deepEqual(result.data, { user: USER, token_source: "pat" });
  assert.ok(!JSON.stringify(result).includes(token));
  assert.equal(ctx.rt.err.text(), "");
});

test("login --with-token without a token", async () => {
  const missing = {
    code: "usage",
    message: "No token on stdin",
    hint: "Run: dias login --with-token < token.txt",
  };
  const piped = fakeContext();
  piped.rt.in.end("\n");
  await assert.rejects(run("login", piped, { "with-token": true }), missing);
  // A terminal with --no-input: nothing to read, nobody to ask.
  await assert.rejects(run("login", fakeContext({ rt: fakeRuntime({ tty: true }) }), { "with-token": true }), missing);
});

test("login --with-token asks on a terminal", async () => {
  const rt = fakeRuntime({ tty: true });
  const out = fakeOutput(rt, "text", true);
  const answer = (value: string | null) =>
    run("login", fakeContext({ rt, out, prompter: { ...NO_PROMPTS, input: async () => value } }), {
      "with-token": true,
    });
  assert.equal((await answer("typed")).message, "Signed in as @julian");
  await assert.rejects(answer(null), { code: "not_signed_in", message: "Sign-in cancelled" });
});

test("login warns when DIAS_TOKEN still wins", async () => {
  const ctx = fakeContext({ session: { source: async () => "env" } });
  await run("login", ctx);
  assert.equal(ctx.rt.err.text(), "DIAS_TOKEN is set, so commands use it instead of this sign-in\n");
});

test("logout", async () => {
  const failed = "Signed out here. Couldn't revoke on the server: revoke it in Settings, Connected apps";
  const env = "DIAS_TOKEN is still set: revoke that token in Dias Settings to end it";
  const cases: [SignOutResult, string, string[]][] = [
    [{ cleared: true, revoked: true, envTokenRemains: false }, "Signed out", ["✦ Signed out"]],
    [{ cleared: false, revoked: null, envTokenRemains: false }, "Not signed in", ["Not signed in"]],
    [{ cleared: true, revoked: false, envTokenRemains: false }, failed, [failed]],
    [{ cleared: true, revoked: true, envTokenRemains: true }, `Signed out · ${env}`, ["✦ Signed out", env]],
    [{ cleared: true, revoked: false, envTokenRemains: true }, `${failed} · ${env}`, [failed, env]],
  ];
  for (const [outcome, message, lines] of cases) {
    const result = await run("logout", fakeContext({ session: { signOut: async () => outcome } }));
    assert.equal(result.message, message);
    assert.deepEqual(result.lines, lines);
    assert.deepEqual(result.data, {
      cleared: outcome.cleared,
      revoked: outcome.revoked,
      env_token_remains: outcome.envTokenRemains,
    });
    assert.equal(result.exitCode ?? 0, 0);
  }
});

test("whoami", async () => {
  const result = await run("whoami", fakeContext({ api: { me: async () => ME } }));
  assert.deepEqual(result.data, { user: ME });
  assert.equal(result.message, "@julian");
  assert.deepEqual(result.lines, ["@julian Julian"]);
  const nameless = await run("whoami", fakeContext({ api: { me: async () => ({ ...ME, display_name: null }) } }));
  assert.deepEqual(nameless.lines, ["@julian"]);
});

test("status with stored credentials makes no request", async () => {
  // Every method of the fake API throws, so a request would fail this test.
  const result = await run("status", fakeContext({ config: focusedConfig() }));
  assert.deepEqual(result.data, {
    signed_in: true,
    user: USER,
    token_source: "oauth",
    focused_map: FOCUS,
    server: SERVER,
    cli_version: "0.1.0",
  });
  assert.equal(result.message, "@julian · Japan Trip · dias 0.1.0");
  assert.deepEqual(result.lines, ["Account  @julian", "Map      Japan Trip", "Version  0.1.0"]);
});

test("status signed out", async () => {
  const session = { source: async () => null, storedIdentity: async () => null, server: "http://localhost:3300" };
  const result = await run("status", fakeContext({ session }));
  assert.deepEqual(result.data, {
    signed_in: false,
    user: null,
    token_source: null,
    focused_map: null,
    server: "http://localhost:3300",
    cli_version: "0.1.0",
  });
  assert.equal(result.message, "Not signed in · no map in focus · dias 0.1.0");
  assert.deepEqual(result.lines, [
    "Account  Not signed in",
    "Map      No map in focus",
    "Server   http://localhost:3300",
    "Version  0.1.0",
    "Run: dias login",
  ]);
});

test("status asks the server who an environment token belongs to", async () => {
  const session = { source: async () => "env" as const, storedIdentity: async () => null };
  const result = await run("status", fakeContext({ session, api: { me: async () => ME } }));
  assert.equal(result.message, "@julian · no map in focus · dias 0.1.0");
  assert.equal((result.data as { token_source: string }).token_source, "env");
});

test("version", async () => {
  const meta = (minimum: string | null) => async () => ({
    api: "v1" as const,
    clients: { cli: { minimum }, extension: { minimum: null } },
  });
  const version = (api: Parameters<typeof fakeContext>[0]) => runVersion(fakeContext(api), { node: "22.18.0", timeoutMs: 20 });
  const data = { version: "0.1.0", commit: "test", api: "v1", node: "22.18.0", server: SERVER };

  const current = await version({ api: { meta: meta("0.1.0") } });
  assert.deepEqual(current.data, { ...data, minimum: "0.1.0", supported: true });
  assert.equal(current.message, "dias 0.1.0");
  assert.deepEqual(current.lines, ["dias 0.1.0", "test"]);

  assert.deepEqual((await version({ api: { meta: meta(null) } })).data, { ...data, minimum: null, supported: true });

  const old = await version({ api: { meta: meta("0.2.0") } });
  assert.deepEqual(old.data, { ...data, minimum: "0.2.0", supported: false });
  assert.deepEqual(old.lines?.slice(2), ["This version of dias is too old", "Run: npm i -g @bialowas/dias-cli"]);

  // The unfaked method throws; then a server that never answers.
  assert.deepEqual((await version({})).data, { ...data, minimum: null, supported: null });
  const silent = await version({ api: { meta: () => new Promise(() => {}) } });
  assert.deepEqual(silent.data, { ...data, minimum: null, supported: null });
});

test("isOlder compares numbers, not text", () => {
  assert.equal(isOlder("0.9.0", "0.10.0"), true);
  assert.equal(isOlder("1.0.0", "0.10.9"), false);
  assert.equal(isOlder("0.1.0", "0.1.0"), false);
  assert.equal(isOlder("0.1.0-beta.1", "0.1.1"), true);
});

test("server text is cleaned in the text lines", async () => {
  const me = async () => ({ ...ME, display_name: "\u001b[2JJu\u0007lian" });
  assert.deepEqual((await run("whoami", fakeContext({ api: { me } }))).lines, ["@julian Ju lian"]);
});
