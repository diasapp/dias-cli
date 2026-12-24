import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PickOption } from "../../src/core/types.ts";
import { createStyle, displayWidth, stripAnsi } from "../../src/output/style.ts";
import { Screen } from "../../src/ui/screen.ts";
import { confirmLine, Interrupted, pickList, readLine, withStatus, type PickConfig } from "../../src/ui/widgets.ts";
import { fakeTerminal, lastFrame, Vt, type FakeTerminal } from "./fake-terminal.ts";

const style = createStyle(0);
const color = createStyle(24);
const CITIES: PickOption[] = [
  { label: "Kyoto", detail: "Japan" },
  { label: "Nara", detail: "Japan" },
  { label: "Osaka" },
];
const many = (count: number): PickOption[] => Array.from({ length: count }, (_, i) => ({ label: `Place ${i + 1}` }));

/** Every widget removes what it registered. */
function assertDetached(term: FakeTerminal): void {
  assert.equal(term.keyHandlers(), 0, "key handlers left");
  assert.equal(term.resizeListeners(), 0, "resize listeners left");
}

function pick(options: PickOption[], config: Partial<PickConfig> = {}, term = fakeTerminal()) {
  const result = pickList(term, new Screen(term), { title: "Add to Japan Trip", options, style, ...config });
  const frame = () => lastFrame(term.written());
  return { term, result, frame, selected: () => frame().find((line) => line.startsWith("›"))?.slice(2).trimEnd() };
}

describe("pickList", () => {
  it("shows the title, the options and the keys", () => {
    const { term, frame } = pick(CITIES);
    assert.deepEqual(
      frame().map((line) => line.trimEnd()),
      [
        "  Add to Japan Trip",
        "› Kyoto   Japan",
        "  Nara    Japan",
        "  Osaka",
        "",
        "  ↑↓ to move · Enter to choose · Esc to cancel",
      ],
    );
    term.press("escape");
  });

  it("wraps around at both ends", async () => {
    const { term, result, selected } = pick(CITIES);
    term.press("up");
    assert.equal(selected(), "Osaka");
    term.press("down");
    assert.equal(selected(), "Kyoto   Japan");
    term.press("tab");
    term.press("tab");
    term.press("shift-tab");
    assert.equal(selected(), "Nara    Japan");
    term.press("enter");
    assert.equal(await result, 1);
    assertDetached(term);
  });

  it("goes to the ends and to a digit's row", async () => {
    const { term, result, selected } = pick(CITIES);
    term.press("end");
    assert.equal(selected(), "Osaka");
    term.press("home");
    assert.equal(selected(), "Kyoto   Japan");
    term.press("char", "2");
    assert.equal(selected(), "Nara    Japan");
    for (const other of ["0", "4", "x", " ", "12"]) term.press("char", other);
    assert.equal(selected(), "Nara    Japan");
    term.press("char", "3");
    term.press("enter");
    assert.equal(await result, 2);
  });

  it("opens on `initial`, clamped to the list", async () => {
    const first = pick(CITIES, { initial: 1 });
    assert.equal(first.selected(), "Nara    Japan");
    first.term.press("escape");
    const last = pick(CITIES, { initial: 99 });
    last.term.press("enter");
    assert.equal(await last.result, 2);
  });

  for (const name of ["escape", "ctrl-c", "ctrl-d"] as const)
    it(`${name} cancels`, async () => {
      const { term, result } = pick(CITIES);
      term.press("down");
      term.press(name);
      assert.equal(await result, null);
      assertDetached(term);
    });

  it("an empty list is cancelled at once", async () => {
    const { term, result } = pick([]);
    assert.equal(await result, null);
    assert.equal(term.written(), "");
  });

  it("scrolls when there are more options than rows", () => {
    const { term, frame, selected } = pick(many(20), {}, fakeTerminal(80, 12));
    assert.deepEqual(
      frame()
        .slice(0, 9)
        .map((line) => line.trimEnd()),
      ["  Add to Japan Trip", "› Place 1", ...[2, 3, 4, 5, 6, 7].map((n) => `  Place ${n}`), "  ↓ 13 more"],
    );
    for (let i = 0; i < 9; i += 1) term.press("down");
    assert.equal(selected(), "Place 10");
    assert.ok(frame().includes("  ↑ 3 more"));
    assert.ok(frame().includes("  ↓ 10 more"));
    term.press("end");
    assert.equal(selected(), "Place 20");
    assert.ok(frame().includes("  ↑ 13 more"));
    assert.ok(!frame().some((line) => line.includes("↓") && line.includes("more")));
    term.press("down");
    assert.equal(selected(), "Place 1");
    term.press("escape");
  });

  it("shows as many options as fit, up to 10, with an empty line before the hint from 14 rows", () => {
    for (const [rows, count, footer, shown] of [
      [24, 30, false, 10],
      [24, 3, false, 3],
      [14, 30, false, 8],
      [14, 30, true, 7],
      [13, 30, false, 8],
      [13, 30, true, 7],
      [8, 30, false, 3],
      [8, 30, true, 2],
      [5, 30, true, 1],
    ] as const) {
      const { term, frame } = pick(many(count), footer ? { footer: "Places: Overture Maps" } : {}, fakeTerminal(80, rows));
      const name = `${count} in ${rows} rows${footer ? " with a footer" : ""}`;
      assert.equal(frame().filter((line) => /^[› ] Place \d/.test(line)).length, shown, name);
      assert.equal(frame().filter((line) => line === "").length, rows >= 14 ? 1 : 0, name);
      term.press("escape");
    }
  });

  it("has only the chosen row's marker and label in orange", () => {
    const { term } = pick(CITIES, { style: color, footer: "Places: Overture Maps" });
    term.press("down");
    const last = term.writes.at(-1) ?? "";
    assert.ok(last.includes(`${color.accent("›")} ${color.accent("Nara")}    ${color.dim("Japan")}\r\n`), JSON.stringify(last));
    assert.equal(last.match(/38;2;/g)?.length, 2);
    assert.ok(last.includes(`  ${color.bold("Add to Japan Trip")}\r\n`), "the title is bold");
    assert.ok(last.includes(`  ${color.dim("Places: Overture Maps")}\r\n`));
    term.press("escape");
  });

  // The cursor rests on a line of its own under the frame.
  it("never draws more lines than the window has above the cursor's", () => {
    for (const rows of [8, 10, 12, 13, 14, 24]) {
      const { term, frame } = pick(many(30), { footer: "Places: Overture Maps" }, fakeTerminal(80, rows));
      for (let i = 0; i < 30; i += 1) {
        assert.ok(frame().length < rows, `${frame().length} lines in ${rows} rows`);
        term.press("down");
      }
      term.press("escape");
    }
  });

  it("cleans and cuts what a stranger wrote", () => {
    const label = `Kyo\u001b[31mto\n${"x".repeat(80)}`;
    const { term, frame } = pick(
      [{ label, detail: `Ja\npan\u001b]0;t\u0007 ${"y".repeat(90)}` }],
      { footer: "Places\n\u001b[2Jby Overture" },
      fakeTerminal(60),
    );
    assert.equal(frame().length, 5);
    assert.ok(frame()[1]?.startsWith("› Kyoto xxx"));
    assert.equal(frame()[3], "  Places by Overture");
    for (const line of frame()) assert.ok(displayWidth(line) <= 60);
    assert.ok(!term.written().includes("\u001b[31m") && !term.written().includes("\u001b[2J"));
    term.press("escape");
  });

  it("redraws to a new width", () => {
    const { term, frame } = pick([{ label: "Kyoto", detail: "a long detail that needs room" }]);
    term.resize(20);
    for (const line of frame()) assert.ok(displayWidth(line) <= 20, line);
    term.press("escape");
  });
});

function read(label: string, mask = false, term = fakeTerminal()) {
  const result = readLine(term, new Screen(term), style, label, { mask });
  return {
    term,
    result,
    /** The last frame, without the space the cursor is drawn on at the end of a line. */
    frame: () => lastFrame(term.written()).map((line) => line.trimEnd()),
    cursor: () => cursorOf(term),
  };
}

/** The column of the drawn cursor, and what it is on. */
function cursorOf(term: FakeTerminal): [number, string] | null {
  const vt = new Vt(term.columns(), term.rows());
  vt.write(term.written());
  assert.equal(vt.cursorShown, false, "the terminal's own cursor is hidden");
  const at = vt.drawnCursor();
  return at && [at.col, at.on];
}

describe("readLine", () => {
  it("returns the text, trimmed, and leaves it in the scrollback", async () => {
    const { term, result, frame, cursor } = read("Map title");
    assert.deepEqual(frame(), ["  Map title:"]);
    assert.deepEqual(cursor(), [13, " "]);
    term.press("char", "  Japan Trp ");
    for (const name of ["left", "left"] as const) term.press(name);
    term.press("char", "i");
    assert.deepEqual(frame(), ["  Map title:   Japan Trip"]);
    assert.deepEqual(cursor(), [24, "p"]);
    term.press("enter");
    assert.equal(await result, "Japan Trip");
    assert.ok(stripAnsi(term.written()).endsWith("\r  Map title: Japan Trip\r\n"));
    assert.equal(cursor(), null, "no cursor is left behind");
    assertDetached(term);
  });

  it("Enter on an empty line is an empty text, not a cancel", async () => {
    const { term, result } = read("Map title");
    term.press("enter");
    assert.equal(await result, "");
  });

  for (const name of ["escape", "ctrl-c"] as const)
    it(`${name} cancels, typed text or not`, async () => {
      const { term, result } = read("Map title");
      term.press("char", "Japan");
      term.press(name);
      assert.equal(await result, null);
      assertDetached(term);
    });

  it("Ctrl-D cancels only an empty line", async () => {
    const { term, result, frame } = read("Map title");
    term.press("char", "J");
    term.press("ctrl-d");
    assert.deepEqual(frame(), ["  Map title: J"]);
    term.press("backspace");
    term.press("ctrl-d");
    assert.equal(await result, null);
  });

  it("masks a secret on the line and in the scrollback", async () => {
    const secret = "dias_pat_S3cr3tValue";
    const { term, result, frame, cursor } = read("Personal access token", true);
    for (const char of secret.slice(0, 8)) term.press("char", char);
    term.press("paste", secret.slice(8));
    assert.deepEqual(frame(), [`  Personal access token: ${"•".repeat(secret.length)}`]);
    term.press("left");
    assert.deepEqual(cursor(), [25 + secret.length - 1, "•"], "the character under the cursor is masked too");
    term.press("enter");
    assert.equal(await result, secret);
    const all = stripAnsi(term.written());
    assert.ok(!term.written().includes(secret));
    // No part of it either: only the label, dots and the cursor's space were ever drawn.
    assert.match(all.replaceAll("  Personal access token: ", ""), /^[• \r\n]*$/);
    assert.ok(all.endsWith(`  Personal access token: ${"•".repeat(8)}\r\n`), "its length is not told either");
  });

  it("a line longer than the terminal stays on one row", () => {
    const { term, frame, cursor } = read("Map title", false, fakeTerminal(30));
    term.press("char", "a title that is far too long for this window");
    assert.equal(frame().length, 1);
    assert.ok(displayWidth(lastFrame(term.written())[0] ?? "") <= 30);
    assert.ok(frame()[0]?.endsWith("this window"));
    assert.equal(cursor()?.[1], " ", "the cursor is in view, after the text");
    term.press("home");
    assert.deepEqual(cursor(), [13, "a"]);
    term.press("escape");
  });
});

describe("confirmLine", () => {
  const ask = () => {
    const term = fakeTerminal();
    return { term, result: confirmLine(term, new Screen(term), style, "Delete Japan\u001b[31m Trip?") };
  };

  it("asks with [y/N]", async () => {
    const { term, result } = ask();
    assert.deepEqual(lastFrame(term.written()), ["  Delete Japan Trip? [y/N]  "]);
    assert.deepEqual(cursorOf(term), [27, " "], "the cursor waits after the question");
    assert.ok(!term.written().includes("\u001b[31m"));
    term.press("enter");
    await result;
  });

  for (const text of ["y", "Y"])
    it(`${text} is a yes`, async () => {
      const { term, result } = ask();
      term.press("char", text);
      assert.equal(await result, true);
      assert.ok(term.written().endsWith("\u001b[?25l  Delete Japan Trip? yes\r\n"));
      assertDetached(term);
    });

  const noes: [string, (term: FakeTerminal) => void][] = [
    ["n", (term) => term.press("char", "n")],
    ["another letter", (term) => term.press("char", "x")],
    ["Enter", (term) => term.press("enter")],
    ["Escape", (term) => term.press("escape")],
    ["Ctrl-C", (term) => term.press("ctrl-c")],
    ["Ctrl-D", (term) => term.press("ctrl-d")],
  ];
  for (const [name, press] of noes)
    it(`${name} is a no`, async () => {
      const { term, result } = ask();
      press(term);
      assert.equal(await result, false);
      assert.ok(term.written().endsWith("\u001b[?25l  Delete Japan Trip? no\r\n"));
      assertDetached(term);
    });

  it("arrows and a paste are not an answer", async () => {
    const { term, result } = ask();
    for (const name of ["up", "down", "left", "right", "tab", "home"] as const) term.press(name);
    term.press("paste", "y");
    assert.equal(term.keyHandlers(), 1, "still asking");
    term.press("char", "y");
    assert.equal(await result, true);
  });
});

describe("withStatus", () => {
  function wait<T>(work: Promise<T>) {
    const term = fakeTerminal();
    return { term, result: withStatus(term, new Screen(term), style, "Searching…", work) };
  }

  it("pulses while the work runs and resolves with its value", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let done: (value: string) => void = () => {};
    const { term, result } = wait(new Promise<string>((resolve) => (done = resolve)));
    const seen = new Set<string | undefined>();
    for (let i = 0; i < 4; i += 1) {
      seen.add(lastFrame(term.written())[0]);
      t.mock.timers.tick(160);
    }
    assert.deepEqual([...seen], ["✧ Searching…", "✦ Searching…", "· Searching…"]);
    done("kyoto");
    assert.equal(await result, "kyoto");
    assertDetached(term);
    const before = term.writes.length;
    t.mock.timers.tick(5000);
    assert.equal(term.writes.length, before, "the timer is gone");
  });

  it("has only the pulsing star in orange", async () => {
    const term = fakeTerminal();
    await withStatus(term, new Screen(term), color, "Searching…", Promise.resolve());
    assert.ok(term.written().includes(`${color.accent("✧")} ${color.dim("Searching…")}\r\n`));
    assert.equal(term.written().match(/38;2;/g)?.length, 1);
  });

  it("passes the work's own error on", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { term, result } = wait(Promise.reject(new Error("offline")));
    await assert.rejects(result, /offline/);
    assertDetached(term);
    const before = term.writes.length;
    t.mock.timers.tick(5000);
    assert.equal(term.writes.length, before);
  });

  it("Ctrl-C rejects with Interrupted, and the work may still fail later", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let fail: (error: Error) => void = () => {};
    const { term, result } = wait(new Promise<never>((_, reject) => (fail = reject)));
    term.press("escape");
    term.press("char", "x");
    assert.equal(term.keyHandlers(), 1, "other keys do nothing");
    term.press("ctrl-c");
    await assert.rejects(result, Interrupted);
    assertDetached(term);
    const before = term.writes.length;
    t.mock.timers.tick(5000);
    assert.equal(term.writes.length, before);
    fail(new Error("too late"));
    await new Promise((resolve) => setImmediate(resolve));
  });
});
