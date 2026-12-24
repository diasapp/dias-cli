import assert from "node:assert/strict";
import { test } from "node:test";
import { createOutput } from "../../src/output/mode.ts";
import { isOlder, newerRelease } from "../../src/runtime/update.ts";
import { fakeRuntime, memoryConfig, NO_GLOBALS } from "../helpers.ts";

test("isOlder compares numbers, not text", () => {
  assert.equal(isOlder("0.9.0", "0.10.0"), true);
  assert.equal(isOlder("1.0.0", "0.10.9"), false);
  assert.equal(isOlder("0.1.0", "0.1.0"), false);
  assert.equal(isOlder("0.1.0-beta.1", "0.1.1"), true);
});

test("a server that never answers is given up on, and the check carries no token", async () => {
  let headers: Record<string, string> = {};
  const rt = fakeRuntime({
    tty: true,
    env: { DIAS_TOKEN: "dias_pat_secret" },
    fetch: (_input, init) => {
      headers = init?.headers as Record<string, string>;
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    },
  });
  // AbortSignal.timeout does not hold the process open by itself.
  const alive = setTimeout(() => {}, 1000);
  assert.equal(await newerRelease(rt, createOutput(rt, NO_GLOBALS), memoryConfig(), 20), null);
  clearTimeout(alive);
  assert.deepEqual(headers, { Accept: "application/vnd.github+json", "User-Agent": "dias-cli/0.1.0" });
});

test("a check that can't be recorded is not made", async () => {
  const rt = fakeRuntime({ tty: true, fetch: async () => assert.fail("asked") });
  const config = {
    ...memoryConfig(),
    set() {
      throw new Error("read-only");
    },
  };
  assert.equal(await newerRelease(rt, createOutput(rt, NO_GLOBALS), config), null);
});

test("a last check in the future does not stop the next one", async () => {
  const rt = fakeRuntime({ tty: true, fetch: async () => Response.json({ tag_name: "v0.2.0" }) });
  const config = memoryConfig();
  config.set("update_checked_at", 9_000_000_000_000);
  assert.equal(await newerRelease(rt, createOutput(rt, NO_GLOBALS), config), "0.2.0");
});
