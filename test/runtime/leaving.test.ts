// How the process ends. `leaving` is module state that is never reset, so each
// in-process test loads its own copy of session.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { CredentialStore, Runtime, StoredCredentials } from "../../src/core/types.ts";
import { fakeRuntime, ME } from "../helpers.ts";

type SessionModule = typeof import("../../src/runtime/session.ts");

const EXPIRED: StoredCredentials = {
  kind: "oauth",
  server: "https://dias.travel",
  user: ME,
  accessToken: "access-old",
  accessExpiresAt: 0,
  refreshToken: "dias_rt_old",
  scope: "maps:read",
};
const ANSWER = JSON.stringify({ access_token: "access-new", expires_in: 900, refresh_token: "dias_rt_new", scope: "maps:read" });

let copies = 0;
async function setup(limitMs?: number) {
  copies += 1;
  const { createLeaving, createSession } = (await import(`../../src/runtime/session.ts?copy=${copies}`)) as SessionModule;
  const exits: { code: number | undefined; saved: boolean }[] = [];
  let value = EXPIRED;
  const store: CredentialStore = {
    backend: () => "file",
    load: async () => value,
    save: async (next) => {
      await sleep(5);
      value = next;
    },
    clear: async () => assert.fail("cleared"),
    withLock: (_server, fn) => fn(),
  };
  let answer!: () => void;
  let requests = 0;
  const fetch = (async () => {
    requests += 1;
    await new Promise<void>((resolve) => (answer = resolve));
    return new Response(ANSWER);
  }) as unknown as Runtime["fetch"];
  const leaving = createLeaving((code) => exits.push({ code, saved: value !== EXPIRED }), limitMs);
  const session = createSession(fakeRuntime({ fetch }), store, () => {});
  return { leaving, session, exits, answer: () => answer(), requests: () => requests };
}

test("with no refresh under way, leaving exits at once, with the first code", async () => {
  const { leaving, exits } = await setup();
  await leaving.leave(143);
  await leaving.leave(129);
  assert.deepEqual(exits, [{ code: 143, saved: false }]);
});

test("Ctrl-C during a refresh exits after the save, and the command goes no further", async () => {
  const { leaving, session, exits, answer } = await setup();
  let continued = false;
  session.token().then(() => (continued = true), () => (continued = true));
  await sleep(5);
  leaving.interrupt();
  // npm passes the same Ctrl-C on.
  leaving.interrupt();
  await sleep(20);
  assert.deepEqual(exits, []);
  answer();
  await sleep(30);
  assert.deepEqual(exits, [{ code: 130, saved: true }]);
  assert.equal(continued, false);
});

test("a second Ctrl-C exits at once", async () => {
  const { leaving, session, exits, answer } = await setup();
  void session.token();
  await sleep(5);
  leaving.interrupt();
  await sleep(250);
  assert.deepEqual(exits, []);
  leaving.interrupt();
  assert.deepEqual(exits, [{ code: 130, saved: false }]);
  answer();
  await sleep(20);
});

test("Ctrl-C while a normal end waits exits at once", async () => {
  const { leaving, session, exits, answer } = await setup();
  void session.token();
  await sleep(5);
  void leaving.leave();
  leaving.interrupt();
  assert.deepEqual(exits, [{ code: 130, saved: false }]);
  answer();
  await sleep(20);
});

test("a refresh that hangs holds the exit only up to the limit", async () => {
  const { leaving, session, exits, answer } = await setup(30);
  void session.token();
  await sleep(5);
  await leaving.leave(143);
  assert.deepEqual(exits, [{ code: 143, saved: false }]);
  answer();
  await sleep(20);
});

test("no refresh starts once the process is leaving", async () => {
  const { leaving, session, requests } = await setup();
  await leaving.leave(0);
  void session.token();
  await sleep(10);
  assert.equal(requests(), 0);
});

test("SIGTERM during a refresh: the new pair is saved, then the exit code is 143", { skip: process.platform === "win32" }, async () => {
  const seen: string[] = [];
  let sent!: () => void;
  const asked = new Promise<void>((resolve) => (sent = resolve));
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    sent();
    setTimeout(() => res.setHeader("content-type", "application/json").end(ANSWER), 1_500);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dias-leaving-"));
  const file = path.join(dir, "credentials.json");
  fs.writeFileSync(file, JSON.stringify({ [origin]: { ...EXPIRED, server: origin } }));
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), "map", "list", "--json"], {
      env: { PATH: process.env.PATH, HOME: dir, DIAS_CONFIG_DIR: dir, DIAS_NO_KEYCHAIN: "1", DIAS_API_URL: origin },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const exited = once(child, "exit");
    await asked;
    await sleep(300);
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [143, null]);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[origin].refreshToken, "dias_rt_new");
    assert.deepEqual(seen, ["/oauth/token"], "the interrupted command sent nothing more");
    assert.equal(stdout, "");
    assert.equal(fs.existsSync(path.join(dir, "refresh.lock")), false);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
