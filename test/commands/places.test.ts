import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { candidateRow, placeCommands, resolveNames } from "../../src/commands/places.ts";
import type {
  ApiCandidate,
  ApiExternalCandidate,
  ApiResolveData,
  ApiResolved,
  ApiResolveQuery,
} from "../../src/contract/client-api.ts";
import { DiasError } from "../../src/core/errors.ts";
import type { CommandInput, SearchParams } from "../../src/core/types.ts";
import { createStyle } from "../../src/output/style.ts";
import { fakeContext, fakeMap, ME, memoryConfig } from "../helpers.ts";
import type { ContextParts } from "../helpers.ts";

const SERVER = "https://dias.travel";

function place(name: string, overrides: Partial<ApiCandidate> = {}): ApiCandidate {
  return {
    ref: `city/${name.toLowerCase()}`,
    id: "33333333-3333-4333-8333-333333333333",
    kind: "catalog",
    type: "city",
    name,
    name_local: null,
    subtitle: "Japan",
    country: "JP",
    parents: [],
    code: null,
    point: { lat: 35, lng: 135 },
    score: 1,
    on_map: null,
    ...overrides,
  };
}

function external(name: string, overrides: Partial<ApiExternalCandidate> = {}): ApiExternalCandidate {
  return {
    kind: "external",
    provider_ref: "overture/abc",
    name,
    name_local: null,
    category: "cafe",
    locality: "Oakland",
    region: "California",
    country: "US",
    point: { lat: 37.8, lng: -122.2 },
    score: 0.5,
    on_map: null,
    ...overrides,
  };
}

function resolved(q: string, overrides: Partial<ApiResolved> = {}): ApiResolved {
  return { q, status: "matched", confidence: "exact", best: place(q), alternatives: [], more: false, ...overrides };
}

const NONE = { status: "none", confidence: null, best: null } as const;

const answer = (results: ApiResolved[], rest: Partial<ApiResolveData> = {}): ApiResolveData => ({
  results,
  limits: { per_call: 25, remaining_today: 900 },
  ...rest,
});

function run(name: string, input: Partial<CommandInput>, parts: ContextParts = {}) {
  const command = placeCommands.find((def) => def.path.join(" ") === name);
  assert.ok(command);
  const ctx = fakeContext(parts);
  return { ctx, result: command.run(ctx, { args: [], flags: {}, ...input }) };
}

function focused() {
  const config = memoryConfig();
  const map = fakeMap();
  config.setFocus(SERVER, ME.id, { map_id: map.id, ref: map.ref, title: map.title });
  return config;
}

describe("candidateRow", () => {
  const style = createStyle(0);
  it("shows a different local name, and falls back on type and country", () => {
    assert.deepEqual(candidateRow(style, place("Kyoto", { name_local: "京都市" })), {
      label: "Kyoto (京都市)",
      detail: "Japan",
      ref: "city/kyoto",
    });
    assert.equal(candidateRow(style, place("Kyoto", { name_local: "Kyoto" })).label, "Kyoto");
    assert.equal(candidateRow(style, place("Kyoto", { subtitle: null })).detail, "city · JP");
  });
  it("describes an open-data place by what is known", () => {
    assert.deepEqual(candidateRow(style, external("Joe's")), {
      label: "Joe's",
      detail: "cafe · Oakland · California",
      ref: "overture/abc",
    });
    assert.equal(candidateRow(style, external("Joe's", { locality: null, region: null })).detail, "cafe · US");
  });
});

describe("search", () => {
  it("sends the query and hints, and lists the places", async () => {
    let sent: SearchParams | undefined;
    const results = [place("Kyoto"), place("Kyotango")];
    const { result } = run(
      "search",
      { args: ["kyo", "to"], flags: { type: "city", country: "jp", limit: "3" } },
      { api: { search: async (params) => ((sent = params), { results }) } },
    );
    const { data, message, lines, rows, exitCode } = await result;
    assert.deepEqual(sent, { q: "kyo to", type: ["city"], country: "JP", limit: 3 });
    assert.deepEqual(data, { query: "kyo to", results });
    assert.equal(message, '2 places match "kyo to"');
    assert.deepEqual(lines, ["Kyoto     Japan  city/kyoto", "Kyotango  Japan  city/kyotango"]);
    assert.deepEqual(rows, results);
    assert.equal(exitCode ?? 0, 0);
  });

  it("puts open-data places under their own heading, with the attribution last", async () => {
    const found = { results: [place("Kyoto")], external: [external("Kyoto Cafe")], attribution: "© Overture" };
    const { result } = run("search", { args: ["kyoto"], flags: { "include-external": true } }, { api: { search: async () => found } });
    const { message, lines, rows } = await result;
    assert.equal(message, '2 places match "kyoto"');
    assert.deepEqual(lines, [
      "Kyoto       Japan                        city/kyoto",
      "",
      "More places",
      "Kyoto Cafe  cafe · Oakland · California  overture/abc",
      "© Overture",
    ]);
    assert.equal(rows?.length, 2);
  });

  it("succeeds with nothing found, and suggests open data once", async () => {
    const api = { search: async () => ({ results: [] }) };
    const first = await run("search", { args: ["zzyzx"] }, { api }).result;
    assert.equal(first.message, 'No place matches "zzyzx"');
    assert.deepEqual(first.lines, ['No place matches "zzyzx"', 'Try: dias search "zzyzx" --include-external']);
    assert.equal(first.exitCode ?? 0, 0);
    const second = await run("search", { args: ["zzyzx"], flags: { "include-external": true } }, { api }).result;
    assert.deepEqual(second.lines, ['No place matches "zzyzx"']);
  });

  it("uses the singular for one place, and cleans what it prints", async () => {
    const evil = place("Kyoto", { name: "Ky\u001b[2Joto\u0007", subtitle: "Ja\u001b]0;x\u0007pan", ref: "city/ky\u001boto" });
    const { message, lines } = await run("search", { args: ["kyoto"] }, { api: { search: async () => ({ results: [evil] }) } }).result;
    assert.equal(message, '1 place matches "kyoto"');
    assert.equal(lines?.[0], "Kyoto  Japan  city/ky oto");
  });

  it("cuts long names but never the ref", async () => {
    const long = place("Kyoto", { name: "K".repeat(120), subtitle: "J".repeat(120) });
    const { lines } = await run("search", { args: ["kyoto"] }, { api: { search: async () => ({ results: [long] }) } }).result;
    const [line = ""] = lines ?? [];
    assert.ok(createStyle(0).width(line) <= 80, line);
    assert.ok(line.endsWith("  city/kyoto"));
  });

  it("checks the query and the limit before asking the server", async () => {
    await assert.rejects(run("search", { args: ["k"] }).result, { code: "usage" });
    for (const limit of ["0", "11", "x", "2.5"])
      await assert.rejects(run("search", { args: ["kyoto"], flags: { limit } }).result, { code: "usage" });
  });
});

describe("resolve", () => {
  it("reports each status, without a map when none is in focus", async () => {
    let body: { map_id?: string; queries: ApiResolveQuery[] } | undefined;
    const results = [
      resolved("Kyoto"),
      resolved("Springfield", {
        status: "ambiguous",
        best: place("Springfield", { subtitle: "Illinois", ref: "city/springfield-il" }),
        alternatives: [place("Springfield", { subtitle: "Ohio", ref: "city/springfield-oh" })],
      }),
      resolved("Nowhere", NONE),
      resolved("Slow", { ...NONE, timed_out: true }),
      resolved("Nara"),
    ];
    const { result } = run(
      "resolve",
      { args: ["Kyoto", "Springfield", "Nowhere", "Slow", "Nara"], flags: { country: "US" } },
      { api: { resolve: async (sent) => ((body = sent), answer(results)) } },
    );
    const { data, message, lines, rows, exitCode } = await result;
    assert.ok(body && !("map_id" in body));
    assert.deepEqual(body.queries[0], { q: "Kyoto", country: "US" });
    assert.deepEqual(data, { results, limits: { remaining_today: 900 } });
    assert.equal(message, "2 matched · 1 needs a choice · 2 no match");
    assert.deepEqual(lines, [
      "✦ Kyoto  Japan  city/kyoto",
      "Springfield  needs a choice",
      "  Springfield  Illinois  city/springfield-il",
      "  Springfield  Ohio      city/springfield-oh",
      "Nowhere  no match",
      "Slow  timed out, ask again",
      "✦ Nara   Japan  city/nara",
    ]);
    assert.deepEqual(rows, results);
    assert.equal(exitCode, 0);
  });

  it("asks about the focused map and marks what is on it", async () => {
    const map = fakeMap();
    let mapId: string | undefined;
    const { result } = run(
      "resolve",
      { args: ["Kyoto"] },
      {
        config: focused(),
        api: {
          map: async () => map,
          resolve: async (body) => ((mapId = body.map_id), answer([resolved("Kyoto", { best: place("Kyoto", { on_map: true }) })])),
        },
      },
    );
    const { data, lines } = await result;
    assert.equal(mapId, map.id);
    assert.deepEqual((data as { map: unknown }).map, { id: map.id, ref: map.ref });
    assert.deepEqual(lines, ["✦ Kyoto  Japan  city/kyoto  on map"]);
  });

  it("fails when --map names no map", async () => {
    const { result } = run("resolve", { args: ["Kyoto"] }, { globals: { map: "nope" }, api: { maps: async () => [] } });
    await assert.rejects(result, { code: "not_found" });
  });

  it("shows the attribution with open-data places", async () => {
    const one = resolved("Joe's", { status: "ambiguous", best: external("Joe's") });
    const { result } = run("resolve", { args: ["Joe's"] }, { api: { resolve: async () => answer([one], { attribution: "© Overture" }) } });
    const { data, lines } = await result;
    assert.equal((data as { attribution: string }).attribution, "© Overture");
    assert.equal(lines?.at(-1), "© Overture");
  });

  it("refuses ref and spot lines", async () => {
    const { ctx, result } = run("resolve", { args: ["-"] });
    ctx.rt.in.end('{"ref":"city/kyoto"}');
    await assert.rejects(result, { code: "usage" });
  });

  const names = Array.from({ length: 60 }, (_, i) => `Place ${i}`);

  it("looks up 60 names in three calls", async () => {
    const sizes: number[] = [];
    const { ctx, result } = run(
      "resolve",
      { args: names },
      {
        api: {
          resolve: async ({ queries }) => {
            sizes.push(queries.length);
            return answer(queries.map(({ q }) => resolved(q)));
          },
        },
      },
    );
    const { data } = await result;
    assert.deepEqual(sizes, [25, 25, 10]);
    assert.deepEqual((data as { results: ApiResolved[] }).results.map(({ q }) => q), names);
    assert.equal(ctx.rt.err.text(), "Looking up 60 places…\n");
  });

  it("keeps what was found when the rate limit cuts in", async () => {
    let calls = 0;
    const resolve = async ({ queries }: { queries: ApiResolveQuery[] }) => {
      if (++calls === 2) throw new DiasError("rate_limited", "Too many requests", { retryAfter: 40 });
      return answer(queries.map(({ q }) => resolved(q)));
    };
    const { data, message, lines, exitCode } = await run("resolve", { args: names }, { api: { resolve } }).result;
    const { results, unsent, retry_after } = data as { results: unknown[]; unsent: string[]; retry_after: number };
    assert.equal(calls, 2);
    assert.equal(results.length, 25);
    assert.deepEqual(unsent, names.slice(25));
    assert.equal(retry_after, 40);
    assert.equal(message, "25 matched · 35 not looked up");
    assert.equal(lines?.at(-1), "35 not looked up, try again in 40 s");
    assert.equal(exitCode, 7);
  });

  it("throws when the first call is refused, or a later one fails another way", async () => {
    const queries = names.map((q) => ({ q }));
    const limited = async () => {
      throw new DiasError("rate_limited", "Too many requests", { retryAfter: 40 });
    };
    await assert.rejects(resolveNames(fakeContext({ api: { resolve: limited } }), queries), { code: "rate_limited" });
    let calls = 0;
    const broken = async ({ queries: part }: { queries: ApiResolveQuery[] }) => {
      if (++calls === 2) throw new DiasError("network", "No connection");
      return answer(part.map(({ q }) => resolved(q)));
    };
    await assert.rejects(resolveNames(fakeContext({ api: { resolve: broken } }), queries), { code: "network" });
  });
});
