import assert from "node:assert/strict";
import { test } from "node:test";
import { rateLimited, waitText } from "../../src/core/limits.ts";

test("waitText: seconds, then minutes, then hours, always rounded up", () => {
  const cases: [number, string][] = [
    [0, "1 s"],
    [0.2, "1 s"],
    [11.2, "12 s"],
    [60, "60 s"],
    [89, "89 s"],
    [89.5, "2 min"],
    [90, "2 min"],
    [120, "2 min"],
    [121, "3 min"],
    [240, "4 min"],
    [5_340, "89 min"],
    [5_341, "1 h 30 min"],
    [5_400, "1 h 30 min"],
    [7_199, "2 h"],
    [7_200, "2 h"],
    [7_201, "2 h 1 min"],
    [34_200, "9 h 30 min"],
    [86_400, "24 h"],
  ];
  for (const [seconds, text] of cases) assert.equal(waitText(seconds), text, String(seconds));
});

test("rateLimited: the message, else the hint, else a sentence true for any limit", () => {
  const both = rateLimited({ message: "Why.", hint: "Why, again.", retryAfter: 240 });
  assert.deepEqual(
    [both.code, both.message, both.hint, both.retryAfter, both.status],
    ["rate_limited", "Why.", "Try again in 4 min.", 240, 429],
  );
  const hintOnly = rateLimited({ hint: "Why, again.", retryAfter: 240 });
  assert.deepEqual([hintOnly.message, hintOnly.hint], ["Why, again.", "Try again in 4 min."]);
  const nothing = rateLimited({});
  assert.deepEqual([nothing.message, nothing.hint], ["Dias is limiting requests right now.", undefined]);
});
