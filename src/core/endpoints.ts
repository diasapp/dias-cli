import { DiasError } from "./errors.ts";
import type { Runtime } from "./types.ts";

export const DEFAULT_SERVER = "https://dias.travel";
export const CLIENT_ID = "dias-cli";
export const SCOPES = "maps:read maps:write places:search offline_access";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The server's origin: `DIAS_API_URL`, else production. Plain http is accepted
 * only for a local server, so a token never crosses a network unencrypted.
 */
export function serverOrigin(rt: Pick<Runtime, "env">): string {
  const raw = rt.env.DIAS_API_URL?.trim();
  if (!raw) return DEFAULT_SERVER;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DiasError("usage", "DIAS_API_URL is not a URL", { hint: `Unset it to use ${DEFAULT_SERVER}` });
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new DiasError("usage", "DIAS_API_URL must be https", { hint: "Plain http works only for localhost" });
  }
  return url.origin;
}

export interface Endpoints {
  server: string;
  api: string;
  /** The OAuth `resource` and token audience. */
  resource: string;
  authorize: string;
  token: string;
  revoke: string;
  /** The paste-code redirect. */
  pasteRedirect: string;
}

export function endpoints(server: string): Endpoints {
  return {
    server,
    api: `${server}/api/v1`,
    resource: `${server}/api`,
    authorize: `${server}/oauth/authorize`,
    token: `${server}/oauth/token`,
    revoke: `${server}/oauth/revoke`,
    pasteRedirect: `${server}/cli/auth/code`,
  };
}

/** Sent with every request to the API. The server reads `X-Dias-Client` to refuse versions that are too old. */
export function clientHeaders(rt: Pick<Runtime, "version" | "platform">): Record<string, string> {
  return {
    "User-Agent": `dias-cli/${rt.version} (${rt.platform}-${process.arch})`,
    "X-Dias-Client": `cli/${rt.version}`,
    Accept: "application/json",
  };
}
