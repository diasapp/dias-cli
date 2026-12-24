import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DiasError } from "../../src/core/errors.ts";
import type { StoredCredentials } from "../../src/core/types.ts";
import { createConfigStore } from "../../src/runtime/config.ts";
import { createCredentialStore } from "../../src/runtime/credentials.ts";
import type { CredentialStoreDeps, KeyringModule } from "../../src/runtime/credentials.ts";
import { fakeRuntime, ME } from "../helpers.ts";

const PROD = "https://dias.travel";
const OAUTH: StoredCredentials = {
  kind: "oauth",
  server: PROD,
  user: ME,
  accessToken: "access-1",
  accessExpiresAt: 5,
  refreshToken: "dias_rt_1",
  scope: "maps:read",
};
const PAT: StoredCredentials = { kind: "pat", server: PROD, user: ME, token: "dias_pat_1" };

function fakeKeyring() {
  const items = new Map<string, string>();
  const calls: unknown[][] = [];
  const failing = { get: false, set: false, delete: false };
  const refuse = () => Object.assign(new Error("denied"), { code: "NoStorageAccess" });
  const module: KeyringModule = {
    Entry: class {
      key: string;
      constructor(...args: unknown[]) {
        calls.push(args);
        this.key = `${args[0]}|${args[1]}`;
      }
      getPassword() {
        if (failing.get) throw refuse();
        return items.get(this.key) ?? null;
      }
      setPassword(password: string) {
        if (failing.set) throw refuse();
        items.set(this.key, password);
      }
      deletePassword() {
        if (failing.delete) throw refuse();
        return items.delete(this.key);
      }
    },
  };
  return { module, items, calls, failing };
}

function setup(
  options: {
    env?: Record<string, string>;
    platform?: NodeJS.Platform;
    dir?: string;
    load?: CredentialStoreDeps["loadKeyring"];
    lock?: CredentialStoreDeps["lock"];
  } = {},
) {
  const dir = options.dir ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dias-cred-")), "dias");
  const rt = fakeRuntime({ platform: options.platform ?? "darwin", env: { DIAS_CONFIG_DIR: dir, ...options.env } });
  const keyring = fakeKeyring();
  const warnings: string[] = [];
  const store = createCredentialStore(rt, createConfigStore(rt), (line) => warnings.push(line), {
    loadKeyring: options.load ?? (async () => keyring.module),
    lock: options.lock,
  });
  return { dir, file: path.join(dir, "credentials.json"), lock: path.join(dir, "refresh.lock"), store, warnings, keyring };
}

test("the keychain holds the sign-in, one entry per server", async () => {
  const { store, keyring, dir, warnings } = setup();
  assert.equal(await store.load(PROD), null);
  await store.save(OAUTH);
  await store.save({ ...PAT, server: "http://localhost:3300" });
  assert.deepEqual(await store.load(PROD), OAUTH);
  assert.equal((await store.load("http://localhost:3300"))?.kind, "pat");
  assert.equal(store.backend(), "keychain");
  assert.deepEqual([...keyring.items.keys()], ["dias-cli|https://dias.travel", "dias-cli|http://localhost:3300"]);
  assert.equal(await store.clear(PROD), true);
  assert.equal(await store.clear(PROD), false);
  assert.equal(await store.load(PROD), null);
  assert.equal(fs.existsSync(dir), false, "nothing touched the disk");
  assert.deepEqual(warnings, []);
});

test("only Linux pins the Secret Service", async () => {
  const linux = setup({ platform: "linux" });
  await linux.store.load(PROD);
  assert.deepEqual(linux.keyring.calls[0], ["dias-cli", PROD, { linux: { store: "secret-service" } }]);
  const mac = setup();
  await mac.store.load(PROD);
  assert.deepEqual(mac.keyring.calls[0], ["dias-cli", PROD]);
});

for (const [name, load] of [
  ["can't load", async () => null],
  [
    "fails to load",
    async () => {
      throw new Error("no binary");
    },
  ],
] as const) {
  test(`a keychain that ${name} falls back to the file, with one warning`, async () => {
    const { store, warnings, file, dir } = setup({ load });
    await store.save(OAUTH);
    await store.save({ ...OAUTH, accessToken: "access-2" });
    assert.equal(store.backend(), "file");
    assert.deepEqual(await store.load(PROD), { ...OAUTH, accessToken: "access-2" });
    assert.deepEqual(warnings, [`No system keychain: sign-in is stored in ${file} (readable only by you)`]);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
    assert.equal(await store.clear(PROD), true);
    assert.equal(await store.load(PROD), null);
  });
}

test("a keychain that refuses the write falls back, and its older copy does not win afterwards", async () => {
  const { store, keyring, warnings, file } = setup();
  await store.save(OAUTH);
  keyring.failing.set = true;
  const newer = { ...OAUTH, refreshToken: "dias_rt_2" };
  await store.save(newer);
  assert.equal(warnings.length, 1);
  assert.deepEqual(await store.load(PROD), newer);
  assert.equal(store.backend(), "file");
  keyring.failing.set = false;
  await store.save({ ...OAUTH, refreshToken: "dias_rt_3" });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {}, "a keychain save drops the file's copy");
  assert.equal((await store.load(PROD) as typeof OAUTH).refreshToken, "dias_rt_3");
});

test("clear removes both copies, and says so when the keychain refuses", async () => {
  const { store, keyring, warnings } = setup();
  await store.save(OAUTH);
  keyring.failing.set = true;
  await store.save(OAUTH);
  assert.equal(await store.clear(PROD), true);
  assert.equal(keyring.items.size, 0);
  assert.equal(await store.load(PROD), null);

  keyring.failing.set = false;
  await store.save(OAUTH);
  keyring.failing.delete = true;
  warnings.length = 0;
  assert.equal(await store.clear(PROD), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^Couldn't remove the sign-in/);
});

test("DIAS_NO_KEYCHAIN never loads the keychain", async () => {
  const { store } = setup({
    env: { DIAS_NO_KEYCHAIN: "1" },
    load: async () => {
      throw new Error("loaded");
    },
  });
  assert.equal(store.backend(), "file");
  await store.save(PAT);
  assert.deepEqual(await store.load(PROD), PAT);
});

test("malformed stored JSON reads as signed out", async () => {
  const { store, keyring, file, dir } = setup();
  fs.mkdirSync(dir, { recursive: true });
  for (const bad of ["{oops", "null", "{}", JSON.stringify({ ...OAUTH, refreshToken: 4 }), JSON.stringify({ ...OAUTH, server: "https://evil.example" })]) {
    keyring.items.set(`dias-cli|${PROD}`, bad);
    assert.equal(await store.load(PROD), null, bad);
    fs.writeFileSync(file, bad.startsWith("{oops") ? bad : `{"${PROD}":${bad}}`);
    assert.equal(await store.load(PROD), null, bad);
    fs.rmSync(file);
  }
});

test("overlapping locks run one after the other, across stores", async () => {
  const a = setup({ lock: { retry: 5 } });
  const b = setup({ dir: a.dir, lock: { retry: 5 } });
  const log: string[] = [];
  const run = (store: typeof a.store, name: string) =>
    store.withLock(PROD, async () => {
      log.push(`${name} in`);
      await sleep(30);
      log.push(`${name} out`);
      return name;
    });
  assert.deepEqual(await Promise.all([run(a.store, "a"), run(b.store, "b")]), ["a", "b"]);
  assert.deepEqual(log, ["a in", "a out", "b in", "b out"]);
  assert.equal(fs.existsSync(a.lock), false);
});

test("the lock is released when the work throws", async () => {
  const { store, lock } = setup();
  await assert.rejects(
    store.withLock(PROD, async () => {
      assert.equal(fs.existsSync(lock), true);
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(fs.existsSync(lock), false);
});

test("a stale lock is taken over", async () => {
  const { store, lock, dir } = setup();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(lock, "crashed");
  const old = Date.now() / 1000 - 31;
  fs.utimesSync(lock, old, old);
  const started = performance.now();
  assert.equal(await store.withLock(PROD, async () => "ran"), "ran");
  assert.ok(performance.now() - started < 1000);
  assert.equal(fs.existsSync(lock), false);
});

/** The lock as another process on this machine writes it. */
const lockOf = (pid: number, extra = {}) => JSON.stringify({ pid, started: 1, host: "test-mac", id: "other", ...extra });

function locked(text: string, lockDeps: CredentialStoreDeps["lock"] = {}) {
  const parts = setup({ lock: { retry: 5, wait: 60, ...lockDeps } });
  fs.mkdirSync(parts.dir, { recursive: true });
  fs.writeFileSync(parts.lock, text);
  return parts;
}

const unavailable = (error: unknown) => error instanceof DiasError && error.code === "unavailable" && Boolean(error.hint);

test("the lock names its holder", async () => {
  const { store, lock } = setup();
  await store.withLock(PROD, async () => {
    const holder = JSON.parse(fs.readFileSync(lock, "utf8"));
    assert.equal(holder.pid, process.pid);
    assert.equal(holder.started, Math.round(performance.timeOrigin));
    assert.equal(holder.host, "test-mac");
  });
});

test("a dead holder's lock is taken over at once", async () => {
  // A process that has really exited, checked with the real `kill(pid, 0)`.
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  const { store, lock, dir } = locked(lockOf(pid), { retry: 5_000 });
  const started = performance.now();
  assert.equal(await store.withLock(PROD, async () => "ran"), "ran");
  assert.ok(performance.now() - started < 1_000, "no wait");
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(dir), [], "nothing is left behind");
});

test("an earlier process with this process's pid is dead too", async () => {
  const { store } = locked(lockOf(process.pid));
  assert.equal(await store.withLock(PROD, async () => "ran"), "ran");
});

test("a lock that stays taken: the work does not run, and the lock is left alone", async () => {
  const cases: [string, string, CredentialStoreDeps["lock"]?][] = [
    ["a running process", lockOf(4242), { isAlive: () => true }],
    ["another machine", lockOf(4242, { host: "elsewhere" }), { isAlive: () => false }],
    ["an old format", "0b7f5c1e-uuid", { isAlive: () => false }],
    ["nothing written yet", "", { isAlive: () => false }],
    ["a pid that is none", lockOf(-1), { isAlive: () => false }],
  ];
  for (const [name, text, deps] of cases) {
    const { store, lock } = locked(text, deps);
    await assert.rejects(store.withLock(PROD, () => assert.fail("ran")), unavailable, name);
    assert.equal(fs.readFileSync(lock, "utf8"), text, name);
  }
});

test("EPERM means the holder is alive", async (t) => {
  t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("not yours"), { code: "EPERM" });
  });
  const { store } = locked(lockOf(4242));
  await assert.rejects(store.withLock(PROD, () => assert.fail("ran")), unavailable);
});

test("a running but stuck holder loses the lock by age, and can't delete the next one", async () => {
  const { store: stuck, lock, dir } = setup({ lock: { retry: 5 } });
  const { store: next } = setup({ dir, lock: { retry: 5, stale: 40 } });
  let letGo!: () => void;
  const held = stuck.withLock(PROD, () => new Promise<void>((resolve) => (letGo = resolve)));
  await next.withLock(PROD, async () => {
    const text = fs.readFileSync(lock, "utf8");
    letGo();
    await held;
    assert.equal(fs.readFileSync(lock, "utf8"), text, "the stuck holder left it alone");
  });
  assert.equal(fs.existsSync(lock), false);
});

test("release leaves another pid's lock", async () => {
  const { store, lock } = setup();
  await store.withLock(PROD, async () => fs.writeFileSync(lock, lockOf(4242)));
  assert.equal(fs.readFileSync(lock, "utf8"), lockOf(4242));
});

test("many waiters on one dead lock still run one at a time", async () => {
  const { dir } = locked(lockOf(4242));
  let running = 0;
  const work = async () => {
    running += 1;
    assert.equal(running, 1);
    await sleep(3);
    running -= 1;
  };
  const isAlive = (pid: number) => pid === process.pid;
  await Promise.all(Array.from({ length: 12 }, () => setup({ dir, lock: { retry: 2, isAlive } }).store.withLock(PROD, work)));
});

test("a lock that can't be written stops the work, without waiting", async () => {
  const { dir, store } = setup();
  fs.writeFileSync(dir, "a file where the folder should be");
  await assert.rejects(store.withLock(PROD, () => assert.fail("ran")), unavailable);
});
