import assert from "node:assert/strict";
import { test } from "node:test";
import type { Runtime } from "../../src/core/types.ts";
import { loggedFetch } from "../../src/runtime/verbose.ts";

function setup(fetch: Runtime["fetch"]) {
  const lines: string[] = [];
  let clock = 0;
  return { lines, fetch: loggedFetch({ fetch, now: () => (clock += 40) }, (line) => void lines.push(line)) };
}

const SECRET = "dias_pat_secret";
const request = { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: `{"token":"${SECRET}"}` };

test("one line per request: method, path, status, time and request id", async () => {
  const { lines, fetch } = setup(async () => new Response(SECRET, { status: 201, headers: { "x-vercel-id": "sfo1::pdx1::abc-1" } }));
  const response = await fetch(`https://dias.travel/api/v1/items?q=${SECRET}`, request);
  // The body is still there for whoever asked.
  assert.equal(await response.text(), SECRET);
  assert.deepEqual(lines, ["POST /api/v1/items 201 40 ms sfo1::pdx1::abc-1"]);
});

test("no request id, or one that is not plain text, is left out", async () => {
  const { lines, fetch } = setup(async (input) =>
    String(input).endsWith("odd") ? new Response("", { headers: { "x-request-id": "a b" } }) : new Response(""),
  );
  await fetch("https://dias.travel/none");
  await fetch("https://dias.travel/odd");
  assert.deepEqual(lines, ["GET /none 200 40 ms", "GET /odd 200 40 ms"]);
});

test("a request without an answer is reported and still fails", async () => {
  const { lines, fetch } = setup(async () => {
    throw new TypeError(`bad header ${SECRET}`);
  });
  await assert.rejects(fetch("https://dias.travel/api/v1/me", request), TypeError);
  await assert.rejects(fetch("https://dias.travel/api/v1/me", { signal: AbortSignal.abort() }), TypeError);
  assert.deepEqual(lines, ["POST /api/v1/me failed 40 ms", "GET /api/v1/me timed out 40 ms"]);
});
