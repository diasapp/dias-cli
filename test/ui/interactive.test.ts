// The home screen from key bytes to output, with a fake server and a fake terminal.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { COMMANDS } from "../../src/commands/registry.ts";
import type {
  ApiAddResult,
  ApiCandidate,
  ApiExternalCandidate,
  ApiMap,
  ApiSearchData,
} from "../../src/contract/client-api.ts";
import { DiasError } from "../../src/core/errors.ts";
import { rateLimited } from "../../src/core/limits.ts";
import type { ApiClient, CommandDef, ConfigStore, Identity, Session } from "../../src/core/types.ts";
import { createStyle, displayWidth, stripAnsi } from "../../src/output/style.ts";
import { headerLines, HOME_COMMANDS } from "../../src/ui/home.ts";
import { offered, runInteractive } from "../../src/ui/interactive.ts";
import { fakeContext, fakeMap, fakeOutput, fakeRuntime, ME, memoryConfig } from "../helpers.ts";
import { frames, lastFrame, Vt } from "./fake-terminal.ts";

const SERVER = "https://dias.travel";
const MAP = fakeMap();
const FOOD = fakeMap({ id: "33333333-3333-4333-8333-333333333333", ref: "@julian/food", title: "Food" });
const ENTER = "\r";
const ESC = "\u001b";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const RIGHT = "\u001b[C";
const LEFT = "\u001b[D";
const TAB = "\t";
const BACKSPACE = "\u007f";
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const TIMEOUT = 2000;
const SIGNED_OUT: Partial<Session> = { source: async () => null, storedIdentity: async () => null };
/** DIAS_TOKEN: signed in, with no stored account. */
const ENV_TOKEN: Partial<Session> = { source: async () => "env", storedIdentity: async () => null };

// ---------------------------------------------------------------------------
// The fake server
// ---------------------------------------------------------------------------

const KYOTO: ApiCandidate = {
  ref: "city/kyoto",
  id: "44444444-4444-4444-8444-444444444444",
  kind: "catalog",
  type: "city",
  name: "Kyoto",
  name_local: null,
  subtitle: "City in Japan",
  country: "JP",
  parents: ["Japan"],
  code: null,
  point: { lat: 35.01, lng: 135.77 },
  score: 1,
  on_map: null,
};

const CAFE: ApiExternalCandidate = {
  kind: "external",
  provider_ref: "overture/abc123",
  name: "Kyoto Cafe",
  name_local: null,
  category: "Cafe",
  locality: "Oakland",
  region: "California",
  country: "US",
  point: { lat: 37.8, lng: -122.27 },
  score: 0.8,
  on_map: null,
};

const NOTHING: ApiClient["search"] = async ({ external }) => (external ? { results: [], external: [] } : { results: [] });

function adds(status: ApiAddResult["status"]): ApiClient["addItems"] {
  return async (id, { items }) => ({
    map: { id, ref: MAP.ref },
    dry_run: false,
    items: items.map((item) => {
      const input = "ref" in item ? item.ref : item.spot.name;
      return { input, ref: input, name: null, item_id: null, status };
    }),
    summary: {
      added: status === "added" ? items.length : 0,
      already: status === "already_on_map" ? items.length : 0,
      failed: status === "failed" || status === "not_found" ? items.length : 0,
    },
  });
}

/** An api that records its calls. The map, the member and one search result always answer. */
function server(overrides: Partial<ApiClient> = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const methods: Partial<ApiClient> = {
    me: async () => ME,
    map: async () => MAP,
    maps: async () => [MAP],
    search: async () => ({ results: [KYOTO] }),
    addItems: adds("added"),
    ...overrides,
  };
  const api = Object.fromEntries(
    Object.entries(methods).map(([name, method]) => [
      name,
      (...args: unknown[]) => {
        calls.push({ name, args });
        return (method as (...args: unknown[]) => unknown)(...args);
      },
    ]),
  ) as Partial<ApiClient>;
  return { api, calls, of: (name: string) => calls.filter((call) => call.name === name).map((call) => call.args) };
}

/** A promise the test settles itself. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const never = () => new Promise<never>(() => {});

/** A map in focus. `places` is the count dias remembers from last time. */
function focused(map: ApiMap = MAP, places: number | null = 12): ConfigStore {
  const config = memoryConfig();
  config.setFocus(SERVER, ME.id, { map_id: map.id, ref: map.ref, title: map.title });
  if (places !== null) config.set("focus_places", { map_id: map.id, places });
  return config;
}

// ---------------------------------------------------------------------------
// The person at the keyboard
// ---------------------------------------------------------------------------

interface Options {
  api?: Partial<ApiClient>;
  session?: Partial<Session>;
  config?: ConfigStore;
  commands?: readonly CommandDef[];
  columns?: number;
  rows?: number;
  /** Draws in truecolor. */
  color?: boolean;
}

/** The empty columns on both sides of the home screen. */
const MARGIN = 2;
/** A drawn line without its left margin. */
const inside = (line: string) => (line.startsWith(" ".repeat(MARGIN)) ? line.slice(MARGIN) : line);
const HINT = "  ? for shortcuts";
/** What the line under the box says while the box offers a command. */
const FILL = "  → to fill it in";

/** What the header looks like at 80 columns: signed out, or @julian and their map. It has an empty line above and under it. */
function header(map: string | null, signedIn = true): string[] {
  const info = {
    version: "0.1.0",
    signedIn,
    username: signedIn ? ME.username : null,
    map: map === null ? null : { title: map, detail: null },
  };
  return ["", ...headerLines(createStyle(0), 80 - 2 * MARGIN, info)];
}

const RULE = "─".repeat(80 - 2 * MARGIN);
const box = (text: string, under = HINT) => [RULE, `> ${text}`, RULE, under];
const PLACEHOLDER = "Search for a place to add to Japan Trip";

function open(
  t: TestContext,
  { api, session, config = focused(), commands = COMMANDS, columns = 80, rows = 24, color = false }: Options = {},
) {
  const rt = fakeRuntime({ tty: true });
  let raw = false;
  Object.assign(rt.in, { setRawMode: (mode: boolean) => (raw = mode) });
  Object.assign(rt.out, { columns, rows });
  const ctx = fakeContext({
    rt,
    config,
    commands,
    out: fakeOutput(rt, "text", true),
    ...(api ? { api } : {}),
    ...(session ? { session } : {}),
  });
  if (color) Object.assign(ctx.out, { style: createStyle(24) });

  const vt = new Vt(columns, rows);
  let drawn = 0;
  const replay = () => {
    const all = rt.out.text();
    vt.write(all.slice(drawn));
    drawn = all.length;
    return vt;
  };
  /** The scrollback and the window as they are now, without the left margin. */
  const screen = () => replay().rows().map(inside);

  let mark = 0;
  /** What was written since the last `type`, without styling. */
  const since = () => stripAnsi(rt.out.text().slice(mark));
  const until = async (check: string | (() => boolean)) => {
    const met = typeof check === "string" ? () => since().includes(check) : check;
    const end = Date.now() + TIMEOUT;
    while (!met()) {
      if (Date.now() > end) assert.fail(`Never saw ${check}. Since the last key:\n${since()}`);
      await sleep(2);
    }
  };
  const type = (text: string) => {
    mark = rt.out.text().length;
    rt.in.write(text);
  };

  const done = runInteractive(ctx);
  // Reported by `ended`; without this a rejection is also an unhandled one.
  done.catch(() => {});
  // A test that failed half way still ends its home screen, so no timer outlives it.
  t.after(async () => {
    const over = done.then(
      () => true,
      () => true,
    );
    for (let i = 0; i < 5; i += 1) {
      rt.in.write(CTRL_C);
      if (await Promise.race([over, sleep(10)])) return;
    }
  });

  const home = {
    rt,
    ctx,
    config,
    screen,
    /** The same, with a line that wrapped over several rows in one piece. */
    lines: () => replay().lines().map(inside),
    /** The column of the drawn cursor, without the margin, and what it is on. */
    cursor() {
      const at = replay().drawnCursor();
      return at && [at.col - MARGIN, at.on];
    },
    /** Another window width, with everything on screen wrapped again. Waits until something is drawn at that width. */
    async resize(width: number) {
      replay().reflow(width);
      Object.assign(rt.out, { columns: width });
      const before = rt.out.text().length;
      rt.out.emit("resize");
      await until(() => rt.out.text().length > before);
    },
    /** One header is on screen, it is up to date, and no two empty lines follow each other. */
    assertTidy(headers = 1) {
      const lines = screen();
      const at = lines.flatMap((line, i) => (line.includes("dias cli 0.1.0") ? [i] : []));
      assert.equal(at.length, headers, `${at.length} headers:\n${lines.join("\n")}`);
      lines.forEach((line, i) => assert.ok(line !== "" || lines[i + 1] !== "", `two empty lines at ${i}:\n${lines.join("\n")}`));
      for (const line of vt.lines()) assert.ok(line === "" || line.startsWith(" ".repeat(MARGIN)), `no margin: ${line}`);
      assert.equal(vt.cursorShown, false, "the terminal's own cursor is hidden");
    },
    since,
    until,
    type,
    text: () => stripAnsi(rt.out.text()),
    /** The last frame drawn since the last key, without the left margin and the spaces at the end of a line. */
    frame: () => lastFrame(rt.out.text().slice(mark)).map((line) => inside(line).trimEnd()),
    ready: () => until("? for shortcuts"),
    /** Types a line, then Enter. */
    async submit(line: string, hint = HINT) {
      await until(() => home.frame().some((row) => row.includes(hint) || row === FILL));
      type(line);
      await until(`> ${line}`);
      type(ENTER);
    },
    /** Waits for a result, then for the prompt that follows it. */
    async result(text: string, headers = 1) {
      await until(text);
      await until(() => home.frame().some((row) => row === HINT || row === FILL));
      home.assertTidy(headers);
    },
    /** Waits until the drawn cursor is right after `line`. */
    async cursorAfter(line: string) {
      await until(() => home.cursor()?.[0] === `> ${line}`.length);
    },
    /** Turns down the command the box offers. */
    async turnDown() {
      assert.ok(home.frame().includes(FILL), home.frame().join("\n"));
      type(ESC);
      await until(() => home.frame().includes(HINT));
    },
    /** The home screen ended with 0 and gave the terminal back. */
    async ended() {
      const code = await Promise.race([done, sleep(TIMEOUT).then(() => "still running")]);
      assert.equal(code, 0);
      assert.equal(rt.in.listenerCount("data"), 0);
      assert.equal(rt.out.listenerCount("resize"), 0);
      assert.equal(raw, false, "raw mode is off");
      // eslint-disable-next-line no-control-regex
      assert.equal(rt.out.text().match(/\u001b\[\?2004[hl]/g)?.at(-1), `${ESC}[?2004l`, "bracketed paste is off");
      // eslint-disable-next-line no-control-regex
      assert.equal(rt.out.text().match(/\u001b\[\?25[hl]/g)?.at(-1), `${ESC}[?25h`, "the cursor is shown");
    },
    async leave() {
      type(ESC);
      await home.ended();
      assert.ok(!screen().includes(HINT), "the prompt is gone");
    },
  };
  return home;
}

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------

test("signed out: says so, adds nothing, and Esc leaves", async (t) => {
  const { api, calls } = server();
  const home = open(t, { api, session: SIGNED_OUT, config: memoryConfig() });
  await home.ready();
  assert.ok(home.since().includes("dias cli 0.1.0"));
  assert.ok(home.since().includes("Not signed in"));
  assert.ok(home.since().includes("> Press Enter to sign in"));

  await home.submit("kyoto");
  await home.result("Not signed in");
  assert.deepEqual(home.screen(), [
    ...header(null, false),
    "> kyoto",
    "",
    "  Not signed in",
    "",
    ...box("/login", FILL),
  ]);
  assert.deepEqual(calls, []);
  await home.turnDown();
  assert.deepEqual(home.frame(), box("Press Enter to sign in"));
  await home.leave();
});

// A sign-in link is far longer than the window is wide.
const LINK = `${SERVER}/oauth/authorize?client_id=dias-cli&state=${"s".repeat(60)}&code_challenge=${"c".repeat(180)}&end=1`;
const KEYCHAIN = "No system keychain: sign-in is stored in ~/.config/dias (readable only by you)";

/** A session that is signed out until the fake `login` command below has run. */
function signInScene({ paste = false }: { paste?: boolean } = {}) {
  const account = { signedIn: false };
  const browser = deferred<void>();
  const codes: (string | null)[] = [];
  const login: CommandDef = {
    path: ["login"],
    summary: "Sign in to Dias",
    auth: false,
    async run(ctx) {
      ctx.out.hold(["Open this link:", LINK]);
      if (paste) codes.push(await ctx.prompter.input("Code"));
      else await browser.promise;
      account.signedIn = true;
      return { data: {}, message: "Signed in as @julian", lines: ["Signed in as @julian", "Next: dias map list"] };
    },
  };
  const session: Partial<Session> = {
    source: async () => (account.signedIn ? "oauth" : null),
    storedIdentity: async () => (account.signedIn ? ME : null),
    signOut: async () => {
      account.signedIn = false;
      return { cleared: true, revoked: true, envTokenRemains: false };
    },
  };
  const commands = [login, ...COMMANDS.filter(({ path }) => path.join(" ") !== "login")];
  return { account, browser, codes, commands, session, config: memoryConfig() };
}

/** The link is on screen, whole, over however many rows. */
const linkShown = (lines: string[]) => lines.join("").includes(LINK);

test("signing in: the link shows while the browser is open, then the header takes its place", async (t) => {
  const scene = signInScene();
  const home = open(t, { api: server().api, ...scene });
  await home.ready();
  assert.deepEqual(home.screen(), [...header(null, false), ...box("Press Enter to sign in")]);
  home.type(ENTER);
  await home.until("Open this link:");
  await home.until(() => linkShown(home.screen()));
  assert.deepEqual(home.lines().slice(-2), ["  Open this link:", `  ${LINK}`]);

  scene.browser.resolve();
  await home.until("Add places to");
  assert.ok(!linkShown(home.screen()));
  home.type(ENTER);
  await home.result("Now adding to Japan Trip");
  assert.deepEqual(home.screen(), [
    ...header("Japan Trip · 12 places"),
    "✦ Signed in as @julian",
    "✦ Now adding to Japan Trip",
    "",
    ...box(PLACEHOLDER),
  ]);
  await home.leave();
});

test("signing in with a code: the link stays while it is typed, then both go", async (t) => {
  const scene = signInScene({ paste: true });
  const home = open(t, { api: server().api, ...scene });
  await home.ready();
  home.type(ENTER);
  await home.until("Code: ");
  home.type("dias_ac_S3cr3t");
  await home.until("Code: •••");
  assert.deepEqual(home.lines(), [
    ...header(null, false),
    "  Open this link:",
    `  ${LINK}`,
    "",
    `  Code: ${"•".repeat("dias_ac_S3cr3t".length)}`,
  ]);
  home.type(ENTER);
  await home.until("Add places to");
  home.type(ENTER);
  await home.result("Now adding to Japan Trip");
  assert.deepEqual(scene.codes, ["dias_ac_S3cr3t"]);
  assert.deepEqual(home.screen(), [
    ...header("Japan Trip · 12 places"),
    "✦ Signed in as @julian",
    "✦ Now adding to Japan Trip",
    "",
    ...box(PLACEHOLDER),
  ]);
  assert.ok(!home.text().includes("S3cr3t"));
  await home.leave();
});

test("signing in with a code: the link goes even when the list of maps is long", async (t) => {
  const maps = Array.from({ length: 10 }, (_, i) => (i === 0 ? MAP : { ...FOOD, id: `map-${i}`, title: `Map ${i}` }));
  const home = open(t, { api: server({ maps: async () => maps }).api, ...signInScene({ paste: true }) });
  await home.ready();
  home.type(ENTER);
  await home.until("Code: ");
  home.type("dias_ac_S3cr3t");
  await home.until("Code: •••");
  home.type(ENTER);
  await home.until("Add places to");
  home.type(ENTER);
  await home.until("Now adding to Japan Trip");
  await home.until(() => home.frame().includes(HINT));
  assert.ok(!linkShown(home.screen()), home.screen().join("\n"));
  home.assertTidy();
  await home.leave();
});

test("a warning during a sign-in stays on screen", async (t) => {
  for (const paste of [false, true]) {
    const scene = signInScene({ paste });
    // The runtime warns through the context's own output when it stores the sign-in.
    const { source } = scene.session;
    let warned = false;
    scene.session.source = async () => {
      if (scene.account.signedIn && !warned) {
        warned = true;
        home.ctx.out.warn(KEYCHAIN);
      }
      return source?.() ?? null;
    };
    const home = open(t, { api: server().api, ...scene });
    await home.ready();
    home.type(ENTER);
    await home.until(paste ? "Code: " : "Open this link:");
    if (paste) home.type(`dias_ac_S3cr3t${ENTER}`);
    else scene.browser.resolve();
    await home.until("Add places to");
    home.type(ENTER);
    await home.result("Now adding to Japan Trip");
    assert.deepEqual(home.lines().slice(7, 12), [
      `  ${KEYCHAIN}`,
      "✦ Signed in as @julian",
      "✦ Now adding to Japan Trip",
      "",
      RULE,
    ]);
    assert.ok(!linkShown(home.screen()));
    await home.leave();
  }
});

test("every /help row keeps the margin on the right at 80 columns", async (t) => {
  const home = open(t, { api: server().api, rows: 100 });
  await home.submit("/help");
  await home.result("Global flags");
  const rows = home.screen();
  assert.ok(rows.some((row) => row.includes("whether the server supports it")));
  // A row is given without its left margin.
  for (const row of rows) assert.ok(displayWidth(row) <= 80 - 2 * MARGIN, `${displayWidth(row)} columns: ${row}`);
  await home.leave();
});

test("signing in after the header scrolled away prints a new one", async (t) => {
  const scene = signInScene();
  const home = open(t, { api: server().api, ...scene });
  await home.submit("/help");
  await home.result("Global flags");
  home.type(ENTER);
  await home.until("Open this link:");
  scene.browser.resolve();
  await home.until("Add places to");
  home.type(ENTER);
  await home.result("Now adding to Japan Trip", 2);
  assert.deepEqual(home.screen().slice(-14), [
    ...header("Japan Trip · 12 places"),
    "✦ Signed in as @julian",
    "✦ Now adding to Japan Trip",
    "",
    ...box(PLACEHOLDER),
  ]);
  assert.ok(!linkShown(home.screen()));
  await home.leave();
});

test("/logout puts the header back to signed out", async (t) => {
  const scene = signInScene();
  scene.account.signedIn = true;
  const home = open(t, { api: server().api, ...scene, config: focused() });
  await home.submit("/logout");
  await home.result("✦ Signed out");
  assert.deepEqual(home.screen(), [
    ...header(null, false),
    "> /logout",
    "",
    "  ✦ Signed out",
    "",
    ...box("Press Enter to sign in"),
  ]);
  await home.leave();
});

test("a token from the environment is checked before the header", async (t) => {
  const me = deferred<Identity>();
  const { api } = server({ me: () => me.promise });
  const home = open(t, { api, session: ENV_TOKEN });
  await home.until("Checking your token…");
  assert.ok(!home.text().includes("dias cli"));
  me.resolve(ME);
  await home.ready();
  assert.deepEqual(home.screen().slice(0, 7), header("Japan Trip · 12 places"));
  await home.leave();
});

test("a token the server refuses still opens the home screen, and Enter says why", async (t) => {
  const { api } = server({
    me: async () => {
      throw new DiasError("invalid_token", "This token is wrong, expired or revoked");
    },
  });
  const home = open(t, { api, session: ENV_TOKEN });
  await home.ready();
  home.type(ENTER);
  await home.result("This token is wrong, expired or revoked");
  await home.leave();
});

test("Ctrl-C leaves while the token is being checked", async (t) => {
  const { api } = server({ me: never });
  const home = open(t, { api, session: ENV_TOKEN });
  await home.until("Checking your token…");
  home.type(CTRL_C);
  await home.ended();
});

test("Ctrl-C leaves while the account is looked up again", async (t) => {
  // Offline at the start, then a server that does not answer.
  let asked = 0;
  const { api } = server({
    me: () => {
      asked += 1;
      return asked === 1 ? Promise.reject(new DiasError("network", "Can't reach Dias")) : never();
    },
  });
  const home = open(t, { api, session: ENV_TOKEN, config: memoryConfig() });
  await home.ready();
  home.type(ENTER);
  await home.until(() => asked >= 3);
  home.type(CTRL_C);
  await home.ended();
});

// ---------------------------------------------------------------------------
// The header
// ---------------------------------------------------------------------------

test("the header has the remembered count at once, and the server's when it lands", async (t) => {
  const map = deferred<ApiMap>();
  const home = open(t, { api: server({ map: () => map.promise }).api, config: focused(MAP, 7) });
  await home.ready();
  home.type("kyo");
  await home.until("> kyo");
  assert.deepEqual(home.screen().slice(0, 7), header("Japan Trip · 7 places"));
  map.resolve(MAP);
  await home.until("12 places");
  assert.deepEqual(home.screen(), [...header("Japan Trip · 12 places"), ...box("kyo")]);
  assert.deepEqual(home.config.get("focus_places"), { map_id: MAP.id, places: 12 });
  home.type(ESC);
  await home.until("> Search for a place");
  await home.leave();
  assert.deepEqual(home.screen(), header("Japan Trip · 12 places").slice(0, -1), "the header stays after leaving");
});

test("with no remembered count the header has the title alone until the server answers", async (t) => {
  // A count remembered for another map does not count.
  const config = focused(MAP, null);
  config.set("focus_places", { map_id: FOOD.id, places: 3 });
  const map = deferred<ApiMap>();
  const home = open(t, { api: server({ map: () => map.promise }).api, config });
  await home.ready();
  assert.deepEqual(home.screen().slice(0, 7), header("Japan Trip"));
  map.resolve(MAP);
  await home.until("12 places");
  assert.deepEqual(home.screen().slice(0, 7), header("Japan Trip · 12 places"));
  home.assertTidy();
  await home.leave();
});

test("a resize redraws the box, and the header is still rewritten in its place", async (t) => {
  const home = open(t, { api: server().api });
  await home.until("12 places");
  for (const columns of [50, 100, 30]) {
    await home.resize(columns);
    const rule = "─".repeat(columns - 2 * MARGIN);
    const line = createStyle(0).truncate(`> ${PLACEHOLDER}`, columns - 2 * MARGIN);
    assert.deepEqual(home.frame(), [rule, line, rule, HINT]);
    assert.deepEqual(home.screen().slice(-4), home.frame());
    assert.equal(home.screen().filter((row) => row.includes("─")).length, 2, "no stray line is left");
  }
  await home.submit("kyoto");
  await home.until("› Kyoto");
  home.type(ENTER);
  await home.result("Kyoto added to");
  assert.deepEqual(home.screen().slice(0, 5), ["", "dias cli 0.1.0", "@julian", "Japan Trip · 13 places", ""]);
  await home.leave();
});

test("a header that scrolled away is not printed again for a new count", async (t) => {
  const home = open(t, { api: server().api });
  await home.submit("/help");
  await home.result("Global flags");
  await home.submit("kyoto");
  await home.until("Enter to add");
  home.type(ENTER);
  await home.result("Kyoto added to Japan Trip");
  await home.leave();
});

test("an answer that was on its way before a place was added does not undo the count", async (t) => {
  const first = deferred<ApiMap>();
  let asked = 0;
  const { api } = server({ map: () => ((asked += 1) === 1 ? first.promise : Promise.resolve(MAP)) });
  const home = open(t, { api });
  await home.submit("kyoto");
  await home.until("Enter to add");
  home.type(ENTER);
  await home.result("Kyoto added to Japan Trip");
  assert.deepEqual(home.screen().slice(0, 7), header("Japan Trip · 13 places"));
  first.resolve(MAP);
  await sleep(20);
  assert.deepEqual(home.screen().slice(0, 7), header("Japan Trip · 13 places"));
  assert.deepEqual(home.config.get("focus_places"), { map_id: MAP.id, places: 13 });
  await home.leave();
});

test("what the runtime says goes through the screen while it is up, and only then", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  const { out } = home.ctx;
  await home.submit("/map");
  await home.until("Add places to");
  out.warn("a warning");
  out.notice("a notice");
  out.progress("a step");
  assert.equal(home.rt.err.text(), "");
  assert.deepEqual(home.screen().slice(7), ["> /map", "", "  a warning", "  a notice", "  a step"]);
  home.type(ESC);
  await home.ready();
  await home.leave();
  out.warn("later");
  out.notice("later");
  out.progress("later");
  assert.equal(home.rt.err.text(), "later\n".repeat(3), "the context's own output is back");
  assert.ok(!home.text().includes("later"));
});

// ---------------------------------------------------------------------------
// Adding a place
// ---------------------------------------------------------------------------

test("a place is searched, picked and added", async (t) => {
  const { api, of } = server();
  const home = open(t, { api });
  await home.submit("kyoto");
  await home.until("Enter to add");
  assert.deepEqual(of("search"), [[{ q: "kyoto", limit: 8 }]]);
  assert.deepEqual(home.frame(), [
    "  Add to Japan Trip",
    "› Kyoto          City in Japan",
    "  More places…   Look beyond the Dias catalog",
    "",
    "  ↑↓ to move · Enter to add · Esc to cancel",
  ]);
  home.type(ENTER);
  await home.result("✦ Kyoto added to Japan Trip");
  assert.deepEqual(of("addItems"), [[MAP.id, { items: [{ ref: "city/kyoto" }] }]]);
  assert.deepEqual(home.config.get("focus_places"), { map_id: MAP.id, places: 13 });
  assert.deepEqual(home.screen(), [
    ...header("Japan Trip · 13 places"),
    "> kyoto",
    "",
    "✦ Kyoto added to Japan Trip",
    "",
    ...box(PLACEHOLDER),
  ]);
  await home.leave();
});

test("a place the map has is not a failure", async (t) => {
  const { api } = server({ addItems: adds("already_on_map") });
  const home = open(t, { api });
  await home.submit("kyoto");
  await home.until("Enter to add");
  home.type(ENTER);
  await home.result("Kyoto is already on Japan Trip");
  assert.deepEqual(home.config.get("focus_places"), { map_id: MAP.id, places: 12 });
  await home.leave();
});

test("nothing in the catalog: open data is searched next, and may have nothing either", async (t) => {
  const { api, of } = server({ search: NOTHING });
  const home = open(t, { api });
  await home.submit("zzyzx");
  await home.result('No place matches "zzyzx"');
  assert.deepEqual(of("search"), [[{ q: "zzyzx", limit: 8 }], [{ q: "zzyzx", limit: 8, external: true }]]);
  assert.deepEqual(of("addItems"), []);
  await home.leave();
});

test("More places searches open data, credits it and adds by its ref", async (t) => {
  const { api, of } = server({
    search: async ({ external }): Promise<ApiSearchData> =>
      external ? { results: [], external: [CAFE], attribution: "Places: Overture Maps" } : { results: [KYOTO] },
  });
  const home = open(t, { api });
  await home.submit("kyoto");
  await home.until("More places…");
  home.type(DOWN);
  await home.until("› More places…");
  home.type(ENTER);
  await home.until("Places: Overture Maps");
  assert.ok(home.frame().includes("› Kyoto Cafe   Cafe · Oakland · California"));
  assert.ok(!home.frame().some((line) => line.includes("More places…")));
  home.type(ENTER);
  await home.result("Kyoto Cafe added to Japan Trip");
  assert.deepEqual(of("search")[1], [{ q: "kyoto", limit: 8, external: true }]);
  assert.deepEqual(of("addItems"), [[MAP.id, { items: [{ ref: "overture/abc123" }] }]]);
  await home.leave();
});

test("Esc in the list adds nothing", async (t) => {
  const { api, of } = server();
  const home = open(t, { api });
  await home.submit("kyoto");
  await home.until("Enter to add");
  home.type(ESC);
  await home.result("Nothing added");
  assert.deepEqual(of("addItems"), []);
  await home.leave();
});

test("a rate limit is reported and the next search still works", async (t) => {
  let searches = 0;
  const { api } = server({
    search: async () => {
      searches += 1;
      if (searches === 1) throw rateLimited({ message: "Too many requests at once.", retryAfter: 12 });
      return { results: [KYOTO] };
    },
  });
  const home = open(t, { api });
  await home.submit("kyoto");
  await home.result("Try again in 12 s.");
  assert.ok(home.text().includes("Too many requests at once."));
  await home.submit("kyoto");
  await home.until("Enter to add");
  home.type(ENTER);
  await home.result("Kyoto added to Japan Trip");
  await home.leave();
});

test("Ctrl-C during a search leaves", async (t) => {
  const { api } = server({ search: never });
  const home = open(t, { api });
  await home.submit("kyoto");
  await home.until("Searching…");
  home.type(CTRL_C);
  await home.ended();
});

test("a pasted list is one line, and is not sent before Enter", async (t) => {
  const { api, of } = server();
  const home = open(t, { api });
  await home.ready();
  home.type(`${ESC}[200~Kyoto\nNara\n${ESC}[201~`);
  await home.until("> Kyoto Nara");
  assert.deepEqual(of("search"), []);
  home.type(ENTER);
  await home.until("Enter to add");
  assert.deepEqual(of("search"), [[{ q: "Kyoto Nara", limit: 8 }]]);
  home.type(ESC);
  await home.result("Nothing added");
  await home.leave();
});

// ---------------------------------------------------------------------------
// The map in focus
// ---------------------------------------------------------------------------

test("no map in focus: Enter opens the picker and stores the choice", async (t) => {
  const { api, of } = server({ maps: async () => [MAP, FOOD] });
  const home = open(t, { api, config: memoryConfig() });
  await home.ready();
  assert.ok(home.since().includes("No map in focus"));
  assert.ok(home.since().includes("> Press Enter to pick a map"));
  home.type(ENTER);
  await home.until("Add places to");
  assert.equal(of("maps").length, 1);
  assert.deepEqual(home.frame().slice(1, 4), [
    "› Japan Trip   12 places · draft",
    "  Food         12 places · draft",
    "  New map…",
  ]);
  home.type(DOWN);
  await home.until("› Food");
  home.type(ENTER);
  await home.result("Now adding to Food");
  assert.deepEqual(home.config.focus(SERVER, ME.id), { map_id: FOOD.id, ref: "@julian/food", title: "Food" });
  assert.deepEqual(home.config.get("focus_places"), { map_id: FOOD.id, places: 12 });
  assert.ok(home.since().includes("> Search for a place to add to Food"));
  await home.leave();
});

test("no map in focus: New map asks for a title and makes it", async (t) => {
  const made = fakeMap({ id: FOOD.id, ref: "@julian/nippon", title: "Nippon" });
  const { api, of } = server({ maps: async () => [], createMap: async () => ({ map: made }) });
  const home = open(t, { api, config: memoryConfig() });
  await home.ready();
  home.type(ENTER);
  await home.until("› New map…");
  home.type(ENTER);
  await home.until("Map title: ");
  home.type("Nippon");
  await home.until("Map title: Nippon");
  home.type(ENTER);
  await home.result("Now adding to Nippon");
  assert.deepEqual(of("createMap"), [[{ title: "Nippon" }]]);
  assert.equal(home.config.focus(SERVER, ME.id)?.map_id, made.id);
  await home.leave();
});

test("a map renamed from the home screen goes by its new title", async (t) => {
  const renamed = fakeMap({ title: "Nippon", ref: "@julian/nippon" });
  let map = MAP;
  const { api, of } = server({
    map: async () => map,
    updateMap: async () => {
      map = renamed;
      return { map };
    },
  });
  const home = open(t, { api });
  await home.submit("/map rename japan-trip Nippon");
  await home.result("Renamed to Nippon");
  assert.deepEqual(of("updateMap"), [[MAP.id, { title: "Nippon" }]]);
  assert.equal(home.config.focus(SERVER, ME.id)?.title, "Nippon");
  assert.ok(home.frame().includes("> Search for a place to add to Nippon"), home.frame().join("\n"));
  assert.ok(home.screen()[4]?.includes("Nippon"), home.screen().join("\n"));
  await home.leave();
});

test("a focused map that is gone is dropped", async (t) => {
  const { api } = server({
    map: async () => {
      throw new DiasError("not_found", "Not found");
    },
  });
  const home = open(t, { api });
  await home.until("> Press Enter to pick a map");
  assert.equal(home.config.focus(SERVER, ME.id), null);
  await home.leave();
});

// ---------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------

test("/map list prints the maps", async (t) => {
  const { api, of } = server();
  const home = open(t, { api });
  await home.submit("/map list");
  await home.result("✦  Japan Trip  @julian/japan-trip  draft  12 places · 1 spot");
  assert.deepEqual(of("maps"), [[{}]]);
  await home.leave();
});

test("/sh and Enter runs /show", async (t) => {
  const { api, of } = server({
    items: async () => ({
      items: [{ item_id: "i1", ref: "city/kyoto", kind: "catalog", type: "city", name: "Kyoto", name_local: "京都" }],
      next_cursor: "c2",
    }),
  });
  const home = open(t, { api });
  await home.ready();
  home.type("/sh");
  await home.until("> /sh");
  home.type(ENTER);
  await home.result("Kyoto (京都)  city  city/kyoto");
  assert.ok(home.since().includes("> /show\r\n"));
  assert.ok(home.since().includes("More: /map show @julian/japan-trip --cursor c2"), "the next page as a slash command");
  assert.deepEqual(of("items"), [[MAP.id, {}]]);
  await home.leave();
});

test("/map opens the picker on the map in focus", async (t) => {
  const { api } = server({ maps: async () => [FOOD, MAP] });
  const home = open(t, { api });
  await home.submit("/map");
  await home.until("› Japan Trip");
  home.type(ESC);
  await home.ready();
  assert.deepEqual(home.screen(), [
    ...header("Japan Trip · 12 places"),
    "> /map",
    "",
    ...box(PLACEHOLDER),
  ]);
  assert.equal(home.config.focus(SERVER, ME.id)?.map_id, MAP.id);
  await home.leave();
});

test("an unknown command is a usage error, and the loop goes on until quit", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  await home.submit("/nope");
  await home.result('Unknown command "nope"');
  assert.deepEqual(home.screen().slice(7), [
    "> /nope",
    "",
    '  Unknown command "nope"',
    "",
    ...box("/help", FILL),
  ]);
  await home.submit("quit");
  await home.ended();
});

test("/show takes its flags", async (t) => {
  const { api, of } = server({ items: async () => ({ items: [], next_cursor: null }) });
  const home = open(t, { api });
  await home.submit("/show --limit 5");
  await home.result("No places yet");
  assert.deepEqual(of("items"), [[MAP.id, { limit: 5 }]]);
  await home.leave();
});

test("a command that would read stdin is refused", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  for (const line of ["/add -", "/resolve -"]) {
    await home.submit(line);
    await home.result("There is no stdin to read in here");
    assert.equal(home.rt.in.listenerCount("readable"), 0);
  }
  await home.leave();
});

test("a question a command asks gets the keys, on the same screen", async (t) => {
  const { api, of } = server({
    deleteMap: async () => ({ map: MAP, removed: { items: 12, spots: 1, routes: 0 } }),
  });
  const home = open(t, { api });
  await home.submit("/map delete japan-trip --confirm japan-trip");
  await home.until("[y/N]");
  home.type("y");
  await home.result("✦ Japan Trip deleted");
  assert.deepEqual(of("deleteMap"), [[MAP.id, "japan-trip"]]);
  assert.deepEqual(home.screen(), [
    ...header("No map in focus"),
    "> /map delete japan-trip --confirm japan-trip",
    "",
    "  Delete Japan Trip and its 12 places and 1 spot? yes",
    "  ✦ Japan Trip deleted",
    "  No map in focus now. Run: /map use <map>",
    "",
    ...box("Press Enter to pick a map"),
  ]);
  await home.leave();
});

test("a prompt a command opens before anything else gets the keys", async (t) => {
  const answers: (string | null)[] = [];
  const ask: CommandDef = {
    path: ["ask"],
    summary: "Ask",
    auth: false,
    run: (ctx) =>
      ctx.prompter.input("Name").then((name) => {
        answers.push(name);
        return { data: {}, message: `Hello\u001b[31m ${name}` };
      }),
  };
  const home = open(t, { api: server().api, commands: [...COMMANDS, ask] });
  await home.submit("/ask");
  await home.until("Name: ");
  home.type(`Nara${ENTER}`);
  await home.result("Hello Nara");
  assert.deepEqual(answers, ["Nara"]);
  assert.ok(!home.rt.out.text().includes("\u001b[31m"), "a message is cleaned");
  await home.leave();
});

test("a token typed at the prompt is not repeated", async (t) => {
  const token = "dias_pat_S3cr3tValue";
  const { api } = server({ search: NOTHING });
  const home = open(t, { api });
  await home.submit(token);
  await home.until("> [hidden]");
  await home.until(() => home.frame().includes(HINT));
  assert.ok(!home.screen().join("\n").includes("S3cr3t"), home.screen().join("\n"));
  await home.submit(`/whoami ${token}`);
  await home.result('Unexpected argument "[hidden]"');
  assert.ok(home.screen().includes("> /whoami [hidden]"));
  home.type(UP);
  await home.until("> /whoami [hidden]");
  home.type(UP);
  await home.until("> [hidden]");
  home.type(ESC);
  await home.until(() => home.frame().includes(FILL));
  assert.deepEqual(home.frame(), box("/whoami", FILL), "the offer is still there under a recalled line");
  await home.turnDown();
  await home.leave();
});

// ---------------------------------------------------------------------------
// The command the box offers
// ---------------------------------------------------------------------------

test("offered: the command a hint names, as a line for the box", () => {
  for (const [hint, line] of [
    ["Did you mean: dias help", "/help"],
    ["Run: dias map list", "/map list"],
    ['Try: dias search "Kyoto"', '/search "Kyoto"'],
    ["Usage: dias map rename <map> <title>", "/map rename "],
    ["Usage: dias map show [<map>] [--type <type>]", "/map show "],
    ['Try: dias add spot "Blue Bottle" --at <lat,lng>', '/add spot "Blue Bottle" --at '],
    ['Try: dias add spot "Foo [bar] <3" --at <lat,lng>', '/add spot "Foo [bar] <3" --at '],
    ["Type /login", "/login"],
    ["Type /map", "/map"],
  ] as const)
    assert.equal(offered(hint), line, hint);
  for (const hint of [
    "",
    "Check your connection",
    "Try again shortly",
    "Did you mean: --limit",
    "Try: --map <map>",
    "Run: npm update -g @bialowas/dias-cli",
    "Run: dias ",
    "Type at least 2 characters",
    "Then run: dias map list",
  ])
    assert.equal(offered(hint), null, hint);
});

test("a command an error names is offered in the box, and Right or Tab then Enter runs it", async (t) => {
  for (const key of [RIGHT, TAB]) {
    const home = open(t, { api: server().api });
    await home.submit("/statsu");
    await home.result('Unknown command "statsu"');
    assert.deepEqual(home.screen().slice(7), [
      "> /statsu",
      "",
      '  Unknown command "statsu"',
      "",
      ...box("/status", FILL),
    ]);
    assert.deepEqual(home.cursor(), ["> ".length, "/"]);
    assert.doesNotMatch(home.text(), /Did you mean/);
    home.type(key);
    await home.cursorAfter("/status");
    assert.equal(home.frame()[1], "> /status");
    assert.ok(!home.frame().includes(FILL));
    home.type(ENTER);
    await home.result("Version");
    assert.ok(home.screen().includes("> /status"));
    assert.deepEqual(home.frame(), box(PLACEHOLDER), "the offer is over");
    await home.leave();
  }
});

test("an offered command with a blank stops before it, ready to type on", async (t) => {
  const renamed = fakeMap({ title: "Nippon", ref: "@julian/nippon" });
  const { api, of } = server({ updateMap: async () => ({ map: renamed }) });
  const home = open(t, { api });
  await home.submit("/map rename");
  await home.result("Missing <map>");
  assert.doesNotMatch(home.text(), /Usage:/);
  assert.deepEqual(home.frame(), box("/map rename", FILL));
  home.type(RIGHT);
  await home.cursorAfter("/map rename ");
  assert.deepEqual(home.frame(), box("/map rename"));
  home.type("japan-trip Nippon");
  await home.until("> /map rename japan-trip Nippon");
  home.type(ENTER);
  await home.result("Renamed to Nippon");
  assert.deepEqual(of("updateMap"), [[MAP.id, { title: "Nippon" }]]);
  await home.leave();
});

test("typing, Esc or the next line turns the offer down", async (t) => {
  const home = open(t, { api: server({ search: NOTHING }).api });
  const offer = async () => {
    await home.submit("/nope");
    await home.result('Unknown command "nope"');
    assert.deepEqual(home.frame(), box("/help", FILL));
  };
  await offer();
  home.type("k");
  await home.until("> k");
  assert.deepEqual(home.frame(), box("k"));
  home.type(BACKSPACE);
  await home.until(`> ${PLACEHOLDER}`);
  assert.deepEqual(home.frame(), box(PLACEHOLDER));

  await offer();
  await home.turnDown();
  assert.deepEqual(home.frame(), box(PLACEHOLDER));
  home.type(RIGHT);
  home.type("nara");
  await home.until("> nara");
  assert.deepEqual(home.frame(), box("nara"), "Right has nothing to fill in any more");
  home.type(ENTER);
  await home.result("No place matches");

  await offer();
  home.type(ENTER);
  await home.until(() => home.frame().includes(HINT));
  assert.deepEqual(home.frame(), box(PLACEHOLDER));
  await home.leave();
});

test("signed out, the box offers /login, and it signs in", async (t) => {
  const scene = signInScene();
  const home = open(t, { api: server().api, ...scene });
  await home.submit("kyoto");
  await home.result("Not signed in");
  home.type(RIGHT);
  await home.cursorAfter("/login");
  home.type(ENTER);
  await home.until("Open this link:");
  scene.browser.resolve();
  await home.until("Add places to");
  home.type(ENTER);
  await home.result("Now adding to Japan Trip");
  await home.leave();
});

test("with no map in focus, the box offers /map, and it opens the picker", async (t) => {
  const home = open(t, { api: server().api, config: memoryConfig() });
  await home.submit("/open");
  await home.result("No map in focus");
  assert.deepEqual(home.frame(), box("/map", FILL));
  home.type(RIGHT);
  await home.cursorAfter("/map");
  home.type(ENTER);
  await home.until("Add places to");
  home.type(ENTER);
  await home.result("Now adding to Japan Trip");
  await home.leave();
});

test("a hint that names no command is printed under the message", async (t) => {
  const { api } = server({
    search: async () => {
      throw new DiasError("network", "Can't reach dias.travel", { hint: "Check your connection" });
    },
  });
  const home = open(t, { api, color: true });
  await home.submit("kyoto");
  await home.result("Can't reach dias.travel");
  assert.deepEqual(home.screen().slice(7), [
    "> kyoto",
    "",
    "  Can't reach dias.travel",
    "  Check your connection",
    "",
    ...box(PLACEHOLDER),
  ]);
  assert.ok(home.rt.out.text().includes(`    ${createStyle(24).dim("Check your connection")}\r\n`));
  await home.submit("/map show --limt 5");
  await home.result('Unknown flag "--limt"');
  assert.ok(home.screen().includes("  Did you mean: --limit"));
  assert.deepEqual(home.frame(), box(PLACEHOLDER));
  await home.leave();
});

// ---------------------------------------------------------------------------
// The room a command has
// ---------------------------------------------------------------------------

test("a list of maps and the help text are laid out for the room between the margins", async (t) => {
  const map = fakeMap({ title: "A very long map title ".repeat(6).trim() });
  const home = open(t, { api: server({ map: async () => map, maps: async () => [map] }).api, config: focused(map) });
  await home.submit("/map list");
  await home.result("@julian/japan-trip");
  const row = home.screen().find((line) => line.includes("@julian/japan-trip")) ?? "";
  // The margin has been cut from the left already.
  assert.equal(displayWidth(row), 80 - 2 * MARGIN, "the title is cut to the last column inside the margins");
  await home.submit("/help");
  await home.result("dias help agents for AI agents.");
  const lines = home.screen();
  assert.deepEqual(home.lines(), lines, "no line wrapped");
  const footer = lines.slice(lines.findIndex((line) => line.includes("Run dias on its own")), -5);
  assert.equal(footer.join(" ").replaceAll(/\s+/g, " ").trim().split(". ").length, 3, footer.join("\n"));
  for (const line of footer) assert.ok(displayWidth(line) <= 80 - 2 * MARGIN, line);
  await home.leave();
});

test("/quit leaves", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  await home.submit("/quit");
  await home.ended();
});

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

test("? shows and hides the shortcuts", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  await home.ready();
  home.type("?");
  await home.until("Type a place, press Enter, pick the match");
  assert.ok(home.frame().includes(`> ${PLACEHOLDER}`), "the ? is not typed");
  home.type("?");
  await home.ready();
  assert.ok(!home.frame().join("\n").includes("pick the match"));
  home.type("?");
  await home.until("pick the match");
  home.type(ESC);
  await home.ready();
  home.type("a?");
  await home.until("> a?");
  home.type(ESC);
  await home.until(`> ${PLACEHOLDER}`);
  await home.leave();
});

test("the box shows the rest of the chosen command, and Right or Tab fills it in", async (t) => {
  const home = open(t, { api: server().api });
  await home.ready();
  for (const key of [RIGHT, TAB]) {
    home.type("/s");
    await home.until("> /show");
    assert.deepEqual(home.cursor(), ["> /s".length, "h"], "only /s is typed");
    home.type(LEFT);
    await home.cursorAfter("/");
    assert.equal(home.frame()[1], "> /s", "nothing is offered in the middle of the line");
    home.type(RIGHT);
    await home.cursorAfter("/s");
    assert.equal(home.frame()[1], "> /show", "Right only moved the cursor");
    home.type(key);
    await home.cursorAfter("/show ");
    assert.deepEqual(home.frame(), box("/show"));
    home.type(LEFT);
    await home.cursorAfter("/show");
    home.type(RIGHT);
    await home.cursorAfter("/show ");
    home.type(ESC);
    await home.until(`> ${PLACEHOLDER}`);
  }
  home.type("/s");
  await home.until("> /show");
  home.type(DOWN);
  await home.until(() => chosenRows(home.frame())[0] !== "/show");
  assert.equal(home.frame()[1], `> ${chosenRows(home.frame())[0]}`, "it follows the chosen row");
  home.type(ESC);
  await home.until(`> ${PLACEHOLDER}`);
  await home.leave();
});

/** The marked rows of the `/` list. */
const chosenRows = (frame: string[]) => frame.flatMap((line) => /^› (\/\S+)/.exec(line)?.[1] ?? []);

test("/ lists the commands with the first chosen, and Tab completes it", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  await home.ready();
  home.type("/");
  await home.until("Switch maps, or make a new one");
  const listed = home.frame().flatMap((line) => /^[› ] (\/\S+)/.exec(line)?.[1] ?? []);
  assert.deepEqual(listed.slice(0, 3), ["/map", "/show", "/open"]);
  assert.ok(!listed.includes("/login"), "already signed in");
  assert.deepEqual(chosenRows(home.frame()), ["/map"]);
  home.type("\t");
  await home.until(() => home.cursor()?.[0] === "> /map ".length);
  assert.deepEqual(home.frame(), box("/map"));
  home.type(ESC);
  await home.until(`> ${PLACEHOLDER}`);
  home.type("/zzz");
  await home.until("No command starts with that");
  home.type(ESC);
  await home.ready();
  await home.leave();
});

test("Down then Enter runs the second command of the / list", async (t) => {
  const { api, of } = server({ items: async () => ({ items: [], next_cursor: null }) });
  const home = open(t, { api });
  await home.ready();
  home.type("/");
  await home.until("› /map");
  home.type(DOWN);
  await home.until("› /show");
  assert.deepEqual(chosenRows(home.frame()), ["/show"]);
  assert.equal(home.frame()[1], "> /show");
  assert.deepEqual(home.cursor(), ["> /".length, "s"], "the line itself does not change");
  home.type(ENTER);
  await home.result("No places yet");
  assert.ok(home.screen().includes("> /show"));
  assert.deepEqual(of("items"), [[MAP.id, {}]]);
  await home.leave();
});

test("the / list wraps around at both ends, and shows 8 rows that follow the chosen one", async (t) => {
  const known = new Set(HOME_COMMANDS.map((command) => command.name));
  const names = COMMANDS.filter((def) => !def.hidden && def.path.length === 1).map((def) => def.path[0] ?? "");
  const last = names.filter((name) => !known.has(name)).at(-1) ?? "";
  const home = open(t, { api: server().api });
  await home.ready();
  home.type("/");
  await home.until("› /map");
  assert.equal(home.frame().length, 3 + 8);
  home.type(UP);
  await home.until(`› /${last}`);
  assert.deepEqual(chosenRows(home.frame()), [`/${last}`]);
  assert.equal(home.frame().length, 3 + 8);
  assert.ok(home.frame().at(-1)?.startsWith(`› /${last}`), "the list has scrolled to its end");
  home.type(DOWN);
  await home.until("› /map");
  assert.deepEqual(chosenRows(home.frame()), ["/map"]);
  home.type(ESC);
  await home.ready();
  await home.leave();
});

test("typing on starts the / list over: on its first row, or on the command it names", async (t) => {
  const sho: CommandDef = {
    path: ["sho"],
    summary: "A shorter name",
    auth: false,
    run: async () => ({ data: {}, message: "Ran sho" }),
  };
  const home = open(t, { api: server().api, commands: [...COMMANDS, sho] });
  await home.ready();
  home.type("/");
  await home.until("› /map");
  home.type(`${DOWN}${DOWN}`);
  await home.until("› /open");
  home.type("s");
  await home.until("› /show");
  assert.deepEqual(chosenRows(home.frame()), ["/show"]);
  home.type("ho");
  await home.until("› /sho ");
  assert.deepEqual(home.frame().slice(3), ["  /show   List the places on this map", "› /sho    A shorter name"]);
  home.type(ENTER);
  await home.result("Ran sho");
  await home.leave();
});

test("Tab completes the chosen row of the / list, and the space after it ends the list", async (t) => {
  const { api, of } = server({ items: async () => ({ items: [], next_cursor: null }) });
  const home = open(t, { api });
  await home.ready();
  home.type("/");
  await home.until("› /map");
  home.type(DOWN);
  await home.until("› /show");
  home.type("\t");
  await home.until(() => home.cursor()?.[0] === "> /show ".length);
  assert.deepEqual(home.frame(), box("/show"));
  home.type("--limit 5");
  await home.until("> /show --limit 5");
  home.type(ENTER);
  await home.result("No places yet");
  assert.deepEqual(of("items"), [[MAP.id, { limit: 5 }]]);
  await home.leave();
});

test("Up and Down walk the history, but not while the / list is up", async (t) => {
  const { api } = server({ search: NOTHING, items: async () => ({ items: [], next_cursor: null }) });
  const home = open(t, { api });
  await home.submit("nara");
  await home.result("No place matches");
  await home.submit("/show --limit 5");
  await home.result("No places yet");
  home.type(UP);
  await home.until("> /show --limit 5");
  home.type(UP);
  await home.until("> nara");
  home.type(DOWN);
  await home.until("> /show --limit 5");
  home.type(DOWN);
  await home.until(`> ${PLACEHOLDER}`);
  home.type("/");
  await home.until("› /map");
  home.type(UP);
  await home.until("› /");
  assert.deepEqual(home.cursor()?.[0], "> /".length, "the last line is not brought back");
  assert.equal(home.frame()[1], `> ${chosenRows(home.frame())[0]}`);
  home.type(ESC);
  await home.ready();
  await home.leave();
});

test("a bare command brought back from the history does not capture the arrows", async (t) => {
  const home = open(t, { api: server({ search: NOTHING }).api });
  await home.submit("nara");
  await home.result("No place matches");
  await home.submit("/status");
  await home.result("Version");
  await home.submit("/whoami");
  await home.result("@julian");
  home.type(UP);
  await home.until("> /whoami");
  home.type(UP);
  await home.until("> /status");
  home.type(UP);
  await home.until("> nara");
  home.type(DOWN);
  await home.until("> /status");
  home.type(DOWN);
  await home.until("> /whoami");
  home.type(DOWN);
  await home.until(`> ${PLACEHOLDER}`);
  home.type(UP);
  await home.until("> /whoami");
  home.type(ENTER);
  await home.result("@julian");
  await home.leave();
});

// `at` in the prompt of src/ui/interactive.ts stays on the recalled line when that line is cleared or edited.
test("a command typed after a recalled line was cleared has the arrows again", async (t) => {
  const home = open(t, { api: server({ search: NOTHING }).api });
  await home.submit("nara");
  await home.result("No place matches");
  home.type(UP);
  await home.until("> nara");
  home.type(ESC);
  await home.until(`> ${PLACEHOLDER}`);
  home.type("/");
  await home.until("› /map");
  home.type(DOWN);
  await home.until("› /show");
  home.type(ESC);
  await home.until(`> ${PLACEHOLDER}`);
  await home.leave();
});

test("Up brings back the last line, Down what was being typed", async (t) => {
  const { api } = server({ search: NOTHING });
  const home = open(t, { api });
  await home.submit("nara");
  await home.result("No place matches");
  home.type("dra");
  await home.until("> dra");
  assert.deepEqual(home.cursor(), ["> dra".length, " "]);
  home.type(UP);
  await home.until("> nara");
  home.type(DOWN);
  await home.until("> dra");
  home.type(ESC);
  await home.until("> Search for a place");
  await home.leave();
});

test("Ctrl-C clears the line, then leaves", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  await home.ready();
  home.type("kyoto");
  await home.until("> kyoto");
  home.type(CTRL_C);
  await home.until("Ctrl-C again to leave");
  assert.ok(home.frame().includes(`> ${PLACEHOLDER}`));
  home.type(CTRL_C);
  await home.ended();
});

test("Ctrl-D leaves only on an empty line", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  await home.ready();
  home.type(`k${CTRL_D}y`);
  await home.until("> ky");
  home.type(CTRL_C);
  await home.until("again to leave");
  home.type(CTRL_D);
  await home.ended();
});

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

test("text written by strangers never reaches the terminal raw", async (t) => {
  const evil = (text: string) => `${text}\u001b[31m\nX\u001b]0;owned\u0007`;
  const map = fakeMap({ title: evil("Trip") });
  const { api } = server({
    map: async () => map,
    maps: async () => [map],
    search: async () => ({ results: [{ ...KYOTO, name: evil("Kyoto"), subtitle: evil("Japan") }] }),
  });
  const home = open(t, { api, config: focused(map) });
  await home.ready();
  assert.ok(home.screen().some((line) => line.endsWith("Trip X · 12 places")));
  await home.submit("kyoto");
  await home.until("› Kyoto X");
  home.type(ENTER);
  await home.result("Kyoto X added to Trip X");
  await home.submit("/map list");
  await home.result("✦  Trip X");
  await home.submit("/map");
  await home.until("› Trip X");
  home.type(ENTER);
  await home.result("Now adding to Trip X");
  await home.leave();
  const raw = home.rt.out.text();
  assert.ok(!raw.includes("\u001b[31m"));
  assert.ok(!raw.includes("\u001b]"));
  assert.doesNotMatch(raw, /[^\r]\n/, "every line break is the screen's own");
});

test("orange is only on the waiting star and on the chosen row of a list", async (t) => {
  const home = open(t, { api: server().api, color: true });
  await home.submit("kyoto");
  await home.until("Enter to add");
  home.type(ENTER);
  await home.result("Kyoto added to Japan Trip");
  home.type("/");
  await home.until("› /map");
  home.type(ESC);
  await home.ready();
  await home.leave();
  const raw = home.rt.out.text();
  // eslint-disable-next-line no-control-regex
  const orange = [...raw.matchAll(/\u001b\[38;2;255;79;0m(?:\u001b\[1m)?([^\u001b]*)/g)].map((match) => match[1]?.trim());
  // How far the star gets through its pulse depends on the time.
  const seen = new Set(orange.map((text) => (text && "✧✦·".includes(text) ? "pulse" : text)));
  assert.deepEqual([...seen], ["pulse", "›", "Kyoto", "/map"]);
  assert.ok(raw.includes("  ✦ Kyoto added to Japan Trip\r\n"), "a result has no colour");
});

// A frame that scrolls can't be repainted: its first lines are out of the cursor's reach.
for (const [columns, rows] of [
  [80, 24],
  [50, 12],
  [20, 9],
  [80, 8],
] as const)
  test(`no frame is larger than a ${columns} by ${rows} window`, async (t) => {
    const { api } = server();
    const home = open(t, { api, columns, rows });
    // The narrowest window cuts the end of the hint.
    const hint = "? for shortc";
    await home.until(hint);
    home.type("/");
    await home.until("› /map");
    home.type(UP);
    await home.until("› /");
    home.type(ESC);
    await home.until(hint);
    home.type("?");
    await home.until("  Kyoto");
    home.type(ESC);
    await home.until(hint);
    await home.submit("kyoto", hint);
    await home.until("› Kyoto");
    home.type(ESC);
    await home.until("Nothing added");
    await home.until(hint);
    await home.leave();
    for (const frame of frames(home.rt.out.text())) {
      // The cursor rests on a line of its own under the frame.
      assert.ok(frame.length < rows, `${frame.length} lines in ${rows} rows:\n${frame.join("\n")}`);
      for (const line of frame) assert.ok(displayWidth(line) <= columns - MARGIN, line);
    }
  });
