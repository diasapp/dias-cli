import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { displayWidth } from "../../src/output/style.ts";
import type { KeyName } from "../../src/ui/keys.ts";
import { LineBuffer, splitWords } from "../../src/ui/line.ts";

const FAMILY = "👨‍👩‍👧";
const ACCENT = "e\u0301";

function line(text: string, ...keys: KeyName[]): LineBuffer {
  const buffer = new LineBuffer(300, text);
  press(buffer, ...keys);
  return buffer;
}

function press(buffer: LineBuffer, ...keys: KeyName[]): void {
  for (const name of keys) assert.equal(buffer.edit({ name, text: "" }), true, `${name} is an editing key`);
}

/** The text with `|` at the cursor. */
const show = (buffer: LineBuffer) => `${buffer.text.slice(0, buffer.cursor)}|${buffer.text.slice(buffer.cursor)}`;

describe("LineBuffer editing", () => {
  it("inserts at the cursor", () => {
    const buffer = line("kyto", "left", "left");
    buffer.edit({ name: "char", text: "o" });
    assert.equal(show(buffer), "kyo|to");
  });

  it("moves by grapheme and stops at both ends", () => {
    const buffer = line(`a${FAMILY}${ACCENT}`);
    const stops = [show(buffer)];
    for (let i = 0; i < 4; i += 1) {
      press(buffer, "left");
      stops.push(show(buffer));
    }
    assert.deepEqual(stops, [
      `a${FAMILY}${ACCENT}|`,
      `a${FAMILY}|${ACCENT}`,
      `a|${FAMILY}${ACCENT}`,
      `|a${FAMILY}${ACCENT}`,
      `|a${FAMILY}${ACCENT}`,
    ]);
    press(buffer, "right", "right");
    assert.equal(show(buffer), `a${FAMILY}|${ACCENT}`);
    press(buffer, "right", "right");
    assert.equal(show(buffer), `a${FAMILY}${ACCENT}|`);
  });

  it("backspace and delete remove a whole grapheme", () => {
    assert.equal(show(line(`a${FAMILY}`, "backspace")), "a|");
    assert.equal(show(line(`a${ACCENT}`, "backspace")), "a|");
    assert.equal(show(line(`${FAMILY}b`, "home", "delete")), "|b");
    assert.equal(show(line(`${ACCENT}b`, "home", "delete")), "|b");
  });

  it("backspace at the start and delete at the end do nothing", () => {
    assert.equal(show(line("ab", "home", "backspace")), "|ab");
    assert.equal(show(line("ab", "delete")), "ab|");
  });

  it("moves by word", () => {
    const buffer = line("blue bottle  coffee", "word-left");
    assert.equal(show(buffer), "blue bottle  |coffee");
    press(buffer, "word-left");
    assert.equal(show(buffer), "blue |bottle  coffee");
    press(buffer, "word-left", "word-left");
    assert.equal(show(buffer), "|blue bottle  coffee");
    press(buffer, "word-right");
    assert.equal(show(buffer), "blue| bottle  coffee");
    press(buffer, "word-right", "word-right", "word-right");
    assert.equal(show(buffer), "blue bottle  coffee|");
  });

  it("goes to the start and the end", () => {
    for (const name of ["home", "ctrl-a"] as const) assert.equal(show(line("kyoto", name)), "|kyoto");
    for (const name of ["end", "ctrl-e"] as const) assert.equal(show(line("kyoto", "home", name)), "kyoto|");
  });

  it("kills to the start, to the end and a word back", () => {
    assert.equal(show(line("blue bottle", "word-left", "ctrl-u")), "|bottle");
    assert.equal(show(line("blue bottle", "word-left", "ctrl-k")), "blue |");
    assert.equal(show(line("blue bottle  ", "ctrl-w")), "blue |");
    assert.equal(show(line("blue bottle", "left", "ctrl-w")), "blue |e");
  });

  it("leaves other keys alone", () => {
    const buffer = line("kyoto");
    for (const name of ["enter", "escape", "tab", "up", "down", "ctrl-c", "ctrl-d", "ctrl-l"] as const)
      assert.equal(buffer.edit({ name, text: "" }), false, name);
    assert.equal(show(buffer), "kyoto|");
  });

  it("set replaces the text and puts the cursor at its end", () => {
    const buffer = line("kyoto", "home");
    buffer.set("nara");
    assert.equal(show(buffer), "nara|");
  });

  it("stops at the limit without splitting a grapheme", () => {
    const buffer = new LineBuffer(5);
    buffer.insert(`abc${FAMILY}`);
    assert.equal(buffer.text, "abc");
    buffer.insert("defg");
    assert.equal(buffer.text, "abcde");
    buffer.insert("h");
    assert.equal(show(buffer), "abcde|");

    const accents = new LineBuffer(3);
    accents.insert(ACCENT.repeat(3));
    assert.equal(accents.text, ACCENT);
  });

  it("turns line breaks and control characters in a paste into single spaces", () => {
    const buffer = new LineBuffer();
    buffer.edit({ name: "paste", text: "Kyoto\r\n\tNara\u0000\u001bOsaka\u202eend" });
    assert.equal(buffer.text, "Kyoto Nara Osaka end");
  });
});

describe("LineBuffer view", () => {
  it("shows a line that fits as it is", () => {
    assert.deepEqual(line("kyoto", "left").view(20), { visible: "kyoto", cursorCol: 4 });
    assert.deepEqual(line("").view(20), { visible: "", cursorCol: 0 });
  });

  it("counts a wide character as two columns", () => {
    assert.deepEqual(line("京都", "left").view(20), { visible: "京都", cursorCol: 2 });
    assert.deepEqual(line("京都").view(20), { visible: "京都", cursorCol: 4 });
  });

  it("keeps the cursor in view on a line longer than the width", () => {
    const buffer = line("abcdefghijklmnopqrstuvwxyz");
    assert.deepEqual(buffer.view(10), { visible: "rstuvwxyz", cursorCol: 9 });
    press(buffer, "home");
    assert.deepEqual(buffer.view(10), { visible: "abcdefghij", cursorCol: 0 });
  });

  it("puts the cursor on its own character at every position and width", () => {
    for (const text of ["abcdefghijklmnopqrstuvwxyz", "京都から東京まで歩く道", `a${FAMILY}b京${ACCENT}c${FAMILY}${FAMILY}d`])
      for (const width of [4, 5, 9, 10]) {
        const buffer = line(text);
        for (;;) {
          const at = `${show(buffer)} at ${width}`;
          const { visible, cursorCol } = buffer.view(width);
          assert.ok(cursorCol >= 0 && cursorCol < width, `cursor ${cursorCol} outside: ${at}`);
          assert.ok(displayWidth(visible) <= width, `too wide: ${at}`);
          // The visible text splits at the cursor's column into text before and after the cursor.
          const split = [...Array(visible.length + 1).keys()].some((i) => {
            const [head, tail] = [visible.slice(0, i), visible.slice(i)];
            return (
              displayWidth(head) === cursorCol &&
              buffer.text.slice(0, buffer.cursor).endsWith(head) &&
              buffer.text.slice(buffer.cursor).startsWith(tail)
            );
          });
          assert.ok(split, `cursor on the wrong character: ${at} shows ${visible} at ${cursorCol}`);
          if (buffer.cursor === 0) break;
          press(buffer, "left");
        }
      }
  });

  it("masks with one dot per grapheme", () => {
    assert.deepEqual(line(`a${FAMILY}京${ACCENT}`, "left").view(20, "•"), { visible: "••••", cursorCol: 3 });
    assert.deepEqual(line("secret".repeat(10)).view(10, "•"), { visible: "•".repeat(9), cursorCol: 9 });
  });
});

describe("splitWords", () => {
  const cases: [string, string[]][] = [
    ["", []],
    ["   ", []],
    ["map list", ["map", "list"]],
    ["  map \t  list  ", ["map", "list"]],
    ['map create "Japan Trip"', ["map", "create", "Japan Trip"]],
    ["map create 'Japan Trip' --use", ["map", "create", "Japan Trip", "--use"]],
    ['say "a \\"b\\" c"', ["say", 'a "b" c']],
    ["say 'it\"s'", ["say", 'it"s']],
    ["say Joe\\'s\\ Diner", ["say", "Joe's Diner"]],
    ["say 'back\\slash'", ["say", "back\\slash"]],
    ['say "" end', ["say", "", "end"]],
    ["say ''", ["say", ""]],
    ['--title="Japan Trip"', ["--title=Japan Trip"]],
    ['say "never closed', ["say", "never closed"]],
  ];
  for (const [input, words] of cases) it(JSON.stringify(input), () => assert.deepEqual(splitWords(input), words));
});
