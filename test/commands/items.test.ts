import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addToMap, itemCommands, removeFromMap } from "../../src/commands/items.ts";
import type {
  ApiAddResult,
  ApiCandidate,
  ApiNewItem,
  ApiRemoveResult,
  ApiResolved,
  ApiResolveQuery,
} from "../../src/contract/client-api.ts";
import { DiasError } from "../../src/core/errors.ts";
import type { ApiClient, CommandInput, PickOption } from "../../src/core/types.ts";
import { fakeContext, fakeMap, fakeOutput, fakeRuntime, ME, memoryConfig, NO_PROMPTS } from "../helpers.ts";
import type { ContextParts } from "../helpers.ts";

const MAP = fakeMap();
const ITEM_ID = "44444444-4444-4444-8444-444444444444";
const LIMITED = () => new DiasError("rate_limited", "Too many requests", { retryAfter: 240 });

const inputOf = (item: ApiNewItem) => ("spot" in item ? item.spot.name : item.ref);
const title = (ref: string) => {
  const slug = ref.slice(ref.indexOf("/") + 1);
  return slug.charAt(0).toUpperCase() + slug.slice(1);
};

type AddBody = { items: ApiNewItem[]; dry_run?: boolean };

/** Records every request; `answers` overrides the result of an input. */
function adder(answers: Record<string, Partial<ApiAddResult>> = {}, failAt?: { call: number; error: Error }) {
  const calls: AddBody[] = [];
  const addItems: ApiClient["addItems"] = async (id, body) => {
    calls.push(body);
    if (failAt && calls.length === failAt.call) throw failAt.error;
    const items = body.items.map((item): ApiAddResult => {
      const input = inputOf(item);
      const ref = "ref" in item ? item.ref : `spot/${ITEM_ID}`;
      const name = "spot" in item ? input : title(input);
      return { input, status: "added", ref, name, item_id: body.dry_run ? null : ITEM_ID, ...answers[input] };
    });
    const count = (status: string) => items.filter((item) => item.status === status).length;
    const [added, already] = [count("added"), count("already_on_map")];
    return {
      map: { id, ref: MAP.ref },
      dry_run: body.dry_run === true,
      items,
      summary: { added, already, failed: items.length - added - already },
    };
  };
  return { calls, addItems };
}

const place = (ref: string, name: string, subtitle: string): ApiCandidate => ({
  ref,
  id: ITEM_ID,
  kind: "catalog",
  type: "city",
  name,
  name_local: null,
  subtitle,
  country: "US",
  parents: [],
  code: null,
  point: { lat: 1, lng: 2 },
  score: 1,
  on_map: false,
});

const KYOTO = place("city/kyoto", "Kyoto", "Japan");
const SPRINGFIELDS = [place("city/springfield-il", "Springfield", "Illinois"), place("city/springfield-oh", "Springfield", "Ohio")];

/** Knows Kyoto and two Springfields; anything else is unknown. */
const resolve: ApiClient["resolve"] = async ({ queries }) => ({
  results: queries.map(({ q }): ApiResolved => {
    const base = { q, confidence: null, alternatives: [], more: false };
    if (q === "Kyoto") return { ...base, status: "matched", confidence: "exact", best: KYOTO };
    if (q === "Springfield") return { ...base, status: "ambiguous", best: SPRINGFIELDS[0]!, alternatives: SPRINGFIELDS.slice(1) };
    if (q === "Slow") return { ...base, status: "none", best: null, timed_out: true };
    return { ...base, status: "none", best: null };
  }),
  limits: { per_call: 25, remaining_today: 900 },
});

function run(name: string, input: Partial<CommandInput>, parts: ContextParts = {}) {
  const command = itemCommands.find((def) => def.path.join(" ") === name);
  assert.ok(command);
  const config = memoryConfig();
  config.setFocus("https://dias.travel", ME.id, { map_id: MAP.id, ref: MAP.ref, title: MAP.title });
  const ctx = fakeContext({ config, ...parts, api: { map: async () => MAP, resolve, ...parts.api } });
  return command.run(ctx, { args: [], flags: {}, ...input });
}

const terminal = (pick: (title: string, options: PickOption[]) => Promise<number | null>): ContextParts => {
  const rt = fakeRuntime({ tty: true });
  return { rt, out: fakeOutput(rt, "text", true), prompter: { ...NO_PROMPTS, pick } };
};

const fails = (code: string, message: string, hint?: string) => (error: unknown) => {
  assert.ok(error instanceof DiasError, String(error));
  assert.equal(error.code, code);
  assert.equal(error.message, message);
  if (hint !== undefined) assert.equal(error.hint, hint);
  return true;
};

interface AddData {
  items: { input: string; status: string; ref: string | null; name: string | null }[];
  summary: Record<string, number>;
  retry_after?: number;
}
const statuses = (data: unknown) => (data as AddData).items.map(({ input, status }) => [input, status]);

const refs = (n: number) => Array.from({ length: n }, (_, i): ApiNewItem => ({ ref: `city/c${i}` }));
const spots = (n: number) => Array.from({ length: n }, (_, i): ApiNewItem => ({ spot: { name: `Spot ${i}`, lat: 1, lng: 2 } }));

describe("addToMap", () => {
  it("sends 30 refs as 25 and 5, in order, with one merged summary", async () => {
    const { calls, addItems } = adder({ "city/c3": { status: "already_on_map" }, "city/c29": { status: "not_found" } });
    const ctx = fakeContext({ api: { addItems } });
    const { data, unsent } = await addToMap(ctx, MAP, refs(30));
    assert.deepEqual(calls.map((call) => call.items.length), [25, 5]);
    assert.deepEqual(data.items.map(({ input }) => input), refs(30).map(inputOf));
    assert.deepEqual(data.summary, { added: 28, already: 1, failed: 1 });
    assert.deepEqual(data.map, { id: MAP.id, ref: MAP.ref });
    assert.deepEqual(unsent, []);
    assert.equal(ctx.rt.err.text(), "Adding 30 places to Japan Trip…\n");
    assert.ok(calls.every((call) => !("dry_run" in call)));
  });

  it("never sends more than 10 spots or open-data refs at once, and sends every item once", async () => {
    const { calls, addItems } = adder();
    const items = [...spots(12), { ref: "overture/a" }, { ref: "wikidata/Q1" }, ...refs(20)];
    await addToMap(fakeContext({ api: { addItems } }), MAP, items);
    const heavy = (item: ApiNewItem) => "spot" in item || /^(overture|wikidata)\//.test(item.ref);
    for (const call of calls) {
      assert.ok(call.items.length <= 25);
      assert.ok(call.items.filter(heavy).length <= 10);
    }
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.flatMap((call) => call.items.map(inputOf)).sort(), items.map(inputOf).sort());
  });

  it("returns the rest when a later request hits the rate limit", async () => {
    const { calls, addItems } = adder({}, { call: 2, error: LIMITED() });
    const { data, unsent, retryAfter } = await addToMap(fakeContext({ api: { addItems } }), MAP, refs(60));
    assert.equal(calls.length, 2);
    assert.equal(data.items.length, 25);
    assert.deepEqual(unsent, refs(60).slice(25));
    assert.equal(retryAfter, 240);
  });

  it("throws when the first request hits it", async () => {
    const { addItems } = adder({}, { call: 1, error: LIMITED() });
    await assert.rejects(addToMap(fakeContext({ api: { addItems } }), MAP, refs(30)), { code: "rate_limited" });
  });

  it("says what was already written when a later request fails another way", async () => {
    const { addItems } = adder({}, { call: 2, error: new DiasError("network", "No connection", { hint: "Try: again" }) });
    const ctx = fakeContext({ api: { addItems } });
    await assert.rejects(addToMap(ctx, MAP, refs(30)), (error: unknown) => {
      fails("network", "No connection", "Try: again")(error);
      assert.equal(((error as DiasError).details?.partial as { items: unknown[] }).items.length, 25);
      return true;
    });
    assert.match(ctx.rt.err.text(), /Stopped part of the way: 25 of 30 places were sent/);
  });
});

describe("add", () => {
  it("needs a map before it looks anything up", async () => {
    const calls: string[] = [];
    const api = {
      resolve: async () => {
        calls.push("resolve");
        throw new Error("resolve was called");
      },
    };
    await assert.rejects(run("add", { args: ["Kyoto"] }, { config: memoryConfig(), api }), { code: "no_focused_map" });
    assert.deepEqual(calls, []);
  });

  it("adds a ref", async () => {
    const { calls, addItems } = adder();
    const { data, message, lines, exitCode } = await run("add", { args: ["city/kyoto"] }, { api: { addItems } });
    assert.deepEqual(calls, [{ items: [{ ref: "city/kyoto" }] }]);
    assert.deepEqual(data, {
      map: { id: MAP.id, ref: MAP.ref, title: MAP.title },
      dry_run: false,
      items: [{ input: "city/kyoto", status: "added", ref: "city/kyoto", name: "Kyoto", item_id: ITEM_ID }],
      summary: { added: 1, already: 0, failed: 0, unresolved: 0, unsent: 0 },
    });
    assert.equal(message, "Kyoto added to Japan Trip");
    assert.deepEqual(lines, ["✦ Kyoto added to Japan Trip"]);
    assert.equal(exitCode, 0);
  });

  it("adds a name with one match, looked up against the map", async () => {
    const { calls, addItems } = adder();
    let asked: { map_id?: string; queries: ApiResolveQuery[] } | undefined;
    const api = { addItems, resolve: (body: { map_id?: string; queries: ApiResolveQuery[] }) => ((asked = body), resolve(body)) };
    const { data } = await run("add", { args: ["Kyoto"], flags: { country: "jp" } }, { api });
    assert.deepEqual(asked, { map_id: MAP.id, queries: [{ q: "Kyoto", country: "JP" }] });
    assert.deepEqual(calls[0]?.items, [{ ref: "city/kyoto" }]);
    assert.deepEqual(statuses(data), [["Kyoto", "added"]]);
  });

  it("adds nothing when a name is unclear", async () => {
    const { calls, addItems } = adder();
    await assert.rejects(run("add", { args: ["Kyoto", "Springfield"] }, { api: { addItems } }), (error: unknown) => {
      fails("ambiguous", '2 places match "Springfield"', "Add by ref, or narrow with --country or --type")(error);
      const candidates = [
        { ref: "city/springfield-il", name: "Springfield", type: "city", detail: "Illinois", on_map: false },
        { ref: "city/springfield-oh", name: "Springfield", type: "city", detail: "Ohio", on_map: false },
      ];
      assert.deepEqual((error as DiasError).details, {
        candidates,
        unresolved: [{ q: "Springfield", status: "ambiguous", candidates }],
      });
      return true;
    });
    await assert.rejects(
      run("add", { args: ["Atlantis"] }, { api: { addItems } }),
      fails("no_match", 'No place matches "Atlantis"', 'Try: dias add spot "Atlantis" --at <lat,lng>'),
    );
    await assert.rejects(
      run("add", { args: ["Kyoto", "Springfield", "Atlantis"] }, { api: { addItems } }),
      fails("ambiguous", "2 of 3 need a choice", "Add by ref, or pass --continue-on-error to add the clear ones"),
    );
    // A lookup that ran out of time doesn't mean the place is unknown.
    await assert.rejects(run("add", { args: ["Slow"] }, { api: { addItems } }), { code: "unavailable" });
    assert.equal(calls.length, 0);
  });

  it("adds the clear ones with --continue-on-error", async () => {
    const { calls, addItems } = adder();
    const { data, message, lines, exitCode } = await run(
      "add",
      { args: ["Springfield", "Kyoto", "Atlantis"], flags: { "continue-on-error": true } },
      { api: { addItems } },
    );
    assert.deepEqual(calls[0]?.items, [{ ref: "city/kyoto" }]);
    assert.deepEqual(statuses(data), [
      ["Springfield", "ambiguous"],
      ["Kyoto", "added"],
      ["Atlantis", "no_match"],
    ]);
    assert.equal(message, "1 added · 2 need a choice");
    assert.deepEqual(lines, ["✦ 1 added · 2 need a choice", "Springfield: needs a choice", "Atlantis: no match"]);
    assert.equal(exitCode, 7);
  });

  it("asks on a terminal, and adds the pick", async () => {
    const { calls, addItems } = adder();
    const asked: unknown[] = [];
    const parts = terminal(async (question, options) => (asked.push(question, options), 1));
    const { data, exitCode } = await run("add", { args: ["Springfield"] }, { ...parts, api: { addItems } });
    assert.deepEqual(asked, [
      '2 places match "Springfield"',
      [{ label: "Springfield", detail: "Illinois" }, { label: "Springfield", detail: "Ohio" }, { label: "Skip" }],
    ]);
    assert.deepEqual(calls[0]?.items, [{ ref: "city/springfield-oh" }]);
    assert.deepEqual(statuses(data), [["Springfield", "added"]]);
    assert.equal(exitCode, 0);
  });

  it("adds nothing after a skip or a cancel", async () => {
    const { calls, addItems } = adder();
    for (const answer of [2, null])
      await assert.rejects(run("add", { args: ["Kyoto", "Springfield"] }, { ...terminal(async () => answer), api: { addItems } }), {
        code: "ambiguous",
      });
    assert.equal(calls.length, 0);
  });

  it("doesn't ask when an unknown name already stops the add", async () => {
    const parts = terminal(async () => assert.fail("pick was called"));
    await assert.rejects(run("add", { args: ["Springfield", "Atlantis"] }, parts), { code: "ambiguous" });
  });

  it("says a place is already there, without a star", async () => {
    const { addItems } = adder({ "city/kyoto": { status: "already_on_map" } });
    const { message, lines, exitCode } = await run("add", { args: ["city/kyoto"] }, { api: { addItems } });
    assert.equal(message, "Kyoto is already on Japan Trip");
    assert.deepEqual(lines, ["Kyoto is already on Japan Trip"]);
    assert.equal(exitCode, 0);
  });

  it("counts a batch, and says what failed", async () => {
    const { addItems } = adder({
      "city/nara": { status: "already_on_map" },
      "city/nope": { status: "not_found", name: null, ref: null },
      "city/bad": { status: "failed", error: { code: "server_error", message: "Couldn't \u001b[31madd it" } },
    });
    const { data, message, lines, exitCode } = await run(
      "add",
      { args: ["city/kyoto", "city/osaka", "city/nara", "city/nope", "city/bad"] },
      { api: { addItems } },
    );
    assert.equal(message, "2 added · 1 already on Japan Trip · 2 failed");
    assert.deepEqual(lines?.slice(1), ["city/nope: not found", "city/bad: Couldn't add it"]);
    assert.deepEqual((data as AddData).summary, { added: 2, already: 1, failed: 2, unresolved: 0, unsent: 0 });
    assert.equal(exitCode, 7);
  });

  it("speaks of a dry run as one", async () => {
    const { calls, addItems } = adder({ "city/nara": { status: "already_on_map" } });
    const dry = (args: string[]) => run("add", { args, flags: { "dry-run": true } }, { api: { addItems } });
    assert.equal((await dry(["city/kyoto"])).message, "Would add Kyoto to Japan Trip");
    assert.equal((await dry(["city/kyoto", "city/osaka", "city/nara"])).message, "Would add 2 · 1 already on Japan Trip");
    assert.ok(calls.every((call) => call.dry_run === true));
  });

  it("sets allow_duplicate on every item", async () => {
    const { calls, addItems } = adder();
    await run("add", { args: ["city/nara", "Kyoto"], flags: { "allow-duplicate": true } }, { api: { addItems } });
    assert.deepEqual(calls[0]?.items, [
      { ref: "city/nara", allow_duplicate: true },
      { ref: "city/kyoto", allow_duplicate: true },
    ]);
  });

  it("keeps the order given when spots are held back for a later request", async () => {
    const rt = fakeRuntime();
    const spot = (i: number) => `{"spot":{"name":"Spot ${i}","lat":1,"lng":2}}`;
    const given = [...Array.from({ length: 12 }, (_, i) => spot(i)), "city/last"];
    rt.in.end(given.join("\n"));
    const { calls, addItems } = adder({ "Spot 11": { status: "already_on_map" } });
    const { data } = await run("add", { args: ["-"] }, { rt, api: { addItems } });
    assert.deepEqual(calls.map((call) => call.items.length), [11, 2]);
    const { items } = data as AddData;
    assert.deepEqual(items.map(({ input }) => input), given);
    assert.deepEqual(items.map(({ name }) => name), [...Array.from({ length: 12 }, (_, i) => `Spot ${i}`), "Last"]);
    assert.equal(items[11]?.status, "already_on_map");
  });

  it("reports what the rate limit kept back", async () => {
    const { addItems } = adder({}, { call: 2, error: LIMITED() });
    const { data, message, lines, exitCode } = await run("add", { args: refs(27).map(inputOf) }, { api: { addItems } });
    assert.equal(message, "25 added · 2 not sent");
    assert.deepEqual(lines?.slice(1), [
      "city/c25: not sent, try again in 4 min",
      "city/c26: not sent, try again in 4 min",
    ]);
    assert.equal((data as AddData).retry_after, 240);
    assert.equal(exitCode, 7);
    const first = adder({}, { call: 1, error: LIMITED() });
    await assert.rejects(run("add", { args: ["city/kyoto"] }, { api: { addItems: first.addItems } }), { code: "rate_limited" });
  });

  it("adds what was looked up when the lookups are cut off", async () => {
    const { calls, addItems } = adder();
    let lookups = 0;
    const limited: ApiClient["resolve"] = async (body) => {
      if (++lookups === 2) throw LIMITED();
      return resolve(body);
    };
    const args = Array.from({ length: 27 }, () => "Kyoto");
    const { data, message, exitCode } = await run("add", { args }, { api: { addItems, resolve: limited } });
    assert.equal(calls[0]?.items.length, 25);
    assert.equal(message, "25 added · 2 not sent");
    assert.equal((data as AddData).retry_after, 240);
    assert.equal(exitCode, 7);
  });
});

describe("add spot", () => {
  it("adds one spot", async () => {
    const { calls, addItems } = adder();
    const flags = { at: "35.6604,139.7005", category: "food_drink", address: "Shibuya" };
    const { data, message, exitCode } = await run("add spot", { args: ["Blue", "Bottle"], flags }, { api: { addItems } });
    assert.deepEqual(calls, [
      { items: [{ spot: { name: "Blue Bottle", lat: 35.6604, lng: 139.7005, category: "food_drink", address: "Shibuya" } }] },
    ]);
    assert.equal(message, "Blue Bottle added to Japan Trip");
    assert.equal((data as { item: { status: string } }).item.status, "added");
    assert.equal(exitCode, 0);
  });

  it("checks its input before anything else", async () => {
    const at = "35.6604,139.7005";
    await assert.rejects(
      run("add spot", { args: ["Blue Bottle"] }),
      fails("usage", "Missing --at", 'Try: dias add spot "Blue Bottle" --at 35.6604,139.7005'),
    );
    await assert.rejects(run("add spot", { args: ["A"], flags: { at: "1" } }), fails("usage", "--at must be <lat,lng>, like 35.01,135.77"));
    for (const [args, flags] of [
      [[" "], { at }],
      [["x".repeat(121)], { at }],
      [["A"], { at, category: "cafe" }],
      [["A"], { at, address: "x".repeat(301) }],
    ] as const)
      await assert.rejects(run("add spot", { args: [...args], flags }), { code: "usage" });
  });
});

describe("remove", () => {
  function remover(answers: Record<string, Partial<ApiRemoveResult>> = {}, failAt?: number) {
    const calls: { items: string[]; dry_run?: boolean }[] = [];
    const removeItems: ApiClient["removeItems"] = async (id, body) => {
      calls.push(body);
      if (calls.length === failAt) throw LIMITED();
      const items = body.items.map(
        (input): ApiRemoveResult => ({ input, status: "removed", ref: input, name: title(input), item_id: ITEM_ID, ...answers[input] }),
      );
      const removed = items.filter((item) => item.status === "removed").length;
      return {
        map: { id, ref: MAP.ref },
        dry_run: body.dry_run === true,
        items,
        summary: { removed, failed: items.length - removed },
      };
    };
    return { calls, removeItems };
  }

  it("removes by ref and by check-in id", async () => {
    const { calls, removeItems } = remover();
    const one = await run("remove", { args: ["city/Kyoto"] }, { api: { removeItems } });
    assert.equal(one.message, "Kyoto removed from Japan Trip");
    assert.deepEqual(one.lines, ["✦ Kyoto removed from Japan Trip"]);
    assert.equal(one.exitCode, 0);
    await run("remove", { args: [ITEM_ID] }, { api: { removeItems } });
    assert.deepEqual(calls, [{ items: ["city/kyoto"] }, { items: [ITEM_ID] }]);
    const dry = await run("remove", { args: ["city/kyoto"], flags: { "dry-run": true } }, { api: { removeItems } });
    assert.equal(dry.message, "Would remove Kyoto from Japan Trip");
    assert.equal(calls[2]?.dry_run, true);
  });

  it("says how to remove one of several check-ins", async () => {
    const { removeItems } = remover({
      "city/nara": {
        status: "failed",
        error: { code: "ambiguous", message: "Several check-ins fit" },
        item_ids: [ITEM_ID, "b", "c"],
      },
    });
    const { data, message, lines, exitCode } = await run("remove", { args: ["city/kyoto", "city/nara"] }, { api: { removeItems } });
    assert.equal(message, "1 removed · 1 failed");
    assert.deepEqual(lines, [
      "✦ 1 removed · 1 failed",
      `city/nara: on the map 3 times. Remove one by id: dias remove ${ITEM_ID}`,
    ]);
    assert.deepEqual((data as AddData).summary, { removed: 1, failed: 1, unsent: 0 });
    assert.equal(exitCode, 7);
  });

  it("refuses a name", async () => {
    await assert.rejects(
      run("remove", { args: ["city/kyoto", "Kyoto"] }),
      fails("invalid_ref", '"Kyoto" is not a ref or a check-in id', "Run: dias map show"),
    );
  });

  it("returns the rest when a later request hits the rate limit", async () => {
    const args = refs(30).map(inputOf);
    const { calls, removeItems } = remover({}, 2);
    const outcome = await removeFromMap(fakeContext({ api: { removeItems } }), MAP, args);
    assert.equal(calls.length, 2);
    assert.deepEqual(outcome.unsent, args.slice(25));
    assert.equal(outcome.retryAfter, 240);
    const { data, message, exitCode } = await run("remove", { args }, { api: { removeItems: remover({}, 2).removeItems } });
    assert.equal(message, "25 removed · 5 not sent");
    assert.deepEqual((data as AddData).summary, { removed: 25, failed: 0, unsent: 5 });
    assert.equal(exitCode, 7);
  });
});

it("describes every command within the limits", () => {
  for (const command of itemCommands) {
    assert.ok(command.summary.length < 60 && !command.summary.endsWith("."), command.path.join(" "));
    assert.ok((command.examples?.length ?? 0) >= 1);
  }
});
