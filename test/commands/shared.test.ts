import assert from "node:assert/strict";
import { test } from "node:test";
import { currentIdentity, forgetIdentity, joinDot, plural, retryText } from "../../src/commands/shared.ts";
import { DiasError } from "../../src/core/errors.ts";
import { fakeContext, ME } from "../helpers.ts";

test("plural", () => {
  assert.deepEqual([0, 1, 12].map((n) => plural(n, "place")), ["0 places", "1 place", "12 places"]);
});

test("retryText", () => {
  assert.deepEqual([12, 11.2, 59, 60, 61, 240].map(retryText), ["12 s", "12 s", "59 s", "1 min", "2 min", "4 min"]);
});

test("joinDot skips empty parts", () => {
  assert.equal(joinDot(["6 added", "", "1 already on Japan Trip"]), "6 added · 1 already on Japan Trip");
  assert.equal(joinDot([]), "");
});

test("currentIdentity prefers the stored member", async () => {
  assert.deepEqual(await currentIdentity(fakeContext()), ME);
});

test("currentIdentity asks the server once per context", async () => {
  let calls = 0;
  const context = () =>
    fakeContext({
      session: { storedIdentity: async () => null },
      api: {
        me: async () => {
          calls++;
          return ME;
        },
      },
    });
  const ctx = context();
  await Promise.all([currentIdentity(ctx), currentIdentity(ctx)]);
  assert.equal(calls, 1);
  await currentIdentity(context());
  assert.equal(calls, 2);
  forgetIdentity(ctx);
  await currentIdentity(ctx);
  assert.equal(calls, 3);
});

test("a failed lookup is retried", async () => {
  let calls = 0;
  const ctx = fakeContext({
    session: { storedIdentity: async () => null },
    api: {
      me: async () => {
        if (++calls === 1) throw new DiasError("network", "offline");
        return ME;
      },
    },
  });
  await assert.rejects(currentIdentity(ctx), { code: "network" });
  assert.deepEqual(await currentIdentity(ctx), ME);
});
