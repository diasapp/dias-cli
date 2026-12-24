import assert from "node:assert/strict";
import { test } from "node:test";
import { installChannel, upgradeHint } from "../../src/runtime/channel.ts";

const same = (path: string) => path;

test("the npm package, whatever runs it", () => {
  assert.equal(installChannel(), "npm");
  // Node itself often comes from Homebrew.
  assert.equal(installChannel({ binary: false, execPath: "/opt/homebrew/Cellar/node/26.0.0/bin/node", realpath: same }), "npm");
});

test("a standalone binary from Homebrew, by where its link points", () => {
  const realpath = (path: string) => (path === "/opt/homebrew/bin/dias" ? "/opt/homebrew/Cellar/dias/0.2.0/bin/dias" : path);
  assert.equal(installChannel({ binary: true, execPath: "/opt/homebrew/bin/dias", realpath }), "brew");
  assert.equal(installChannel({ binary: true, execPath: "/home/linuxbrew/.linuxbrew/Cellar/dias/0.2.0/bin/dias", realpath: same }), "brew");
});

test("a standalone binary from anywhere else", () => {
  assert.equal(installChannel({ binary: true, execPath: "/Users/j/.local/bin/dias", realpath: same }), "binary");
  const missing = () => {
    throw new Error("ENOENT");
  };
  assert.equal(installChannel({ binary: true, execPath: "/Users/j/.local/bin/dias", realpath: missing }), "binary");
});

test("each has its own upgrade command", () => {
  assert.equal(upgradeHint("npm"), "Run: npm update -g @bialowas/dias-cli");
  assert.equal(upgradeHint("brew"), "Run: brew upgrade dias");
  assert.equal(upgradeHint("binary"), "Run: curl -fsSL https://dias.travel/install.sh | sh");
  assert.equal(upgradeHint(), upgradeHint("npm"));
});
