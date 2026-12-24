import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStyle } from "../../src/output/style.ts";
import { rowsOf, Screen, withCursor } from "../../src/ui/screen.ts";
import { fakeTerminal, lastFrame, Vt } from "./fake-terminal.ts";

/** A Screen drawing on a Vt. */
function setup(columns = 20, rows = 24, margin = 0) {
  const term = fakeTerminal(columns, rows);
  const vt = new Vt(columns, rows);
  const { write } = term;
  term.write = (text) => {
    write(text);
    vt.write(text);
  };
  return { term, vt, screen: new Screen(term, { margin }) };
}

/** How many rows the last write moved up before it drew. */
// eslint-disable-next-line no-control-regex
const movedUp = (writes: string[]) => Number(/\u001b\[(\d+)A/.exec(writes.at(-1) ?? "")?.[1] ?? 0);

describe("Screen", () => {
  it("draws the first frame where the cursor was", () => {
    const { vt, screen } = setup();
    vt.write("$ dias\r\n");
    screen.render({ lines: ["one", "two"] });
    assert.deepEqual(vt.rows(), ["$ dias", "one", "two"]);
  });

  it("keeps the terminal's cursor hidden, on the empty line under what it drew", () => {
    const { term, vt, screen } = setup();
    const cursor = () => [vt.row, vt.col, vt.cursorShown];
    screen.render({ lines: ["one", "two"] });
    assert.deepEqual(cursor(), [2, 0, false]);
    assert.ok(term.written().includes("one\r\ntwo\r\n"), "every line is followed by a line break");
    screen.render({ lines: ["one"] });
    assert.deepEqual(cursor(), [1, 0, false]);
    screen.clear();
    assert.deepEqual(cursor(), [0, 0, false], "clear does not show it");
    screen.commit(["done"]);
    assert.deepEqual(cursor(), [1, 0, false]);
  });

  it("commit hides the cursor before anything has been drawn", () => {
    const { term, vt, screen } = setup();
    screen.commit(["one", "two"]);
    assert.equal(term.written(), "\u001b[?25lone\r\ntwo\r\n");
    assert.equal(vt.cursorShown, false);
  });

  it("leaves nothing behind when the next frame is shorter", () => {
    const { vt, screen } = setup();
    screen.render({ lines: ["a long first line", "two", "three", "four"] });
    screen.render({ lines: ["short", "2"] });
    assert.deepEqual(vt.rows(), ["short", "2"]);
    screen.render({ lines: ["1", "2", "3"] });
    assert.deepEqual(vt.rows(), ["1", "2", "3"]);
  });

  it("repaints from the frame's first line, over and over", () => {
    const { vt, screen } = setup();
    vt.write("before\r\n");
    for (const text of ["k", "ky", "kyo"])
      screen.render({ lines: ["head", "----", `> ${text}`, "----", "hint"] });
    assert.deepEqual(vt.rows(), ["before", "head", "----", "> kyo", "----", "hint"]);
    assert.deepEqual([vt.row, vt.col], [6, 0]);
    screen.render({ lines: ["head", "> done"] });
    screen.render({ lines: ["head", "> done"] });
    assert.deepEqual(vt.rows(), ["before", "head", "> done"]);
  });

  it("commit leaves its lines above the next frame", () => {
    const { vt, screen } = setup();
    screen.render({ lines: ["rule", "> kyoto", "rule"] });
    screen.commit(["> kyoto", "Kyoto added"]);
    assert.deepEqual(vt.rows(), ["> kyoto", "Kyoto added"]);
    screen.render({ lines: ["rule", "> ", "rule"] });
    screen.render({ lines: ["rule", "> n", "rule"] });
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
    screen.render({ lines: ["one", "two", "three"] });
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

  it("repaints cleanly after the terminal got narrower and wrapped the frame", () => {
    const { term, vt, screen } = setup(40);
    const draw = () => {
      const rule = "─".repeat(term.columns());
      screen.render({ lines: ["head", rule, "> kyoto", rule, "hint"] });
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

  // A resized terminal rewraps its lines, so the way back to the top is counted at the width of now.
  for (const margin of [0, 2])
    it(`moves up over the rows the drawn lines take at the new width, with a margin of ${margin}`, () => {
      const { term, vt, screen } = setup(40, 24, margin);
      const before = ["head", "x".repeat(30), "", "y".repeat(18), "end"];
      vt.write("before\r\n");
      screen.render({ lines: before });
      screen.render({ lines: before });
      assert.equal(movedUp(term.writes), 5, "one row a line while they fit");

      vt.reflow(20);
      term.size.columns = 20;
      screen.render({ lines: ["short", "2"] });
      assert.equal(movedUp(term.writes), 6, "the long line takes two rows");
      const left = " ".repeat(margin);
      assert.deepEqual(vt.rows(), ["before", `${left}short`, `${left}2`]);
      assert.deepEqual([vt.row, vt.col], [3, 0]);
    });
});

describe("Screen: the margin", () => {
  it("columns() is what is left between the margins, and never under 10", () => {
    for (const [columns, margin, inner] of [
      [80, 0, 80],
      [80, 2, 76],
      [20, 2, 16],
      [12, 2, 10],
    ] as const)
      assert.equal(setup(columns, 24, margin).screen.columns(), inner, `${columns} with ${margin}`);
  });

  it("is on the left of every line that is not empty: drawn, committed and rewritten", () => {
    const { term, vt, screen } = setup(20, 24, 2);
    screen.mark();
    screen.commit(["head", "", "one\ntwo"]);
    screen.render({ lines: ["> kyoto", "", "hint"] });
    assert.deepEqual(vt.rows(), ["  head", "", "  one", "  two", "  > kyoto", "", "  hint"]);
    assert.deepEqual(lastFrame(term.written()), ["  > kyoto", "", "  hint"], "an empty line has no spaces");
    screen.rewrite((lines) => ["HEAD", "", ...lines.slice(3)]);
    assert.deepEqual(vt.rows(), ["  HEAD", "", "  two"]);
    assert.deepEqual(lastFrame(term.written()), ["  HEAD", "", "  two"]);
  });

  it("is not in the lines a rewrite is given, so it is never added twice", () => {
    const { vt, screen } = setup(20, 24, 2);
    screen.mark();
    screen.commit(["head", "", "> kyoto"]);
    const seen: string[][] = [];
    for (let i = 0; i < 2; i += 1)
      screen.rewrite((lines) => {
        seen.push([...lines]);
        return lines;
      });
    assert.deepEqual(seen, [
      ["head", "", "> kyoto"],
      ["head", "", "> kyoto"],
    ]);
    assert.deepEqual(vt.rows(), ["  head", "", "  > kyoto"]);
  });

  it("is kept on the right too: a long line is cut before it", () => {
    const { vt, screen } = setup(20, 24, 2);
    screen.render({ lines: ["0123456789abcdef", "0123456789abcdefg"] });
    assert.deepEqual(vt.rows(), ["  0123456789abcdef", "  0123456789abcde…"]);
  });

  it("counts towards the rows of a committed line", () => {
    // 19 columns fit a row of 20, and not behind a margin of 2.
    const { vt, screen } = setup(20, 24, 2);
    vt.write("before\r\n");
    screen.mark();
    screen.commit(["x".repeat(19)]);
    screen.rewrite(() => ["done"]);
    assert.deepEqual(vt.rows(), ["before", "  done"]);
  });
});

describe("withCursor", () => {
  const on = (text: string) => `\u001b[7m${text}\u001b[27m`;
  const tint = (part: string) => `<${part}>`;

  it("inverts the character at its column", () => {
    assert.equal(withCursor("kyoto", 0), `${on("k")}yoto`);
    assert.equal(withCursor("kyoto", 2), `ky${on("o")}to`);
    assert.equal(withCursor("kyoto", 4), `kyot${on("o")}`);
  });

  it("is a space after the text when there is no character there", () => {
    assert.equal(withCursor("kyoto", 5), `kyoto${on(" ")}`);
    assert.equal(withCursor("kyoto", 50), `kyoto${on(" ")}`);
    assert.equal(withCursor("", 0), on(" "));
  });

  it("covers a wide or a combined character whole", () => {
    assert.equal(withCursor("京都 trip", 0), `${on("京")}都 trip`);
    assert.equal(withCursor("京都 trip", 2), `京${on("都")} trip`);
    assert.equal(withCursor("京都 trip", 4), `京都${on(" ")}trip`);
    assert.equal(withCursor("cafe\u0301s", 3), `caf${on("e\u0301")}s`);
  });

  it("tints the rest, and not the cursor", () => {
    assert.equal(withCursor("kyoto", 2, tint), `<ky>${on("o")}<to>`);
    assert.equal(withCursor("kyoto", 5, tint), `<kyoto>${on(" ")}`);
    const { dim } = createStyle(24);
    assert.equal(withCursor("Search", 0, dim), `${on("S")}${dim("earch")}`);
  });

  it("is where the text says on screen", () => {
    const { vt, screen } = setup();
    screen.render({ lines: ["----", `> ${withCursor("京都", 2)}`] });
    assert.deepEqual(vt.drawnCursor(), { row: 1, col: 4, on: "都" });
    screen.render({ lines: ["----", `> ${withCursor("京都", 4)}`] });
    assert.deepEqual(vt.drawnCursor(), { row: 1, col: 6, on: " " });
    screen.clear();
    assert.equal(vt.drawnCursor(), null);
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
    screen.render({ lines: ["rule", "> kyoto", "rule", "hint"] });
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
    assert.deepEqual([vt.row, vt.col, vt.cursorShown], [6, 0, false]);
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
    screen.render(frame(4));
    assert.equal(screen.marked, 3, "with the cursor's line it fits exactly");
    assert.equal(
      screen.rewrite(() => ["A", "b", "c"]),
      true,
    );
    assert.deepEqual(vt.rows(), ["A", "b", "c"]);
    screen.render(frame(5));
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
