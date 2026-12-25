// `dias add`, `dias add spot` and `dias remove`.
import { API_LIMITS } from "../contract/client-api.ts";
import type {
  ApiAddData,
  ApiAddResult,
  ApiItemError,
  ApiMap,
  ApiNewItem,
  ApiRemoveData,
  ApiRemoveResult,
  ApiResolved,
} from "../contract/client-api.ts";
import { DiasError, EXIT, isDiasError } from "../core/errors.ts";
import { waitText } from "../core/limits.ts";
import type { CommandContext, CommandDef, CommandInput, CommandResult, FlagSpec, Style } from "../core/types.ts";
import { checkSpot, chunk, HINT_FLAGS, hintsFromFlags, parseLatLng, readEntries, SPOT_CATEGORIES } from "./input.ts";
import type { Entry } from "./input.ts";
import { candidateRef, candidateRow, candidatesOf, matchMessage, resolveNames } from "./places.ts";
import type { Candidate } from "./places.ts";
import { parseRef, resolveMap } from "./refs.ts";
import { joinDot, plural } from "./shared.ts";

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface AddOutcome {
  data: ApiAddData;
  unsent: ApiNewItem[];
  retryAfter?: number;
}

export interface RemoveOutcome {
  data: ApiRemoveData;
  unsent: string[];
  retryAfter?: number;
}

/** Items that can become spots: the server takes fewer of these per request. */
const isSpotLike = (item: ApiNewItem) => "spot" in item || /^(overture|wikidata)\//i.test(item.ref);

/** Splits items into requests, as positions in `items`. Each request takes the earliest items that still fit. */
function packAdds(items: ApiNewItem[]): number[][] {
  const requests: number[][] = [];
  let left = items.map((_, index) => index);
  while (left.length > 0) {
    const request: number[] = [];
    const later: number[] = [];
    let spots = 0;
    for (const index of left) {
      const spot = isSpotLike(items[index]!);
      if (request.length === API_LIMITS.writeItems || (spot && spots === API_LIMITS.writeSpots)) {
        later.push(index);
        continue;
      }
      request.push(index);
      if (spot) spots += 1;
    }
    requests.push(request);
    left = later;
  }
  return requests;
}

/**
 * Runs requests one after another. A rate limit after the first one stops the
 * run and returns how many were sent. Any other failure then still has to say
 * what was already written: a warning, and the results so far as `details.partial`.
 */
async function sendAll<Item>(
  ctx: CommandContext,
  requests: Item[][],
  send: (request: Item[]) => Promise<void>,
  partial: ApiAddData | ApiRemoveData,
): Promise<{ sent: number; retryAfter?: number }> {
  let sent = 0;
  for (const request of requests) {
    try {
      await send(request);
    } catch (error) {
      if (sent === 0 || !isDiasError(error)) throw error;
      if (error.code === "rate_limited")
        return error.retryAfter === undefined ? { sent } : { sent, retryAfter: error.retryAfter };
      const total = requests.flat().length;
      if (!partial.dry_run) ctx.out.warn(`Stopped part of the way: ${partial.items.length} of ${total} places were sent`);
      throw new DiasError(error.code, error.message, {
        ...(error.hint === undefined ? {} : { hint: error.hint }),
        ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
        ...(error.status === undefined ? {} : { status: error.status }),
        details: { ...error.details, partial },
        cause: error,
      });
    }
    sent += 1;
  }
  return { sent };
}

export async function addToMap(
  ctx: CommandContext,
  map: ApiMap,
  items: ApiNewItem[],
  options: { dryRun?: boolean } = {},
): Promise<AddOutcome> {
  const dryRun = options.dryRun === true;
  const data: ApiAddData = {
    map: { id: map.id, ref: map.ref },
    dry_run: dryRun,
    items: [],
    summary: { added: 0, already: 0, failed: 0 },
  };
  const requests = packAdds(items);
  if (requests.length > 1) {
    const title = ctx.out.style.clean(map.title);
    const count = plural(items.length, "place");
    ctx.out.progress(dryRun ? `Checking ${count} against ${title}…` : `Adding ${count} to ${title}…`);
  }
  const { sent, retryAfter } = await sendAll(
    ctx,
    requests,
    async (request) => {
      const body = { items: request.map((index) => items[index]!), ...(dryRun ? { dry_run: true } : {}) };
      const part = await ctx.api.addItems(map.id, body);
      data.items.push(...part.items);
      data.summary.added += part.summary.added;
      data.summary.already += part.summary.already;
      data.summary.failed += part.summary.failed;
    },
    data,
  );
  const unsent = requests.slice(sent).flatMap((request) => request.map((index) => items[index]!));
  return { data, unsent, ...(retryAfter === undefined ? {} : { retryAfter }) };
}

export async function removeFromMap(
  ctx: CommandContext,
  map: ApiMap,
  items: string[],
  options: { dryRun?: boolean } = {},
): Promise<RemoveOutcome> {
  const dryRun = options.dryRun === true;
  const data: ApiRemoveData = {
    map: { id: map.id, ref: map.ref },
    dry_run: dryRun,
    items: [],
    summary: { removed: 0, failed: 0 },
  };
  const requests = chunk(items, API_LIMITS.writeItems);
  if (requests.length > 1) {
    const title = ctx.out.style.clean(map.title);
    const count = plural(items.length, "place");
    ctx.out.progress(dryRun ? `Checking ${count} against ${title}…` : `Removing ${count} from ${title}…`);
  }
  const { sent, retryAfter } = await sendAll(
    ctx,
    requests,
    async (request) => {
      const part = await ctx.api.removeItems(map.id, { items: request, ...(dryRun ? { dry_run: true } : {}) });
      data.items.push(...part.items);
      data.summary.removed += part.summary.removed;
      data.summary.failed += part.summary.failed;
    },
    data,
  );
  return { data, unsent: requests.slice(sent).flat(), ...(retryAfter === undefined ? {} : { retryAfter }) };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

interface CandidateSummary {
  ref: string;
  name: string;
  type?: string;
  detail: string;
  on_map: boolean | null;
}

interface AddItem {
  /** The entry as given. */
  input: string;
  status: ApiAddResult["status"] | "ambiguous" | "no_match" | "unsent";
  ref: string | null;
  name: string | null;
  item_id: string | null;
  credited?: true;
  error?: ApiItemError;
  candidates?: CandidateSummary[];
  /** With `no_match`: the lookup ran out of time, so the place may exist. */
  timed_out?: true;
}

type RemoveItem = Omit<ApiRemoveResult, "status"> & { status: ApiRemoveResult["status"] | "unsent" };

function summarize(style: Style, c: Candidate): CandidateSummary {
  return {
    ref: candidateRef(c),
    name: c.name,
    ...(c.kind === "external" ? {} : { type: c.type }),
    detail: candidateRow(style, c).detail,
    on_map: c.on_map,
  };
}

const retryWhen = (retryAfter: number | undefined) => (retryAfter === undefined ? "later" : `in ${waitText(retryAfter)}`);

const isDone = (item: AddItem) => item.status === "added" || item.status === "already_on_map";

/** Why an item is not on the map, or not off it. */
function problem(style: Style, item: AddItem | RemoveItem, retryAfter: number | undefined): string {
  switch (item.status) {
    case "ambiguous":
      return "needs a choice";
    case "no_match":
      return "timed_out" in item && item.timed_out ? "timed out, ask again" : "no match";
    case "not_found":
      return "not found";
    case "unsent":
      return `not sent, try again ${retryWhen(retryAfter)}`;
    default: {
      const ids = "item_ids" in item ? item.item_ids : undefined;
      if (item.error?.code === "ambiguous" && ids?.[0])
        return `on the map ${ids.length} times. Remove one by id: dias remove ${style.clean(ids[0])}`;
      return style.clean(item.error?.message ?? "") || "failed";
    }
  }
}

/** The message, then one dim line per item that did not go through. */
function report(
  style: Style,
  message: string,
  star: boolean,
  failed: (AddItem | RemoveItem)[],
  retryAfter: number | undefined,
): string[] {
  return [
    star ? style.ok(message) : message,
    ...failed.map((item) => style.dim(`${style.clean(item.input)}: ${problem(style, item, retryAfter)}`)),
  ];
}

function addSummary(items: AddItem[]) {
  const count = (...statuses: AddItem["status"][]) => items.filter((item) => statuses.includes(item.status)).length;
  return {
    added: count("added"),
    already: count("already_on_map"),
    failed: count("failed", "not_found"),
    unresolved: count("ambiguous", "no_match"),
    unsent: count("unsent"),
  };
}

function addMessage(style: Style, map: ApiMap, items: AddItem[], dryRun: boolean): string {
  const title = style.clean(map.title);
  const [only] = items;
  if (items.length === 1 && only && isDone(only)) {
    const name = style.clean(only.name ?? only.input);
    if (only.status === "already_on_map") return `${name} is already on ${title}`;
    return dryRun ? `Would add ${name} to ${title}` : `${name} added to ${title}`;
  }
  const { added, already, failed, unresolved, unsent } = addSummary(items);
  return joinDot([
    added > 0 ? (dryRun ? `Would add ${added}` : `${added} added`) : "",
    already > 0 ? `${already} already on ${title}` : "",
    unresolved > 0 ? `${unresolved} ${unresolved === 1 ? "needs" : "need"} a choice` : "",
    failed > 0 ? `${failed} failed` : "",
    unsent > 0 ? `${unsent} not sent` : "",
  ]);
}

function fromApi(input: string, result: ApiAddResult): AddItem {
  return {
    input,
    status: result.status,
    ref: result.ref,
    name: result.name,
    item_id: result.item_id,
    ...(result.credited ? { credited: true } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

const mapData = (map: ApiMap) => ({ id: map.id, ref: map.ref, title: map.title });

// ---------------------------------------------------------------------------
// add
// ---------------------------------------------------------------------------

/** One entry on its way to the map: `send` once the place is known, else `item` says why not. */
interface Pending {
  input: string;
  send?: ApiNewItem;
  /** The name found by the lookup, for an item the rate limit then cuts off. */
  name?: string;
  item?: AddItem;
}

interface Unresolved {
  pending: Pending;
  q: string;
  result: ApiResolved;
}

function unresolvedError(style: Style, unresolved: Unresolved[], total: number, attribution: string | undefined): DiasError {
  const listed = unresolved.map(({ q, pending }) => ({
    q,
    status: pending.item?.status,
    candidates: pending.item?.candidates ?? [],
    ...(pending.item?.timed_out ? { timed_out: true } : {}),
  }));
  const external = unresolved.some(({ result }) => candidatesOf(result).some((c) => c.kind === "external"));
  const details = { unresolved: listed, ...(external && attribution ? { attribution } : {}) };
  const [first] = unresolved;
  if (unresolved.length > 1 || !first)
    return new DiasError("ambiguous", `${unresolved.length} of ${total} need a choice`, {
      hint: "Add by ref, or pass --continue-on-error to add the clear ones",
      details,
    });
  const q = style.clean(first.q);
  if (first.result.status === "ambiguous") {
    const candidates = first.pending.item?.candidates ?? [];
    return new DiasError("ambiguous", matchMessage(candidates.length, q), {
      hint: "Add by ref, or narrow with --country or --type",
      details: { candidates, ...details },
    });
  }
  // The place may well exist, so this must not suggest making a spot of it.
  if (first.result.timed_out)
    return new DiasError("unavailable", `Looking up "${q}" timed out`, { hint: "Try: the same command again", details });
  return new DiasError("no_match", `No place matches "${q}"`, {
    hint: `Try: dias add spot "${q}" --at <lat,lng>`,
    details,
  });
}

/** Asks which place was meant. Null = skipped or cancelled. */
async function choose(ctx: CommandContext, q: string, candidates: Candidate[]): Promise<Candidate | null> {
  const { style } = ctx.out;
  const options = candidates.map((c) => {
    const { label, detail } = candidateRow(style, c);
    return { label, detail };
  });
  const picked = await ctx.prompter.pick(matchMessage(candidates.length, style.clean(q)), [...options, { label: "Skip" }]);
  return picked === null ? null : (candidates[picked] ?? null);
}

/** Turns the names among the entries into refs, asking or failing where a name is not clear. */
async function lookUp(
  ctx: CommandContext,
  map: ApiMap,
  entries: Entry[],
  pendings: Pending[],
  keepGoing: boolean,
): Promise<number | undefined> {
  const { style } = ctx.out;
  const queries = entries.flatMap((entry, i) => (entry.kind === "query" ? [{ query: entry.query, pending: pendings[i]! }] : []));
  if (queries.length === 0) return undefined;
  const lookup = await resolveNames(
    ctx,
    queries.map(({ query }) => query),
    map.id,
  );

  // Names a rate limit kept from being looked up are "unsent", not unclear: the ones that were
  // looked up still go in, so no lookup from the day's allowance is thrown away.
  const unclear: Unresolved[] = [];
  queries.forEach(({ query, pending }, i) => {
    const result = lookup.results[i];
    const base = { input: pending.input, ref: null, name: null, item_id: null };
    if (!result) pending.item = { ...base, status: "unsent" };
    else if (result.status === "matched" && result.best) {
      pending.send = { ref: candidateRef(result.best) };
      pending.name = result.best.name;
    } else {
      pending.item =
        result.status === "none"
          ? { ...base, status: "no_match", ...(result.timed_out ? { timed_out: true } : {}) }
          : { ...base, status: "ambiguous", candidates: candidatesOf(result).map((c) => summarize(style, c)) };
      unclear.push({ pending, q: query.q, result });
    }
  });

  if (ctx.out.interactive) {
    const choices = unclear.filter(({ result }) => result.status === "ambiguous");
    // Without --continue-on-error one unresolved name stops the whole add, so asking about the others would be for nothing.
    let stopped = !keepGoing && choices.length < unclear.length;
    if (!stopped && lookup.attribution && choices.some(({ result }) => candidatesOf(result).some((c) => c.kind === "external")))
      ctx.out.notice(style.dim(style.clean(lookup.attribution)));
    for (const { pending, q, result } of choices) {
      if (stopped) break;
      const chosen = await choose(ctx, q, candidatesOf(result));
      if (chosen) {
        delete pending.item;
        pending.send = { ref: candidateRef(chosen) };
        pending.name = chosen.name;
      } else stopped = !keepGoing;
    }
  }

  const unresolved = unclear.filter(({ pending }) => pending.item);
  if (unresolved.length > 0 && !keepGoing) throw unresolvedError(style, unresolved, entries.length, lookup.attribution);
  return lookup.retryAfter;
}

async function add(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { style } = ctx.out;
  const hints = hintsFromFlags(input.flags);
  const dryRun = input.flags["dry-run"] === true;
  const map = await resolveMap(ctx);
  const entries = await readEntries(ctx, input, { refs: true, hints });
  const pendings = entries.map((entry): Pending => {
    if (entry.kind === "ref") return { input: entry.source, send: { ref: entry.ref } };
    if (entry.kind === "spot") return { input: entry.source, send: { spot: entry.spot }, name: entry.spot.name };
    return { input: entry.source };
  });
  let retryAfter = await lookUp(ctx, map, entries, pendings, input.flags["continue-on-error"] === true);

  const ready = pendings.filter((pending) => pending.send);
  const items = ready.map(({ send }) => ({ ...send!, ...(input.flags["allow-duplicate"] === true ? { allow_duplicate: true } : {}) }));
  if (items.length > 0) {
    const outcome = await addToMap(ctx, map, items, { dryRun });
    // Results come back in send order, which is not the order given when spots were held back.
    packAdds(items)
      .flat()
      .forEach((position, i) => {
        const pending = ready[position]!;
        const result = outcome.data.items[i];
        const ref = pending.send && "ref" in pending.send ? pending.send.ref : null;
        pending.item = result
          ? fromApi(pending.input, result)
          : { input: pending.input, status: "unsent", ref, name: pending.name ?? null, item_id: null };
      });
    if (outcome.retryAfter !== undefined) retryAfter = Math.max(retryAfter ?? 0, outcome.retryAfter);
  }

  const results = pendings.flatMap(({ item }) => (item ? [item] : []));
  const summary = addSummary(results);
  const message = addMessage(style, map, results, dryRun);
  const failed = results.filter((item) => !isDone(item));
  return {
    data: {
      map: mapData(map),
      dry_run: dryRun,
      items: results,
      summary,
      ...(retryAfter === undefined ? {} : { retry_after: retryAfter }),
    },
    message,
    lines: report(style, message, summary.added > 0, failed, retryAfter),
    lists: ["items"],
    exitCode: failed.length === 0 ? EXIT.ok : EXIT.partial,
  };
}

// ---------------------------------------------------------------------------
// add spot
// ---------------------------------------------------------------------------

async function addSpot(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { style } = ctx.out;
  const { at, category, address } = input.flags;
  const dryRun = input.flags["dry-run"] === true;
  const name = input.args.join(" ").trim();
  if (typeof at !== "string")
    throw new DiasError("usage", "Missing --at", {
      hint: `Try: dias add spot "${style.clean(name) || "Blue Bottle"}" --at 35.6604,139.7005`,
    });
  const spot = checkSpot({
    name,
    ...parseLatLng(at, "--at"),
    category: typeof category === "string" ? category : undefined,
    address: typeof address === "string" ? address : undefined,
  });

  const map = await resolveMap(ctx);
  const { data } = await addToMap(ctx, map, [{ spot }], { dryRun });
  const [result] = data.items;
  if (!result) throw new DiasError("server_error", "The server sent no result for the spot");
  const item = fromApi(name, result);
  const message = addMessage(style, map, [item], dryRun);
  const done = isDone(item);
  return {
    data: { map: mapData(map), dry_run: dryRun, item },
    message,
    lines: report(style, message, item.status === "added", done ? [] : [item], undefined),
    exitCode: done ? EXIT.ok : EXIT.partial,
    partialHint: "Read data.item: it has its own status",
  };
}

// ---------------------------------------------------------------------------
// remove
// ---------------------------------------------------------------------------

async function remove(ctx: CommandContext, input: CommandInput): Promise<CommandResult> {
  const { style } = ctx.out;
  const dryRun = input.flags["dry-run"] === true;
  const hint = "Run: dias map show";
  const targets = input.args.map((arg) => {
    const parsed = parseRef(arg);
    if (!parsed) throw new DiasError("invalid_ref", `"${style.clean(arg)}" is not a ref or a check-in id`, { hint });
    return parsed.ref;
  });
  if (targets.length === 0) throw new DiasError("usage", "Nothing to remove", { hint });

  const map = await resolveMap(ctx);
  const { data, retryAfter } = await removeFromMap(ctx, map, targets, { dryRun });
  const items = input.args.map((arg, i): RemoveItem => {
    const result = data.items[i];
    return result ? { ...result, input: arg } : { input: arg, status: "unsent", ref: null, name: null, item_id: null };
  });

  const title = style.clean(map.title);
  const failed = items.filter((item) => item.status !== "removed");
  const unsent = items.filter((item) => item.status === "unsent").length;
  const summary = { removed: items.length - failed.length, failed: failed.length - unsent, unsent };
  const [only] = items;
  let message: string;
  if (items.length === 1 && only?.status === "removed") {
    const name = style.clean(only.name ?? only.input);
    message = dryRun ? `Would remove ${name} from ${title}` : `${name} removed from ${title}`;
  } else {
    message = joinDot([
      summary.removed > 0 ? (dryRun ? `Would remove ${summary.removed}` : `${summary.removed} removed`) : "",
      summary.failed > 0 ? `${summary.failed} failed` : "",
      unsent > 0 ? `${unsent} not sent` : "",
    ]);
  }
  return {
    data: {
      map: mapData(map),
      dry_run: dryRun,
      items,
      summary,
      ...(retryAfter === undefined ? {} : { retry_after: retryAfter }),
    },
    message,
    lines: report(style, message, summary.removed > 0, failed, retryAfter),
    lists: ["items"],
    exitCode: failed.length === 0 ? EXIT.ok : EXIT.partial,
  };
}

const DRY_RUN: FlagSpec = { name: "dry-run", type: "boolean", description: "Show what would happen without changing the map" };

export const itemCommands: CommandDef[] = [
  {
    path: ["add"],
    summary: "Add places to a map",
    description:
      "Adds places by ref, or by name when one place clearly matches. Goes to the map in focus, or to --map. " +
      "If any name is unclear nothing is added, unless --continue-on-error is set. " +
      "A rate limit can leave the end of a long list unsent: those are listed, and the exit code is 7. " +
      "Places can also come from a file, or from stdin with -, one per line.",
    args: [{ name: "ref|query", description: "A ref such as city/kyoto, a name, or - to read from stdin", variadic: true }],
    flags: [
      DRY_RUN,
      { name: "allow-duplicate", type: "boolean", description: "Add places the map already has" },
      { name: "file", type: "string", value: "<file>", description: "Read places from a file, one per line" },
      { name: "continue-on-error", type: "boolean", description: "Add the clear ones and report the rest" },
      ...HINT_FLAGS,
    ],
    examples: ['dias add "Kyoto" "Nara" --country JP', "dias add --file places.txt --continue-on-error"],
    auth: true,
    run: add,
  },
  {
    path: ["add", "spot"],
    summary: "Add your own spot to a map",
    args: [{ name: "name", description: "What to call it", required: true, variadic: true }],
    flags: [
      { name: "at", type: "string", value: "<lat,lng>", description: "Where it is", required: true },
      { name: "category", type: "string", value: "<category>", description: "What kind of place it is", choices: SPOT_CATEGORIES },
      { name: "address", type: "string", value: "<address>", description: "Its address" },
      DRY_RUN,
    ],
    examples: ['dias add spot "Blue Bottle Shibuya" --at 35.6604,139.7005 --category food_drink'],
    auth: true,
    run: addSpot,
  },
  {
    path: ["remove"],
    summary: "Remove places from a map",
    args: [{ name: "ref|item-id", description: "A ref such as city/kyoto, or a check-in id", required: true, variadic: true }],
    flags: [DRY_RUN],
    examples: ["dias remove city/kyoto", "dias remove city/kyoto city/nara --dry-run"],
    auth: true,
    run: remove,
  },
];
