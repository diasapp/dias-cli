import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStyle, displayWidth, stripAnsi } from "../../src/output/style.ts";
import { boxLines, headerLines, rule, shortcutLines, type HomeInfo } from "../../src/ui/home.ts";
import { MARK_WIDTH, markLines } from "../../src/ui/mark.ts";

const plain = createStyle(0);
const color = createStyle(24);
const WIDTHS = [100, 60, 59, 40, 39, 20];

const info = (overrides: Partial<HomeInfo> = {}): HomeInfo => ({
  version: "0.1.0",
  signedIn: true,
  username: "julian",
  map: { title: "Japan Trip", detail: "12 places" },
  ...overrides,
});

const SIGNED_OUT = info({ signedIn: false, username: null, map: null });

describe("the mark", () => {
  it("is 7 lines of 13 columns", () => {
    const lines = markLines();
    assert.equal(lines.length, 7);
    assert.equal(MARK_WIDTH, 13);
    for (const line of lines) assert.equal(displayWidth(line), 13);
  });

  it("is the same from the left and from the right", () => {
    for (const line of markLines()) assert.equal([...line].reverse().join(""), line);
  });

  it("decodes to a 13 by 13 star, the same from every side", () => {
    const rows: string[] = [];
    for (const line of markLines()) {
      const cells = [...line];
      for (const cell of cells) assert.ok(" ▀▄█".includes(cell), `unexpected ${JSON.stringify(cell)}`);
      rows.push(cells.map((cell) => (cell === "▀" || cell === "█" ? "#" : ".")).join(""));
      rows.push(cells.map((cell) => (cell === "▄" || cell === "█" ? "#" : ".")).join(""));
    }
    assert.equal(rows.pop(), ".".repeat(13), "the last half row is empty");
    assert.equal(rows.length, 13);
    rows.forEach((row, i) => {
      assert.equal(row, rows[12 - i], `row ${i} mirrors row ${12 - i}`);
      assert.equal([...row].reverse().join(""), row, `row ${i} is a palindrome`);
      assert.equal(rows.map((other) => other[i]).join(""), row, `column ${i} is row ${i}`);
    });
    assert.equal(rows[6], "#".repeat(13), "the long points reach the edges");
    assert.equal(rows[0], "......#......", "and are one pixel wide");
  });
});

describe("the header", () => {
  const infos: [string, HomeInfo][] = [
    ["signed in", info()],
    ["signed out", SIGNED_OUT],
    ["loading", info({ username: null, map: null })],
    ["long", info({ username: "u".repeat(80), map: { title: "京都 ".repeat(40), detail: "1200 places" } })],
  ];
  for (const [name, value] of infos)
    it(`never draws a line wider than the terminal: ${name}`, () => {
      for (const style of [plain, color])
        for (const columns of WIDTHS)
          for (const line of headerLines(style, columns, value))
            assert.ok(displayWidth(line) <= columns, `${displayWidth(line)} > ${columns}: ${stripAnsi(line)}`);
    });

  it("sits beside the mark from 60 columns", () => {
    for (const columns of [100, 60]) {
      const lines = headerLines(plain, columns, info());
      assert.equal(lines.length, 7);
      const mark = markLines();
      lines.forEach((line, i) => assert.ok(line.startsWith(` ${mark[i]}`), `row ${i} starts with the mark`));
      const text = lines.map((line) => line.slice(1 + MARK_WIDTH).trim());
      assert.deepEqual(text, ["", "", "dias cli 0.1.0", "@julian", "Japan Trip · 12 places", "", ""]);
    }
  });

  it("goes below the mark from 40 to 59 columns", () => {
    for (const columns of [59, 40])
      assert.deepEqual(headerLines(plain, columns, info()), [
        ...markLines().map((line) => ` ${line}`),
        "",
        " dias cli 0.1.0",
        " @julian",
        " Japan Trip · 12 places",
      ]);
  });

  it("drops the mark under 40 columns", () => {
    assert.deepEqual(headerLines(plain, 39, info()), ["dias cli 0.1.0", "@julian", "Japan Trip · 12 places"]);
    assert.deepEqual(headerLines(plain, 20, info()), ["dias cli 0.1.0", "@julian", "Japan Trip · 12 pla…"]);
  });

  it("says what the account is", () => {
    const text = (value: HomeInfo) => headerLines(plain, 39, value).slice(1);
    assert.deepEqual(text(SIGNED_OUT), ["Not signed in", "Add places to your Dias maps"]);
    assert.deepEqual(text(info({ username: null, map: null })), ["…", "No map in focus"]);
    assert.deepEqual(text(info({ map: null })), ["@julian", "No map in focus"]);
    assert.deepEqual(text(info({ map: { title: "Japan Trip", detail: null } })), ["@julian", "Japan Trip"]);
  });

  it("cuts a long map title with an ellipsis", () => {
    const lines = headerLines(plain, 60, info({ map: { title: "A very long title ".repeat(10), detail: "12 places" } }));
    const line = lines[4] ?? "";
    assert.equal(displayWidth(line), 60);
    assert.ok(line.endsWith("…"));
  });

  it("cleans a title written by a stranger", () => {
    const map = { title: "Japan\u001b[31m\nTrip\u001b]0;owned\u0007", detail: "12 places" };
    for (const columns of WIDTHS) {
      const all = headerLines(plain, columns, info({ map, username: "jul\u001b[2Jian" })).join("|");
      // eslint-disable-next-line no-control-regex
      assert.doesNotMatch(all, /[\u0000-\u001f\u007f-\u009f]/);
      assert.match(all, /@julian/);
      assert.match(all, /Japan Trip/);
    }
    // eslint-disable-next-line no-control-regex
    for (const line of headerLines(color, 60, info({ map }))) assert.doesNotMatch(line, /\n|\u001b\[31m|\u001b\]/);
  });

  it("has no escape codes without colour", () => {
    for (const columns of WIDTHS) assert.ok(!headerLines(plain, columns, info()).join("").includes("\u001b"));
  });

  it("uses international orange as its only truecolor", () => {
    const all = headerLines(color, 100, info()).join("\n");
    const colors = new Set([...all.matchAll(/38;2;[\d;]+/g)].map((match) => match[0]));
    assert.deepEqual([...colors], ["38;2;255;79;0"]);
  });
});

describe("the input box", () => {
  const box = (overrides: Partial<Parameters<typeof boxLines>[2]> = {}, columns = 40) =>
    boxLines(plain, columns, { visible: "", cursorCol: 0, placeholder: "Add a place", below: ["hint"], ...overrides });

  it("is a line between two rules, with the hint under it", () => {
    assert.deepEqual(box({ visible: "kyoto", cursorCol: 3 }), {
      lines: ["─".repeat(40), "> kyoto", "─".repeat(40), "hint"],
      cursor: { row: 1, col: 5 },
    });
    assert.equal(rule(plain, 7), "─".repeat(7));
  });

  it("shows the placeholder while nothing is typed, with the cursor at its start", () => {
    const { lines, cursor } = box();
    assert.equal(lines[1], "> Add a place");
    assert.deepEqual(cursor, { row: 1, col: 2 });
  });

  it("cuts a placeholder that does not fit", () => {
    const line = box({ placeholder: "Add a place to a very long title" }, 20).lines[1] ?? "";
    assert.equal(displayWidth(line), 20);
    assert.ok(line.endsWith("…"));
  });
});

it("the shortcuts fit 60 columns", () => {
  for (const style of [plain, color])
    for (const line of shortcutLines(style)) assert.ok(displayWidth(line) <= 60, `${displayWidth(line)}: ${line}`);
  for (const word of ["/map", "/show", "/open", "/help", "Esc"])
    assert.ok(shortcutLines(plain).some((line) => line.trim().startsWith(word)), word);
});
