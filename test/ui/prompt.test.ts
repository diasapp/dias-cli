import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStyle, stripAnsi } from "../../src/output/style.ts";
import { createPrompter, secretLabel } from "../../src/ui/prompt.ts";
import { terminalFor } from "../../src/ui/term.ts";
import { fakeRuntime } from "../helpers.ts";

const ESC = "\u001b";

function setup() {
  const rt = fakeRuntime({ tty: true });
  const raw: boolean[] = [];
  Object.assign(rt.in, { setRawMode: (mode: boolean) => raw.push(mode) });
  const listeners = () => ({
    data: rt.in.listenerCount("data"),
    readable: rt.in.listenerCount("readable"),
    resize: rt.out.listenerCount("resize"),
  });
  const before = listeners();
  return {
    rt,
    raw,
    prompter: createPrompter(rt, createStyle(0)),
    text: () => stripAnsi(rt.out.text()),
    /** The terminal is as it was before the prompt. */
    assertReleased(prompts = 1) {
      assert.deepEqual(listeners(), before);
      assert.deepEqual(raw, Array.from({ length: prompts }, () => [true, false]).flat());
      // eslint-disable-next-line no-control-regex
      const modes = rt.out.text().match(/\u001b\[\?2004[hl]/g) ?? [];
      assert.equal(modes.length, prompts * 2);
      assert.equal(modes.at(-1), `${ESC}[?2004l`);
      // eslint-disable-next-line no-control-regex
      const cursor = rt.out.text().match(/\u001b\[\?25[hl]/g) ?? [];
      assert.equal(cursor.at(-1), `${ESC}[?25h`, "the cursor is shown again");
    },
  };
}

const OPTIONS = [{ label: "Kyoto" }, { label: "Nara" }, { label: "Osaka" }];

describe("createPrompter", () => {
  it("pick: arrows and Enter", async () => {
    const { rt, prompter, text, assertReleased } = setup();
    const choice = prompter.pick("Pick a place", OPTIONS);
    rt.in.write(`${ESC}[B${ESC}OB`);
    rt.in.write("\r");
    assert.equal(await choice, 2);
    assert.match(text(), /Pick a place/);
    assertReleased();
  });

  it("pick: Esc and Ctrl-C cancel", async () => {
    for (const byte of [ESC, "\u0003"]) {
      const { rt, prompter, assertReleased } = setup();
      const choice = prompter.pick("Pick a place", OPTIONS);
      rt.in.write(byte);
      assert.equal(await choice, null);
      assertReleased();
    }
  });

  it("pick: nothing to pick still releases the terminal", async () => {
    const { prompter, assertReleased } = setup();
    assert.equal(await prompter.pick("Pick a place", []), null);
    assertReleased();
  });

  it("confirm: only y is a yes, and arrows are ignored", async () => {
    for (const [bytes, answer] of [
      [`${ESC}[Ay`, true],
      ["Y", true],
      ["\r", false],
      ["n", false],
      ["\u0003", false],
    ] as const) {
      const { rt, prompter, assertReleased } = setup();
      const agreed = prompter.confirm("Delete Japan Trip?");
      rt.in.write(bytes);
      assert.equal(await agreed, answer, JSON.stringify(bytes));
      assertReleased();
    }
  });

  it("input: text, including one split inside a character", async () => {
    const { rt, prompter, text, assertReleased } = setup();
    const answer = prompter.input("Map title");
    const bytes = Buffer.from(" 京都 trip \r");
    rt.in.write(bytes.subarray(0, 2));
    rt.in.write(bytes.subarray(2));
    assert.equal(await answer, "京都 trip");
    assert.ok(!text().includes("\ufffd"));
    assertReleased();
  });

  it("input: Esc and Ctrl-C cancel", async () => {
    for (const byte of [ESC, "\u0003"]) {
      const { rt, prompter, assertReleased } = setup();
      const answer = prompter.input("Map title");
      rt.in.write("Japan");
      rt.in.write(byte);
      assert.equal(await answer, null);
      assertReleased();
    }
  });

  it("a label that asks for a token or a code is a secret's", () => {
    for (const label of ["Personal access token", "Token", "Code", "Sign-in code"]) assert.equal(secretLabel(label), true, label);
    for (const label of ["Map title", "Name"]) assert.equal(secretLabel(label), false, label);
  });

  it("input: a sign-in code never reaches the output", async () => {
    const { rt, prompter, text, assertReleased } = setup();
    const answer = prompter.input("Code");
    rt.in.write("dias_ac_S3cr3t\r");
    assert.equal(await answer, "dias_ac_S3cr3t");
    for (const part of ["dias_ac", "S3cr3t"]) assert.ok(!rt.out.text().includes(part) && !text().includes(part), part);
    assert.match(text(), / {2}Code: •+\r\n/);
    assertReleased();
  });

  it("input: a token never reaches the output", async () => {
    const secret = "dias_pat_S3cr3tValue";
    const { rt, prompter, text, assertReleased } = setup();
    const answer = prompter.input("Personal access token");
    rt.in.write(`${ESC}[200~${secret}\n${ESC}[201~`);
    rt.in.write("\r");
    assert.equal(await answer, secret);
    for (const part of [secret, "dias_pat", "S3cr3t", "Value"])
      assert.ok(!rt.out.text().includes(part) && !text().includes(part), part);
    assert.match(text(), /Personal access token: •+/);
    assertReleased();
  });

  it("asks again on the same terminal", async () => {
    const { rt, prompter, assertReleased } = setup();
    const first = prompter.input("Map title");
    rt.in.write("One\r");
    assert.equal(await first, "One");
    const second = prompter.input("Map title");
    rt.in.write("Two\r");
    assert.equal(await second, "Two");
    assertReleased(2);
  });

  it("leaves the terminal to a screen that already holds it", async () => {
    const { rt, raw, prompter, assertReleased } = setup();
    const term = terminalFor(rt);
    const seen: string[] = [];
    term.acquire();
    const off = term.onKey((key) => seen.push(key.name));
    const agreed = prompter.confirm("Delete Japan Trip?");
    rt.in.write("y");
    assert.equal(await agreed, true);
    assert.equal(rt.in.listenerCount("data"), 1);
    assert.deepEqual(raw, [true]);
    rt.in.write("\r");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, ["enter"], "keys go back to the screen");
    off();
    term.release();
    assertReleased();
  });

  it("restore gives the terminal back whatever holds it", () => {
    const { rt, assertReleased } = setup();
    const term = terminalFor(rt);
    term.acquire();
    term.acquire();
    term.restore();
    assertReleased();
    term.release();
    term.restore();
    assertReleased();
  });
});
