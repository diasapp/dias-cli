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
import type { ApiClient, CommandDef, ConfigStore, Identity, Session } from "../../src/core/types.ts";
import { createStyle, displayWidth, stripAnsi } from "../../src/output/style.ts";
import { headerLines } from "../../src/ui/home.ts";
import { runInteractive } from "../../src/ui/interactive.ts";
import { fakeContext, fakeMap, fakeOutput, fakeRuntime, ME, memoryConfig } from "../helpers.ts";
import { frames, lastFrame, Vt } from "./fake-terminal.ts";

const SERVER = "https://dias.travel";
const MAP = fakeMap();
const FOOD = fakeMap({ id: "33333333-3333-4333-8333-333333333333", ref: "@julian/food", title: "Food" });
const ENTER = "\r";
const ESC = "\u001b";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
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
}

/** What the header looks like at 80 columns: signed out, or @julian and their map. */
function header(map: string | null, signedIn = true): string[] {
  const info = {
    version: "0.1.0",
    signedIn,
    username: signedIn ? ME.username : null,
    map: map === null ? null : { title: map, detail: null },
  };
  return headerLines(createStyle(0), 80, info).map((line) => line.trimEnd());
}

const RULE = "─".repeat(80);
const box = (placeholder: string) => [RULE, `> ${placeholder}`, RULE, "? for shortcuts"];

function open(
  t: TestContext,
  { api, session, config = focused(), commands = COMMANDS, columns = 80, rows = 24 }: Options = {},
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

  const vt = new Vt(columns, rows);
  let drawn = 0;
  /** The scrollback and the window as they are now. */
  const screen = () => {
    const all = rt.out.text();
    vt.write(all.slice(drawn));
    drawn = all.length;
    return vt.rows();
  };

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
    /** Another window width, with everything on screen wrapped again. */
    resize(width: number) {
      screen();
      vt.reflow(width);
      Object.assign(rt.out, { columns: width });
      rt.out.emit("resize");
    },
    /** One header is on screen, it is up to date, and no two empty lines follow each other. */
    assertTidy(headers = 1) {
      const lines = screen();
      const at = lines.flatMap((line, i) => (line.includes("dias cli 0.1.0") ? [i] : []));
      assert.equal(at.length, headers, `${at.length} headers:\n${lines.join("\n")}`);
      lines.forEach((line, i) => assert.ok(line !== "" || lines[i + 1] !== "", `two empty lines at ${i}:\n${lines.join("\n")}`));
    },
    since,
    until,
    type,
    text: () => stripAnsi(rt.out.text()),
    /** The last frame drawn since the last key. */
    frame: () => lastFrame(rt.out.text().slice(mark)),
    ready: () => until("? for shortcuts"),
    /** Types a line, then Enter. */
    async submit(line: string) {
      await until(() => home.frame().includes("? for shortcuts"));
      type(line);
      await until(`> ${line}`);
      type(ENTER);
    },
    /** Waits for a result, then for the prompt that follows it. */
    async result(text: string, headers = 1) {
      await until(text);
      await until(() => home.frame().includes("? for shortcuts"));
      home.assertTidy(headers);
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
      assert.ok(!screen().includes("? for shortcuts"), "the prompt is gone");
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
  await home.result("Type /login");
  assert.match(home.since(), /> kyoto\r\nNot signed in\r\nType \/login\r\n/);
  assert.deepEqual(calls, []);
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
      ctx.out.notice("Open this link:");
      ctx.out.notice(LINK);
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
  assert.deepEqual(home.screen(), [...header(null, false), "", ...box("Press Enter to sign in")]);
  home.type(ENTER);
  await home.until("Open this link:");
  await home.until(() => linkShown(home.screen()));

  scene.browser.resolve();
  await home.until("Add places to");
  assert.ok(!linkShown(home.screen()));
  home.type(ENTER);
  await home.result("Now adding to Japan Trip");
  assert.deepEqual(home.screen(), [
    ...header("Japan Trip · 12 places"),
    "",
    "✦ Signed in as @julian",
    "✦ Now adding to Japan Trip",
    "",
    ...box("Add a place to Japan Trip"),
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
  assert.ok(linkShown(home.screen()), home.screen().join("\n"));
  home.type(ENTER);
  await home.until("Add places to");
  home.type(ENTER);
  await home.result("Now adding to Japan Trip");
  assert.deepEqual(scene.codes, ["dias_ac_S3cr3t"]);
  assert.deepEqual(home.screen(), [
    ...header("Japan Trip · 12 places"),
    "",
    "✦ Signed in as @julian",
    "✦ Now adding to Japan Trip",
    "",
    ...box("Add a place to Japan Trip"),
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
  await home.until(() => home.frame().includes("? for shortcuts"));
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
    assert.deepEqual(home.screen().slice(7, 13), [
      "",
      KEYCHAIN,
      "✦ Signed in as @julian",
      "✦ Now adding to Japan Trip",
      "",
      RULE,
    ]);
    assert.ok(!linkShown(home.screen()));
    await home.leave();
  }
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
  assert.deepEqual(home.screen().slice(-15), [
    ...header("Japan Trip · 12 places"),
    "",
    "✦ Signed in as @julian",
    "✦ Now adding to Japan Trip",
    "",
    ...box("Add a place to Japan Trip"),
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
    "",
    "> /logout",
    "✦ Signed out",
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
  assert.deepEqual(home.screen(), [...header("Japan Trip · 12 places"), "", ...box("kyo")]);
  assert.deepEqual(home.config.get("focus_places"), { map_id: MAP.id, places: 12 });
  home.type(ESC);
  await home.until("> Add a place");
  await home.leave();
  assert.deepEqual(home.screen(), header("Japan Trip · 12 places"), "the header stays after leaving");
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
    home.resize(columns);
    assert.equal(home.frame()[0], "─".repeat(columns));
    assert.equal(home.frame().length, 4);
  }
  await home.submit("kyoto");
  await home.until("Enter to add");
  home.type(ENTER);
  await home.result("Kyoto added to");
  assert.deepEqual(home.screen().slice(0, 4), ["dias cli 0.1.0", "@julian", "Japan Trip · 13 places", ""]);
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
  assert.deepEqual(home.screen().slice(7), ["", "> /map", "a warning", "a notice", "a step"]);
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
  assert.deepEqual(home.frame().slice(0, 3), [
    "Add to Japan Trip",
    "› Kyoto         City in Japan",
    "  More places…  Look beyond the Dias catalog",
  ]);
  home.type(ENTER);
  await home.result("✦ Kyoto added to Japan Trip");
  assert.deepEqual(of("addItems"), [[MAP.id, { items: [{ ref: "city/kyoto" }] }]]);
  assert.deepEqual(home.config.get("focus_places"), { map_id: MAP.id, places: 13 });
  assert.deepEqual(home.screen(), [
    ...header("Japan Trip · 13 places"),
    "",
    "> kyoto",
    "✦ Kyoto added to Japan Trip",
    "",
    ...box("Add a place to Japan Trip"),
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
  assert.ok(home.frame().includes("› Kyoto Cafe  Cafe · Oakland · California"));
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
      if (searches === 1) throw new DiasError("rate_limited", "Too many requests. Try again in 12 s.", { retryAfter: 12 });
      return { results: [KYOTO] };
    },
  });
  const home = open(t, { api });
  await home.submit("kyoto");
  await home.result("Too many requests. Try again in 12 s.");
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
  assert.deepEqual(
    home
      .frame()
      .slice(1, 4)
      .map((line) => line.trimEnd()),
    ["› Japan Trip  12 places · draft", "  Food        12 places · draft", "  New map…"],
  );
  home.type(DOWN);
  await home.until("› Food");
  home.type(ENTER);
  await home.result("Now adding to Food");
  assert.deepEqual(home.config.focus(SERVER, ME.id), { map_id: FOOD.id, ref: "@julian/food", title: "Food" });
  assert.deepEqual(home.config.get("focus_places"), { map_id: FOOD.id, places: 12 });
  assert.ok(home.since().includes("> Add a place to Food"));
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
  assert.ok(home.frame().includes("> Add a place to Nippon"), home.frame().join("\n"));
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
    "",
    "> /map",
    "",
    ...box("Add a place to Japan Trip"),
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
    "",
    "> /nope",
    'Unknown command "nope"',
    "Run: /help",
    "",
    ...box("Add a place to Japan Trip"),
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
    "",
    "> /map delete japan-trip --confirm japan-trip",
    "Delete Japan Trip and its 12 places and 1 spot? yes",
    "✦ Japan Trip deleted",
    "No map in focus now. Run: /map use <map>",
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
  await home.until(() => home.frame().includes("? for shortcuts"));
  assert.ok(!home.screen().join("\n").includes("S3cr3t"), home.screen().join("\n"));
  await home.submit(`/whoami ${token}`);
  await home.result('Unexpected argument "[hidden]"');
  assert.ok(home.screen().includes("> /whoami [hidden]"));
  home.type(UP);
  await home.until("> /whoami [hidden]");
  home.type(UP);
  await home.until("> [hidden]");
  home.type(ESC);
  await home.until("> Add a place");
  await home.leave();
});

test("a suggested command is written the way it is typed here", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  await home.submit("/statsu");
  await home.result('Unknown command "statsu"');
  assert.match(home.since(), /Did you mean: \/status/);
  await home.submit("/map rename");
  await home.result("Missing <map>");
  assert.match(home.since(), /Usage: \/map rename <map> <title>/);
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
  assert.ok(home.frame().includes("> Add a place to Japan Trip"), "the ? is not typed");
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
  await home.until("> Add a place to Japan Trip");
  await home.leave();
});

test("/ lists the commands and Tab completes the first", async (t) => {
  const { api } = server();
  const home = open(t, { api });
  await home.ready();
  home.type("/");
  await home.until("Switch maps, or make a new one");
  const listed = home.frame().flatMap((line) => /^ {2}(\/\S+)/.exec(line)?.[1] ?? []);
  assert.deepEqual(listed.slice(0, 3), ["/map", "/show", "/open"]);
  assert.ok(!listed.includes("/login"), "already signed in");
  home.type("\t");
  await home.until("> /map ");
  home.type(ESC);
  await home.until("> Add a place to Japan Trip");
  home.type("/zzz");
  await home.until("No command starts with that");
  home.type(ESC);
  await home.ready();
  await home.leave();
});

test("Up brings back the last line, Down what was being typed", async (t) => {
  const { api } = server({ search: NOTHING });
  const home = open(t, { api });
  await home.submit("nara");
  await home.result("No place matches");
  home.type("dra");
  await home.until("> dra");
  home.type(UP);
  await home.until("> nara");
  home.type(DOWN);
  await home.until("> dra");
  home.type(ESC);
  await home.until("> Add a place");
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
  assert.ok(home.frame().includes("> Add a place to Japan Trip"));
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
    await home.ready();
    home.type("/");
    await home.until("  /map");
    home.type(ESC);
    await home.ready();
    home.type("?");
    await home.until("  Kyoto");
    home.type(ESC);
    await home.ready();
    await home.leave();
    for (const frame of frames(home.rt.out.text())) {
      assert.ok(frame.length <= rows, `${frame.length} lines in ${rows} rows:\n${frame.join("\n")}`);
      for (const line of frame) assert.ok(displayWidth(line) <= columns, line);
    }
  });
