import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DiasError, exitCodeFor } from "../../src/core/errors.ts";
import type { CliErrorCode } from "../../src/core/errors.ts";
import type { GlobalFlags } from "../../src/core/types.ts";
import { ENVELOPE_VERSION, printError, printResult } from "../../src/output/envelope.ts";
import { createOutput } from "../../src/output/mode.ts";
import { fakeRuntime, NO_GLOBALS } from "../helpers.ts";

const EXITS: Record<CliErrorCode, number> = {
  server_error: 1,
  unavailable: 1,
  network: 1,
  internal: 1,
  not_allowed: 1,
  not_found: 1,
  limit_reached: 1,
  cli_outdated: 1,
  token_suspended: 1,
  insufficient_scope: 1,
  not_open: 1,
  idempotency_in_flight: 1,
  idempotency_mismatch: 1,
  usage: 2,
  invalid_ref: 2,
  invalid_request: 2,
  ambiguous: 3,
  no_match: 3,
  no_focused_map: 3,
  not_signed_in: 4,
  invalid_token: 4,
  confirmation_required: 5,
  confirm_mismatch: 5,
  rate_limited: 6,
};

function setup(flags: Partial<GlobalFlags> = {}, options: { tty?: boolean; env?: Record<string, string> } = {}) {
  const rt = fakeRuntime(options);
  return { rt, out: createOutput(rt, { ...NO_GLOBALS, ...flags }) };
}

describe("printResult", () => {
  it("writes one exact JSON line", () => {
    const { rt, out } = setup();
    const exit = printResult(rt, out, "map list", { message: "2 maps", lines: ["styled"], data: { maps: [1, 2] } });
    assert.equal(exit, 0);
    assert.equal(ENVELOPE_VERSION, 1);
    assert.equal(rt.out.text(), '{"ok":true,"v":1,"command":"map list","data":{"maps":[1,2]},"message":"2 maps"}\n');
    assert.equal(rt.err.text(), "");
  });

  it("escapes control characters in JSON instead of printing them", () => {
    const { rt, out } = setup();
    printResult(rt, out, "map", { message: "a\nb", data: { title: "\u001b[31mred\n" } });
    assert.equal(rt.out.text().split("\n").length, 2);
    assert.ok(!rt.out.text().includes("\u001b"));
  });

  it("writes C1 controls, bidi overrides and Unicode line breaks as escapes, with the same value", () => {
    const title = "a\u0085b\u009bc\u202edcba\u2066e\u2028f\u2029g\u007f";
    const { rt, out } = setup();
    printResult(rt, out, "map", { message: title, data: { title } });
    const line = rt.out.text();
    assert.doesNotMatch(line, /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/);
    assert.ok(line.includes("\\u202e") && line.includes("\\u2028") && line.includes("\\u0085"));
    assert.equal(JSON.parse(line).data.title, title);
    assert.equal(JSON.parse(line).message, title);
  });

  it("jsonl writes one envelope per row, or one when there are no rows", () => {
    const rows = setup({ format: "jsonl" });
    printResult(rows.rt, rows.out, "search", { message: "2 places", data: {}, rows: [{ ref: "a" }, { ref: "b" }] });
    assert.equal(
      rows.rt.out.text(),
      '{"ok":true,"v":1,"command":"search","data":{"ref":"a"},"message":"2 places"}\n' +
        '{"ok":true,"v":1,"command":"search","data":{"ref":"b"},"message":"2 places"}\n',
    );
    const single = setup({ format: "jsonl" });
    printResult(single.rt, single.out, "whoami", { message: "hi", data: { id: 1 } });
    assert.equal(single.rt.out.text(), '{"ok":true,"v":1,"command":"whoami","data":{"id":1},"message":"hi"}\n');
  });

  it("json ignores rows", () => {
    const { rt, out } = setup({ json: true });
    printResult(rt, out, "search", { message: "m", data: { all: true }, rows: [1, 2] });
    assert.equal(rt.out.text(), '{"ok":true,"v":1,"command":"search","data":{"all":true},"message":"m"}\n');
  });

  it("text writes the lines, else the message", () => {
    const lines = setup({ format: "text" });
    printResult(lines.rt, lines.out, "map", { message: "m", data: null, lines: ["one", "two"] });
    assert.equal(lines.rt.out.text(), "one\ntwo\n");
    const message = setup({ format: "text" });
    printResult(message.rt, message.out, "map", { message: "Signed out", data: null });
    assert.equal(message.rt.out.text(), "Signed out\n");
    const none = setup({ format: "text" });
    printResult(none.rt, none.out, "map", { message: "m", data: null, lines: [] });
    assert.equal(none.rt.out.text(), "");
  });

  it("returns the result's exit code", () => {
    for (const format of ["text", "json", "jsonl"] as const) {
      const { rt, out } = setup({ format });
      assert.equal(printResult(rt, out, "add", { message: "m", data: {}, exitCode: 7 }), 7);
    }
  });
});

describe("printError", () => {
  it("writes one exact JSON line on stdout, details last", () => {
    const { rt, out } = setup();
    const error = new DiasError("rate_limited", "Too many requests. Try again in 12 s.", {
      hint: "Wait",
      retryAfter: 12,
      status: 429,
      details: { limit_reason: "burst", code: "fake", message: "fake" },
    });
    assert.equal(printError(rt, out, "add", error), 6);
    assert.equal(
      rt.out.text(),
      '{"ok":false,"v":1,"command":"add","error":{"code":"rate_limited","message":"Too many requests. Try again in 12 s.","hint":"Wait","retry_after":12,"limit_reason":"burst"}}\n',
    );
    assert.equal(rt.err.text(), "");
  });

  it("leaves out hint and retry_after when unset", () => {
    const { rt, out } = setup({ format: "jsonl" });
    printError(rt, out, "map show", new DiasError("not_found", "Not found"));
    assert.equal(
      rt.out.text(),
      '{"ok":false,"v":1,"command":"map show","error":{"code":"not_found","message":"Not found"}}\n',
    );
  });

  it("text writes the message, then the hint dimmed, on stderr only", () => {
    const { rt, out } = setup({}, { tty: true, env: { COLORTERM: "truecolor" } });
    const error = new DiasError("ambiguous", "3 places match", { hint: "Add by ref", details: { candidates: [1] } });
    assert.equal(printError(rt, out, "add", error), 3);
    assert.equal(rt.err.text(), "3 places match\n\u001b[38;5;243mAdd by ref\u001b[0m\n");
    assert.equal(rt.out.text(), "");
  });

  it("text honours --no-color", () => {
    const { rt, out } = setup({ noColor: true }, { tty: true, env: { COLORTERM: "truecolor" } });
    printError(rt, out, "add", new DiasError("not_signed_in", "Not signed in", { hint: "Run: dias login" }));
    assert.equal(rt.err.text(), "Not signed in\nRun: dias login\n");
  });

  it("text strips terminal escapes from server strings, keeping lists aligned", () => {
    const { rt, out } = setup({ format: "text" });
    const message = "2 places match \u001b[31mX\u001b]0;own ed\u0007\r\u202e\n  city/a   A\n  city/bb  B";
    printError(rt, out, "add", new DiasError("ambiguous", message));
    assert.equal(rt.err.text(), "2 places match X\n  city/a   A\n  city/bb  B\n");
  });

  for (const [code, exit] of Object.entries(EXITS) as [CliErrorCode, number][]) {
    it(`${code} exits ${exit}`, () => {
      const { rt, out } = setup();
      assert.equal(printError(rt, out, "x", new DiasError(code, "m")), exit);
      assert.equal(exitCodeFor(code), exit);
    });
  }

  it("never repeats anything shaped like a token, in text or in JSON", () => {
    const token = `dias_pat_${"b".repeat(66)}`;
    const error = () =>
      new DiasError("usage", `Unexpected argument "${token}"`, { hint: `Usage: dias status ${token}`, details: { got: token } });

    const json = setup();
    printError(json.rt, json.out, "status", error());
    assert.ok(!json.rt.out.text().includes(token));
    assert.equal(JSON.parse(json.rt.out.text()).error.message, 'Unexpected argument "[hidden]"');

    const text = setup({}, { tty: true });
    printError(text.rt, text.out, "status", error());
    assert.ok(!text.rt.err.text().includes(token));
    assert.match(text.rt.err.text(), /Unexpected argument "\[hidden\]"/);
  });

  it("reports an unknown thrown value as internal, without its text", () => {
    for (const thrown of [new TypeError("boom at line 3"), "boom", undefined, null]) {
      const { rt, out } = setup();
      assert.equal(printError(rt, out, "add", thrown), 1);
      assert.equal(
        rt.out.text(),
        '{"ok":false,"v":1,"command":"add","error":{"code":"internal","message":"Something went wrong in dias","hint":"Run again with --debug and report it"}}\n',
      );
      assert.equal(rt.err.text(), "");
    }
  });

  it("puts the stack on stderr with --debug, and no JSON there", () => {
    const { rt, out } = setup({ debug: true });
    printError(rt, out, "add", new TypeError("boom"));
    assert.match(rt.err.text(), /^debug: TypeError: boom\n\s+at /);
    assert.ok(!rt.err.text().includes('{"ok"'));
    assert.equal(rt.out.text().trimEnd().split("\n").length, 1);
  });

  it("Ctrl-C exits 130 and prints nothing, in every mode", () => {
    for (const format of ["text", "json", "jsonl"] as const) {
      const { rt, out } = setup({ format, debug: true });
      assert.equal(printError(rt, out, "login", new DOMException("aborted", "AbortError")), 130);
      assert.equal(rt.out.text() + rt.err.text(), "");
    }
  });
});
