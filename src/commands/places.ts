// `dias search` and `dias resolve`, and the name lookup `dias add` shares.
import { API_LIMITS } from "../contract/client-api.ts";
import type {
  ApiCandidate,
  ApiExternalCandidate,
  ApiMap,
  ApiPlaceType,
  ApiResolved,
  ApiResolveQuery,
} from "../contract/client-api.ts";
import { DiasError, EXIT, isDiasError } from "../core/errors.ts";
import { waitText } from "../core/limits.ts";
import type { CommandContext, CommandDef, CommandInput, CommandResult, SearchParams, Style } from "../core/types.ts";
import { chunk, HINT_FLAGS, hintsFromFlags, readEntries } from "./input.ts";
import { resolveMap } from "./refs.ts";
import { joinDot, plural } from "./shared.ts";

export type Candidate = ApiCandidate | ApiExternalCandidate;

export function candidateRef(c: Candidate): string {
  return c.kind === "external" ? c.provider_ref : c.ref;
}

/** A place as plain, cleaned text: styling is the caller's. */
export function candidateRow(style: Style, c: Candidate): { label: string; detail: string; ref: string } {
  const clean = (text: string | null) => style.clean(text ?? "");
  const name = clean(c.name);
  const local = clean(c.name_local);
  const detail =
    c.kind === "external"
      ? joinDot([clean(c.category), clean(c.locality), clean(c.region) || clean(c.country)])
      : clean(c.subtitle) || joinDot([clean(c.type), clean(c.country)]);
  return { label: local && local !== name ? `${name} (${local})` : name, detail, ref: clean(candidateRef(c)) };
}

/** Best first. */
export function candidatesOf(result: ApiResolved): Candidate[] {
  return result.best ? [result.best, ...result.alternatives] : result.alternatives;
}

export function matchMessage(count: number, query: string): string {
  return `${plural(count, "place")} ${count === 1 ? "matches" : "match"} "${query}"`;
}

/**
 * Candidates as aligned lines. Long names and details are cut to fit the
 * terminal; a ref never is, because people copy it.
 */
function candidateLines(ctx: CommandContext, candidates: Candidate[], prefix = ""): string[] {
  const { style } = ctx.out;
  const rows = candidates.map((c) => ({ ...candidateRow(style, c), onMap: c.on_map === true }));
  const widest = (pick: (row: (typeof rows)[number]) => string) => Math.max(0, ...rows.map((row) => style.width(pick(row))));
  const gaps = 4;
  const columns = ctx.rt.stdout.columns || 80;
  const room = Math.max(24, columns - style.width(prefix) - gaps - widest((row) => row.ref));
  const label = Math.min(widest((row) => row.label), room - Math.min(widest((row) => row.detail), Math.floor(room / 2)));
  const detail = room - label;
  return style.table(
    rows.map((row) => [
      prefix + style.truncate(row.label, label),
      style.dim(style.truncate(row.detail, detail)),
      style.dim(row.ref),
      ...(row.onMap ? [style.dim("on map")] : []),
    ]),
  );
}

export interface Lookup {
  results: ApiResolved[];
  attribution?: string;
  remaining_today?: number;
  /** Queries the rate limit cut off. */
  unsent: ApiResolveQuery[];
  retryAfter?: number;
}

/** Looks names up, in order. A rate limit part of the way keeps what was already found. */
export async function resolveNames(ctx: CommandContext, queries: ApiResolveQuery[], mapId?: string): Promise<Lookup> {
  const lookup: Lookup = { results: [], unsent: [] };
  if (queries.length > API_LIMITS.resolveQueries) ctx.out.progress(`Looking up ${plural(queries.length, "place")}…`);
  let sent = 0;
  for (const part of chunk(queries, API_LIMITS.resolveQueries)) {
    try {
      const data = await ctx.api.resolve({ ...(mapId === undefined ? {} : { map_id: mapId }), queries: part });
      lookup.results.push(...data.results);
      if (data.attribution !== undefined) lookup.attribution = data.attribution;
      lookup.remaining_today = data.limits.remaining_today;
    } catch (error) {
      if (sent === 0 || !isDiasError(error) || error.code !== "rate_limited") throw error;
      lookup.unsent = queries.slice(sent);
      if (error.retryAfter !== undefined) lookup.retryAfter = error.retryAfter;
      break;
    }
    sent += part.length;
  }
  return lookup;
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

function parseLimit(value: string | boolean | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  const limit = /^\d+$/.test(value) ? Number(value) : 0;
  if (limit < 1 || limit > API_LIMITS.search) throw new DiasError("usage", `--limit must be 1 to ${API_LIMITS.search}`);
  return limit;
}

async function search(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { style } = ctx.out;
  const q = input.args.join(" ").trim();
  if ([...q].length < API_LIMITS.queryMinLength || [...q].length > API_LIMITS.queryMaxLength)
    throw new DiasError("usage", `A search is ${API_LIMITS.queryMinLength} to ${API_LIMITS.queryMaxLength} characters`, {
      hint: `Try: dias search "Kyoto"`,
    });
  const { type, country, within, near, external } = hintsFromFlags(input.flags);
  const limit = parseLimit(input.flags.limit);
  const params: SearchParams = { q };
  if (type) params.type = ([] as ApiPlaceType[]).concat(type);
  if (country) params.country = country;
  if (within) params.within = within;
  if (near) params.near = near;
  if (limit !== undefined) params.limit = limit;
  if (external) params.external = true;

  const found = await ctx.api.search(params);
  const open = found.external ?? [];
  const all: Candidate[] = [...found.results, ...open];
  const shown = style.clean(q);
  const message = all.length === 0 ? `No place matches "${shown}"` : matchMessage(all.length, shown);

  const lines: string[] = [];
  if (all.length === 0) {
    lines.push(message);
    if (!external) lines.push(style.dim(`Try: dias search "${shown}" --include-external`));
  } else {
    // One table, so the two groups share their columns.
    const table = candidateLines(ctx, all);
    lines.push(...table.slice(0, found.results.length));
    if (open.length > 0) {
      if (lines.length > 0) lines.push("");
      lines.push(style.dim("More places"), ...table.slice(found.results.length));
    }
  }
  if (found.attribution) lines.push(style.dim(style.clean(found.attribution)));

  return { data: { query: q, ...found }, message, lines, lists: ["results", "external"] };
}

// ---------------------------------------------------------------------------
// resolve
// ---------------------------------------------------------------------------

/** The map `on_map` is about: `--map`, else the focus, else none. */
async function optionalMap(ctx: CommandContext): Promise<ApiMap | null> {
  try {
    return await resolveMap(ctx);
  } catch (error) {
    if (ctx.globals.map === undefined && isDiasError(error) && error.code === "no_focused_map") return null;
    throw error;
  }
}

function resolveLines(ctx: CommandContext, results: ApiResolved[]): string[] {
  const { style } = ctx.out;
  // Matched rows line up with each other wherever they fall in the list.
  const matched = candidateLines(
    ctx,
    results.flatMap((result) => (result.status === "matched" && result.best ? [result.best] : [])),
    "✦ ",
  );
  let next = 0;
  return results.flatMap((result) => {
    if (result.status === "matched" && result.best) return matched[next++] ?? [];
    const query = style.clean(result.q);
    if (result.status === "ambiguous")
      return [`${query}  ${style.dim("needs a choice")}`, ...candidateLines(ctx, candidatesOf(result), "  ")];
    return `${query}  ${style.dim(result.timed_out ? "timed out, ask again" : "no match")}`;
  });
}

async function resolve(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { style } = ctx.out;
  const entries = await readEntries(ctx, input, { refs: false, hints: hintsFromFlags(input.flags) });
  const queries = entries.flatMap((entry) => (entry.kind === "query" ? [entry.query] : []));
  const map = await optionalMap(ctx);
  const { results, attribution, remaining_today, unsent, retryAfter } = await resolveNames(ctx, queries, map?.id);

  const count = (status: ApiResolved["status"]) => results.filter((result) => result.status === status).length;
  const [matched, ambiguous, none] = [count("matched"), count("ambiguous"), count("none")];
  const message = joinDot([
    matched > 0 ? `${matched} matched` : "",
    ambiguous > 0 ? `${ambiguous} ${ambiguous === 1 ? "needs" : "need"} a choice` : "",
    none > 0 ? `${none} no match` : "",
    unsent.length > 0 ? `${unsent.length} not looked up` : "",
  ]);

  const lines = resolveLines(ctx, results);
  if (unsent.length > 0) {
    const when = retryAfter === undefined ? "later" : `in ${waitText(retryAfter)}`;
    lines.push(style.dim(`${unsent.length} not looked up, try again ${when}`));
  }
  if (attribution) lines.push(style.dim(style.clean(attribution)));

  return {
    data: {
      results,
      ...(attribution === undefined ? {} : { attribution }),
      limits: { remaining_today },
      ...(map ? { map: { id: map.id, ref: map.ref } } : {}),
      ...(unsent.length > 0 ? { unsent: unsent.map((query) => query.q) } : {}),
      ...(retryAfter === undefined ? {} : { retry_after: retryAfter }),
    },
    message,
    lines,
    lists: ["results"],
    exitCode: unsent.length > 0 ? EXIT.partial : EXIT.ok,
    partialHint: "Read data.unsent: those names were not looked up",
  };
}

export const placeCommands: CommandDef[] = [
  {
    path: ["search"],
    summary: "Search places by name",
    args: [{ name: "query", description: "What to look for", required: true, variadic: true }],
    flags: [...HINT_FLAGS, { name: "limit", type: "string", value: "<n>", description: "How many results, 1 to 10 (default 5)" }],
    examples: ["dias search kyoto", 'dias search "Blue Bottle" --country US --include-external'],
    auth: true,
    run: search,
  },
  {
    path: ["resolve"],
    summary: "Match a list of names to places",
    description:
      "Looks up each name and says whether one place matches it, several do, or none. " +
      "Names come from the arguments, from a file, or from stdin with -, one per line. " +
      "With --map or a map in focus, each place also says whether it is on that map.",
    args: [{ name: "name", description: "A place name, or - to read names from stdin", variadic: true }],
    flags: [{ name: "file", type: "string", value: "<file>", description: "Read names from a file, one per line" }, ...HINT_FLAGS],
    examples: ['dias resolve "Kyoto" "Nara" --country JP', "dias resolve --file places.txt"],
    auth: true,
    run: resolve,
  },
];
