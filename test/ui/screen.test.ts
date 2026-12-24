import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStyle } from "../../src/output/style.ts";
import { rowsOf, Screen } from "../../src/ui/screen.ts";
import { fakeTerminal, Vt } from "./fake-terminal.ts";

/** A Screen drawing on a Vt. */
function setup(columns = 20, rows = 24) {
  const term = fakeTerminal(columns, rows);
  const vt = new Vt(columns, rows);
  term.write = (text) => vt.write(text);
  return { term, vt, screen: new Screen(term) };
}

describe("Screen", () => {
  it("draws the first frame where the cursor was", () => {
    const { vt, screen } = setup();
    vt.write("$ dias\r\n");
    screen.render({ lines: ["one", "two"], cursor: { row: 1, col: 2 } });
    assert.deepEqual(vt.rows(), ["$ dias", "one", "two"]);
    assert.deepEqual([vt.row, vt.col, vt.cursorShown], [2, 2, true]);
  });

  it("hides the cursor when the frame has none", () => {
    const { vt, screen } = setup();
    screen.render({ lines: ["one"] });
    assert.equal(vt.cursorShown, false);
    screen.clear();
    assert.equal(vt.cursorShown, true);
  });

  it("leaves nothing behind when the next frame is shorter", () => {
    const { vt, screen } = setup();
    screen.render({ lines: ["a long first line", "two", "three", "four"] });
    screen.render({ lines: ["short", "2"] });
    assert.deepEqual(vt.rows(), ["short", "2"]);
    screen.render({ lines: ["1", "2", "3"] });
    assert.deepEqual(vt.rows(), ["1", "2", "3"]);
  });

  it("repaints from the frame's first line after the cursor was parked on an upper one", () => {
    const { vt, screen } = setup();
    vt.write("before\r\n");
    for (const text of ["k", "ky", "kyo"])
      screen.render({ lines: ["head", "----", `> ${text}`, "----", "hint"], cursor: { row: 2, col: 2 + text.length } });
    assert.deepEqual(vt.rows(), ["before", "head", "----", "> kyo", "----", "hint"]);
    assert.deepEqual([vt.row, vt.col], [3, 5]);
    screen.render({ lines: ["head", "> done"], cursor: { row: 0, col: 0 } });
    screen.render({ lines: ["head", "> done"] });
    assert.deepEqual(vt.rows(), ["before", "head", "> done"]);
  });

  it("commit leaves its lines above the next frame", () => {
    const { vt, screen } = setup();
    screen.render({ lines: ["rule", "> kyoto", "rule"], cursor: { row: 1, col: 7 } });
    screen.commit(["> kyoto", "Kyoto added"]);
    assert.deepEqual(vt.rows(), ["> kyoto", "Kyoto added"]);
    screen.render({ lines: ["rule", "> ", "rule"], cursor: { row: 1, col: 2 } });
    screen.render({ lines: ["rule", "> n", "rule"], cursor: { row: 1, col: 3 } });
    assert.deepEqual(vt.rows(), ["> kyoto", "Kyoto added", "rule", "> n", "rule"]);
  });

  it("commit without lines only removes the frame", () => {
    const { vt, screen } = setup();
    vt.write("before\r\n");
    screen.render({ lines: ["one", "two"] });
    screen.commit([]);
    assert.deepEqual(vt.rows(), ["before"]);
    assert.deepEqual([vt.row, vt.col], [1, 0]);
  });

  it("clear puts the cursor where the frame began, and a second clear writes nothing", () => {
    const { term, vt, screen } = setup();
    vt.write("before\r\n");
    screen.render({ lines: ["one", "two", "three"], cursor: { row: 1, col: 1 } });
    screen.clear();
    assert.deepEqual(vt.rows(), ["before"]);
    assert.deepEqual([vt.row, vt.col], [1, 0]);
    term.write = () => assert.fail("nothing is left to clear");
    screen.clear();
  });

  it("cuts a line wider than the terminal instead of wrapping it", () => {
    const { vt, screen } = setup(10);
    const dim = createStyle(24).dim;
    screen.render({ lines: ["0123456789", "0123456789a", dim("京都京都京都"), "end"] });
    assert.deepEqual(vt.rows(), ["0123456789", "012345678…", "京都京都…", "end"]);
    assert.equal(vt.wrapped, false);
  });

  it("clamps the cursor to the frame and the terminal's width", () => {
    const { vt, screen } = setup(10);
    screen.render({ lines: ["one", "two"], cursor: { row: 0, col: 50 } });
    assert.deepEqual([vt.row, vt.col], [0, 9]);
    screen.render({ lines: ["one", "two"], cursor: { row: 9, col: -3 } });
    assert.deepEqual([vt.row, vt.col], [1, 0]);
    screen.render({ lines: ["one", "two"] });
    assert.deepEqual(vt.rows(), ["one", "two"]);
  });

  it("repaints cleanly after the terminal got narrower and wrapped the frame", () => {
    const { term, vt, screen } = setup(40);
    const draw = () => {
      const rule = "─".repeat(term.columns());
      screen.render({ lines: ["head", rule, "> kyoto", rule, "hint"], cursor: { row: 2, col: 7 } });
    };
    vt.write("before\r\n");
    draw();
    vt.reflow(15);
    term.size.columns = 15;
    draw();
    assert.deepEqual(vt.rows(), ["before", "head", "─".repeat(15), "> kyoto", "─".repeat(15), "hint"]);
    vt.reflow(40);
    term.size.columns = 40;
    draw();
    assert.deepEqual(vt.rows(), ["before", "head", "─".repeat(40), "> kyoto", "─".repeat(40), "hint"]);
  });
});

describe("Screen: lines that wrap", () => {
  it("rowsOf counts the rows a line takes", () => {
    const cases: [string, number, number][] = [
      ["", 10, 1],
      ["0123456789", 10, 1],
      ["0123456789a", 10, 2],
      [createStyle(24).dim("0123456789"), 10, 1],
      ["京都京都京都", 10, 2],
    ];
    for (const [line, columns, rows] of cases) assert.equal(rowsOf(line, columns), rows, JSON.stringify(line));
  });

  // The second line ends short of the edge, exactly on it, and past it.
  for (const length of [25, 30, 31])
    it(`a wrapped frame of ${length} columns is erased by clear and by the next render`, () => {
      const { vt, screen } = setup(10);
      const link = "x".repeat(length);
      vt.write("before\r\n");
      screen.render({ lines: ["Open this link", link], wrap: true });
      assert.equal(vt.rows().slice(3).join(""), link, "the link is whole");
      screen.render({ lines: ["Open this link", link], wrap: true });
      screen.render({ lines: ["short"] });
      assert.deepEqual(vt.rows(), ["before", "short"]);
      screen.render({ lines: [link, "end"], wrap: true });
      screen.clear();
      assert.deepEqual(vt.rows(), ["before"]);
      assert.deepEqual([vt.row, vt.col], [1, 0]);
    });

  it("a wrapped frame is erased after the window got narrower", () => {
    const { term, vt, screen } = setup(20);
    vt.write("before\r\n");
    screen.render({ lines: ["Open this link", "x".repeat(45)], wrap: true });
    vt.reflow(10);
    term.size.columns = 10;
    screen.clear();
    assert.deepEqual(vt.rows(), ["before"]);
  });
});

describe("Screen: what was committed can be rewritten", () => {
  it("counts lines from the mark, embedded line breaks included", () => {
    const { vt, screen } = setup();
    screen.commit(["before"]);
    assert.equal(screen.marked, null);
    assert.equal(
      screen.rewrite(() => assert.fail("there is no mark")),
      false,
    );
    screen.mark();
    assert.equal(screen.marked, 0);
    screen.commit(["one\ntwo", "three\r\nfour"]);
    assert.equal(screen.marked, 4);
    assert.deepEqual(vt.rows(), ["before", "one", "two", "three", "four"]);
  });

  it("knows whether the last committed line is empty", () => {
    const { screen } = setup();
    assert.equal(screen.endsBlank, false);
    screen.mark();
    screen.commit(["one", ""]);
    assert.equal(screen.endsBlank, true);
    screen.commit([]);
    assert.equal(screen.endsBlank, true);
    screen.render({ lines: ["frame"] });
    assert.equal(screen.endsBlank, true, "a frame is not committed");
    screen.commit([createStyle(24).dim("two")]);
    assert.equal(screen.endsBlank, false);
    screen.rewrite((lines) => [...lines, ""]);
    assert.equal(screen.endsBlank, true);
  });

  it("rewrites every commit since the mark, removes the frame, and leaves what is above", () => {
    const { vt, screen } = setup();
    vt.write("$ ls\r\n$ dias\r\n");
    screen.mark();
    screen.commit(["head", ""]);
    screen.commit(["link", "Code: ..."]);
    screen.commit(["warning"]);
    screen.render({ lines: ["rule", "> kyoto", "rule", "hint"], cursor: { row: 1, col: 7 } });
    const seen: string[][] = [];
    assert.equal(
      screen.rewrite((lines) => {
        seen.push(lines);
        return ["HEAD", "more", "", ...lines.slice(4)];
      }),
      true,
    );
    assert.deepEqual(seen, [["head", "", "link", "Code: ...", "warning"]]);
    assert.deepEqual(vt.rows(), ["$ ls", "$ dias", "HEAD", "more", "", "warning"]);
    assert.deepEqual([vt.row, vt.col, vt.cursorShown], [6, 0, true]);
    assert.equal(screen.marked, 4);
    screen.commit(["next"]);
    assert.equal(
      screen.rewrite((lines) => lines.slice(-1)),
      true,
    );
    assert.deepEqual(vt.rows(), ["$ ls", "$ dias", "next"]);
  });

  it("works while the mark is still on the window's first row, and not after", () => {
    const { term, vt, screen } = setup(20, 6);
    vt.write("1\r\n2\r\n3\r\n4\r\n");
    screen.mark();
    screen.commit(["a", "b", "c", "d", "e"]);
    assert.equal(
      screen.rewrite((lines) => ["A", ...lines.slice(1)]),
      true,
    );
    assert.deepEqual(vt.rows(), ["1", "2", "3", "4", "A", "b", "c", "d", "e"]);

    screen.commit(["f"]);
    assert.equal(screen.marked, null);
    const before = vt.rows();
    term.write = () => assert.fail("nothing may change");
    assert.equal(
      screen.rewrite(() => []),
      false,
    );
    assert.deepEqual(vt.rows(), before);
  });

  it("is lost once the mark and a frame no longer fit the window, even after the frame is gone", () => {
    const { vt, screen } = setup(20, 8);
    const frame = (count: number) => ({ lines: Array.from({ length: count }, (_, i) => `row ${i}`) });
    screen.mark();
    screen.commit(["a", "b", "c"]);
    screen.render(frame(5));
    assert.equal(screen.marked, 3, "it fits exactly");
    assert.equal(
      screen.rewrite(() => ["A", "b", "c"]),
      true,
    );
    assert.deepEqual(vt.rows(), ["A", "b", "c"]);
    screen.render(frame(6));
    screen.clear();
    assert.equal(screen.marked, null);
    assert.equal(
      screen.rewrite(() => []),
      false,
    );
    assert.deepEqual(vt.rows(), ["A", "b", "c"]);
  });

  it("counts a line wider than the terminal as several rows", () => {
    const { term, vt, screen } = setup(10);
    vt.write("before\r\n");
    screen.mark();
    screen.commit(["head", "x".repeat(25), "y".repeat(20)]);
    screen.rewrite((lines) => ["HEAD", ...lines.slice(1)]);
    assert.deepEqual(vt.rows(), ["before", "HEAD", "x".repeat(10), "x".repeat(10), "xxxxx", "y".repeat(10), "y".repeat(10)]);
    // And after a resize, at the width of now.
    vt.reflow(7);
    term.size.columns = 7;
    screen.rewrite(() => ["done"]);
    assert.deepEqual(vt.rows(), ["before", "done"]);
  });

  it("counts wide characters that leave a column empty at the edge", () => {
    // Two fit a row of 5, so five take three rows, not the two their ten columns suggest.
    const { vt, screen } = setup(5);
    vt.write("top\r\n");
    screen.mark();
    screen.commit(["京京京京京"]);
    screen.rewrite(() => ["done"]);
    assert.deepEqual(vt.rows(), ["top", "done"]);
  });
});
