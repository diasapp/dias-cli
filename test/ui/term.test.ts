// The real terminal on a fake stdout: when it says that the window has another size.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it, type TestContext } from "node:test";
import { terminalFor } from "../../src/ui/term.ts";
import { fakeRuntime } from "../helpers.ts";

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stdout = Object.assign(new EventEmitter(), { columns: 80, rows: 24, write: () => true });
  const term = terminalFor(fakeRuntime({ stdout: stdout as unknown as NodeJS.WriteStream }));
  /** The widths the listener saw. */
  const seen: number[] = [];
  const off = term.onResize(() => seen.push(term.columns()));
  const resize = (columns: number) => {
    stdout.columns = columns;
    stdout.emit("resize");
  };
  return { stdout, seen, off, resize, tick: (ms: number) => t.mock.timers.tick(ms) };
}

describe("the terminal's onResize", () => {
  it("waits until the size has been the same for 80 ms, then calls once", (t) => {
    const { seen, resize, tick } = setup(t);
    for (const columns of [70, 60, 50]) {
      resize(columns);
      tick(79);
    }
    assert.deepEqual(seen, [], "still changing");
    tick(1);
    assert.deepEqual(seen, [50]);
    tick(1000);
    assert.deepEqual(seen, [50]);
    resize(90);
    tick(80);
    assert.deepEqual(seen, [50, 90], "and again for the next change");
  });

  it("drops a call that is still waiting when the listener is removed", (t) => {
    const { stdout, seen, off, resize, tick } = setup(t);
    resize(60);
    tick(40);
    off();
    tick(1000);
    assert.deepEqual(seen, []);
    assert.equal(stdout.listenerCount("resize"), 0);
  });
});
