import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStyle, displayWidth, stripAnsi } from "../../src/output/style.ts";
import { boxLines, headerLines, INDENT, menuLines, rule, shortcutLines, type HomeInfo } from "../../src/ui/home.ts";
import { MARK_WIDTH, markLines } from "../../src/ui/mark.ts";

const plain = createStyle(0);
const color = createStyle(24);
const WIDTHS = [100, 60, 40, 34, 33, 20];

const info = (overrides: Partial<HomeInfo> = {}): HomeInfo => ({
  version: "0.1.0",
  signedIn: true,
  username: "julian",
  map: { title: "Japan Trip", detail: "12 places" },
  ...overrides,
});

const SIGNED_OUT = info({ signedIn: false, username: null, map: null });

describe("the mark", () => {
  it("is 5 lines of 9 columns", () => {
    const lines = markLines();
    assert.equal(lines.length, 5);
    assert.equal(MARK_WIDTH, 9);
    for (const line of lines) assert.equal(displayWidth(line), 9);
  });

  it("is the same from the left and from the right", () => {
    for (const line of markLines()) assert.equal([...line].reverse().join(""), line);
  });

  it("decodes to a 9 by 9 star, the same from every side", () => {
    const rows: string[] = [];
    for (const line of markLines()) {
      const cells = [...line];
      for (const cell of cells) assert.ok(" ▀▄█".includes(cell), `unexpected ${JSON.stringify(cell)}`);
      rows.push(cells.map((cell) => (cell === "▀" || cell === "█" ? "#" : ".")).join(""));
      rows.push(cells.map((cell) => (cell === "▄" || cell === "█" ? "#" : ".")).join(""));
    }
    assert.equal(rows.pop(), ".".repeat(9), "the last half row is empty");
    assert.equal(rows.length, 9);
    rows.forEach((row, i) => {
      assert.equal(row, rows[8 - i], `row ${i} mirrors row ${8 - i}`);
      assert.equal([...row].reverse().join(""), row, `row ${i} is a palindrome`);
      assert.equal(rows.map((other) => other[i]).join(""), row, `column ${i} is row ${i}`);
    });
    assert.equal(rows[4], "#".repeat(9), "the long points reach the edges");
    assert.equal(rows[0], "....#....", "and are one pixel wide");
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

  it("sits beside the middle rows of the mark from 34 columns", () => {
    const mark = markLines().map((line) => line.trimEnd());
    const beside = (row: number, text: string) => (mark[row] ?? "").padEnd(MARK_WIDTH + 3) + text;
    for (const columns of [100, 34])
      assert.deepEqual(headerLines(plain, columns, info()), [
        mark[0],
        beside(1, "dias cli 0.1.0"),
        beside(2, "@julian"),
        beside(3, "Japan Trip · 12 places"),
        mark[4],
        "",
      ]);
  });

  it("drops the mark under 34 columns", () => {
    assert.deepEqual(headerLines(plain, 33, info()), ["dias cli 0.1.0", "@julian", "Japan Trip · 12 places", ""]);
    assert.deepEqual(headerLines(plain, 20, info()), ["dias cli 0.1.0", "@julian", "Japan Trip · 12 pla…", ""]);
  });

  it("has no spaces at the end of a line", () => {
    for (const columns of WIDTHS) for (const line of headerLines(plain, columns, info())) assert.equal(line, line.trimEnd());
  });

  it("says what the account is", () => {
    const text = (value: HomeInfo) => headerLines(plain, 33, value).slice(1, -1);
    assert.deepEqual(text(SIGNED_OUT), ["Not signed in", "Add places to your Dias maps"]);
    assert.deepEqual(text(info({ username: null, map: null })), ["…", "No map in focus"]);
    assert.deepEqual(text(info({ map: null })), ["@julian", "No map in focus"]);
    assert.deepEqual(text(info({ map: { title: "Japan Trip", detail: null } })), ["@julian", "Japan Trip"]);
  });

  it("cuts a long map title with an ellipsis", () => {
    const lines = headerLines(plain, 60, info({ map: { title: "A very long title ".repeat(10), detail: "12 places" } }));
    const line = lines[3] ?? "";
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

  it("has a bold name and nothing in orange", () => {
    for (const columns of WIDTHS)
      for (const value of [info(), SIGNED_OUT]) {
        const lines = headerLines(color, columns, value);
        assert.doesNotMatch(lines.join("\n"), /38;2;/);
        assert.ok(lines.some((line) => line.endsWith(color.bold("dias cli 0.1.0"))));
      }
    for (const row of markLines()) assert.equal(row, stripAnsi(row), "the mark has the terminal's own colour");
  });
});

/** The drawn cursor on `text`. */
const on = (text: string) => `\u001b[7m${text}\u001b[27m`;

describe("the input box", () => {
  const box = (overrides: Partial<Parameters<typeof boxLines>[2]> = {}, columns = 40, style = plain) =>
    boxLines(style, columns, { visible: "", cursorCol: 0, ghost: "Search", below: ["hint"], ...overrides });

  it("is a line between two rules, with what belongs under it as given", () => {
    assert.deepEqual(box({ visible: "kyoto", cursorCol: 3, below: ["  one", "› two"] }), [
      "─".repeat(40),
      `> kyo${on("t")}o`,
      "─".repeat(40),
      "  one",
      "› two",
    ]);
    assert.equal(box({ visible: "kyoto", cursorCol: 5, ghost: "" })[1], `> kyoto${on(" ")}`);
    assert.equal(rule(plain, 7), "─".repeat(7));
  });

  it("shows the ghost while nothing is typed, with the cursor on its first character", () => {
    assert.equal(box()[1], `> ${on("S")}earch`);
    const line = box({}, 40, color)[1] ?? "";
    assert.ok(line.endsWith(` ${on("S")}${color.dim("earch")}`), "the rest is dim");
  });

  it("shows the ghost after what is typed, only with the cursor at the end", () => {
    const typed = { visible: "/s", ghost: "how" };
    assert.equal(box({ ...typed, cursorCol: 2 })[1], `> /s${on("h")}ow`);
    assert.equal(box({ ...typed, cursorCol: 2 }, 40, color)[1], `> /s${on("h")}${color.dim("ow")}`);
    assert.equal(box({ ...typed, cursorCol: 1 })[1], `> /${on("s")}`);
    assert.equal(box({ ...typed, ghost: "", cursorCol: 2 })[1], `> /s${on(" ")}`);
  });

  it("never lets the ghost widen the line", () => {
    for (let length = 0; length <= 17; length += 1) {
      const line = box({ visible: "x".repeat(length), cursorCol: length, ghost: "a long ghost, too long" }, 20)[1] ?? "";
      assert.ok(displayWidth(line) <= 20, `${displayWidth(line)}: ${stripAnsi(line)}`);
      assert.ok(stripAnsi(line).startsWith(`> ${"x".repeat(length)}`));
    }
  });

  it("cuts a ghost that does not fit", () => {
    const line = box({ ghost: "Search for a place to add to a very long title" }, 20)[1] ?? "";
    assert.equal(displayWidth(line), 20);
    assert.ok(line.endsWith("…"));
  });

  it("has a plain `>` and no orange", () => {
    for (const visible of ["", "kyoto"]) {
      const lines = box({ visible, cursorCol: visible.length }, 40, color);
      assert.doesNotMatch(lines.join("\n"), /38;2;/);
      assert.ok(lines[1]?.startsWith("> "));
    }
  });
});

describe("the list of commands", () => {
  const ROWS = [
    { name: "map", summary: "Switch maps" },
    { name: "show", summary: "List the places" },
    { name: "open", summary: "Open this map" },
    { name: "logout", summary: "Sign out" },
  ];

  it("marks the chosen row, and pads the names to one width", () => {
    assert.deepEqual(menuLines(plain, ROWS, 1, 8), [
      "  /map      Switch maps",
      "› /show     List the places",
      "  /open     Open this map",
      "  /logout   Sign out",
    ]);
  });

  it("has only the chosen row in orange, and the summaries dim", () => {
    const lines = menuLines(color, ROWS, 2, 8);
    assert.equal(lines[2], `${color.accent("›")} ${color.accent("/open  ")}   ${color.dim("Open this map")}`);
    assert.equal(lines[0], `  /map      ${color.dim("Switch maps")}`);
    assert.deepEqual(
      lines.map((line) => line.includes("38;2;")),
      [false, false, true, false],
    );
  });

  it("shows at most `room` rows, which follow the chosen one", () => {
    const names = (chosen: number, room: number) =>
      menuLines(plain, ROWS, chosen, room).map((line) => line.split("   ")[0]?.trim());
    assert.deepEqual(names(0, 2), ["› /map", "/show"]);
    assert.deepEqual(names(1, 2), ["/map", "› /show"]);
    assert.deepEqual(names(2, 2), ["/show", "› /open"]);
    assert.deepEqual(names(3, 2), ["/open", "› /logout"]);
    assert.deepEqual(names(3, 1), ["› /logout"]);
  });

  it("keeps its columns while it scrolls", () => {
    for (const chosen of [0, 3]) assert.equal(menuLines(plain, ROWS, chosen, 1)[0]?.indexOf("S"), 12);
  });
});

it("the shortcuts fit 60 columns", () => {
  for (const style of [plain, color])
    for (const line of shortcutLines(style)) assert.ok(displayWidth(line) <= 60, `${displayWidth(line)}: ${line}`);
  const lines = shortcutLines(plain);
  for (const word of ["Kyoto", "/", "→", "/map", "/show", "/open", "/help", "Esc"])
    assert.ok(lines.some((line) => line.startsWith(`${INDENT}${word} `)), word);
});
