import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, it } from "node:test";
import { createKeyDecoder, type Key, type KeyName } from "../../src/ui/keys.ts";

const ESC = "\u001b";
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
const DELAY = 5;
/** Comfortably past the decoder's delay. */
const settle = () => sleep(DELAY * 6);

function decoder(delay = DELAY) {
  const keys: Key[] = [];
  return { keys, ...createKeyDecoder((key) => keys.push(key), delay) };
}

/** What the chunks decode to at once, before any timer. */
function decode(...chunks: string[]): Key[] {
  const { keys, push, reset } = decoder();
  for (const chunk of chunks) push(chunk);
  reset();
  return keys;
}

const key = (name: KeyName, text = ""): Key => ({ name, text });

describe("key decoder: text", () => {
  it("sends a run of plain text as one char key", () => {
    assert.deepEqual(decode("kyoto"), [key("char", "kyoto")]);
  });

  it("keeps emoji, accents and CJK whole", () => {
    for (const text of ["👨‍👩‍👧 family", "e\u0301te\u0301", "京都 東京", "🇯🇵"]) assert.deepEqual(decode(text), [key("char", text)]);
  });

  it("splits text at a control key", () => {
    assert.deepEqual(decode("kyoto\rnara"), [key("char", "kyoto"), key("enter"), key("char", "nara")]);
  });
});

describe("key decoder: control keys", () => {
  const table: [string, KeyName][] = [
    ["\r", "enter"],
    ["\n", "enter"],
    ["\t", "tab"],
    ["\u007f", "backspace"],
    ["\b", "backspace"],
    ["\u0001", "ctrl-a"],
    ["\u0003", "ctrl-c"],
    ["\u0004", "ctrl-d"],
    ["\u0005", "ctrl-e"],
    ["\u000b", "ctrl-k"],
    ["\u000c", "ctrl-l"],
    ["\u0015", "ctrl-u"],
    ["\u0017", "ctrl-w"],
  ];
  for (const [byte, name] of table)
    it(`${JSON.stringify(byte)} is ${name}`, () => assert.deepEqual(decode(byte), [key(name)]));

  it("ignores an unmapped control character", () => {
    assert.deepEqual(decode("a\u0002b"), [key("char", "a"), key("char", "b")]);
  });
});

describe("key decoder: escape sequences", () => {
  const table: [string, KeyName][] = [
    ["[A", "up"],
    ["[B", "down"],
    ["[C", "right"],
    ["[D", "left"],
    ["OA", "up"],
    ["OB", "down"],
    ["OC", "right"],
    ["OD", "left"],
    ["[H", "home"],
    ["[F", "end"],
    ["OH", "home"],
    ["OF", "end"],
    ["[1~", "home"],
    ["[7~", "home"],
    ["[4~", "end"],
    ["[8~", "end"],
    ["[3~", "delete"],
    ["[Z", "shift-tab"],
    ["[1;5D", "word-left"],
    ["[1;5C", "word-right"],
    ["[1;3D", "word-left"],
    ["[1;3C", "word-right"],
    ["b", "word-left"],
    ["f", "word-right"],
    ["\u007f", "ctrl-w"],
    ["\b", "ctrl-w"],
  ];
  for (const [rest, name] of table)
    it(`ESC ${JSON.stringify(rest)} is ${name}`, () => assert.deepEqual(decode(ESC + rest), [key(name)]));

  it("reads a sequence split across two pushes", () => {
    assert.deepEqual(decode(`${ESC}[1;`, "5D"), [key("word-left")]);
    assert.deepEqual(decode(ESC, "[A"), [key("up")]);
    assert.deepEqual(decode(`${ESC}O`, "B"), [key("down")]);
  });

  it("ignores an unknown sequence and still reads the next key", () => {
    assert.deepEqual(decode(`${ESC}[15~x`), [key("char", "x")]);
    assert.deepEqual(decode(`${ESC}[?1;2c${ESC}[A`), [key("up")]);
    assert.deepEqual(decode(`${ESC}OPq`), [key("char", "q")]);
  });
});

describe("key decoder: the Escape key", () => {
  it("waits for the delay before a lone ESC is Escape", async () => {
    const { keys, push } = decoder();
    push(ESC);
    assert.deepEqual(keys, []);
    await settle();
    assert.deepEqual(keys, [key("escape")]);
  });

  it("reads ESC ESC as two Escapes", async () => {
    const { keys, push } = decoder();
    push(ESC + ESC);
    assert.deepEqual(keys, [key("escape")]);
    await settle();
    assert.deepEqual(keys, [key("escape"), key("escape")]);
  });

  it("never cuts an emoji in half after an Escape", async () => {
    const { keys, push, reset } = decoder();
    push(`${ESC}🗾`);
    await settle();
    reset();
    for (const { text } of keys) assert.doesNotMatch(text, /[\ud800-\udfff]/u, "half a surrogate pair");
  });

  it("drops a half sequence that never finishes", async () => {
    const { keys, push } = decoder();
    push(`${ESC}[1;`);
    await settle();
    push("a");
    assert.deepEqual(keys, [key("char", "a")]);
  });

  it("reset drops a half sequence and its timer", async () => {
    const { keys, push, reset } = decoder();
    push(ESC);
    reset();
    await settle();
    assert.deepEqual(keys, []);
    push("[A");
    assert.deepEqual(keys, [key("char", "[A")]);
  });
});

describe("key decoder: bracketed paste", () => {
  const body = `Kyoto\nNara\r\n${ESC}[A${ESC}b\u0003 end`;
  const whole = PASTE_START + body + PASTE_END;

  it("reads a paste in one chunk as text, keys inside it included", () => {
    assert.deepEqual(decode(`a${whole}b`), [key("char", "a"), key("paste", body), key("char", "b")]);
  });

  it("reads a paste split anywhere, inside its markers too", () => {
    for (let at = 1; at < whole.length; at += 1)
      assert.deepEqual(decode(whole.slice(0, at), whole.slice(at)), [key("paste", body)], `split at ${at}`);
  });

  it("reads a paste that arrives one character at a time", () => {
    assert.deepEqual(decode(...whole), [key("paste", body)]);
  });

  it("a pause inside a paste does not turn the rest of it into keys", async () => {
    // A slow connection: the second half comes after the escape delay.
    const { keys, push, reset } = decoder();
    push(`${PASTE_START}Kyoto`);
    await settle();
    push(`\nNara${PASTE_END}`);
    await settle();
    reset();
    assert.deepEqual(
      keys.filter(({ name }) => name !== "paste"),
      [],
      "a pasted line break must never be an Enter",
    );
    assert.equal(keys.map(({ text }) => text).join(""), "Kyoto\nNara");
  });
});
