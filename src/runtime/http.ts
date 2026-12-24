import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { API_LIMITS } from "../contract/client-api.ts";
import type {
  ApiAddData,
  ApiErrorCode,
  ApiItemsData,
  ApiMap,
  ApiMapDeleteData,
  ApiMapsData,
  ApiMapWriteData,
  ApiMeta,
  ApiRemoveData,
  ApiResolveData,
  ApiSearchData,
} from "../contract/client-api.ts";
import { clientHeaders, endpoints } from "../core/endpoints.ts";
import { DiasError } from "../core/errors.ts";
import type { ApiClient, Identity, Output, Runtime, Session } from "../core/types.ts";
import { upgradeHint } from "./channel.ts";

const RETRY_DELAY_MS = 500;
const MAX_MAP_PAGES = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A record, so a code added to the contract fails the typecheck here until it is listed. */
const API_CODES: Record<ApiErrorCode, true> = {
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

/** What tests replace to run without waiting. */
export interface ApiClientOptions {
  sleep?: (ms: number) => Promise<unknown>;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
}

type Query = Record<string, string | number | undefined>;

interface ApiRequest {
  method: "GET" | "POST" | "PATCH";
  path: string;
  query?: Query;
  body?: Record<string, unknown>;
  /** The long timeout. */
  write?: boolean;
  /** Send an `Idempotency-Key`. */
  keyed?: boolean;
  /** Send no token. */
  anonymous?: boolean;
}

type Reply = { status: number; headers: Headers; body: Record<string, unknown> | null };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function parseBody(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function codeForStatus(status: number): ApiErrorCode {
  if (status === 401) return "invalid_token";
  if (status === 403) return "not_allowed";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status === 503) return "unavailable";
  return "server_error";
}

/** For an answer that carries no message of its own. */
function fallbackMessage(code: ApiErrorCode): string {
  if (code === "not_allowed") return "Dias refused this request";
  if (code === "not_found") return "Not found";
  if (code === "unavailable") return "Dias is unavailable right now. Try again shortly.";
  if (code === "server_error") return "Something went wrong on Dias. Try again shortly.";
  return "Dias refused this request";
}

function waitText(seconds: number): string {
  return seconds < 60 ? `${Math.max(1, seconds)} s` : `${Math.ceil(seconds / 60)} min`;
}

function secondsToWait(headers: Headers, error: Record<string, unknown> | null): number | undefined {
  const header = headers.get("retry-after")?.trim();
  if (header && /^\d+$/.test(header)) return Number(header);
  const inBody = error?.retry_after;
  return typeof inBody === "number" && Number.isFinite(inBody) && inBody >= 0 ? Math.ceil(inBody) : undefined;
}

function badToken(status?: number): DiasError {
  return new DiasError("invalid_token", "That token is wrong, expired or revoked", {
    hint: "Create a new one in Dias Settings, Personal access tokens",
    status,
  });
}

function errorFrom(reply: Reply): DiasError {
  const { status, headers } = reply;
  const error = asRecord(reply.body?.error);
  const sent = asText(error?.code);
  const code = sent && Object.hasOwn(API_CODES, sent) ? (sent as ApiErrorCode) : codeForStatus(status);
  const retryAfter = secondsToWait(headers, error);

  let message = asText(error?.message) ?? fallbackMessage(code);
  let hint = asText(error?.hint);
  if (code === "rate_limited") {
    message = `Too many requests. Try again ${retryAfter === undefined ? "later" : `in ${waitText(retryAfter)}`}.`;
  } else if (code === "cli_outdated") {
    message = "This version of dias is too old";
    hint = upgradeHint();
  } else if (code === "token_suspended") {
    hint = "Check Dias Settings, Connected apps";
  }

  const details: Record<string, unknown> = {};
  const limitReason = headers.get("dias-limit-reason");
  if (limitReason) details.limit_reason = limitReason;
  if (error?.minimum != null) details.minimum = error.minimum;
  if (error?.planned != null) details.planned = error.planned;

  return new DiasError(code, message, {
    hint,
    retryAfter,
    status,
    details: Object.keys(details).length > 0 ? details : undefined,
  });
}

/** `/maps/{id}…`. Callers resolve slugs, refs and URLs first, so anything but a UUID here is a bug. */
function mapPath(id: string, rest = ""): string {
  if (!UUID.test(id)) throw new DiasError("internal", "A map id must be a UUID");
  return `/maps/${id}${rest}`;
}

export function createApiClient(
  rt: Runtime,
  session: Session,
  out: Pick<Output, "debug">,
  options: ApiClientOptions = {},
): ApiClient {
  const base = endpoints(session.server).api;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const readTimeout = options.readTimeoutMs ?? 15_000;
  const writeTimeout = options.writeTimeoutMs ?? 60_000;

  function urlFor(path: string, query: Query = {}): URL {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) if (value !== undefined) params.set(name, String(value));
    const search = params.toString();
    return new URL(`${base}${path}${search ? `?${search}` : ""}`);
  }

  /** One round trip, the body included. Throws only `network` errors; `retry` says whether another try is worth it. */
  async function send(request: ApiRequest, url: URL, headers: Record<string, string>): Promise<Reply | { failed: DiasError; retry: boolean }> {
    const signal = AbortSignal.timeout(request.write ? writeTimeout : readTimeout);
    const started = rt.now();
    const log = (outcome: string | number) =>
      out.debug(`${request.method} ${url.pathname}${url.search} ${outcome} ${rt.now() - started} ms`);
    try {
      const response = await rt.fetch(url, {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        // The API never redirects: following one would hand the request's body to another address.
        redirect: "manual",
        signal,
      });
      const body = parseBody(await response.text());
      log(response.status);
      return { status: response.status, headers: response.headers, body };
    } catch (cause) {
      if (signal.aborted) {
        log("timed out");
        const failed = new DiasError("network", "Dias took too long to answer", { hint: "Try again", cause });
        return { failed, retry: false };
      }
      log("failed");
      const failed = new DiasError("network", `Can't reach ${url.host}`, { hint: "Check your connection", cause });
      return { failed, retry: true };
    }
  }

  async function call<T>(request: ApiRequest): Promise<T> {
    const url = urlFor(request.path, request.query);
    const headers = clientHeaders(rt);
    if (request.body !== undefined) headers["Content-Type"] = "application/json";
    // Made once per call: every retry below repeats it, so the server never does the work twice.
    if (request.keyed) headers["Idempotency-Key"] = randomBytes(16).toString("base64url");

    const authorize = async (forceRefresh: boolean) => {
      const token = await session.token(forceRefresh ? { forceRefresh } : undefined);
      // fetch refuses such a header with an error that quotes it, and it would read as a network failure.
      if (!/^[\x21-\x7e]+$/.test(token)) throw badToken();
      headers.Authorization = `Bearer ${token}`;
    };
    if (!request.anonymous) await authorize(false);

    let retried = false;
    let refreshed = false;
    for (;;) {
      const reply = await send(request, url, headers);
      const again = "failed" in reply ? reply.retry : reply.status === 500;
      // A write without a key may already have happened: asking twice could remove a second
      // check-in of the same place, or report a finished delete as "not found".
      const repeatable = !request.write || request.keyed === true;
      if (again && !retried && repeatable) {
        retried = true;
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      if ("failed" in reply) throw reply.failed;

      if (reply.status >= 200 && reply.status < 300 && reply.body?.ok === true) return reply.body.data as T;

      if (reply.status === 401 && !request.anonymous) {
        if ((await session.source()) !== "oauth") throw badToken(401);
        if (refreshed) {
          throw new DiasError("not_signed_in", "Your sign-in has ended", { hint: "Run: dias login", status: 401 });
        }
        refreshed = true;
        await authorize(true);
        continue;
      }
      throw errorFrom(reply);
    }
  }

  return {
    meta: () => call<ApiMeta>({ method: "GET", path: "/meta", anonymous: true }),

    me: () => call<Identity>({ method: "GET", path: "/me" }),

    async maps(query = {}) {
      const maps: ApiMap[] = [];
      let cursor: string | undefined;
      // The page cap only matters if the server keeps handing out cursors.
      for (let page = 0; page < MAX_MAP_PAGES; page += 1) {
        const data = await call<ApiMapsData>({
          method: "GET",
          path: "/maps",
          query: { role: query.role, ref: query.ref, limit: API_LIMITS.mapsPage, cursor },
        });
        maps.push(...data.maps);
        if (!data.next_cursor) break;
        cursor = data.next_cursor;
      }
      return maps;
    },

    async map(id) {
      const data = await call<{ map: ApiMap }>({ method: "GET", path: mapPath(id) });
      return data.map;
    },

    async items(id, query = {}) {
      return call<ApiItemsData>({
        method: "GET",
        path: mapPath(id, "/items"),
        query: { type: query.type, limit: query.limit, cursor: query.cursor },
      });
    },

    search: (params) =>
      call<ApiSearchData>({
        method: "GET",
        path: "/search",
        query: {
          q: params.q,
          type: params.type?.length ? params.type.join(",") : undefined,
          country: params.country,
          within: params.within,
          near: params.near ? `${params.near.lat},${params.near.lng}` : undefined,
          limit: params.limit,
          external: params.external ? 1 : undefined,
        },
      }),

    resolve: (body) =>
      call<ApiResolveData>({
        method: "POST",
        path: "/resolve",
        body: { map_id: body.map_id, queries: body.queries },
      }),

    createMap: (body) =>
      call<ApiMapWriteData>({
        method: "POST",
        path: "/maps",
        body: { title: body.title, visibility: body.visibility },
        write: true,
        keyed: true,
      }),

    async updateMap(id, body) {
      return call<ApiMapWriteData>({
        method: "PATCH",
        path: mapPath(id),
        body: { title: body.title, visibility: body.visibility },
        write: true,
      });
    },

    async duplicateMap(id, body) {
      return call<ApiMapWriteData>({
        method: "POST",
        path: mapPath(id, "/duplicate"),
        body: { title: body.title },
        write: true,
        keyed: true,
      });
    },

    async deleteMap(id, confirm) {
      return call<ApiMapDeleteData>({ method: "POST", path: mapPath(id, "/delete"), body: { confirm }, write: true });
    },

    async addItems(id, body) {
      return call<ApiAddData>({
        method: "POST",
        path: mapPath(id, "/items"),
        body: { items: body.items, dry_run: body.dry_run },
        write: true,
        keyed: true,
      });
    },

    async removeItems(id, body) {
      return call<ApiRemoveData>({
        method: "POST",
        path: mapPath(id, "/items/remove"),
        body: { items: body.items, dry_run: body.dry_run },
        write: true,
      });
    },
  };
}
