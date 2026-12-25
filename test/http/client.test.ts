import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DiasError } from "../../src/core/errors.ts";
import type { ApiClient, Session } from "../../src/core/types.ts";
import { printError } from "../../src/output/envelope.ts";
import { createOutput } from "../../src/output/mode.ts";
import { createApiClient } from "../../src/runtime/http.ts";
import type { ApiClientOptions } from "../../src/runtime/http.ts";
import { fakeMap, fakeRuntime, fakeSession, ME, NO_GLOBALS } from "../helpers.ts";

const ID = "22222222-2222-4222-8222-222222222222";
const TOKEN = "dias_pat_TOPSECRETTOKEN";
const KEY = /^[A-Za-z0-9_-]{22}$/;

interface Sent {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}
type Step = Response | Error | ((signal: AbortSignal) => Promise<Response>);

const ok = (data: unknown) => Response.json({ ok: true, data });
const fail = (status: number, error: Record<string, unknown>, headers: Record<string, string> = {}) =>
  Response.json({ ok: false, error }, { status, headers });

/** Answers each request with the next step; the last request must use the last step. */
function setup(steps: Step[], session: Partial<Session> = {}, options: ApiClientOptions = {}) {
  const sent: Sent[] = [];
  const sleeps: number[] = [];
  const tokenCalls: ({ forceRefresh?: boolean } | undefined)[] = [];
  const queue = [...steps];
  const rt = fakeRuntime({
    fetch: async (input, init) => {
      sent.push({
        method: init?.method ?? "GET",
        url: new URL(String(input)),
        headers: init?.headers as Record<string, string>,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
      const step = queue.shift();
      if (!step) throw new Error("unexpected request");
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step(init?.signal as AbortSignal) : step;
    },
  });
  const api = createApiClient(
    rt,
    fakeSession({
      token: async (o) => {
        tokenCalls.push(o);
        return o?.forceRefresh ? `${TOKEN}_NEW` : TOKEN;
      },
      ...session,
    }),
    createOutput(rt, { ...NO_GLOBALS, debug: true }),
    { sleep: async (ms) => void sleeps.push(ms), ...options },
  );
  return { api, rt, sent, sleeps, tokenCalls, left: () => queue.length };
}

async function failure(promise: Promise<unknown>): Promise<DiasError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof DiasError, `expected a DiasError, got ${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to fail" });
}

describe("requests", () => {
  const cases: {
    name: string;
    run: (api: ApiClient) => Promise<unknown>;
    data?: unknown;
    method: string;
    path: string;
    query?: Record<string, string>;
    body?: unknown;
    keyed?: boolean;
  }[] = [
    { name: "me", run: (a) => a.me(), method: "GET", path: "/me" },
    {
      name: "maps",
      run: (a) => a.maps({ role: "owner", ref: "@julian/japan-trip" }),
      data: { maps: [], next_cursor: null },
      method: "GET",
      path: "/maps",
      query: { role: "owner", ref: "@julian/japan-trip", limit: "100" },
    },
    { name: "map", run: (a) => a.map(ID), data: { map: fakeMap() }, method: "GET", path: `/maps/${ID}` },
    { name: "items, bare", run: (a) => a.items(ID), method: "GET", path: `/maps/${ID}/items` },
    {
      name: "items",
      run: (a) => a.items(ID, { type: "spot", limit: 5, cursor: "c+/=" }),
      method: "GET",
      path: `/maps/${ID}/items`,
      query: { type: "spot", limit: "5", cursor: "c+/=" },
    },
    {
      name: "search, bare",
      run: (a) => a.search({ q: "são & co", external: false, type: [] }),
      method: "GET",
      path: "/search",
      query: { q: "são & co" },
    },
    {
      name: "search",
      run: (a) =>
        a.search({
          q: "kyoto",
          type: ["city", "park"],
          country: "JP",
          within: "Kansai",
          near: { lat: 35.01, lng: -135.7 },
          limit: 3,
          external: true,
        }),
      method: "GET",
      path: "/search",
      query: {
        q: "kyoto",
        type: "city,park",
        country: "JP",
        within: "Kansai",
        near: "35.01,-135.7",
        limit: "3",
        external: "1",
      },
    },
    {
      name: "resolve",
      run: (a) => a.resolve({ map_id: ID, queries: [{ q: "Kyoto", type: undefined }] }),
      method: "POST",
      path: "/resolve",
      body: { map_id: ID, queries: [{ q: "Kyoto" }] },
    },
    {
      name: "createMap",
      run: (a) => a.createMap({ title: "Japan" }),
      method: "POST",
      path: "/maps",
      body: { title: "Japan" },
      keyed: true,
    },
    {
      name: "updateMap",
      run: (a) => a.updateMap(ID, { visibility: "public" }),
      method: "PATCH",
      path: `/maps/${ID}`,
      body: { visibility: "public" },
    },
    {
      name: "duplicateMap",
      run: (a) => a.duplicateMap(ID, {}),
      method: "POST",
      path: `/maps/${ID}/duplicate`,
      body: {},
      keyed: true,
    },
    { name: "deleteMap, bare", run: (a) => a.deleteMap(ID), method: "POST", path: `/maps/${ID}/delete`, body: {} },
    {
      name: "deleteMap",
      run: (a) => a.deleteMap(ID, "japan-trip"),
      method: "POST",
      path: `/maps/${ID}/delete`,
      body: { confirm: "japan-trip" },
    },
    {
      name: "addItems",
      run: (a) => a.addItems(ID, { items: [{ ref: "city/kyoto" }], dry_run: true }),
      method: "POST",
      path: `/maps/${ID}/items`,
      body: { items: [{ ref: "city/kyoto" }], dry_run: true },
      keyed: true,
    },
    {
      name: "removeItems",
      run: (a) => a.removeItems(ID, { items: ["city/kyoto"] }),
      method: "POST",
      path: `/maps/${ID}/items/remove`,
      body: { items: ["city/kyoto"] },
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const { api, sent } = setup([ok(c.data ?? {})]);
      await c.run(api);
      assert.equal(sent.length, 1);
      const request = sent[0]!;
      assert.equal(request.method, c.method);
      assert.equal(request.url.origin, "https://dias.travel");
      assert.equal(request.url.pathname, `/api/v1${c.path}`);
      assert.deepEqual(Object.fromEntries(request.url.searchParams), c.query ?? {});
      assert.deepEqual(request.body, c.body);
      assert.equal(request.headers.Authorization, `Bearer ${TOKEN}`);
      assert.equal(request.headers["X-Dias-Client"], "cli/0.1.0");
      assert.match(request.headers["User-Agent"]!, /^dias-cli\/0\.1\.0 \(darwin-/);
      assert.equal(request.headers["Content-Type"], c.body === undefined ? undefined : "application/json");
      if (c.keyed) assert.match(request.headers["Idempotency-Key"]!, KEY);
      else assert.equal(request.headers["Idempotency-Key"], undefined);
    });
  }

  it("meta works signed out and sends no token", async () => {
    const meta = { api: "v1", clients: { cli: { minimum: null }, extension: { minimum: null } } };
    const signedOut = async () => {
      throw new DiasError("not_signed_in", "Not signed in");
    };
    const { api, sent } = setup([ok(meta)], { source: async () => null, token: signedOut });
    assert.deepEqual(await api.meta(), meta);
    assert.equal(sent[0]!.url.pathname, "/api/v1/meta");
    assert.ok(!("Authorization" in sent[0]!.headers));
    assert.equal(sent[0]!.headers["X-Dias-Client"], "cli/0.1.0");
  });

  it("uses the session's server", async () => {
    const { api, sent } = setup([ok(ME)], { server: "http://localhost:3300" });
    assert.deepEqual(await api.me(), ME);
    assert.equal(sent[0]!.url.href, "http://localhost:3300/api/v1/me");
  });

  it("makes a new key for each call", async () => {
    const { api, sent } = setup([ok({}), ok({})]);
    await api.createMap({ title: "A" });
    await api.createMap({ title: "A" });
    assert.notEqual(sent[0]!.headers["Idempotency-Key"], sent[1]!.headers["Idempotency-Key"]);
  });

  it("refuses a map id that is not a UUID before any request", async () => {
    const { api, sent, tokenCalls } = setup([]);
    const calls = [
      () => api.map("japan-trip"),
      () => api.items("../me"),
      () => api.updateMap("", {}),
      () => api.duplicateMap("@julian/japan-trip", {}),
      () => api.deleteMap(`${ID}/x`),
      () => api.addItems("x", { items: [] }),
      () => api.removeItems("x", { items: [] }),
    ];
    for (const call of calls) assert.equal((await failure(call())).code, "internal");
    assert.equal(sent.length, 0);
    assert.equal(tokenCalls.length, 0);
  });

  it("unwraps the map", async () => {
    const { api } = setup([ok({ map: fakeMap() })]);
    assert.deepEqual(await api.map(ID), fakeMap());
  });
});

describe("maps pagination", () => {
  it("follows next_cursor and joins the pages", async () => {
    const [a, b, c] = ["a", "b", "c"].map((title) => fakeMap({ title }));
    const { api, sent } = setup([ok({ maps: [a, b], next_cursor: "n1" }), ok({ maps: [c], next_cursor: null })]);
    assert.deepEqual(
      (await api.maps()).map((m) => m.title),
      ["a", "b", "c"],
    );
    assert.deepEqual(
      sent.map((s) => s.url.search),
      ["?limit=100", "?limit=100&cursor=n1"],
    );
  });

  it("stops after 50 pages when the cursor never ends", async () => {
    const { api, sent } = setup(Array.from({ length: 60 }, () => ok({ maps: [fakeMap()], next_cursor: "same" })));
    assert.equal((await api.maps()).length, 50);
    assert.equal(sent.length, 50);
  });
});

describe("error mapping", () => {
  const planned = { map: { id: ID, ref: "@julian/japan-trip", title: "Japan Trip" }, removed: { items: 1, spots: 0, routes: 0 } };
  const cases: {
    status: number;
    error: Record<string, unknown> & { code: string };
    headers?: Record<string, string>;
    message?: string;
    hint?: string;
    retryAfter?: number;
    details?: Record<string, unknown>;
  }[] = [
    { status: 400, error: { code: "invalid_request" }, hint: "server hint" },
    { status: 403, error: { code: "insufficient_scope" }, hint: "server hint" },
    { status: 403, error: { code: "token_suspended" }, hint: "Check Dias Settings, Connected apps" },
    { status: 403, error: { code: "not_open" }, hint: "server hint" },
    { status: 404, error: { code: "not_found" }, hint: "server hint" },
    { status: 403, error: { code: "not_allowed" }, hint: "server hint" },
    { status: 409, error: { code: "confirmation_required", planned }, hint: "server hint", details: { planned } },
    { status: 409, error: { code: "confirm_mismatch", planned }, hint: "server hint", details: { planned } },
    { status: 403, error: { code: "limit_reached" }, hint: "server hint" },
    { status: 409, error: { code: "idempotency_in_flight", retry_after: 3 }, hint: "server hint", retryAfter: 3 },
    { status: 422, error: { code: "idempotency_mismatch" }, hint: "server hint" },
    { status: 409, error: { code: "ambiguous" }, hint: "server hint" },
    {
      status: 426,
      error: { code: "cli_outdated", minimum: "0.2.0" },
      message: "This version of dias is too old",
      hint: "Run: npm update -g @bialowas/dias-cli",
      details: { minimum: "0.2.0" },
    },
    {
      status: 429,
      error: { code: "rate_limited", retry_after: 99 },
      headers: { "Retry-After": "12", "Dias-Limit-Reason": "burst" },
      hint: "Try again in 12 s.",
      retryAfter: 12,
      details: { limit_reason: "burst" },
    },
    { status: 503, error: { code: "unavailable" }, headers: { "Retry-After": "5" }, hint: "server hint", retryAfter: 5 },
    { status: 502, error: { code: "server_error" }, hint: "server hint" },
  ];

  for (const c of cases) {
    it(`${c.status} ${c.error.code}`, async () => {
      const { api, sent, sleeps } = setup([
        fail(c.status, { message: "From the server", hint: "server hint", ...c.error }, c.headers),
      ]);
      const error = await failure(api.deleteMap(ID));
      assert.equal(error.code, c.error.code);
      assert.equal(error.message, c.message ?? "From the server");
      assert.equal(error.hint, c.hint);
      assert.equal(error.status, c.status);
      assert.equal(error.retryAfter, c.retryAfter);
      assert.deepEqual(error.details, c.details);
      assert.equal(sent.length, 1);
      assert.deepEqual(sleeps, []);
    });
  }

  const waits: [string | undefined, unknown, string | undefined, number | undefined][] = [
    ["89", undefined, "Try again in 89 s.", 89],
    ["90", undefined, "Try again in 2 min.", 90],
    ["34200", 5, "Try again in 9 h 30 min.", 34_200],
    [undefined, 30, "Try again in 30 s.", 30],
    ["Wed, 21 Oct 2026 07:28:00 GMT", 30, "Try again in 30 s.", 30],
    [undefined, undefined, undefined, undefined],
  ];
  for (const [header, inBody, hint, seconds] of waits) {
    it(`429 with Retry-After ${header} and retry_after ${inBody} hints "${hint}"`, async () => {
      const { api, sent } = setup([
        fail(429, { code: "rate_limited", message: "x", retry_after: inBody }, header ? { "Retry-After": header } : {}),
      ]);
      const error = await failure(api.me());
      assert.equal(error.message, "x");
      assert.equal(error.hint, hint);
      assert.equal(error.retryAfter, seconds);
      assert.equal(sent.length, 1);
    });
  }

  const LIMITS: [reason: string, message: string, hint?: string][] = [
    ["burst", "Too many requests at once."],
    ["class-daily", "You've reached today's limit for this. It resets at midnight UTC."],
    ["service-daily", "The Dias API has reached today's shared limit. It resets at midnight UTC."],
    ["daily-units", "Your connected apps have reached today's limit. It resets at midnight UTC."],
    [
      "enumeration-suspected",
      "We noticed unusual search activity and limited searching for now. The limit lifts when use returns to normal.",
      "Searching is limited after unusual activity. It lifts when use returns to normal.",
    ],
  ];
  const limited = (reason: string, error: Record<string, unknown>) =>
    failure(
      setup([
        fail(429, { code: "rate_limited", retry_after: 34_200, ...error }, { "Retry-After": "34200", "Dias-Limit-Reason": reason }),
      ]).api.search({ q: "kyoto", external: false }),
    );
  const printed = (error: DiasError, format: "text" | "json") => {
    const rt = fakeRuntime();
    assert.equal(printError(rt, createOutput(rt, { ...NO_GLOBALS, format }), "search", error), 6);
    return { stdout: rt.out.text(), stderr: rt.err.text() };
  };

  for (const [reason, message, hint] of LIMITS) {
    it(`429 ${reason} prints the server's sentence, then the wait`, async () => {
      const error = await limited(reason, { message, hint });
      assert.deepEqual(printed(error, "text"), { stdout: "", stderr: `${message}\nTry again in 9 h 30 min.\n` });
      const json = printed(error, "json");
      assert.equal(json.stderr, "");
      const body = JSON.parse(json.stdout);
      assert.deepEqual(body, {
        ok: false,
        v: 1,
        command: "search",
        error: { code: "rate_limited", message, hint: "Try again in 9 h 30 min.", retry_after: 34_200, limit_reason: reason },
      });
      assert.deepEqual(Object.keys(body.error), ["code", "message", "hint", "retry_after", "limit_reason"]);
    });
  }

  it("429 without a message shows the server's hint, else a sentence of our own", async () => {
    const hinted = await limited("enumeration-suspected", { hint: "Searching is limited." });
    assert.equal(printed(hinted, "text").stderr, "Searching is limited.\nTry again in 9 h 30 min.\n");
    const bare = await limited("burst", {});
    assert.equal(printed(bare, "text").stderr, "Dias is limiting requests right now.\nTry again in 9 h 30 min.\n");
  });

  it("429 without a wait prints one line, and no hint in JSON", async () => {
    const { api } = setup([fail(429, { code: "rate_limited", message: "Limited.", hint: "Limited, again." })]);
    const error = await failure(api.me());
    assert.equal(printed(error, "text").stderr, "Limited.\n");
    assert.deepEqual(JSON.parse(printed(error, "json").stdout).error, { code: "rate_limited", message: "Limited." });
  });

  const fallbacks: [number, string][] = [
    [403, "not_allowed"],
    [404, "not_found"],
    [429, "rate_limited"],
    [503, "unavailable"],
    [400, "server_error"],
    [502, "server_error"],
    [504, "server_error"],
  ];
  for (const [status, code] of fallbacks) {
    it(`${status} without JSON, or with an unknown code, is ${code}`, async () => {
      const html = await failure(setup([new Response("<html>no</html>", { status })]).api.me());
      assert.equal(html.code, code);
      assert.equal(html.status, status);
      assert.ok(html.message && !html.message.includes("<"));
      const unknown = await failure(setup([fail(status, { code: "constructor", message: "New thing" })]).api.me());
      assert.equal(unknown.code, code);
      assert.equal(unknown.message, "New thing");
    });
  }

  it("401 on meta maps by status", async () => {
    const { api, sent, tokenCalls } = setup([new Response("no", { status: 401 })]);
    assert.equal((await failure(api.meta())).code, "invalid_token");
    assert.equal(sent.length, 1);
    assert.equal(tokenCalls.length, 0);
  });

  it("a 200 that is not the envelope is server_error", async () => {
    assert.equal((await failure(setup([new Response("<html>")]).api.me())).code, "server_error");
  });
});

describe("401", () => {
  const denied = () => fail(401, { code: "invalid_token", message: "Sign in again to continue." });

  it("refreshes a stored sign-in once and repeats the request with the same key", async () => {
    const { api, sent, tokenCalls, sleeps } = setup([denied(), ok({ map: fakeMap() })]);
    await api.createMap({ title: "Japan" });
    assert.deepEqual(tokenCalls, [undefined, { forceRefresh: true }]);
    assert.equal(sent[0]!.headers["Idempotency-Key"], sent[1]!.headers["Idempotency-Key"]);
    assert.deepEqual(sent[0]!.body, sent[1]!.body);
    assert.equal(sent[1]!.headers.Authorization, `Bearer ${TOKEN}_NEW`);
    assert.deepEqual(sleeps, []);
  });

  it("still refused after the refresh: the sign-in has ended", async () => {
    const { api, sent } = setup([denied(), denied()]);
    const error = await failure(api.me());
    assert.deepEqual([error.code, error.message, error.hint], ["not_signed_in", "Your sign-in has ended", "Run: dias login"]);
    assert.equal(error.status, 401);
    assert.equal(sent.length, 2);
  });

  for (const source of ["pat", "env"] as const) {
    it(`a ${source} token is not retried`, async () => {
      const { api, sent, tokenCalls } = setup([denied()], { source: async () => source });
      const error = await failure(api.me());
      assert.equal(error.code, "invalid_token");
      assert.equal(error.message, "That token is wrong, expired or revoked");
      assert.equal(error.hint, "Create a new one in Dias Settings, Personal access tokens");
      assert.equal(error.status, 401);
      assert.equal(sent.length, 1);
      assert.equal(tokenCalls.length, 1);
    });
  }

  it("a token that cannot be a header is invalid_token, without a request", async () => {
    const { api, sent } = setup([], { source: async () => "env", token: async () => "bad\ntoken" });
    const error = await failure(api.me());
    assert.equal(error.code, "invalid_token");
    assert.ok(!error.message.includes("bad"));
    assert.equal(sent.length, 0);
  });

  it("an error from the session passes through", async () => {
    const { api } = setup([], {
      token: async () => {
        throw new DiasError("not_signed_in", "Not signed in", { hint: "Run: dias login" });
      },
    });
    assert.equal((await failure(api.me())).message, "Not signed in");
  });
});

describe("retries", () => {
  const broken = () => fail(500, { code: "server_error", message: "Something went wrong." });
  const offline = () => new TypeError("fetch failed");

  for (const [name, first] of [
    ["a 500", broken],
    ["a failed fetch", offline],
  ] as const) {
    it(`repeats once after ${name}, with the same key`, async () => {
      const { api, sent, sleeps } = setup([first(), ok({})]);
      await api.addItems(ID, { items: [{ ref: "city/kyoto" }] });
      assert.deepEqual(sleeps, [500]);
      assert.equal(sent.length, 2);
      assert.match(sent[0]!.headers["Idempotency-Key"]!, KEY);
      assert.equal(sent[0]!.headers["Idempotency-Key"], sent[1]!.headers["Idempotency-Key"]);
    });
  }

  it("gives up after the second 500", async () => {
    const { api, sent } = setup([broken(), broken()]);
    const error = await failure(api.me());
    assert.deepEqual([error.code, error.message, error.status], ["server_error", "Something went wrong.", 500]);
    assert.equal(sent.length, 2);
  });

  it("gives up after the second failed fetch, whatever came first", async () => {
    for (const steps of [
      [offline(), offline()],
      [broken(), offline()],
    ]) {
      const { api, sent } = setup(steps);
      const error = await failure(api.me());
      assert.deepEqual(
        [error.code, error.message, error.hint],
        ["network", "Can't reach dias.travel", "Check your connection"],
      );
      assert.equal(sent.length, 2);
    }
  });

  it("a connection lost while the body arrives counts as a failed fetch", async () => {
    const cut = new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }));
    const { api, sent } = setup([cut, ok(ME)]);
    assert.deepEqual(await api.me(), ME);
    assert.equal(sent.length, 2);
  });

  it("a write without a key is never repeated: it may already have happened", async () => {
    for (const first of [broken, offline]) {
      for (const run of [
        (api: ApiClient) => api.deleteMap(ID),
        (api: ApiClient) => api.updateMap(ID, { title: "A" }),
        (api: ApiClient) => api.removeItems(ID, { items: ["city/kyoto"] }),
      ]) {
        const { api, sent, sleeps } = setup([first()]);
        await failure(run(api));
        assert.equal(sent.length, 1);
        assert.deepEqual(sleeps, []);
        assert.equal(sent[0]!.headers["Idempotency-Key"], undefined);
      }
    }
  });

  it("a refresh and a retry can both happen in one call", async () => {
    const { api, sent } = setup([broken(), fail(401, { code: "invalid_token", message: "x" }), ok({})]);
    await api.createMap({ title: "A" });
    assert.equal(new Set(sent.map((s) => s.headers["Idempotency-Key"])).size, 1);
    assert.equal(sent.length, 3);
  });
});

describe("redirects", () => {
  it("are not followed: the answer is an error and nothing is sent anywhere else", async () => {
    const redirects: unknown[] = [];
    const rt = fakeRuntime({
      fetch: async (_input, init) => {
        redirects.push(init?.redirect);
        return new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/api/v1/me" } });
      },
    });
    const api = createApiClient(rt, fakeSession({ token: async () => TOKEN }), createOutput(rt, NO_GLOBALS), {
      sleep: async () => {},
    });
    const error = await failure(api.addItems(ID, { items: [{ ref: "city/kyoto" }] }));
    assert.deepEqual(redirects, ["manual"]);
    assert.equal(error.status, 307);
  });
});

describe("timeouts", () => {
  // AbortSignal.timeout does not keep the process alive, so the hanging request holds a timer.
  const hang = (signal: AbortSignal) =>
    new Promise<Response>((_, reject) => {
      const alive = setTimeout(() => reject(new Error("never aborted")), 5_000);
      signal.addEventListener("abort", () => {
        clearTimeout(alive);
        reject(signal.reason);
      });
    });

  it("reads and writes use their own limits, and a timeout is not retried", async () => {
    const cases: [ApiClientOptions, (api: ApiClient) => Promise<unknown>][] = [
      [{ readTimeoutMs: 5 }, (api) => api.me()],
      [{ readTimeoutMs: 5 }, (api) => api.resolve({ queries: [{ q: "Kyoto" }] })],
      [{ writeTimeoutMs: 5 }, (api) => api.addItems(ID, { items: [] })],
      [{ writeTimeoutMs: 5 }, (api) => api.updateMap(ID, { title: "A" })],
    ];
    for (const [options, run] of cases) {
      const { api, sent } = setup([hang], {}, options);
      const error = await failure(run(api));
      assert.deepEqual([error.code, error.message, error.hint], ["network", "Dias took too long to answer", "Try again"]);
      assert.equal(sent.length, 1);
    }
  });
});

describe("debug", () => {
  it("logs a line per request and never a token, a header or a body", async () => {
    const { api, rt } = setup([
      new TypeError(`Bearer ${TOKEN} is an invalid header value`),
      fail(401, { code: "invalid_token", message: TOKEN }),
      ok({ items: [], next_cursor: null }),
      ok({}),
    ]);
    await api.items(ID, { type: "city" });
    await api.createMap({ title: "Private title" });
    const lines = rt.err.text().trimEnd().split("\n");
    const path = `/api/v1/maps/${ID}/items?type=city`;
    assert.equal(lines.length, 4);
    assert.match(lines[0]!, /^debug: GET \S+ failed \d+ ms$/);
    assert.ok(lines[0]!.includes(path));
    assert.match(lines[1]!, /^debug: GET \S+ 401 \d+ ms$/);
    assert.match(lines[2]!, /^debug: GET \S+ 200 \d+ ms$/);
    assert.match(lines[3]!, /^debug: POST \/api\/v1\/maps 200 \d+ ms$/);
    const written = rt.err.text() + rt.out.text();
    for (const secret of [TOKEN, "Bearer", "Authorization", "Private title"]) assert.ok(!written.includes(secret));
  });

  it("the client itself hands no token to debug, before any masking", async () => {
    const lines: string[] = [];
    const rt = fakeRuntime({ fetch: async () => ok(ME) });
    await createApiClient(rt, fakeSession({ token: async () => TOKEN }), { debug: (line) => void lines.push(line) }).me();
    assert.equal(lines.length, 1);
    assert.ok(!lines.join("").includes(TOKEN));
  });
});
