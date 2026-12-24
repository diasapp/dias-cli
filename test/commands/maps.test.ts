import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapCommands } from "../../src/commands/maps.ts";
import { focusedMap, focusMap } from "../../src/commands/refs.ts";
import type { ApiItem, ApiMap } from "../../src/contract/client-api.ts";
import { DiasError } from "../../src/core/errors.ts";
import type { ApiClient, CommandContext, CommandResult, FlagValues } from "../../src/core/types.ts";
import { type ContextParts, fakeContext, fakeMap, fakeOutput, fakeRuntime, fakeStream, NO_PROMPTS } from "../helpers.ts";

const ID = fakeMap().id;
const OTHER = "44444444-4444-4444-8444-444444444444";
const DIRTY = "Ja\u001b[31mpan\nTrip\u0007";
const NO_FOCUS_LINE = "No map in focus now. Run: dias map use <map>";

function run(ctx: CommandContext, name: string, args: string[] = [], flags: FlagValues = {}): Promise<CommandResult> {
  const path = name === "" ? "map" : `map ${name}`;
  const command = mapCommands.find((c) => c.path.join(" ") === path);
  assert.ok(command, `no command ${path}`);
  return command.run(ctx, { args, flags });
}

function textContext(parts: ContextParts = {}, interactive = false) {
  const rt = parts.rt ?? fakeRuntime();
  return fakeContext({ ...parts, rt, out: fakeOutput(rt, "text", interactive) });
}

/** An API whose `/maps?ref=` and `/maps/{id}` answer with this map. */
const knows = (map: ApiMap, more: Partial<ApiClient> = {}): Partial<ApiClient> => ({
  maps: async () => [map],
  map: async () => map,
  ...more,
});

async function failure(promise: Promise<unknown>): Promise<DiasError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof DiasError, String(error));
    return error;
  }
  return assert.fail("it did not throw");
}

/** No escape sequence or line break may survive in what a terminal gets. */
function assertClean(result: CommandResult) {
  for (const line of [result.message, ...(result.lines ?? [])]) assert.doesNotMatch(line, /[\u0000-\u001f\u007f]/);
}

describe("definitions", () => {
  it("covers the whole map group", () => {
    assert.deepEqual(
      mapCommands.map((c) => c.path.join(" ")),
      [
        "map",
        "map list",
        "map use",
        "map create",
        "map rename",
        "map visibility",
        "map duplicate",
        "map show",
        "map delete",
      ],
    );
  });

  it("describes every command", () => {
    for (const c of mapCommands) {
      assert.equal(c.auth, true);
      assert.ok(c.summary.length < 60 && !c.summary.endsWith("."), c.summary);
      assert.ok(c.examples && c.examples.length >= 1 && c.examples.length <= 2, c.path.join(" "));
    }
  });
});

describe("map", () => {
  it("shows the map in focus", async () => {
    const ctx = textContext({ api: knows(fakeMap()) });
    await focusMap(ctx, fakeMap());
    const result = await run(ctx, "");
    assert.deepEqual(result.data, { map: { ...fakeMap(), focused: true } });
    assert.equal(result.message, "Japan Trip · 12 places");
    assert.equal(result.lines?.length, 2);
    assert.match(result.lines?.[0] ?? "", /^✦ {2}Japan Trip {2}@julian\/japan-trip {2}draft {2}12 places · 1 spot$/);
    assert.equal(result.lines?.[1], fakeMap().url);
  });

  it("does not call a --map map focused", async () => {
    const result = await run(fakeContext({ api: knows(fakeMap()), globals: { map: "japan-trip" } }), "");
    assert.equal((result.data as { map: { focused: boolean } }).map.focused, false);
  });

  it("fails without a focus", async () => {
    assert.equal((await failure(run(fakeContext(), ""))).code, "no_focused_map");
  });
});

describe("map list", () => {
  const maps = [fakeMap({ id: OTHER, title: "Oslo", ref: "@julian/oslo" }), fakeMap({ title: DIRTY, role: "editor" })];

  it("lists maps and marks the focus", async () => {
    const queries: unknown[] = [];
    const ctx = textContext({
      api: {
        maps: async (query) => {
          queries.push(query);
          return maps;
        },
      },
    });
    await focusMap(ctx, fakeMap());
    const result = await run(ctx, "list", [], { role: "editor" });
    assert.deepEqual(queries, [{ role: "editor" }]);
    const rows = [
      { ...maps[0], focused: false },
      { ...maps[1], focused: true },
    ];
    assert.deepEqual(result.data, { maps: rows });
    assert.deepEqual(result.lists, ["maps"]);
    assert.equal(result.message, "2 maps");
    assert.match(result.lines?.[0] ?? "", /^ {3}Oslo {8}@julian\/oslo/);
    assert.match(result.lines?.[1] ?? "", /^✦ {2}Japan Trip {2}@julian\/japan-trip .* editor$/);
    assertClean(result);
  });

  it("says when there is one, and when there are none", async () => {
    assert.equal((await run(fakeContext({ api: { maps: async () => [fakeMap()] } }), "list")).message, "1 map");
    const none = await run(textContext({ api: { maps: async () => [] } }), "list");
    assert.deepEqual(none.data, { maps: [] });
    assert.equal(none.message, "No maps yet");
    assert.deepEqual(none.lines, ["No maps yet", 'Run: dias map create "<title>"']);
  });

  it("cuts long titles to the terminal", async () => {
    const rt = fakeRuntime({ stdout: fakeStream(true, 72) as unknown as NodeJS.WriteStream });
    const long = fakeMap({ title: "A very long title that goes on and on and on" });
    const ctx = textContext({ rt, api: { maps: async () => [long, fakeMap()] } });
    const { lines = [] } = await run(ctx, "list");
    assert.ok(lines[0]?.includes("…"));
    for (const line of lines) assert.ok(ctx.out.style.width(line) <= 72, line);
  });

  it("refuses an unknown role", async () => {
    assert.equal((await failure(run(fakeContext(), "list", [], { role: "viewer" }))).code, "usage");
  });
});

describe("map use", () => {
  it("puts a map in focus", async () => {
    const map = fakeMap({ role: "editor", title: DIRTY });
    const ctx = textContext({ api: knows(map) });
    const result = await run(ctx, "use", ["japan-trip"]);
    assert.deepEqual(result.data, { map: { ...map, focused: true } });
    assert.equal(result.message, "Now adding to Japan Trip");
    assert.deepEqual(result.lines, ["✦ Now adding to Japan Trip"]);
    assert.equal((await focusedMap(ctx))?.map_id, ID);
    assertClean(result);
  });

  it("needs a map, even with --map", async () => {
    const ctx = fakeContext({ globals: { map: "japan-trip" } });
    assert.equal((await failure(run(ctx, "use"))).code, "usage");
  });
});

describe("map create", () => {
  const creates = (answer: { map: ApiMap; visibility_failed?: true }) => {
    const bodies: unknown[] = [];
    const api: Partial<ApiClient> = {
      createMap: async (body) => {
        bodies.push(body);
        return answer;
      },
    };
    return { api, bodies };
  };

  it("joins the words of the title", async () => {
    const { api, bodies } = creates({ map: fakeMap() });
    const ctx = textContext({ api });
    const result = await run(ctx, "create", [" Japan", "Trip "]);
    assert.deepEqual(bodies, [{ title: "Japan Trip" }]);
    assert.deepEqual(result.data, { map: { ...fakeMap(), focused: false } });
    assert.equal(result.message, "Japan Trip created");
    assert.deepEqual(result.lines, ["✦ Japan Trip created", fakeMap().url]);
    assert.equal(await focusedMap(ctx), null);
  });

  it("focuses the new map with --use", async () => {
    const { api, bodies } = creates({ map: fakeMap({ title: DIRTY }) });
    const ctx = textContext({ api });
    const result = await run(ctx, "create", ["Japan Trip"], { visibility: "public", use: true });
    assert.deepEqual(bodies, [{ title: "Japan Trip", visibility: "public" }]);
    assert.equal((result.data as { map: { focused: boolean } }).map.focused, true);
    assert.deepEqual(result.lines, ["✦ Japan Trip created", fakeMap().url, "Now adding to Japan Trip"]);
    assert.equal((await focusedMap(ctx))?.map_id, ID);
    assertClean(result);
  });

  it("says when the map stayed a draft", async () => {
    const { api } = creates({ map: fakeMap(), visibility_failed: true });
    const result = await run(textContext({ api }), "create", ["Japan Trip"], { visibility: "public" });
    assert.equal(result.message, "Japan Trip created as a draft. Couldn't make it public");
    assert.equal((result.data as { visibility_failed?: true }).visibility_failed, true);
    assert.equal(result.exitCode ?? 0, 0);
  });

  it("takes titles of 1 to 80 characters on one line", async () => {
    const { api, bodies } = creates({ map: fakeMap() });
    const ctx = fakeContext({ api });
    await run(ctx, "create", ["x"]);
    await run(ctx, "create", ["x".repeat(80)]);
    assert.equal(bodies.length, 2);
    for (const args of [[], [""], ["  "], ["x".repeat(81)], ["a\nb"]]) {
      assert.equal((await failure(run(ctx, "create", args))).code, "usage");
    }
    assert.equal(bodies.length, 2);
  });

  it("refuses an unknown visibility", async () => {
    const error = await failure(run(fakeContext(), "create", ["Japan"], { visibility: "private" }));
    assert.equal(error.code, "usage");
    assert.equal(error.hint, "Pick: draft, unlisted, public");
  });
});

describe("map rename", () => {
  const renamed = fakeMap({ title: "Japan 2027", ref: "@julian/japan-2027" });
  const setup = () => {
    const calls: unknown[] = [];
    const ctx = textContext({
      api: knows(fakeMap(), {
        updateMap: async (...args) => {
          calls.push(args);
          return { map: renamed };
        },
      }),
    });
    return { ctx, calls };
  };

  it("renames and updates the focus", async () => {
    const { ctx, calls } = setup();
    await focusMap(ctx, fakeMap());
    const result = await run(ctx, "rename", ["japan-trip", "Japan", "2027"]);
    assert.deepEqual(calls, [[ID, { title: "Japan 2027" }]]);
    assert.deepEqual(result.data, { map: { ...renamed, focused: true } });
    assert.equal(result.message, "Renamed to Japan 2027");
    assert.deepEqual(result.lines, ["✦ Renamed to Japan 2027"]);
    assert.deepEqual(await focusedMap(ctx), { map_id: ID, ref: "@julian/japan-2027", title: "Japan 2027" });
  });

  it("leaves another focus alone", async () => {
    const { ctx } = setup();
    await focusMap(ctx, fakeMap({ id: OTHER, title: "Oslo" }));
    await run(ctx, "rename", ["japan-trip", "Japan 2027"]);
    assert.equal((await focusedMap(ctx))?.title, "Oslo");
  });

  it("needs a map and a title", async () => {
    const { ctx, calls } = setup();
    for (const args of [[], ["japan-trip"], ["japan-trip", " "], ["japan-trip", "x".repeat(81)]]) {
      assert.equal((await failure(run(ctx, "rename", args))).code, "usage");
    }
    assert.deepEqual(calls, []);
  });
});

describe("map visibility", () => {
  it("changes it", async () => {
    const calls: unknown[] = [];
    const map = fakeMap({ title: DIRTY, visibility: "public" });
    const ctx = textContext({
      api: knows(fakeMap(), {
        updateMap: async (...args) => {
          calls.push(args);
          return { map };
        },
      }),
    });
    const result = await run(ctx, "visibility", ["japan-trip", "public"]);
    assert.deepEqual(calls, [[ID, { visibility: "public" }]]);
    assert.deepEqual(result.data, { map: { ...map, focused: false } });
    assert.equal(result.message, "Japan Trip is now public");
    assert.deepEqual(result.lines, ["✦ Japan Trip is now public"]);
    assertClean(result);
  });

  it("refuses a missing or unknown value before any request", async () => {
    for (const args of [["japan-trip"], ["japan-trip", "private"]]) {
      assert.equal((await failure(run(fakeContext(), "visibility", args))).code, "usage");
    }
  });
});

describe("map duplicate", () => {
  const copy = fakeMap({ id: OTHER, title: "Japan Trip (copy)", ref: "@julian/japan-trip-copy" });
  const setup = () => {
    const calls: unknown[] = [];
    const ctx = textContext({
      api: knows(fakeMap(), {
        duplicateMap: async (...args) => {
          calls.push(args);
          return { map: copy };
        },
      }),
    });
    return { ctx, calls };
  };

  it("copies a map", async () => {
    const { ctx, calls } = setup();
    const result = await run(ctx, "duplicate", ["japan-trip"]);
    assert.deepEqual(calls, [[ID, {}]]);
    assert.deepEqual(result.data, { map: { ...copy, focused: false } });
    assert.equal(result.message, "Japan Trip (copy) created");
    assert.equal(result.lines?.[0], "✦ Japan Trip (copy) created");
  });

  it("takes a title and --use", async () => {
    const { ctx, calls } = setup();
    await run(ctx, "duplicate", ["japan-trip"], { title: " Japan 2027 ", use: true });
    assert.deepEqual(calls, [[ID, { title: "Japan 2027" }]]);
    assert.equal((await focusedMap(ctx))?.map_id, OTHER);
  });

  it("refuses an empty title", async () => {
    const { ctx, calls } = setup();
    assert.equal((await failure(run(ctx, "duplicate", ["japan-trip"], { title: "" }))).code, "usage");
    assert.deepEqual(calls, []);
  });
});

describe("map show", () => {
  const items: ApiItem[] = [
    { item_id: "a", ref: "city/kyoto", kind: "catalog", type: "city", name: "Kyoto", name_local: "京都市" },
    { item_id: "b", ref: "city/oslo", kind: "catalog", type: "city", name: "Oslo", name_local: "Oslo" },
    { item_id: "c", ref: "spot/x", kind: "spot", type: "spot", name: DIRTY, name_local: null },
  ];
  const setup = (page: { items: ApiItem[]; next_cursor: string | null }) => {
    const calls: unknown[] = [];
    const ctx = textContext({
      api: knows(fakeMap(), {
        items: async (...args) => {
          calls.push(args);
          return page;
        },
      }),
    });
    return { ctx, calls };
  };

  it("lists the places of the map in focus", async () => {
    const { ctx, calls } = setup({ items, next_cursor: null });
    await focusMap(ctx, fakeMap());
    const result = await run(ctx, "show");
    assert.deepEqual(calls, [[ID, {}]]);
    assert.deepEqual(result.data, { map: { ...fakeMap(), focused: true }, items, next_cursor: null });
    assert.deepEqual(result.lists, ["items"]);
    assert.equal(result.message, "Japan Trip · 12 places");
    const lines = result.lines ?? [];
    assert.match(lines[0] ?? "", /^✦ {2}Japan Trip/);
    assert.equal(lines[1], "");
    assert.match(lines[2] ?? "", /^Kyoto \(京都市\) {2}city {2}city\/kyoto$/);
    assert.match(lines[3] ?? "", /^Oslo +city {2}city\/oslo$/);
    assert.match(lines[4] ?? "", /^Japan Trip +spot {2}spot\/x$/);
    assert.equal(lines.length, 5);
    assertClean(result);
  });

  it("passes the filter on and prints how to get the next page", async () => {
    const { ctx, calls } = setup({ items, next_cursor: "abc" });
    const plain = await run(ctx, "show", ["japan-trip"]);
    assert.equal(plain.lines?.at(-1), "More: dias map show @julian/japan-trip --cursor abc");
    const filtered = await run(ctx, "show", ["japan-trip"], { type: "spot", limit: "500", cursor: "zzz" });
    assert.deepEqual(calls[1], [ID, { type: "spot", limit: 500, cursor: "zzz" }]);
    assert.equal(
      filtered.lines?.at(-1),
      "More: dias map show @julian/japan-trip --type spot --limit 500 --cursor abc",
    );
  });

  it("tells an empty map from an empty filter", async () => {
    const { ctx } = setup({ items: [], next_cursor: null });
    assert.equal((await run(ctx, "show", ["japan-trip"])).lines?.at(-1), "No places yet");
    assert.equal((await run(ctx, "show", ["japan-trip"], { type: "park" })).lines?.at(-1), "No places to show");
  });

  it("refuses a bad type or limit before any request", async () => {
    const { ctx, calls } = setup({ items, next_cursor: null });
    assert.equal((await failure(run(ctx, "show", ["japan-trip"], { type: "city,park" }))).code, "usage");
    for (const limit of ["0", "501", "ten", "1.5", "-1", ""]) {
      assert.equal((await failure(run(ctx, "show", ["japan-trip"], { limit }))).code, "usage", limit);
    }
    assert.deepEqual(calls, []);
  });
});

describe("map delete", () => {
  const command = "dias map delete @julian/japan-trip --confirm japan-trip";
  const planFor = (removed: { items: number; spots: number; routes: number }) => ({
    map: { id: ID, ref: "@julian/japan-trip", title: "Japan Trip" },
    removed,
  });

  function setup(options: ContextParts & { map?: ApiMap; removed?: ReturnType<typeof planFor>["removed"]; tty?: boolean } = {}) {
    const { map = fakeMap(), removed = { items: 12, spots: 0, routes: 3 }, tty = false, ...parts } = options;
    const calls: unknown[][] = [];
    const planned = planFor(removed);
    const ctx = textContext(
      {
        ...parts,
        api: knows(map, {
          deleteMap: async (...args) => {
            calls.push(args);
            if (args[1] === undefined) {
              throw new DiasError("confirmation_required", "From the server", { status: 409, details: { planned } });
            }
            return planned;
          },
          ...parts.api,
        }),
      },
      tty,
    );
    return { ctx, calls, planned };
  }

  it("without --confirm, says what would go", async () => {
    const { ctx, calls, planned } = setup({ globals: { yes: true } });
    Object.assign(ctx.out, { mode: "json" });
    const error = await failure(run(ctx, "delete", ["japan-trip"]));
    assert.deepEqual(calls, [[ID]]);
    assert.equal(error.code, "confirmation_required");
    assert.equal(error.message, "Deleting Japan Trip removes 12 places and 3 routes");
    assert.equal(error.hint, "Ask the member first. On a yes, run confirm_command with --yes");
    assert.deepEqual(error.details, { planned, confirm_command: command });
    assert.ok(command.endsWith("--confirm japan-trip"));
  });

  it("without --confirm in text mode, names the command to run", async () => {
    const { ctx } = setup({ tty: true });
    const error = await failure(run(ctx, "delete", ["japan-trip"]));
    assert.equal(error.hint, `Run: ${command}`);
  });

  it("words the counts", async () => {
    const message = async (items: number, spots: number, routes: number) =>
      (await failure(run(setup({ removed: { items, spots, routes } }).ctx, "delete", ["japan-trip"]))).message;
    assert.equal(await message(2, 1, 3), "Deleting Japan Trip removes 2 places, 1 spot and 3 routes");
    assert.equal(await message(1, 0, 0), "Deleting Japan Trip removes 1 place");
    assert.equal(await message(0, 0, 0), "Deleting Japan Trip can't be undone");
  });

  it("passes the server's refusal through", async () => {
    const refusal = new DiasError("not_allowed", "This is your only map");
    const { ctx } = setup({
      api: {
        deleteMap: async () => {
          throw refusal;
        },
      },
    });
    assert.equal(await failure(run(ctx, "delete", ["japan-trip"])), refusal);
  });

  it("sends nothing when --confirm is wrong", async () => {
    for (const confirm of ["oslo", "", "Japan-Trip"]) {
      const { ctx, calls } = setup({ globals: { yes: true } });
      const error = await failure(run(ctx, "delete", ["japan-trip"], { confirm }));
      assert.equal(error.code, "confirm_mismatch");
      assert.equal(error.message, "--confirm must be japan-trip to delete Japan Trip");
      assert.deepEqual(calls, []);
    }
  });

  it("asks on a terminal, and a no deletes nothing", async () => {
    const asked: string[] = [];
    const prompter = {
      ...NO_PROMPTS,
      confirm: async (question: string) => {
        asked.push(question);
        return false;
      },
    };
    const { ctx, calls } = setup({ prompter, tty: true });
    const error = await failure(run(ctx, "delete", ["japan-trip"], { confirm: "japan-trip" }));
    assert.equal(error.code, "confirmation_required");
    assert.equal(error.message, "Nothing deleted");
    assert.deepEqual(calls, []);

    const empty = fakeMap({ counts: { items: 0, spots: 0, routes: 0, members: 1 } });
    await failure(run(setup({ prompter, tty: true, map: empty }).ctx, "delete", ["japan-trip"], { confirm: "japan-trip" }));
    assert.deepEqual(asked, ["Delete Japan Trip and its 12 places and 1 spot?", "Delete Japan Trip?"]);
  });

  it("deletes after a yes", async () => {
    const { ctx, calls } = setup({ prompter: { ...NO_PROMPTS, confirm: async () => true }, tty: true });
    await run(ctx, "delete", ["japan-trip"], { confirm: "japan-trip" });
    assert.deepEqual(calls, [[ID, "japan-trip"]]);
  });

  it("needs --yes without a terminal, and does not prompt", async () => {
    const { ctx, calls } = setup();
    const error = await failure(run(ctx, "delete", ["japan-trip"], { confirm: "japan-trip" }));
    assert.equal(error.code, "confirmation_required");
    assert.equal(error.message, "Deleting Japan Trip needs --yes when there is no terminal");
    assert.equal(error.hint, "Add --yes once the member has agreed");
    assert.deepEqual(error.details, { confirm_command: command });
    assert.deepEqual(calls, []);
  });

  it("deletes with --yes and clears the focus", async () => {
    const { ctx, calls, planned } = setup({ globals: { yes: true }, map: fakeMap({ title: DIRTY }), tty: true });
    await focusMap(ctx, fakeMap());
    const result = await run(ctx, "delete", ["japan-trip"], { confirm: "japan-trip" });
    assert.deepEqual(calls, [[ID, "japan-trip"]]);
    assert.deepEqual(result.data, { deleted: planned, focus_cleared: true });
    assert.equal(result.message, "Japan Trip deleted");
    assert.deepEqual(result.lines, ["✦ Japan Trip deleted", NO_FOCUS_LINE]);
    assert.equal(await focusedMap(ctx), null);
    assertClean(result);
  });

  it("leaves another focus alone", async () => {
    const { ctx } = setup({ globals: { yes: true } });
    await focusMap(ctx, fakeMap({ id: OTHER }));
    const result = await run(ctx, "delete", ["japan-trip"], { confirm: "japan-trip" });
    assert.equal((result.data as { focus_cleared: boolean }).focus_cleared, false);
    assert.deepEqual(result.lines, ["✦ Japan Trip deleted"]);
    assert.equal((await focusedMap(ctx))?.map_id, OTHER);
  });

  it("never falls back on the focus or --map", async () => {
    const { ctx, calls } = setup({ globals: { yes: true, map: "japan-trip" } });
    await focusMap(ctx, fakeMap());
    assert.equal((await failure(run(ctx, "delete", [], { confirm: "japan-trip" }))).code, "usage");
    assert.deepEqual(calls, []);
  });
});
