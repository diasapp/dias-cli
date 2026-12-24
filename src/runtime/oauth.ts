// The steps of signing in with OAuth (authorization code + PKCE), each on its
// own; `session.ts` puts them in order. No error thrown here carries a code, a
// verifier or a token.
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { CLIENT_ID, SCOPES } from "../core/endpoints.ts";
import type { Endpoints } from "../core/endpoints.ts";
import { DiasError } from "../core/errors.ts";
import type { Runtime } from "../core/types.ts";
import { cleanText } from "../output/style.ts";
import { isObject } from "./config.ts";

const LOGIN_HINT = "Run: dias login";
const REQUEST_TIMEOUT_MS = 15_000;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

/**
 * A refresh is asked at most twice with the same token. The server answers a repeat with the same
 * successor for 10 s after it rotated, and revokes the grant after that, so the second try has to
 * be sent early: `RETRY_BY + PAUSE + TIMEOUT` bounds the whole refresh.
 */
const REFRESH_TIMEOUT_MS = 4_000;
const REFRESH_PAUSE_MS = 250;
/** No second try later than this after the first: the machine may have slept in between. */
const REFRESH_RETRY_BY_MS = 4_500;
/** The longest a refresh request can take, both tries included. */
export const REFRESH_LIMIT_MS = REFRESH_RETRY_BY_MS + REFRESH_PAUSE_MS + REFRESH_TIMEOUT_MS;
/** Short because signing out holds the refresh lock. */
export const REVOKE_TIMEOUT_MS = 8_000;

// ---------------------------------------------------------------------------
// The authorize URL
// ---------------------------------------------------------------------------

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function createPkce(): Pkce {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function randomState(): string {
  return randomBytes(32).toString("base64url");
}

/** The name the member sees in Connected apps. Stable per machine: the same label replaces the earlier grant. */
export function deviceLabel(hostname: string): string {
  const cleaned = hostname
    .normalize("NFKC")
    .replace(/\.local$/i, "")
    .replace(/[^\p{L}\p{N} \-_.'()@&+,:]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, 64).join("").trim() || "Terminal";
}

export interface AuthorizeParams {
  redirectUri: string;
  challenge: string;
  state: string;
  deviceLabel: string;
}

export function buildAuthorizeUrl(endpoints: Endpoints, params: AuthorizeParams): string {
  const url = new URL(endpoints.authorize);
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: params.redirectUri,
    code_challenge: params.challenge,
    code_challenge_method: "S256",
    scope: SCOPES,
    state: params.state,
    resource: endpoints.resource,
    device_label: params.deviceLabel,
  }).toString();
  return url.href;
}

// ---------------------------------------------------------------------------
// The loopback listener
// ---------------------------------------------------------------------------

export interface LoopbackOptions {
  state: string;
  /** The server's origin, compared with the callback's `iss`. */
  issuer: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface Loopback {
  redirectUri: string;
  result: Promise<{ code: string }>;
  /** Stops listening. A result still pending is rejected as cancelled. */
  close(): void;
}

function cancelled(): DiasError {
  return new DiasError("not_signed_in", "Sign-in was cancelled");
}

/** Hashed first: `timingSafeEqual` throws on unequal lengths. */
function sameSecret(a: string, b: string): boolean {
  const hash = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(hash(a), hash(b));
}

/** An OAuth error code as the spec allows it, so nothing else a callback or a response carries is repeated. */
function oauthErrorCode(value: unknown): string {
  return typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? value : "unknown";
}

type Callback =
  | { page: "none" }
  | { page: "retry" }
  | { page: "done"; code: string }
  | { page: "failed"; error: DiasError };

function readCallback(req: http.IncomingMessage, options: LoopbackOptions): Callback {
  let url: URL;
  try {
    url = new URL(req.url ?? "", "http://127.0.0.1");
  } catch {
    return { page: "none" };
  }
  if (req.method !== "GET" || url.pathname !== "/callback") return { page: "none" };
  const query = url.searchParams;
  // Anyone on this machine can call the listener: without the state it is not our browser, so keep waiting.
  if (!sameSecret(query.get("state") ?? "", options.state)) return { page: "retry" };
  const failed = (oauthError: string): Callback => ({
    page: "failed",
    error: new DiasError("not_signed_in", "Sign-in failed", { hint: LOGIN_HINT, details: { oauth_error: oauthError } }),
  });
  if (query.get("iss") !== options.issuer) return failed("invalid_issuer");
  const error = query.get("error");
  if (error === "access_denied") return { page: "failed", error: cancelled() };
  if (error !== null) return failed(oauthErrorCode(error));
  const code = query.get("code");
  return code ? { page: "done", code } : failed("missing_code");
}

/** Listens on a free port of 127.0.0.1 for the browser's redirect. Rejects when it can't listen. */
export async function startLoopback(options: LoopbackOptions): Promise<Loopback> {
  const { timeoutMs = SIGN_IN_TIMEOUT_MS, signal } = options;
  const { promise: result, resolve, reject } = deferred<{ code: string }>();
  // The caller may close before it awaits the result.
  result.catch(() => {});

  let settled = false;
  const server = http.createServer((req, res) => {
    const callback: Callback = settled ? { page: "none" } : readCallback(req, options);
    if (callback.page === "none") return respond(res, 404, page("Not found", "Go back to your terminal."));
    if (callback.page === "retry") return respond(res, 400, FAILURE_PAGE);
    settled = true;
    // Finish once the page is handed over, or the browser has gone: whichever comes first.
    res.once("close", () => {
      stop();
      if (callback.page === "done") resolve({ code: callback.code });
      else reject(callback.error);
    });
    if (callback.page === "done") respond(res, 200, SUCCESS_PAGE);
    else respond(res, 200, FAILURE_PAGE);
  });

  await new Promise<void>((listening, failed) => {
    server.once("error", failed);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      server.off("error", failed);
      server.on("error", () => {});
      listening();
    });
  });

  const { port } = server.address() as AddressInfo;
  const fail = (error: DiasError) => {
    settled = true;
    stop();
    reject(error);
  };
  const onAbort = () => fail(cancelled());
  const timer = setTimeout(
    () => fail(new DiasError("not_signed_in", "Sign-in timed out", { hint: LOGIN_HINT })),
    timeoutMs,
  );
  // Open connections (a browser keeps spare ones) would hold the process.
  function stop(): void {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    server.close();
    server.closeAllConnections();
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  return { redirectUri: `http://127.0.0.1:${port}/callback`, result, close: () => fail(cancelled()) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function respond(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    connection: "close",
  });
  res.end(html);
}

const STAR_POINTS =
  "0,-100 11.5,-25.4 50,-50 25.4,-11.5 100,0 25.4,11.5 50,50 11.5,25.4 0,100 -11.5,25.4 -50,50 -25.4,11.5 -100,0 -25.4,-11.5 -50,-50 -11.5,-25.4";

/** The empty icon link keeps the browser from asking the listener for a favicon. */
function page(heading: string, line: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="data:,">
<title>Dias</title>
<style>
body { margin: 0; min-height: 100vh; display: grid; place-content: center; justify-items: center; padding: 24px; box-sizing: border-box; text-align: center; background: #ffffff; color: #1c1c18; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
svg { width: 48px; height: 48px; }
h1 { margin: 24px 0 4px; font-size: 24px; line-height: 1.25; font-weight: 500; }
p { margin: 0; }
@media (prefers-color-scheme: dark) { body { background: #0a0a0a; color: #fafafa; } }
</style>
</head>
<body>
<svg viewBox="-100 -100 200 200" aria-hidden="true"><polygon fill="currentColor" points="${STAR_POINTS}"/></svg>
<h1>${heading}</h1>
<p>${line}</p>
</body>
</html>
`;
}

const SUCCESS_PAGE = page("Signed in", "You can close this tab and go back to your terminal.");
const FAILURE_PAGE = page("Sign-in didn't finish", "Go back to your terminal and run dias login again.");

// ---------------------------------------------------------------------------
// Token requests
// ---------------------------------------------------------------------------

export interface TokenSet {
  accessToken: string;
  /** Epoch ms. */
  accessExpiresAt: number;
  refreshToken: string;
  scope: string;
}

type RequestRuntime = Pick<Runtime, "fetch" | "now">;

interface FormResponse {
  status: number;
  /** Seconds, from `Retry-After`. */
  retryAfter: number | undefined;
  body: Record<string, unknown>;
}

export function unreachable(server: string): DiasError {
  return new DiasError("network", `Can't reach ${new URL(server).host}`);
}

export function unavailable(status?: number): DiasError {
  return new DiasError("unavailable", "Dias is not reachable right now", { status });
}

export function rateLimited(retryAfter: number | undefined): DiasError {
  let when = "later";
  if (retryAfter !== undefined) when = retryAfter < 60 ? `in ${retryAfter} s` : `in ${Math.ceil(retryAfter / 60)} min`;
  return new DiasError("rate_limited", `Too many requests. Try again ${when}.`, { status: 429, retryAfter });
}

/** `Retry-After` in seconds; undefined when it is absent or a date. */
export function retryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  return raw !== null && /^\d{1,9}$/.test(raw.trim()) ? Number(raw) : undefined;
}

async function postForm(
  rt: RequestRuntime,
  endpoints: Endpoints,
  url: string,
  fields: Record<string, string>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<FormResponse> {
  try {
    const response = await rt.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(fields).toString(),
      // A 307 would send the code or token on to wherever it points.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return {
      status: response.status,
      retryAfter: retryAfterSeconds(response.headers),
      body: isObject(body) ? body : {},
    };
  } catch {
    throw unreachable(endpoints.server);
  }
}

/** The failures that mean "try again later" on every token request; null for the rest. */
function temporaryFailure({ status, retryAfter, body }: FormResponse): DiasError | null {
  if (status === 429 || body.error === "rate_limited") return rateLimited(retryAfter);
  if (status >= 500 || status < 400 || body.error === "invalid_client" || body.error === "temporarily_unavailable") {
    return unavailable(status);
  }
  return null;
}

/** The server's sentence for people, unless it repeats something secret. */
function description(body: Record<string, unknown>, secrets: string[]): string | null {
  if (typeof body.error_description !== "string") return null;
  const text = cleanText(body.error_description).slice(0, 300);
  if (!text || /dias_(?:ac|rt|pat)_/.test(text) || secrets.some((secret) => text.includes(secret))) return null;
  return text;
}

function readTokens(response: FormResponse, askedAt: number): TokenSet | null {
  const { access_token, refresh_token, expires_in, scope } = response.body;
  if (response.status !== 200) return null;
  if (typeof access_token !== "string" || !access_token) return null;
  if (typeof refresh_token !== "string" || !refresh_token) return null;
  if (typeof expires_in !== "number" || !Number.isFinite(expires_in)) return null;
  return {
    accessToken: access_token,
    // Counted from before the request, so a slow answer never makes the token look younger than it is.
    accessExpiresAt: askedAt + expires_in * 1000,
    refreshToken: refresh_token,
    scope: typeof scope === "string" ? scope : SCOPES,
  };
}

export interface ExchangeParams {
  code: string;
  verifier: string;
  /** The same one the authorize URL had. */
  redirectUri: string;
}

/** Call once per code: the server revokes the grant when a code comes twice. */
export async function exchangeCode(rt: RequestRuntime, endpoints: Endpoints, params: ExchangeParams): Promise<TokenSet> {
  const askedAt = rt.now();
  const response = await postForm(rt, endpoints, endpoints.token, {
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code: params.code,
    code_verifier: params.verifier,
    redirect_uri: params.redirectUri,
    resource: endpoints.resource,
  });
  const tokens = readTokens(response, askedAt);
  if (tokens) return tokens;
  const temporary = temporaryFailure(response);
  if (temporary) throw temporary;
  const told = description(response.body, [params.code, params.verifier]);
  const code = oauthErrorCode(response.body.error);
  const fallback = code === "invalid_grant" ? "The sign-in code is wrong, used or expired" : "Sign-in failed";
  throw new DiasError("not_signed_in", told ?? fallback, {
    // The server's sentence says what to do itself.
    hint: told ? undefined : LOGIN_HINT,
    status: response.status,
    details: { oauth_error: code },
  });
}

/** What tests replace to run without waiting. */
export interface RefreshDeps {
  sleep?: (ms: number) => Promise<unknown>;
  timeoutMs?: number;
}

/**
 * `not_signed_in` means the server refused this refresh token; after any other error it may still
 * be good. An answer that got lost is asked for once more, because the server may have rotated.
 */
export async function refreshTokens(
  rt: RequestRuntime,
  endpoints: Endpoints,
  refreshToken: string,
  deps: RefreshDeps = {},
): Promise<TokenSet> {
  const { sleep = delay, timeoutMs = REFRESH_TIMEOUT_MS } = deps;
  const startedAt = rt.now();
  for (let first = true; ; first = false) {
    const askedAt = rt.now();
    let response: FormResponse | null;
    try {
      response = await postForm(
        rt,
        endpoints,
        endpoints.token,
        {
          grant_type: "refresh_token",
          client_id: CLIENT_ID,
          refresh_token: refreshToken,
          resource: endpoints.resource,
        },
        timeoutMs,
      );
    } catch {
      response = null;
    }
    const tokens = response && readTokens(response, askedAt);
    if (tokens) return tokens;
    // A 5xx counts as lost: the server rotates before it signs the new access token.
    const lost = !response || response.status >= 500 || response.status === 200;
    if (!lost || !first || rt.now() - startedAt > REFRESH_RETRY_BY_MS) throw refreshFailure(response, endpoints);
    await sleep(REFRESH_PAUSE_MS);
  }
}

function refreshFailure(response: FormResponse | null, endpoints: Endpoints): DiasError {
  if (!response) return new DiasError("unavailable", unreachable(endpoints.server).message, { hint: "Try again shortly" });
  const temporary = temporaryFailure(response);
  if (temporary) return temporary;
  if (response.body.error === "invalid_grant") {
    return new DiasError("not_signed_in", "Your sign-in has ended", { hint: LOGIN_HINT, status: response.status });
  }
  return new DiasError("server_error", "Couldn't refresh your sign-in", {
    status: response.status,
    details: { oauth_error: oauthErrorCode(response.body.error) },
  });
}

/** Ends the grant of a refresh token, or a personal access token. Throws unless the server confirmed it. */
export async function revokeToken(rt: RequestRuntime, endpoints: Endpoints, token: string): Promise<void> {
  const response = await postForm(rt, endpoints, endpoints.revoke, { token, client_id: CLIENT_ID }, REVOKE_TIMEOUT_MS);
  if (response.status === 200) return;
  throw (
    temporaryFailure(response) ??
    new DiasError("server_error", "Couldn't revoke the sign-in", {
      status: response.status,
      details: { oauth_error: oauthErrorCode(response.body.error) },
    })
  );
}

// ---------------------------------------------------------------------------
// The browser
// ---------------------------------------------------------------------------

export type SpawnBrowser = (
  command: string,
  args: string[],
  options: { stdio: "ignore"; detached: boolean; env: NodeJS.ProcessEnv },
) => { on(event: "error", listener: (error: Error) => void): unknown; unref(): void };

/** Best effort: the URL is printed as well, so a browser that doesn't open is not an error. */
export function openBrowser(rt: Pick<Runtime, "platform" | "env">, url: string, spawnImpl: SpawnBrowser = spawn): void {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return;
  }
  const local = target.hostname === "localhost" || target.hostname === "127.0.0.1";
  if (target.protocol !== "https:" && !(target.protocol === "http:" && local)) return;

  const windows = rt.platform === "win32";
  let command = "xdg-open";
  let args = [target.href];
  if (rt.platform === "darwin") command = "open";
  // Not `cmd /c start`, which would read the & in the URL as a command separator.
  if (windows) [command, args] = ["rundll32", ["url.dll,FileProtocolHandler", target.href]];

  // The browser has no use for the token.
  const { DIAS_TOKEN: _token, ...env } = rt.env;
  try {
    const child = spawnImpl(command, args, { stdio: "ignore", detached: !windows, env });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Same as a browser that doesn't open.
  }
}

export function isRemoteShell(rt: Pick<Runtime, "env">): boolean {
  return Boolean(rt.env.SSH_CONNECTION || rt.env.SSH_TTY);
}

/** True when a browser on this machine can't reach the listener, so the member pastes a code instead. */
export function shouldPaste(rt: Pick<Runtime, "env" | "platform">, noBrowser = false): boolean {
  if (noBrowser || isRemoteShell(rt)) return true;
  return rt.platform === "linux" && !rt.env.DISPLAY && !rt.env.WAYLAND_DISPLAY;
}
