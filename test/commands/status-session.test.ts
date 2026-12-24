// `dias status` through the real session and API client: what its check may do to the stored sign-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runStatus } from "../../src/commands/account.ts";
import type { CredentialStore, Runtime, StoredCredentials } from "../../src/core/types.ts";
import { createApiClient } from "../../src/runtime/http.ts";
import { createSession } from "../../src/runtime/session.ts";
import { fakeContext, fakeRuntime, ME } from "../helpers.ts";

const SERVER = "https://dias.travel";
const OAUTH: StoredCredentials = {
  kind: "oauth",
  server: SERVER,
  user: ME,
  accessToken: "access-1",
  accessExpiresAt: 1_800_000_900_000,
  refreshToken: "refresh-1",
  scope: "maps:read",
};
const PAT: StoredCredentials = { kind: "pat", server: SERVER, user: ME, token: "dias_pat_test" };

/** Runs status with `stored` signed in. `answer` stands for the server. */
async function status(stored: StoredCredentials, answer: (path: string, init?: RequestInit) => Response | Promise<Response>) {
  let kept: StoredCredentials | null = stored;
  const store: CredentialStore = {
    backend: () => "keychain",
    load: async () => kept,
    save: async (next) => void (kept = next),
    clear: async () => {
      kept = null;
      return true;
    },
    withLock: (_server, fn) => fn(),
  };
  const fetch: Runtime["fetch"] = async (input, init) => answer(new URL(String(input)).pathname, init);
  const rt = fakeRuntime({ fetch });
  const session = createSession(rt, store, () => {}, { refresh: { sleep: async () => {} } });
  const ctx = fakeContext({ rt, session });
  const result = await runStatus({ ...ctx, session, api: createApiClient(rt, session, ctx.out) }, { timeoutMs: 1500 });
  return { session: (result.data as { session: string }).session, kept };
}

const refused = () => Response.json({ ok: false, v: 1, error: { code: "invalid_token", message: "no" } }, { status: 401 });
const me = () => Response.json({ ok: true, v: 1, data: ME });

test("the check keeps the sign-in when the server is down, slow or odd", async () => {
  const answers: ((path: string) => Response | Promise<Response>)[] = [
    () => Promise.reject(new TypeError("offline")),
    () => new Promise<Response>(() => {}),
    () => new Response("<html>", { status: 502 }),
    // The token is refused, and the refresh gets no real answer.
    (path) => (path === "/oauth/token" ? new Response("", { status: 503 }) : refused()),
    (path) => (path === "/oauth/token" ? Promise.reject(new TypeError("offline")) : refused()),
    (path) => (path === "/oauth/token" ? Response.json({ error: "invalid_request" }, { status: 400 }) : refused()),
    (path) => (path === "/oauth/token" ? Response.json({ error: "rate_limited" }, { status: 429 }) : refused()),
  ];
  for (const answer of answers) assert.deepEqual(await status(OAUTH, answer), { session: "unverified", kept: OAUTH });
});

test("one refused access token is refreshed, not signed out", async () => {
  const { session, kept } = await status(OAUTH, (path, init) => {
    if (path === "/oauth/token")
      return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 900, scope: "maps:read" });
    return new Headers(init?.headers).get("authorization") === "Bearer access-2" ? me() : refused();
  });
  assert.equal(session, "active");
  assert.equal(kept?.kind === "oauth" && kept.refreshToken, "refresh-2");
});

test("a personal access token the server refuses stays stored", async () => {
  assert.deepEqual(await status(PAT, refused), { session: "expired", kept: PAT });
});

test("only a refresh token the server refuses ends the sign-in", async () => {
  const answer = (path: string) =>
    path === "/oauth/token" ? Response.json({ error: "invalid_grant" }, { status: 400 }) : refused();
  assert.deepEqual(await status(OAUTH, answer), { session: "expired", kept: null });
});
