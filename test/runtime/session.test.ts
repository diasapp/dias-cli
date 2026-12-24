import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DiasError } from "../../src/core/errors.ts";
import type { CredentialStore, Runtime, SignInOptions, StoredCredentials } from "../../src/core/types.ts";
import type { LoopbackOptions } from "../../src/runtime/oauth.ts";
import { createSession } from "../../src/runtime/session.ts";
import type { SessionDeps } from "../../src/runtime/session.ts";
import { fakeRuntime, ME } from "../helpers.ts";

const PROD = "https://dias.travel";
const NOW = 1_000_000_000;
type OAuth = Extract<StoredCredentials, { kind: "oauth" }>;
const FRESH: OAuth = {
  kind: "oauth",
  server: PROD,
  user: ME,
  accessToken: "access-old",
  accessExpiresAt: NOW + 600_000,
  refreshToken: "dias_rt_old",
  scope: "maps:read",
};
const EXPIRING: OAuth = { ...FRESH, accessExpiresAt: NOW + 59_000 };
const PAT: StoredCredentials = { kind: "pat", server: PROD, user: ME, token: "dias_pat_stored" };

/** One store shared by every "process" of a test, with a real queue as its lock. */
function memoryStore(initial: StoredCredentials | null = null) {
  let queue: Promise<unknown> = Promise.resolve();
  const log: string[] = [];
  const store: CredentialStore & { value: StoredCredentials | null; log: string[]; beforeLock?: () => void } = {
    value: initial,
    log,
    backend: () => "keychain",
    async load() {
      log.push("load");
      return store.value;
    },
    async save(credentials) {
      await sleep(5);
      log.push("save");
      store.value = credentials;
    },
    async clear() {
      log.push("clear");
      const had = store.value !== null;
      store.value = null;
      return had;
    },
    withLock(_server, fn) {
      const run = queue.then(() => {
        store.beforeLock?.();
        return fn();
      });
      queue = run.catch(() => {});
      return run;
    },
  };
  return store;
}

type Handler = (form: Record<string, string>, init: RequestInit) => Response | Promise<Response>;
const json = (status: number, body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers });

let issued = 0;
const issue: Handler = () => {
  issued += 1;
  return json(200, { access_token: `access-${issued}`, expires_in: 900, refresh_token: `dias_rt_${issued}`, scope: "s" });
};
const me: Handler = () => json(200, { ok: true, data: ME });
const revoke: Handler = () => json(200, {});

function setup(
  options: {
    store?: ReturnType<typeof memoryStore>;
    env?: Record<string, string>;
    platform?: NodeJS.Platform;
    token?: Handler;
    me?: Handler;
    revoke?: Handler;
    deps?: SessionDeps;
  } = {},
) {
  const store = options.store ?? memoryStore();
  const requests: { path: string; form: Record<string, string>; authorization: string | null }[] = [];
  const handlers: Record<string, Handler> = {
    "/oauth/token": options.token ?? issue,
    "/api/v1/me": options.me ?? me,
    "/oauth/revoke": options.revoke ?? revoke,
  };
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const path = url.replace(PROD, "");
    const form = Object.fromEntries(new URLSearchParams(String(init.body ?? "")));
    requests.push({ path, form, authorization: new Headers(init.headers).get("authorization") });
    return handlers[path]!(form, init);
  }) as unknown as Runtime["fetch"];
  const rt = fakeRuntime({ env: options.env ?? {}, platform: options.platform ?? "darwin", fetch, now: () => NOW });
  const warnings: string[] = [];
  const opened: string[] = [];
  const session = createSession(rt, store, (line) => warnings.push(line), {
    openBrowser: (_rt, url) => void opened.push(url),
    ...options.deps,
  });
  return { session, store, requests, warnings, opened, paths: () => requests.map((r) => r.path) };
}

function fails(expected: Partial<Pick<DiasError, "code" | "message" | "hint" | "retryAfter">>) {
  return (error: unknown) => {
    assert.ok(error instanceof DiasError, String(error));
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(error[key as keyof DiasError], value, key);
    const all = JSON.stringify([error.message, error.hint, error.details, String(error.cause)]);
    assert.doesNotMatch(all, /dias_(ac|rt|pat)_|access-/, "a secret leaked");
    return true;
  };
}

// --- token -------------------------------------------------------------------

test("signed out", async () => {
  const { session, store } = setup();
  assert.equal(session.server, PROD);
  assert.equal(await session.source(), null);
  assert.equal(await session.storedIdentity(), null);
  await assert.rejects(session.token(), fails({ code: "not_signed_in", message: "Not signed in", hint: "Run: dias login" }));
  assert.deepEqual(store.log, ["load"], "the store is read once");
});

test("the env token beats stored credentials and never touches the store", async () => {
  const { session, store, requests } = setup({ store: memoryStore(FRESH), env: { DIAS_TOKEN: " dias_pat_env\n" } });
  assert.equal(await session.source(), "env");
  assert.equal(await session.storedIdentity(), null);
  assert.equal(await session.token(), "dias_pat_env");
  assert.equal(await session.token({ forceRefresh: true }), "dias_pat_env");
  assert.deepEqual(store.log, []);
  assert.deepEqual(requests, []);
});

test("an env token no header can carry is refused without repeating it", async () => {
  const { session } = setup({ env: { DIAS_TOKEN: "dias_pat_a\nb" } });
  await assert.rejects(session.token(), fails({ code: "invalid_token" }));
});

test("a stored PAT and a fresh access token are returned as they are", async () => {
  const pat = setup({ store: memoryStore(PAT) });
  assert.equal(await pat.session.source(), "pat");
  assert.deepEqual(await pat.session.storedIdentity(), ME);
  assert.equal(await pat.session.token({ forceRefresh: true }), "dias_pat_stored");
  const oauth = setup({ store: memoryStore(FRESH) });
  assert.equal(await oauth.session.source(), "oauth");
  assert.equal(await oauth.session.token(), "access-old");
  assert.equal(await oauth.session.token(), "access-old");
  assert.deepEqual(oauth.store.log, ["load"]);
  assert.deepEqual([...pat.requests, ...oauth.requests], []);
});

test("an expiring token is refreshed once and saved before it is returned", async () => {
  const { session, store, requests } = setup({ store: memoryStore(EXPIRING) });
  const token = await session.token();
  assert.notEqual(token, "access-old");
  const saved = store.value as OAuth;
  assert.equal(saved.accessToken, token);
  assert.notEqual(saved.refreshToken, "dias_rt_old");
  assert.equal(saved.accessExpiresAt, NOW + 900_000);
  assert.deepEqual(saved.user, ME);
  assert.equal(requests[0]?.form.refresh_token, "dias_rt_old");
  assert.equal(await session.token(), token);
  assert.equal(requests.length, 1);
});

test("concurrent calls refresh once, in one process and across two", async () => {
  const store = memoryStore(EXPIRING);
  const a = setup({ store });
  const b = setup({ store });
  const tokens = await Promise.all([a.session.token(), a.session.token(), b.session.token(), b.session.token()]);
  assert.equal(new Set(tokens).size, 1);
  assert.equal(a.requests.length + b.requests.length, 1);
});

test("forceRefresh replaces a fresh token, unless another process already did", async () => {
  const forced = setup({ store: memoryStore(FRESH) });
  assert.notEqual(await forced.session.token({ forceRefresh: true }), "access-old");
  assert.equal(forced.requests.length, 1);

  const store = memoryStore(FRESH);
  const late = setup({ store });
  await late.session.token();
  store.beforeLock = () => (store.value = { ...FRESH, accessToken: "access-other", refreshToken: "dias_rt_other" });
  assert.equal(await late.session.token({ forceRefresh: true }), "access-other");
  assert.equal(late.requests.length, 0);
});

test("a sign-out by another process is noticed inside the lock", async () => {
  const store = memoryStore(EXPIRING);
  store.beforeLock = () => (store.value = null);
  const { session, requests } = setup({ store });
  await assert.rejects(session.token(), fails({ code: "not_signed_in", message: "Not signed in" }));
  assert.equal(requests.length, 0);
});

test("invalid_grant signs out", async () => {
  const { session, store } = setup({
    store: memoryStore(EXPIRING),
    token: () => json(400, { error: "invalid_grant", error_description: "dias_rt_old is spent" }),
  });
  await assert.rejects(session.token(), fails({ code: "not_signed_in", message: "Your sign-in has ended" }));
  assert.equal(store.value, null);
  assert.equal(await session.source(), null);
});

test("any other refresh failure keeps the sign-in", async () => {
  const replies: [Handler, string][] = [
    [() => json(503, { error: "temporarily_unavailable" }), "unavailable"],
    [() => json(401, { error: "invalid_client" }), "unavailable"],
    [() => json(429, { error: "rate_limited" }, { "retry-after": "9" }), "rate_limited"],
    [() => Promise.reject(new TypeError("fetch failed")), "network"],
  ];
  for (const [token, code] of replies) {
    const { session, store } = setup({ store: memoryStore(EXPIRING), token });
    await assert.rejects(session.token(), fails({ code: code as DiasError["code"] }));
    assert.deepEqual(store.value, EXPIRING);
    assert.equal(await session.source(), "oauth");
  }
});

// --- signing in ----------------------------------------------------------------

function signInOptions(code: string | null = null, extra: Partial<SignInOptions> = {}) {
  const urls: { url: URL; flow: string }[] = [];
  let asked = 0;
  const options: SignInOptions = {
    onUrl: (url, flow) => void urls.push({ url: new URL(url), flow }),
    readCode: async () => {
      asked += 1;
      return code;
    },
    ...extra,
  };
  return { options, urls, asked: () => asked };
}

test("the browser flow, end to end over a real listener", async () => {
  const visit: SessionDeps["openBrowser"] = (_rt, url) => {
    const query = new URL(url).searchParams;
    const back = new URL(query.get("redirect_uri")!);
    back.search = new URLSearchParams({ code: "dias_ac_browser", state: query.get("state")!, iss: PROD }).toString();
    void fetch(back).then((res) => res.text());
  };
  const { session, store, requests } = setup({ deps: { openBrowser: visit } });
  const { options, urls, asked } = signInOptions();
  assert.deepEqual(await session.signIn(options), ME);
  assert.equal(urls.length, 1);
  assert.equal(urls[0]?.flow, "loopback");
  assert.equal(asked(), 0);
  const [exchange, identity] = requests;
  assert.equal(requests.length, 2);
  assert.equal(exchange?.form.code, "dias_ac_browser");
  assert.equal(exchange?.form.redirect_uri, urls[0]?.url.searchParams.get("redirect_uri"));
  const saved = store.value as OAuth;
  assert.equal(identity?.path, "/api/v1/me");
  assert.equal(identity?.authorization, `Bearer ${saved.accessToken}`);
  assert.equal(saved.kind, "oauth");
  assert.equal(await session.source(), "oauth");
  assert.equal(await session.token(), saved.accessToken);
});

test("a denied browser sign-in stores nothing and exchanges nothing", async () => {
  let closed = 0;
  const { session, store, requests } = setup({
    deps: {
      startLoopback: async (options: LoopbackOptions) => {
        assert.equal(options.issuer, PROD);
        const result = Promise.reject(new DiasError("not_signed_in", "Sign-in was cancelled"));
        result.catch(() => {});
        return { redirectUri: "http://127.0.0.1:5000/callback", result, close: () => void (closed += 1) };
      },
    },
  });
  await assert.rejects(session.signIn(signInOptions().options), fails({ message: "Sign-in was cancelled" }));
  assert.equal(closed, 1);
  assert.equal(store.value, null);
  assert.deepEqual(requests, []);
});

test("the paste flow", async () => {
  const { session, requests, opened } = setup();
  const { options, urls } = signInOptions("  dias_ac_pasted\n", { noBrowser: true });
  assert.deepEqual(await session.signIn(options), ME);
  assert.equal(urls[0]?.flow, "paste");
  assert.equal(urls[0]?.url.searchParams.get("redirect_uri"), "https://dias.travel/cli/auth/code");
  assert.equal(requests[0]?.form.code, "dias_ac_pasted");
  assert.equal(requests[0]?.form.redirect_uri, "https://dias.travel/cli/auth/code");
  assert.deepEqual(opened, []);
});

test("paste: over SSH no browser opens; without a listener it does, after a warning", async () => {
  const ssh = setup({ env: { SSH_TTY: "/dev/pts/0" } });
  await ssh.session.signIn(signInOptions("dias_ac_x").options);
  assert.deepEqual(ssh.opened, []);
  assert.deepEqual(ssh.warnings, []);

  const noPort = setup({ deps: { startLoopback: () => Promise.reject(new Error("EACCES")) } });
  const { options, urls } = signInOptions("dias_ac_x");
  await noPort.session.signIn(options);
  assert.deepEqual(urls.map((u) => u.flow), ["paste"]);
  assert.equal(noPort.opened.length, 1);
  assert.equal(noPort.warnings.length, 1);
});

test("paste: cancelled, or not a code, sends nothing", async () => {
  const { session, requests } = setup();
  await assert.rejects(
    session.signIn(signInOptions(null, { noBrowser: true }).options),
    fails({ code: "not_signed_in", message: "Sign-in was cancelled" }),
  );
  for (const wrong of ["", "dias_pat_oops", "dias_ac_a b"]) {
    await assert.rejects(
      session.signIn(signInOptions(wrong, { noBrowser: true }).options),
      fails({ code: "usage", message: "That is not a sign-in code" }),
    );
  }
  assert.deepEqual(requests, []);
});

test("a failed exchange is not repeated; a lost /me answer is asked again", async () => {
  const refused = setup({ token: () => json(503, {}) });
  await assert.rejects(refused.session.signIn(signInOptions("dias_ac_x", { noBrowser: true }).options), fails({ code: "unavailable" }));
  assert.deepEqual(refused.paths(), ["/oauth/token"]);

  let asks = 0;
  const flaky = setup({ me: (...args) => (++asks === 1 ? json(500, {}) : me(...args)) });
  assert.deepEqual(await flaky.session.signIn(signInOptions("dias_ac_x", { noBrowser: true }).options), ME);
  assert.deepEqual(flaky.paths(), ["/oauth/token", "/api/v1/me", "/api/v1/me"]);
});

test("a personal access token is checked against /me, then stored", async () => {
  const { session, store, requests } = setup();
  assert.deepEqual(await session.signInWithToken(" dias_pat_new\n"), ME);
  assert.equal(requests[0]?.authorization, "Bearer dias_pat_new");
  assert.deepEqual(store.value, { ...PAT, token: "dias_pat_new" });
  assert.equal(await session.token(), "dias_pat_new");
});

test("a string that is not a personal access token is never sent", async () => {
  const { session, requests, store } = setup();
  for (const wrong of ["", "hunter2", "dias_rt_x", "dias_pat_", "dias_pat_a\nb"]) {
    await assert.rejects(session.signInWithToken(wrong), fails({ code: "usage", message: "That is not a personal access token" }));
  }
  assert.deepEqual(requests, []);
  assert.equal(store.value, null);
});

test("/me failures follow the API's error rules and store nothing", async () => {
  const error = (code: string, extra = {}) => ({ ok: false, error: { code, message: "Server says", ...extra } });
  const cases: [Handler, Parameters<typeof fails>[0]][] = [
    [() => json(401, error("invalid_token")), { code: "invalid_token", message: "The token is wrong, expired or revoked" }],
    [() => json(403, error("token_suspended", { hint: "Ask us" })), { code: "token_suspended", message: "Server says", hint: "Ask us" }],
    [() => json(426, error("cli_outdated", { minimum: "0.2.0" })), { code: "cli_outdated", hint: "Run: npm i -g @bialowas/dias-cli" }],
    [() => json(429, error("rate_limited"), { "retry-after": "30" }), { code: "rate_limited", retryAfter: 30 }],
    [() => json(403, error("brand_new", { message: "about dias_pat_new" })), { code: "not_allowed" }],
    [() => new Response("<html>", { status: 503 }), { code: "unavailable" }],
    [() => new Response("<html>", { status: 200 }), { code: "server_error" }],
    [() => Promise.reject(new TypeError("fetch failed dias_pat_new")), { code: "network", message: "Can't reach dias.travel" }],
  ];
  for (const [handler, expected] of cases) {
    const { session, store } = setup({ me: handler });
    await assert.rejects(session.signInWithToken("dias_pat_new"), fails(expected));
    assert.equal(store.value, null);
  }
});

// --- signing out -----------------------------------------------------------------

test("sign out: what is revoked, cleared and left", async () => {
  const oauth = setup({ store: memoryStore(FRESH) });
  assert.deepEqual(await oauth.session.signOut(), { cleared: true, revoked: true, envTokenRemains: false });
  assert.deepEqual(oauth.requests[0]?.form, { token: "dias_rt_old", client_id: "dias-cli" });
  assert.equal(oauth.store.value, null);
  assert.equal(await oauth.session.source(), null);

  const pat = setup({ store: memoryStore(PAT) });
  assert.deepEqual(await pat.session.signOut(), { cleared: true, revoked: true, envTokenRemains: false });
  assert.equal(pat.requests[0]?.form.token, "dias_pat_stored");

  const offline = setup({ store: memoryStore(FRESH), revoke: () => Promise.reject(new TypeError("fetch failed")) });
  assert.deepEqual(await offline.session.signOut(), { cleared: true, revoked: false, envTokenRemains: false });
  assert.equal(offline.store.value, null);

  const env = setup({ env: { DIAS_TOKEN: "dias_pat_env" } });
  assert.deepEqual(await env.session.signOut(), { cleared: false, revoked: null, envTokenRemains: true });
  assert.deepEqual(env.requests, []);
});
