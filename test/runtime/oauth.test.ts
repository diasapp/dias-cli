import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { test } from "node:test";
import { endpoints } from "../../src/core/endpoints.ts";
import { DiasError } from "../../src/core/errors.ts";
import type { Runtime } from "../../src/core/types.ts";
import { LOCK_STALE_MS, LOCK_WAIT_MS } from "../../src/runtime/credentials.ts";
import {
  buildAuthorizeUrl,
  createPkce,
  deviceLabel,
  exchangeCode,
  openBrowser,
  randomState,
  REFRESH_LIMIT_MS,
  refreshTokens,
  REVOKE_TIMEOUT_MS,
  revokeToken,
  shouldPaste,
  startLoopback,
} from "../../src/runtime/oauth.ts";
import type { SpawnBrowser } from "../../src/runtime/oauth.ts";
import { fakeRuntime } from "../helpers.ts";

const SERVER = "https://dias.travel";
const URLS = endpoints(SERVER);
const STATE = "state-1234";
const SECRETS = ["dias_ac_SECRET", "VERIFIER-SECRET", "dias_rt_SECRET", "dias_pat_SECRET"];

/** Matches a DiasError's fields, and checks that no secret is in anything it carries. */
function fails(expected: Partial<Pick<DiasError, "code" | "message" | "hint" | "retryAfter" | "details">>) {
  return (error: unknown) => {
    assert.ok(error instanceof DiasError, String(error));
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(error[key as keyof DiasError], value, key);
    const all = JSON.stringify([error.message, error.hint, error.details, String(error.cause)]);
    for (const secret of SECRETS) assert.equal(all.includes(secret), false, "a secret leaked");
    return true;
  };
}

test("PKCE: a 43 character verifier and its S256 challenge", () => {
  const { verifier, challenge } = createPkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  assert.notEqual(createPkce().verifier, verifier);
  assert.match(randomState(), /^[A-Za-z0-9_-]{43}$/);
});

test("the authorize URL has every parameter exactly once", () => {
  const url = new URL(
    buildAuthorizeUrl(URLS, {
      redirectUri: "http://127.0.0.1:5000/callback",
      challenge: "chal",
      state: STATE,
      deviceLabel: "Ada's Mac & co",
    }),
  );
  assert.equal(url.origin + url.pathname, "https://dias.travel/oauth/authorize");
  assert.deepEqual([...url.searchParams].sort(), [
    ["client_id", "dias-cli"],
    ["code_challenge", "chal"],
    ["code_challenge_method", "S256"],
    ["device_label", "Ada's Mac & co"],
    ["redirect_uri", "http://127.0.0.1:5000/callback"],
    ["resource", "https://dias.travel/api"],
    ["response_type", "code"],
    ["scope", "maps:read maps:write places:search offline_access"],
    ["state", STATE],
  ]);
});

test("device labels", () => {
  assert.equal(deviceLabel("Julians-Mac.local"), "Julians-Mac");
  assert.equal(deviceLabel("a<b>\u001b[31m\"c\"/d"), "ab31mcd");
  assert.equal(deviceLabel("x".repeat(80)), "x".repeat(64));
  assert.equal(deviceLabel(""), "Terminal");
  assert.equal(deviceLabel(".local"), "Terminal");
  assert.equal(deviceLabel("<>"), "Terminal");
});

// --- loopback ---------------------------------------------------------------

function get(url: string, method = "GET"): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const callback = (uri: string, query: Record<string, string>) =>
  `${uri}?${new URLSearchParams({ state: STATE, iss: SERVER, ...query })}`;

test("loopback: the code comes back and the listener stops", async () => {
  const loop = await startLoopback({ state: STATE, issuer: SERVER });
  assert.match(loop.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const res = await get(callback(loop.redirectUri, { code: "dias_ac_SECRET" }));
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["referrer-policy"], "no-referrer");
  assert.equal(res.headers.connection, "close");
  assert.match(res.body, /Signed in/);
  assert.match(res.body, /You can close this tab and go back to your terminal\./);
  assert.doesNotMatch(res.body, /<script|https?:\/\/|SECRET/);
  assert.deepEqual(await loop.result, { code: "dias_ac_SECRET" });
  await assert.rejects(get(loop.redirectUri), /ECONNREFUSED/);
  loop.close();
});

test("loopback: a wrong state or path is refused and the listener keeps waiting", async () => {
  const loop = await startLoopback({ state: STATE, issuer: SERVER });
  const wrong = await get(callback(loop.redirectUri, { state: "nope", code: "x" }));
  assert.equal(wrong.status, 400);
  assert.match(wrong.body, /Sign-in didn't finish/);
  assert.equal((await get(callback(loop.redirectUri, { state: "nope", error: "access_denied" }))).status, 400);
  assert.equal((await get(loop.redirectUri)).status, 400);
  assert.equal((await get(loop.redirectUri.replace("/callback", "/favicon.ico"))).status, 404);
  assert.equal((await get(callback(loop.redirectUri, { code: "x" }), "POST")).status, 404);
  assert.equal((await get(callback(loop.redirectUri, { code: "right" }))).status, 200);
  assert.deepEqual(await loop.result, { code: "right" });
});

for (const [name, query, expected] of [
  ["a wrong issuer", { iss: "https://evil.example", code: "dias_ac_SECRET" }, { message: "Sign-in failed", details: { oauth_error: "invalid_issuer" } }],
  ["Deny", { error: "access_denied" }, { message: "Sign-in was cancelled", details: undefined }],
  ["another error", { error: "invalid_scope" }, { message: "Sign-in failed", details: { oauth_error: "invalid_scope" } }],
  ["an odd error", { error: "dias_ac_SECRET" }, { message: "Sign-in failed", details: { oauth_error: "unknown" } }],
  ["no code", {}, { message: "Sign-in failed", details: { oauth_error: "missing_code" } }],
] as const) {
  test(`loopback: ${name} ends the sign-in`, async () => {
    const loop = await startLoopback({ state: STATE, issuer: SERVER });
    const res = await get(callback(loop.redirectUri, query as Record<string, string>));
    assert.match(res.body, /Sign-in didn't finish/);
    assert.match(res.body, /Go back to your terminal and run dias login again\./);
    await assert.rejects(loop.result, fails({ code: "not_signed_in", ...expected }));
  });
}

test("loopback: timeout, abort and close all end it", async () => {
  const slow = await startLoopback({ state: STATE, issuer: SERVER, timeoutMs: 20 });
  await assert.rejects(slow.result, fails({ code: "not_signed_in", message: "Sign-in timed out", hint: "Run: dias login" }));

  const controller = new AbortController();
  const aborted = await startLoopback({ state: STATE, issuer: SERVER, signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted.result, fails({ message: "Sign-in was cancelled" }));
  const already = await startLoopback({ state: STATE, issuer: SERVER, signal: controller.signal });
  await assert.rejects(already.result, fails({ message: "Sign-in was cancelled" }));

  const closed = await startLoopback({ state: STATE, issuer: SERVER });
  closed.close();
  await assert.rejects(closed.result, fails({ message: "Sign-in was cancelled" }));
  await assert.rejects(get(closed.redirectUri), /ECONNREFUSED/);
});

// --- token requests ----------------------------------------------------------

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

function server(reply: Reply) {
  const requests: { url: string; init: RequestInit; form: Record<string, string> }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, init, form: Object.fromEntries(new URLSearchParams(String(init.body))) });
    if (reply instanceof Error) throw reply;
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    return new Response(text, { status: reply.status, headers: reply.headers });
  }) as unknown as Runtime["fetch"];
  return { rt: fakeRuntime({ fetch, now: () => 1000 }), requests };
}

const TOKENS = { access_token: "a.b.c", token_type: "Bearer", expires_in: 900, refresh_token: "dias_rt_new", scope: "maps:read" };
const TOKEN_SET = { accessToken: "a.b.c", accessExpiresAt: 901_000, refreshToken: "dias_rt_new", scope: "maps:read" };
const NO_WAIT = { sleep: async () => {} };
const EXCHANGE = { code: "dias_ac_SECRET", verifier: "VERIFIER-SECRET", redirectUri: "http://127.0.0.1:5000/callback" };

test("the three token requests: bodies, headers and results", async () => {
  const ok = server({ status: 200, body: TOKENS });
  assert.deepEqual(await exchangeCode(ok.rt, URLS, EXCHANGE), TOKEN_SET);
  assert.deepEqual(await refreshTokens(ok.rt, URLS, "dias_rt_SECRET"), TOKEN_SET);
  await revokeToken(ok.rt, URLS, "dias_rt_SECRET");
  assert.deepEqual(
    ok.requests.map(({ url, form }) => ({ url, form })),
    [
      {
        url: "https://dias.travel/oauth/token",
        form: {
          grant_type: "authorization_code",
          client_id: "dias-cli",
          code: "dias_ac_SECRET",
          code_verifier: "VERIFIER-SECRET",
          redirect_uri: "http://127.0.0.1:5000/callback",
          resource: "https://dias.travel/api",
        },
      },
      {
        url: "https://dias.travel/oauth/token",
        form: {
          grant_type: "refresh_token",
          client_id: "dias-cli",
          refresh_token: "dias_rt_SECRET",
          resource: "https://dias.travel/api",
        },
      },
      { url: "https://dias.travel/oauth/revoke", form: { token: "dias_rt_SECRET", client_id: "dias-cli" } },
    ],
  );
  for (const { init } of ok.requests) {
    const headers = new Headers(init.headers);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal);
    assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
    assert.equal(headers.get("authorization"), null);
  }
});

const LIMITED = "Dias is limiting requests right now.";

test("temporary failures are the same on every token request", async () => {
  const cases: [Reply, Parameters<typeof fails>[0], refresh?: Parameters<typeof fails>[0]][] = [
    [{ status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "12" } }, { code: "rate_limited", retryAfter: 12, message: LIMITED, hint: "Try again in 12 s." }],
    [{ status: 429, headers: { "retry-after": "34200" } }, { code: "rate_limited", retryAfter: 34_200, message: LIMITED, hint: "Try again in 9 h 30 min." }],
    [{ status: 429 }, { code: "rate_limited", retryAfter: undefined, message: LIMITED, hint: undefined }],
    [{ status: 429, body: { error: "rate_limited", error_description: "Too many sign-ins\u001b[31m today." }, headers: { "retry-after": "200" } }, { code: "rate_limited", message: "Too many sign-ins today.", hint: "Try again in 4 min." }],
    [{ status: 429, body: { error: "rate_limited", error_description: "bad dias_ac_SECRET dias_rt_SECRET" } }, { code: "rate_limited", message: LIMITED }],
    [{ status: 503, body: { error: "temporarily_unavailable" } }, { code: "unavailable", message: "Dias is not reachable right now" }],
    [{ status: 502, body: "<html>" }, { code: "unavailable" }],
    [{ status: 500, body: { error: "invalid_grant" } }, { code: "unavailable" }],
    [{ status: 401, body: { error: "invalid_client" } }, { code: "unavailable" }],
    [{ status: 307, headers: { location: "https://evil.example" } }, { code: "unavailable" }],
    [new TypeError("fetch failed dias_rt_SECRET"), { code: "network", message: "Can't reach dias.travel" }, { code: "unavailable", message: "Can't reach dias.travel" }],
  ];
  for (const [reply, expected, refresh] of cases) {
    const { rt } = server(reply);
    await assert.rejects(exchangeCode(rt, URLS, EXCHANGE), fails(expected));
    await assert.rejects(refreshTokens(rt, URLS, "dias_rt_SECRET", NO_WAIT), fails(refresh ?? expected));
    await assert.rejects(revokeToken(rt, URLS, "dias_rt_SECRET"), fails(expected));
  }
});

test("a 200 without tokens is not a sign-in", async () => {
  for (const body of ["<html>", {}, { ...TOKENS, refresh_token: undefined }, { ...TOKENS, expires_in: "900" }]) {
    const { rt } = server({ status: 200, body });
    await assert.rejects(exchangeCode(rt, URLS, EXCHANGE), fails({ code: "unavailable" }));
    await assert.rejects(refreshTokens(rt, URLS, "dias_rt_SECRET", NO_WAIT), fails({ code: "unavailable" }));
  }
});

test("exchange: the server's sentence is shown, cleaned, unless it repeats a secret", async () => {
  const refuse = (error: string, error_description?: string) =>
    exchangeCode(server({ status: 400, body: { error, error_description } }).rt, URLS, EXCHANGE);
  await assert.rejects(
    refuse("invalid_request", "Too many connected apps.\u001b[31m Revoke one in Dias Settings."),
    fails({
      code: "not_signed_in",
      message: "Too many connected apps. Revoke one in Dias Settings.",
      hint: undefined,
      details: { oauth_error: "invalid_request" },
    }),
  );
  await assert.rejects(refuse("invalid_grant"), fails({ message: "The sign-in code is wrong, used or expired", hint: "Run: dias login" }));
  await assert.rejects(refuse("invalid_target", "bad VERIFIER-SECRET"), fails({ message: "Sign-in failed" }));
  await assert.rejects(refuse("dias_ac_SECRET", "bad dias_ac_SECRET"), fails({ details: { oauth_error: "unknown" } }));
});

test("refresh: only invalid_grant means sign in again", async () => {
  const refuse = (error: string) =>
    refreshTokens(server({ status: 400, body: { error } }).rt, URLS, "dias_rt_SECRET");
  await assert.rejects(
    refuse("invalid_grant"),
    fails({ code: "not_signed_in", message: "Your sign-in has ended", hint: "Run: dias login" }),
  );
  await assert.rejects(refuse("invalid_target"), fails({ code: "server_error", details: { oauth_error: "invalid_target" } }));
});

/** Answers each request with the next handler, and records when it came on a clock only `sleep` and the handlers move. */
function slowServer(...handlers: ((signal: AbortSignal) => Promise<Response> | Response)[]) {
  const clock = { now: 1_000 };
  const sent: { at: number; token: string | null }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push({ at: clock.now, token: new URLSearchParams(String(init.body)).get("refresh_token") });
    return handlers[sent.length - 1]!(init.signal!);
  }) as unknown as Runtime["fetch"];
  const sleep = async (ms: number) => void (clock.now += ms);
  return { rt: fakeRuntime({ fetch, now: () => clock.now }), clock, sent, deps: { sleep, timeoutMs: 20 } };
}

const good = () => new Response(JSON.stringify(TOKENS), { status: 200 });
/** Never answers; the request ends when its timeout aborts it. */
const hang = (signal: AbortSignal) =>
  new Promise<Response>((_, reject) => {
    // `AbortSignal.timeout` does not hold the event loop, and there is no socket here that would.
    const hold = setInterval(() => {}, 1_000);
    signal.addEventListener("abort", () => {
      clearInterval(hold);
      reject(signal.reason);
    });
  });

test("refresh: a lost answer is asked for once more, with the same token", async () => {
  const lost: ((signal: AbortSignal) => Promise<Response> | Response)[] = [
    hang,
    () => Promise.reject(new TypeError("fetch failed")),
    () => new Response("{}", { status: 503 }),
    () => new Response("<html>", { status: 200 }),
  ];
  for (const first of lost) {
    const { rt, sent, deps } = slowServer(first, good);
    const tokens = await refreshTokens(rt, URLS, "dias_rt_SECRET", deps);
    assert.equal(tokens.refreshToken, "dias_rt_new");
    assert.equal(tokens.accessExpiresAt, 1_250 + 900_000, "counted from the try that was answered");
    assert.deepEqual(sent, [
      { at: 1_000, token: "dias_rt_SECRET" },
      { at: 1_250, token: "dias_rt_SECRET" },
    ]);
  }
});

test("refresh: two lost answers are `unavailable`, and there is no third try", async () => {
  const { rt, sent, deps } = slowServer(hang, hang);
  await assert.rejects(refreshTokens(rt, URLS, "dias_rt_SECRET", deps), fails({ code: "unavailable" }));
  assert.equal(sent.length, 2);
});

test("refresh: a clear answer is not asked for again", async () => {
  for (const [status, error] of [[429, "rate_limited"], [401, "invalid_client"], [400, "invalid_grant"]] as const) {
    const { rt, sent, deps } = slowServer(() => new Response(JSON.stringify({ error }), { status }));
    await assert.rejects(refreshTokens(rt, URLS, "dias_rt_SECRET", deps));
    assert.equal(sent.length, 1, error);
  }
});

test("refresh: no second try once the machine has slept through the grace window", async () => {
  const { rt, sent, deps, clock } = slowServer(() => {
    clock.now += 60_000;
    throw new TypeError("fetch failed");
  });
  await assert.rejects(refreshTokens(rt, URLS, "dias_rt_SECRET", deps), fails({ code: "unavailable" }));
  assert.equal(sent.length, 1);
});

test("the time limits fit inside each other", () => {
  assert.ok(REFRESH_LIMIT_MS < 9_000, "both tries end inside the server's 10 s");
  assert.ok(LOCK_STALE_MS >= Math.max(REFRESH_LIMIT_MS, REVOKE_TIMEOUT_MS) + 5_000, "no legitimate holder looks stuck");
  assert.ok(LOCK_WAIT_MS > LOCK_STALE_MS);
});

// --- the browser --------------------------------------------------------------

test("openBrowser passes the URL as one argument, never through a shell", () => {
  const url = "https://dias.travel/oauth/authorize?a=1&b=2";
  const run = (platform: NodeJS.Platform, target = url) => {
    const calls: unknown[][] = [];
    let unref = 0;
    const spawnImpl: SpawnBrowser = (command, args, options) => {
      calls.push([command, args, options.stdio, options.detached]);
      assert.deepEqual(options.env, { PATH: "/bin" });
      return { on: (_event, listener) => listener(new Error("ENOENT")), unref: () => void (unref += 1) };
    };
    openBrowser({ platform, env: { PATH: "/bin", DIAS_TOKEN: "dias_pat_SECRET" } }, target, spawnImpl);
    assert.equal(unref, calls.length);
    return calls[0];
  };
  assert.deepEqual(run("darwin"), ["open", [url], "ignore", true]);
  assert.deepEqual(run("linux"), ["xdg-open", [url], "ignore", true]);
  assert.deepEqual(run("win32"), ["rundll32", ["url.dll,FileProtocolHandler", url], "ignore", false]);
  assert.deepEqual(run("darwin", "http://localhost:3300/x")?.[1], ["http://localhost:3300/x"]);
  assert.ok(run("darwin", "http://127.0.0.1:3300/x"));
  for (const refused of ["http://dias.travel/", "file:///etc/passwd", "javascript:alert(1)", "-a Calculator", ""]) {
    assert.equal(run("darwin", refused), undefined, refused);
  }
});

test("a spawn that throws is not an error", () => {
  openBrowser({ platform: "darwin", env: {} }, "https://dias.travel/", () => {
    throw new Error("EAGAIN");
  });
});

test("when to paste", () => {
  assert.equal(shouldPaste({ platform: "darwin", env: {} }), false);
  assert.equal(shouldPaste({ platform: "darwin", env: {} }, true), true);
  assert.equal(shouldPaste({ platform: "darwin", env: { SSH_CONNECTION: "1" } }), true);
  assert.equal(shouldPaste({ platform: "win32", env: { SSH_TTY: "1" } }), true);
  assert.equal(shouldPaste({ platform: "linux", env: {} }), true);
  assert.equal(shouldPaste({ platform: "linux", env: { DISPLAY: ":0" } }), false);
  assert.equal(shouldPaste({ platform: "linux", env: { WAYLAND_DISPLAY: "w" } }), false);
});
