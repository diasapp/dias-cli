import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearFocusIf,
  focusedMap,
  focusMap,
  mapLine,
  parseMapArg,
  parseRef,
  resolveMap,
  slugOf,
} from "../../src/commands/refs.ts";
import { DiasError } from "../../src/core/errors.ts";
import { createStyle, stripAnsi } from "../../src/output/style.ts";
import { fakeContext, fakeMap, ME, memoryConfig } from "../helpers.ts";

const SERVER = "https://dias.travel";
const ID = "22222222-2222-4222-8222-222222222222";
const JAPAN = { kind: "ref", ref: "@julian/japan-trip" };

const code = (expected: string, message?: string) => (error: unknown) => {
  assert.ok(error instanceof DiasError, String(error));
  assert.equal(error.code, expected);
  if (message !== undefined) assert.equal(error.message, message);
  return true;
};

describe("parseMapArg", () => {
  it("reads an id in any case", () => {
    const id = "ABCDEF12-2222-4222-8222-222222222222";
    assert.deepEqual(parseMapArg(id, SERVER), { kind: "id", id: id.toLowerCase() });
  });

  it("reads a ref with and without the @", () => {
    assert.deepEqual(parseMapArg("@Julian/Japan-Trip", SERVER), JAPAN);
    assert.deepEqual(parseMapArg("julian/japan-trip", SERVER), JAPAN);
    assert.deepEqual(parseMapArg("@a_b-c/x1", SERVER), { kind: "ref", ref: "@a_b-c/x1" });
  });

  it("reads a bare slug", () => {
    assert.deepEqual(parseMapArg("Japan-Trip", SERVER), { kind: "slug", slug: "japan-trip" });
    assert.deepEqual(parseMapArg(" 2027 ", SERVER), { kind: "slug", slug: "2027" });
  });

  for (const link of [
    "https://dias.travel/u/julian/japan-trip",
    "https://dias.travel/u/julian/japan-trip/",
    "https://dias.travel/u/julian/japan-trip/edit",
    "https://dias.travel/u/julian/japan-trip/edit/",
    "https://dias.travel/u/Julian/Japan-Trip?a=1&b=/m/x#top",
    "https://dias.travel/member/julian/japan-trip",
    "https://dias.travel/member/julian/japan-trip/edit",
    "https://www.dias.travel/u/julian/japan-trip",
  ]) {
    it(`reads ${link}`, () => assert.deepEqual(parseMapArg(link, SERVER), JAPAN));
  }

  it("reads links to the server in use and to production", () => {
    const local = "http://localhost:3300";
    assert.deepEqual(parseMapArg(`${local}/u/julian/japan-trip`, local), JAPAN);
    assert.deepEqual(parseMapArg(`${SERVER}/u/julian/japan-trip`, local), JAPAN);
    assert.throws(() => parseMapArg(`${local}/u/julian/japan-trip`, SERVER), code("usage"));
  });

  it("refuses a share link", () => {
    assert.throws(
      () => parseMapArg("https://dias.travel/m/AbCdEf_-123", SERVER),
      (error: unknown) => {
        code("usage", "A share link can't be used here")(error);
        assert.equal((error as DiasError).hint, "Use the map's own link or @owner/slug");
        return true;
      },
    );
  });

  for (const garbage of [
    "",
    "  ",
    "japan trip",
    "-japan",
    "@julian",
    "@julian/",
    "a/b/c",
    "https://example.com/u/julian/japan-trip",
    "https://dias.travel.example.com/u/julian/japan-trip",
    "https://dias.travel/u/julian",
    "https://dias.travel/explore",
    "https://dias.travel/u/julian/japan-trip/other",
    "https://dias.travel/u/julian/%E0%A4%A",
    "https://",
  ]) {
    it(`refuses ${JSON.stringify(garbage)}`, () => {
      assert.throws(() => parseMapArg(garbage, SERVER), code("usage", `"${garbage.trim()}" is not a map`));
    });
  }

  it("cleans what it repeats", () => {
    assert.throws(() => parseMapArg("a\u001b[31m b\n", SERVER), code("usage", '"a b" is not a map'));
  });
});

describe("parseRef", () => {
  const cases: [string, ReturnType<typeof parseRef>][] = [
    ["city/kyoto", { kind: "catalog", ref: "city/kyoto" }],
    [" City/San-Francisco ", { kind: "catalog", ref: "city/san-francisco" }],
    ["station/tokyo", { kind: "catalog", ref: "station/tokyo" }],
    [`spot/${ID}`, { kind: "spot", ref: `spot/${ID}` }],
    [`SPOT/${ID.toUpperCase()}`, { kind: "spot", ref: `spot/${ID}` }],
    ["overture/08f2A-b_C", { kind: "external", ref: "overture/08f2A-b_C" }],
    ["wikidata/Q42", { kind: "external", ref: "wikidata/Q42" }],
    ["wikidata/q42", { kind: "external", ref: "wikidata/Q42" }],
    [ID.toUpperCase(), { kind: "id", ref: ID }],
  ];
  for (const [text, expected] of cases) {
    it(`reads ${JSON.stringify(text)}`, () => assert.deepEqual(parseRef(text), expected));
  }

  for (const name of [
    "",
    "/",
    "Kyoto",
    "AC/DC Lane",
    "N/A",
    "/kyoto",
    "city/",
    "city/kyoto/extra",
    "park/ride and go",
    "spot/kyoto",
    "wikidata/42",
    "wikidata/Q",
    "overture/a b",
    "toString/x",
  ]) {
    it(`takes ${JSON.stringify(name)} for a name`, () => assert.equal(parseRef(name), null));
  }
});

describe("resolveMap", () => {
  const seen = () => {
    const calls: unknown[] = [];
    return {
      calls,
      api: {
        maps: async (query?: unknown) => {
          calls.push(query);
          return [fakeMap()];
        },
        map: async (id: string) => {
          calls.push(id);
          return fakeMap({ id });
        },
      },
    };
  };

  it("takes the argument before --map and the focus", async () => {
    const { calls, api } = seen();
    const ctx = fakeContext({ api, globals: { map: "@ana/other" } });
    await focusMap(ctx, fakeMap());
    await resolveMap(ctx, "@julian/japan-trip");
    assert.deepEqual(calls, [{ ref: "@julian/japan-trip" }]);
  });

  it("takes --map before the focus", async () => {
    const { calls, api } = seen();
    const ctx = fakeContext({ api, globals: { map: "@ana/other" } });
    await focusMap(ctx, fakeMap());
    await resolveMap(ctx);
    assert.deepEqual(calls, [{ ref: "@ana/other" }]);
  });

  it("reads an id directly", async () => {
    const { calls, api } = seen();
    await resolveMap(fakeContext({ api }), ID.toUpperCase());
    assert.deepEqual(calls, [ID]);
  });

  it("looks a bare slug up among my own maps", async () => {
    const { calls, api } = seen();
    await resolveMap(fakeContext({ api }), "Oslo");
    assert.deepEqual(calls, [{ ref: "@julian/oslo" }]);
  });

  it("says when a ref has no map", async () => {
    const ctx = fakeContext({ api: { maps: async () => [] } });
    await assert.rejects(resolveMap(ctx, "oslo"), code("not_found", 'No map "@julian/oslo"'));
  });

  it("does not treat an empty argument as the focus", async () => {
    const ctx = fakeContext();
    await focusMap(ctx, fakeMap());
    await assert.rejects(resolveMap(ctx, ""), code("usage"));
  });

  it("uses the focus", async () => {
    const { calls, api } = seen();
    const ctx = fakeContext({ api });
    await focusMap(ctx, fakeMap());
    assert.equal((await resolveMap(ctx)).id, ID);
    assert.deepEqual(calls, [ID]);
  });

  it("updates the stored focus after a rename elsewhere", async () => {
    const renamed = fakeMap({ title: "Japan 2027", ref: "@julian/japan-2027" });
    const ctx = fakeContext({ api: { map: async () => renamed } });
    await focusMap(ctx, fakeMap());
    await resolveMap(ctx);
    assert.deepEqual(await focusedMap(ctx), { map_id: ID, ref: "@julian/japan-2027", title: "Japan 2027" });
  });

  it("clears a focus the server no longer knows", async () => {
    const ctx = fakeContext({
      api: {
        map: async () => {
          throw new DiasError("not_found", "No such map");
        },
      },
    });
    await focusMap(ctx, fakeMap());
    await assert.rejects(resolveMap(ctx), code("no_focused_map", "The map in focus is gone"));
    assert.equal(await focusedMap(ctx), null);
  });

  it("keeps the focus on any other failure", async () => {
    const ctx = fakeContext({
      api: {
        map: async () => {
          throw new DiasError("network", "Can't reach Dias");
        },
      },
    });
    await focusMap(ctx, fakeMap());
    await assert.rejects(resolveMap(ctx), code("network"));
    assert.equal((await focusedMap(ctx))?.map_id, ID);
  });

  it("fails without an argument or a focus", async () => {
    await assert.rejects(resolveMap(fakeContext()), code("no_focused_map", "No map in focus"));
  });
});

describe("focus", () => {
  it("is kept per member and per server", async () => {
    const config = memoryConfig();
    await focusMap(fakeContext({ config }), fakeMap());
    assert.equal(config.focus(SERVER, ME.id)?.title, "Japan Trip");
    const other = { ...ME, id: "33333333-3333-4333-8333-333333333333", username: "ana" };
    assert.equal(await focusedMap(fakeContext({ config, session: { storedIdentity: async () => other } })), null);
    assert.equal(await focusedMap(fakeContext({ config, session: { server: "http://localhost:3300" } })), null);
  });

  it("is cleared only for the map it is on", async () => {
    const ctx = fakeContext();
    await focusMap(ctx, fakeMap());
    assert.equal(await clearFocusIf(ctx, "other"), false);
    assert.equal((await focusedMap(ctx))?.map_id, ID);
    assert.equal(await clearFocusIf(ctx, ID), true);
    assert.equal(await focusedMap(ctx), null);
  });
});

describe("mapLine", () => {
  const plain = createStyle(0);

  it("marks the focused map", () => {
    const map = fakeMap({ counts: { items: 1, spots: 0, routes: 0, members: 1 } });
    assert.deepEqual(mapLine(plain, map, ID), ["✦", "Japan Trip", "@julian/japan-trip", "draft", "1 place"]);
    assert.equal(mapLine(plain, map)[0], " ");
    assert.equal(mapLine(plain, map, null)[0], " ");
  });

  it("counts spots and routes when there are some, and says editor", () => {
    const map = fakeMap({ role: "editor", counts: { items: 12, spots: 3, routes: 2, members: 2 } });
    assert.deepEqual(mapLine(plain, map).slice(4), ["12 places · 3 spots · 2 routes", "editor"]);
  });

  it("cleans the title, and dims all but it and the star, which is not orange", () => {
    const row = mapLine(createStyle(24), fakeMap({ title: "Ja\u001b[31mpan\nTrip" }), ID);
    assert.deepEqual(row.slice(0, 2), ["✦", "Japan Trip"]);
    for (const cell of row.slice(2)) assert.notEqual(cell, stripAnsi(cell));
    assert.doesNotMatch(row.join(""), /38;2;/);
  });

  it("slugOf takes the part after the slash", () => assert.equal(slugOf(fakeMap()), "japan-trip"));
});
