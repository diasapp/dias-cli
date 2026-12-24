import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GlobalFlags } from "../../src/core/types.ts";
import { createOutput, detectAgent, outputMode } from "../../src/output/mode.ts";
import { fakeRuntime, NO_GLOBALS } from "../helpers.ts";

const AGENTS = ["CLAUDECODE", "CODEX_SANDBOX", "CURSOR_AGENT", "GEMINI_CLI", "AI_AGENT"];
const globals = (overrides: Partial<GlobalFlags> = {}): GlobalFlags => ({ ...NO_GLOBALS, ...overrides });

describe("outputMode", () => {
  it("is text on a terminal and JSON off one", () => {
    assert.equal(outputMode(fakeRuntime({ tty: true }), globals()), "text");
    assert.equal(outputMode(fakeRuntime({ tty: false }), globals()), "json");
  });

  for (const name of AGENTS) {
    it(`is JSON on a terminal when ${name} is set, not when it is empty`, () => {
      assert.equal(detectAgent({ [name]: "1" }), true);
      assert.equal(detectAgent({ [name]: "" }), false);
      assert.equal(outputMode(fakeRuntime({ tty: true, env: { [name]: "1" } }), globals()), "json");
      assert.equal(outputMode(fakeRuntime({ tty: true, env: { [name]: "" } }), globals()), "text");
    });
  }

  it("--json gives JSON on a terminal", () => {
    assert.equal(outputMode(fakeRuntime({ tty: true }), globals({ json: true })), "json");
  });

  it("--format wins over everything", () => {
    const agent = fakeRuntime({ tty: false, env: { CLAUDECODE: "1" } });
    assert.equal(outputMode(agent, globals({ format: "text" })), "text");
    assert.equal(outputMode(agent, globals({ format: "text", json: true })), "text");
    assert.equal(outputMode(fakeRuntime({ tty: true }), globals({ format: "jsonl" })), "jsonl");
  });
});

describe("createOutput", () => {
  it("is interactive only for a person at a terminal", () => {
    assert.equal(createOutput(fakeRuntime({ tty: true }), globals()).interactive, true);
    assert.equal(createOutput(fakeRuntime({ tty: true }), globals({ noInput: true })).interactive, false);
    assert.equal(createOutput(fakeRuntime({ tty: true }), globals({ json: true })).interactive, false);
    assert.equal(createOutput(fakeRuntime({ tty: false }), globals({ format: "text" })).interactive, false);
    const agent = fakeRuntime({ tty: true, env: { AI_AGENT: "x" } });
    assert.equal(createOutput(agent, globals({ format: "text" })).interactive, false);
    const pipedIn = fakeRuntime({ tty: true });
    pipedIn.in.isTTY = false;
    assert.equal(createOutput(pipedIn, globals()).interactive, false);
    const pipedOut = fakeRuntime({ tty: true });
    pipedOut.out.isTTY = false;
    assert.equal(createOutput(pipedOut, globals({ format: "text" })).interactive, false);
  });

  it("colours text mode only, and not with --no-color", () => {
    const env = { COLORTERM: "truecolor" };
    assert.equal(createOutput(fakeRuntime({ tty: true, env }), globals()).style.depth, 24);
    assert.equal(createOutput(fakeRuntime({ tty: true, env }), globals({ noColor: true })).style.depth, 0);
    assert.equal(createOutput(fakeRuntime({ tty: true, env }), globals({ json: true })).style.depth, 0);
  });

  it("progress shows in text mode, and is silent with -q and in the JSON modes", () => {
    const text = fakeRuntime({ tty: true, env: { NO_COLOR: "1" } });
    createOutput(text, globals()).progress("Looking up 3 places");
    assert.equal(text.err.text(), "Looking up 3 places\n");
    for (const flags of [{ quiet: true }, { json: true }, { format: "jsonl" as const }]) {
      const rt = fakeRuntime({ tty: true });
      createOutput(rt, globals(flags)).progress("Looking up 3 places");
      assert.equal(rt.err.text(), "");
    }
  });

  it("dims progress by stderr's own colour depth", () => {
    const rt = fakeRuntime({ tty: true, env: { COLORTERM: "truecolor" } });
    rt.out.isTTY = false;
    createOutput(rt, globals({ format: "text" })).progress("Working\n");
    assert.equal(rt.err.text(), "\u001b[38;5;243mWorking\u001b[0m\n");
    const piped = fakeRuntime({ tty: true, env: { COLORTERM: "truecolor" } });
    piped.err.isTTY = false;
    createOutput(piped, globals()).progress("Working");
    assert.equal(piped.err.text(), "Working\n");
  });

  it("warn and notice reach stderr in every mode, -q included, with one newline", () => {
    for (const format of ["text", "json", "jsonl"] as const) {
      const rt = fakeRuntime();
      const out = createOutput(rt, globals({ format, quiet: true }));
      out.warn("careful");
      out.notice("open this\n\n");
      assert.equal(rt.err.text(), "careful\nopen this\n");
      assert.equal(rt.out.text(), "");
    }
  });

  it("hold takes its lines off a terminal again, counted as they wrap", () => {
    const rt = fakeRuntime({ tty: true });
    const takeBack = createOutput(rt, globals()).hold(["Open this:", "x".repeat(81)]);
    const printed = `Open this:\n${"x".repeat(81)}\n`;
    assert.equal(rt.err.text(), printed);
    takeBack(1);
    assert.equal(rt.err.text(), `${printed}\r\u001b[4A\u001b[J`);
    takeBack();
    assert.equal(rt.err.text(), `${printed}\r\u001b[4A\u001b[J`);
  });

  it("the next line on stderr takes held lines off too", () => {
    const rt = fakeRuntime({ tty: true });
    const out = createOutput(rt, globals());
    out.hold(["Open this"]);
    out.warn("careful");
    assert.equal(rt.err.text(), "Open this\n\r\u001b[1A\u001b[Jcareful\n");
  });

  it("hold is a plain notice wherever nothing can be taken off", () => {
    const dumb = fakeRuntime({ tty: true, env: { TERM: "dumb" } });
    const piped = fakeRuntime({ tty: true });
    piped.err.isTTY = false;
    for (const [rt, flags] of [[fakeRuntime(), {}], [fakeRuntime({ tty: true }), { json: true }], [dumb, {}], [piped, {}]] as const) {
      const out = createOutput(rt, globals(flags));
      out.hold(["Open this"])();
      out.warn("careful");
      assert.equal(rt.err.text(), "Open this\ncareful\n");
    }
  });

  it("debug needs --debug and masks anything shaped like a credential", () => {
    const quiet = fakeRuntime();
    createOutput(quiet, globals()).debug("GET /api/v1/me 200 5 ms");
    assert.equal(quiet.err.text(), "");
    const rt = fakeRuntime();
    const out = createOutput(rt, globals({ debug: true }));
    out.debug("GET /api/v1/me 200 5 ms");
    out.debug('"Bearer abc123" dias_pat_SECRET dias_rt_SECRET dias_ac_SECRET eyJhbGci.eyJzdWIi.c2ln');
    assert.equal(
      rt.err.text(),
      'debug: GET /api/v1/me 200 5 ms\ndebug: "Bearer [hidden]" [hidden] [hidden] [hidden] [hidden]\n',
    );
  });
});
