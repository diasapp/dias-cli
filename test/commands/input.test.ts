import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { chunk, hintsFromFlags, parseLatLng, readEntries } from "../../src/commands/input.ts";
import type { ApiResolveQuery } from "../../src/contract/client-api.ts";
import { DiasError } from "../../src/core/errors.ts";
import type { FlagValues } from "../../src/core/types.ts";
import { fakeContext } from "../helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "dias-input-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const usage = (message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof DiasError, String(error));
  assert.equal(error.code, "usage");
  assert.match(error.message, message);
  return true;
};

interface Case {
  args?: string[];
  flags?: FlagValues;
  stdin?: string;
  refs?: boolean;
  hints?: Partial<ApiResolveQuery>;
}

function read({ args = [], flags = {}, stdin, refs = true, hints = {} }: Case) {
  const ctx = fakeContext();
  if (stdin !== undefined) ctx.rt.in.end(stdin);
  return readEntries(ctx, { args, flags }, { refs, hints });
}

const lines = (text: string, rest: Case = {}) => read({ args: ["-"], stdin: text, ...rest });

describe("readEntries", () => {
  it("takes each argument as one entry: a ref when it parses as one, else a name", async () => {
    assert.deepEqual(await read({ args: ["city/Kyoto", "San Francisco", "wikidata/q42"] }), [
      { kind: "ref", ref: "city/kyoto", source: "city/Kyoto" },
      { kind: "query", query: { q: "San Francisco" }, source: "San Francisco" },
      { kind: "ref", ref: "wikidata/Q42", source: "wikidata/q42" },
    ]);
  });

  it("reads refs as names when refs are off", async () => {
    assert.deepEqual(await read({ args: ["city/kyoto"], refs: false }), [
      { kind: "query", query: { q: "city/kyoto" }, source: "city/kyoto" },
    ]);
  });

  it("reads arguments, then the file, then stdin, skipping blank lines and comments", async () => {
    const file = join(dir, "places.txt");
    writeFileSync(file, "\ufeff# Japan\r\nNara\r\n\r\n  Osaka  \r\n");
    const entries = await read({ args: ["-", "Kyoto"], flags: { file }, stdin: "\n# more\nKobe" });
    assert.deepEqual(
      entries.map((entry) => entry.source),
      ["Kyoto", "Nara", "Osaka", "Kobe"],
    );
  });

  it("says which file it can't read", async () => {
    await assert.rejects(read({ flags: { file: join(dir, "missing.txt") } }), usage(/^Can't read .*missing\.txt$/));
  });

  it("reads each kind of JSON line, its fields beating the flags", async () => {
    const entries = await lines(
      [
        '{"q":"Springfield","type":"city","country":"us","within":"Illinois","near":{"lat":39.8,"lng":-89.6},"wikidata_id":"Q28515"}',
        '{"q":"Nara","type":["city","park"]}',
        '{"ref":"park/yosemite-national-park"}',
        '{"spot":{"name":"Blue Bottle","lat":35.66,"lng":139.7,"category":"food_drink","address":"Shibuya"}}',
      ].join("\n"),
      { hints: { country: "JP", external: true } },
    );
    assert.deepEqual(
      entries.map(({ source: _source, ...entry }) => entry),
      [
        {
          kind: "query",
          query: {
            q: "Springfield",
            type: ["city"],
            country: "US",
            within: "Illinois",
            near: { lat: 39.8, lng: -89.6 },
            wikidata_id: "Q28515",
            external: true,
          },
        },
        { kind: "query", query: { q: "Nara", type: ["city", "park"], country: "JP", external: true } },
        { kind: "ref", ref: "park/yosemite-national-park" },
        {
          kind: "spot",
          spot: { name: "Blue Bottle", lat: 35.66, lng: 139.7, category: "food_drink", address: "Shibuya" },
        },
      ],
    );
  });

  it("names the line of a bad one, counting blank lines and comments", async () => {
    const bad: [string, RegExp][] = [
      ['# x\n\n{"q":"Nara","nope":1}', /^Line 3: unknown field "nope"$/],
      ['{"ref":"city/nara","q":"Nara"}', /^Line 1: unknown field "q"$/],
      ['{"spot":{"name":"A","lat":1,"lng":2,"color":"red"}}', /^Line 1: unknown field "spot\.color"$/],
      ['{"q":"Nara","near":{"lat":1,"lng":2,"alt":3}}', /^Line 1: unknown field "near\.alt"$/],
      ['{"q":5}', /^Line 1: "q" must be text$/],
      ['{"q":"Nara","type":5}', /^Line 1: "type" must be/],
      ['{"q":"Nara","type":"town"}', /^Line 1: "town" is not a type of place$/],
      ['{"q":"Nara","near":{"lat":"1","lng":2}}', /^Line 1: "near" needs/],
      ['{"q":"Nara","wikidata_id":"42"}', /^Line 1: "wikidata_id"/],
      ['{"spot":{"name":"A","lat":"1","lng":2}}', /^Line 1: "spot\.lat" must be a number$/],
      ['{"spot":{"name":"A","lat":91,"lng":2}}', /^Line 1: A spot needs a lat/],
      ['{"spot":{"name":"A","lat":1,"lng":2,"category":"cafe"}}', /^Line 1: "cafe" is not a category$/],
      ['{"ref":"Kyoto"}', /^Line 1: "Kyoto" is not a ref$/],
      ['{"type":"city"}', /^Line 1: needs "q"/],
      ["Nara\n{oops", /^Line 2: not valid JSON$/],
      ["Nara\nx", /^Line 2: A name to look up is 2 to 100 characters$/],
    ];
    for (const [text, message] of bad) await assert.rejects(lines(text), usage(message), text);
  });

  it("keeps control characters from a file out of the error", async () => {
    await assert.rejects(lines('{"q":"Nara","type":"\\u001b[31mtown"}'), usage(/^Line 1: "town" is not/));
  });

  it("refuses ref and spot lines when refs are off", async () => {
    await assert.rejects(lines('{"ref":"city/nara"}', { refs: false }), usage(/^Line 1: "ref" works only with dias add$/));
    await assert.rejects(lines('{"spot":{}}', { refs: false }), usage(/^Line 1: "spot" works only with dias add$/));
  });

  it("checks a name's length", async () => {
    await assert.rejects(read({ args: ["x"] }), usage(/2 to 100/));
    await assert.rejects(read({ args: ["x".repeat(101)] }), usage(/2 to 100/));
    assert.equal((await read({ args: ["京都", "x".repeat(100)] })).length, 2);
  });

  it("fails when there is nothing to do", async () => {
    await assert.rejects(read({}), usage(/^Nothing to add$/));
    await assert.rejects(read({ refs: false }), usage(/^Nothing to look up$/));
    await assert.rejects(lines("# only a comment\n"), usage(/^Nothing to add$/));
  });
});

describe("hintsFromFlags", () => {
  it("maps every flag", () => {
    const flags = { type: "city, Park", country: "jp", within: " Kansai ", near: "35.01,135.77", "include-external": true };
    assert.deepEqual(hintsFromFlags(flags), {
      type: ["city", "park"],
      country: "JP",
      within: "Kansai",
      near: { lat: 35.01, lng: 135.77 },
      external: true,
    });
    assert.deepEqual(hintsFromFlags({}), {});
  });

  it("refuses a bad type, country or place", () => {
    assert.throws(() => hintsFromFlags({ type: "city,town" }), usage(/^"town" is not a type of place$/));
    assert.throws(() => hintsFromFlags({ country: "Japan" }), usage(/two-letter/));
    assert.throws(() => hintsFromFlags({ within: " " }), usage(/--within/));
  });
});

describe("parseLatLng", () => {
  it("reads both signs, with or without a space", () => {
    assert.deepEqual(parseLatLng("-33.86, 151.2"), { lat: -33.86, lng: 151.2 });
    assert.deepEqual(parseLatLng("90,-180"), { lat: 90, lng: -180 });
  });

  it("refuses anything else", () => {
    for (const text of ["", "35", "35,", "35,135,1", "a,b", "91,0", "0,181", "1e1,2", "35;135"])
      assert.throws(() => parseLatLng(text), usage(/^--near must be <lat,lng>, like 35\.01,135\.77$/), text);
    assert.throws(() => parseLatLng("x", "--at"), usage(/^--at must be/));
  });
});

it("chunk keeps the order and the remainder", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 2), []);
});
