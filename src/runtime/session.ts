// Who is signed in, and the bearer token for the next request.
import { setTimeout as sleep } from "node:timers/promises";
import type { ApiErrorCode } from "../contract/client-api.ts";
import { clientHeaders, endpoints as endpointsFor, serverOrigin } from "../core/endpoints.ts";
import { DiasError } from "../core/errors.ts";
import type {
  CredentialStore,
  Identity,
  Runtime,
  Session,
  SignInOptions,
  StoredCredentials,
} from "../core/types.ts";
import { cleanText } from "../output/style.ts";
import { isObject } from "./config.ts";
import { parseIdentity } from "./credentials.ts";
import {
  buildAuthorizeUrl,
  createPkce,
  deviceLabel,
  exchangeCode,
  isRemoteShell,
  openBrowser as openSystemBrowser,
  randomState,
  rateLimited,
  refreshTokens,
  retryAfterSeconds,
  revokeToken,
  shouldPaste,
  startLoopback as startSystemLoopback,
  unavailable,
  unreachable,
} from "./oauth.ts";
import type { Loopback, TokenSet } from "./oauth.ts";

type OAuthCredentials = Extract<StoredCredentials, { kind: "oauth" }>;

/** An access token is replaced this long before it expires. */
const EXPIRY_MARGIN_MS = 60_000;
const ME_TIMEOUT_MS = 15_000;
const ME_RETRY_MS = 500;

const PAT_HINT = "Create one in Dias Settings, Personal access tokens";

export interface SessionDeps {
  openBrowser?: (rt: Runtime, url: string) => void;
  startLoopback?: typeof startSystemLoopback;
}

function notSignedIn(): DiasError {
  return new DiasError("not_signed_in", "Not signed in", { hint: "Run: dias login" });
}

function signInCancelled(): DiasError {
  return new DiasError("not_signed_in", "Sign-in was cancelled");
}

export function createSession(
  rt: Runtime,
  store: CredentialStore,
  warn: (line: string) => void,
  deps: SessionDeps = {},
): Session {
  const openBrowser = deps.openBrowser ?? ((runtime, url) => openSystemBrowser(runtime, url));
  const startLoopback = deps.startLoopback ?? startSystemLoopback;
  const server = serverOrigin(rt);
  const urls = endpointsFor(server);

  /** What the store held when it was last read or written; undefined before the first read. */
  let held: Promise<StoredCredentials | null> | undefined;
  let refreshing: Promise<string> | undefined;

  const remember = (credentials: StoredCredentials | null) => {
    held = Promise.resolve(credentials);
  };
  const stored = () => (held ??= store.load(server));

  function envToken(): string | null {
    const token = rt.env.DIAS_TOKEN?.trim();
    if (!token) return null;
    // Checked here because `fetch` repeats a header value it refuses in its error message.
    if (!/^[\x21-\x7e]+$/.test(token)) {
      throw new DiasError("invalid_token", "DIAS_TOKEN is not a valid token", { hint: PAT_HINT });
    }
    return token;
  }

  const isFresh = (credentials: OAuthCredentials) => credentials.accessExpiresAt - EXPIRY_MARGIN_MS > rt.now();

  /** Trades the refresh token for a new pair, unless another process has already done it. */
  function refresh(asked: OAuthCredentials): Promise<string> {
    return store.withLock(server, async () => {
      const latest = await store.load(server);
      remember(latest);
      if (!latest) throw notSignedIn();
      if (latest.kind === "pat") return latest.token;
      if (latest.accessToken !== asked.accessToken && isFresh(latest)) return latest.accessToken;
      let tokens: TokenSet;
      try {
        tokens = await refreshTokens(rt, urls, latest.refreshToken);
      } catch (error) {
        if (error instanceof DiasError && error.code === "not_signed_in") {
          remember(null);
          await store.clear(server);
        }
        throw error;
      }
      // Saved before use: the old refresh token is spent, so losing the new one would end the sign-in.
      const next: OAuthCredentials = { ...latest, ...tokens };
      await store.save(next);
      remember(next);
      return next.accessToken;
    });
  }

  /** Under the lock, so a refresh running in another process can't write the previous sign-in back. */
  async function keep(credentials: StoredCredentials): Promise<Identity> {
    await store.withLock(server, () => store.save(credentials));
    remember(credentials);
    return credentials.user;
  }

  /** The code from the browser's redirect; null when this machine can't listen for it. */
  async function listen(
    options: SignInOptions,
    challenge: string,
  ): Promise<{ code: string; redirectUri: string } | null> {
    const state = randomState();
    let loopback: Loopback;
    try {
      loopback = await startLoopback({ state, issuer: server, signal: options.signal });
    } catch {
      return null;
    }
    try {
      const { redirectUri } = loopback;
      const url = buildAuthorizeUrl(urls, { redirectUri, challenge, state, deviceLabel: deviceLabel(rt.hostname) });
      options.onUrl(url, "loopback");
      openBrowser(rt, url);
      const { code } = await loopback.result;
      return { code, redirectUri };
    } finally {
      loopback.close();
    }
  }

  async function paste(options: SignInOptions, challenge: string): Promise<{ code: string; redirectUri: string }> {
    const redirectUri = urls.pasteRedirect;
    const url = buildAuthorizeUrl(urls, {
      redirectUri,
      challenge,
      state: randomState(),
      deviceLabel: deviceLabel(rt.hostname),
    });
    options.onUrl(url, "paste");
    if (!options.noBrowser && !isRemoteShell(rt)) openBrowser(rt, url);
    const code = (await options.readCode())?.trim();
    if (code === undefined) throw signInCancelled();
    if (!/^dias_ac_[A-Za-z0-9_-]+$/.test(code)) throw new DiasError("usage", "That is not a sign-in code");
    return { code, redirectUri };
  }

  return {
    server,

    async source() {
      if (envToken()) return "env";
      return (await stored())?.kind ?? null;
    },

    async storedIdentity() {
      if (envToken()) return null;
      return (await stored())?.user ?? null;
    },

    async token({ forceRefresh = false } = {}) {
      const fromEnv = envToken();
      if (fromEnv) return fromEnv;
      const credentials = await stored();
      if (!credentials) throw notSignedIn();
      if (credentials.kind === "pat") return credentials.token;
      if (!forceRefresh && isFresh(credentials)) return credentials.accessToken;
      refreshing ??= refresh(credentials).finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    },

    async signIn(options) {
      const { verifier, challenge } = createPkce();
      const pasteFirst = shouldPaste(rt, options.noBrowser);
      let grant = pasteFirst ? null : await listen(options, challenge);
      if (!grant) {
        if (!pasteFirst) warn("Can't listen for the browser on this machine. Paste the code it shows instead.");
        grant = await paste(options, challenge);
      }
      if (options.signal?.aborted) throw signInCancelled();
      const tokens = await exchangeCode(rt, urls, { ...grant, verifier });
      const user = await fetchIdentity(rt, urls.api, server, tokens.accessToken);
      return keep({ kind: "oauth", server, user, ...tokens });
    },

    async signInWithToken(pat) {
      const token = pat.trim();
      if (!/^dias_pat_[A-Za-z0-9_-]+$/.test(token)) {
        throw new DiasError("usage", "That is not a personal access token", { hint: PAT_HINT });
      }
      const user = await fetchIdentity(rt, urls.api, server, token);
      return keep({ kind: "pat", server, user, token });
    },

    async signOut() {
      const envTokenRemains = Boolean(rt.env.DIAS_TOKEN?.trim());
      return store.withLock(server, async () => {
        const credentials = await store.load(server);
        let revoked: boolean | null = null;
        if (credentials) {
          try {
            await revokeToken(rt, urls, credentials.kind === "pat" ? credentials.token : credentials.refreshToken);
            revoked = true;
          } catch {
            revoked = false;
          }
        }
        // Also with nothing loaded: an entry that can't be read is removed too.
        const cleared = await store.clear(server);
        remember(null);
        return { cleared, revoked, envTokenRemains };
      });
    },
  };
}

// ---------------------------------------------------------------------------
// `GET /me` with a token that is not stored yet, which the API client can't send
// ---------------------------------------------------------------------------

const API_ERROR_CODES: Record<ApiErrorCode, true> = {
  invalid_request: true,
  invalid_token: true,
  insufficient_scope: true,
  token_suspended: true,
  not_open: true,
  not_found: true,
  not_allowed: true,
  confirmation_required: true,
  confirm_mismatch: true,
  limit_reached: true,
  idempotency_in_flight: true,
  idempotency_mismatch: true,
  ambiguous: true,
  cli_outdated: true,
  rate_limited: true,
  server_error: true,
  unavailable: true,
};

function apiErrorCode(value: unknown, status: number): ApiErrorCode {
  if (typeof value === "string" && Object.hasOwn(API_ERROR_CODES, value)) return value as ApiErrorCode;
  if (status === 401) return "invalid_token";
  if (status === 403) return "not_allowed";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status === 503) return "unavailable";
  return "server_error";
}

function apiError(body: unknown, response: Response, token: string): DiasError {
  const { status } = response;
  const error = isObject(body) && isObject(body.error) ? body.error : {};
  const code = apiErrorCode(error.code, status);
  const text = (value: unknown) => {
    const cleaned = typeof value === "string" ? cleanText(value) : "";
    return cleaned && !cleaned.includes(token) ? cleaned : undefined;
  };
  if (code === "rate_limited") {
    return rateLimited(retryAfterSeconds(response.headers) ?? (typeof error.retry_after === "number" ? error.retry_after : undefined));
  }
  if (code === "cli_outdated") {
    return new DiasError(code, "This version of dias is too old", {
      status,
      hint: "Run: npm i -g @bialowas/dias-cli",
      details: { minimum: text(error.minimum) },
    });
  }
  if (code === "invalid_token") {
    return new DiasError(code, "The token is wrong, expired or revoked", {
      status,
      hint: token.startsWith("dias_pat_") ? PAT_HINT : "Run: dias login",
    });
  }
  if (code === "unavailable") return unavailable(status);
  return new DiasError(code, text(error.message) ?? "Dias couldn't answer", { status, hint: text(error.hint) });
}

async function fetchIdentity(rt: Runtime, api: string, server: string, token: string): Promise<Identity> {
  const ask = async (): Promise<Identity> => {
    let response: Response;
    let body: unknown;
    try {
      response = await rt.fetch(`${api}/me`, {
        headers: { ...clientHeaders(rt), Authorization: `Bearer ${token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(ME_TIMEOUT_MS),
      });
      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    } catch {
      throw unreachable(server);
    }
    const user = response.ok && isObject(body) && body.ok === true ? parseIdentity(body.data) : null;
    if (!user) throw apiError(body, response, token);
    return user;
  };
  try {
    return await ask();
  } catch (error) {
    // The code that led here is spent, so one lost answer should not cost the member another sign-in.
    if (!(error instanceof DiasError) || (error.code !== "network" && error.code !== "server_error")) throw error;
    await sleep(ME_RETRY_MS);
    return ask();
  }
}
