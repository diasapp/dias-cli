import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DiasError } from "../../src/core/errors.ts";
import { configDir, createConfigStore } from "../../src/runtime/config.ts";
import { fakeRuntime } from "../helpers.ts";

const PROD = "https://dias.travel";
const MAP = { map_id: "m1", ref: "@julian/japan-trip", title: "Japan Trip" };
const posix = process.platform !== "win32";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dias-config-"));
  const dir = path.join(root, "nested", "dias");
  return { dir, file: path.join(dir, "config.json"), store: createConfigStore(fakeRuntime({ env: { DIAS_CONFIG_DIR: dir } })) };
}

test("the directory follows the environment and the platform", () => {
  const at = (platform: NodeJS.Platform, env: Record<string, string>, homedir = "/home/j") =>
    configDir({ platform, env, homedir });
  assert.equal(at("linux", {}), "/home/j/.config/dias");
  assert.equal(at("darwin", {}), "/home/j/.config/dias");
  assert.equal(at("linux", { XDG_CONFIG_HOME: "/xdg" }), "/xdg/dias");
  assert.equal(at("win32", { APPDATA: "C:\\Roaming" }), "C:\\Roaming\\dias");
  assert.equal(at("win32", {}, "C:\\Users\\j"), "C:\\Users\\j\\AppData\\Roaming\\dias");
  assert.equal(at("win32", { APPDATA: "C:\\Roaming", DIAS_CONFIG_DIR: "D:\\d" }), "D:\\d");
  assert.equal(at("linux", { XDG_CONFIG_HOME: "/xdg", DIAS_CONFIG_DIR: "/d" }), "/d");
});

test("reading creates nothing; the first write creates the directory", () => {
  const { dir, file, store } = setup();
  assert.equal(store.dir, dir);
  assert.equal(store.focus(PROD, "u1"), null);
  assert.equal(store.get("lastCheck"), undefined);
  store.clearFocus(PROD, "u1");
  assert.equal(fs.existsSync(dir), false);
  store.set("lastCheck", 5);
  assert.equal(store.get("lastCheck"), 5);
  assert.deepEqual(fs.readdirSync(dir), ["config.json"], "no temp file is left");
  if (posix) {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

test("focus is kept per server and per member", () => {
  const { store } = setup();
  store.setFocus(PROD, "u1", MAP);
  store.setFocus(PROD, "u2", { ...MAP, map_id: "m2" });
  store.setFocus("http://localhost:3300", "u1", { ...MAP, map_id: "m3" });
  assert.deepEqual(store.focus(PROD, "u1"), MAP);
  assert.equal(store.focus(PROD, "u2")?.map_id, "m2");
  assert.equal(store.focus("http://localhost:3300", "u1")?.map_id, "m3");
  store.clearFocus(PROD, "u1");
  assert.equal(store.focus(PROD, "u1"), null);
  assert.equal(store.focus(PROD, "u2")?.map_id, "m2");
});

test("a missing, empty, corrupt or misshapen file reads as empty and can be written", () => {
  for (const content of ["", "{oops", "[]", "null", '{"focus":[],"state":3}', '{"focus":{"https://dias.travel":{"u1":{"map_id":4}}}}']) {
    const { dir, file, store } = setup();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, content);
    assert.equal(store.focus(PROD, "u1"), null, content);
    assert.equal(store.get("x"), undefined, content);
    store.setFocus(PROD, "u1", MAP);
    store.set("x", 1);
    assert.deepEqual(store.focus(PROD, "u1"), MAP, content);
    assert.equal(store.get("x"), 1, content);
  }
});

test("unknown keys survive a write", () => {
  const { dir, file, store } = setup();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ future: { a: 1 }, state: { other: true } }));
  store.setFocus(PROD, "u1", MAP);
  store.set("x", 1);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(saved.future, { a: 1 });
  assert.deepEqual(saved.state, { other: true, x: 1 });
});

test("a failed write leaves the old file and no temp file", () => {
  const { dir, file, store } = setup();
  // A directory where the file should be makes the rename fail.
  fs.mkdirSync(path.join(file, "x"), { recursive: true });
  assert.throws(
    () => store.set("x", 1),
    (error) => error instanceof DiasError && error.message === `Can't write ${file}`,
  );
  assert.deepEqual(fs.readdirSync(dir), ["config.json"]);
});
