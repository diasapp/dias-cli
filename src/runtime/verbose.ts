// `--verbose`: one line per HTTP request, whoever sends it.
import type { Runtime } from "../core/types.ts";

/** Vercel's id for a request to Dias, and GitHub's for the update check. */
const REQUEST_ID_HEADERS = ["x-request-id", "x-vercel-id", "x-github-request-id"];

function requestId(headers: Headers): string {
  for (const name of REQUEST_ID_HEADERS) {
    const id = headers.get(name);
    // Printed as it is, so only plain characters pass.
    if (id && /^[\x21-\x7e]{1,200}$/.test(id)) return ` ${id}`;
  }
  return "";
}

/**
 * `rt.fetch`, reporting `GET /api/v1/me 200 85 ms <request id>` after each request. The query is
 * left out (it has what was searched for), and so are the headers and both bodies.
 */
export function loggedFetch(rt: Pick<Runtime, "fetch" | "now">, log: (line: string) => void): Runtime["fetch"] {
  return async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    const request = `${init?.method ?? "GET"} ${pathname}`;
    const started = rt.now();
    try {
      const response = await rt.fetch(input, init);
      log(`${request} ${response.status} ${rt.now() - started} ms${requestId(response.headers)}`);
      return response;
    } catch (error) {
      log(`${request} ${init?.signal?.aborted ? "timed out" : "failed"} ${rt.now() - started} ms`);
      throw error;
    }
  };
}
