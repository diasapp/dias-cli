// How people and agents name things: a map (slug, @owner/slug, id or link) and
// a place (a ref or an id), plus the map in focus.

import { API_PLACE_TYPES, type ApiMap } from "../contract/client-api.ts";
import { DEFAULT_SERVER } from "../core/endpoints.ts";
import { DiasError, isDiasError } from "../core/errors.ts";
import type { CommandContext, FocusedMap, Style } from "../core/types.ts";
import { cleanText, STAR } from "../output/style.ts";
import { currentIdentity, joinDot, plural } from "./shared.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAP_SLUG = /^[a-z0-9][a-z0-9-]*$/i;
const MAP_REF = /^@?([a-z0-9][a-z0-9_-]*)\/([a-z0-9][a-z0-9-]*)$/i;
const MAP_PATH = /^\/(?:u|member)\/([^/]+)\/([^/]+?)(?:\/edit)?\/?$/i;
const SHARE_PATH = /^\/m\/[^/]+/i;

// ---------------------------------------------------------------------------
// Maps
// ---------------------------------------------------------------------------

export type ParsedMapArg = { kind: "id"; id: string } | { kind: "ref"; ref: string } | { kind: "slug"; slug: string };

function parseRefText(text: string): ParsedMapArg | null {
  const match = MAP_REF.exec(text);
  return match ? { kind: "ref", ref: `@${match[1]}/${match[2]}`.toLowerCase() } : null;
}

function parseMapUrl(text: string, server: string): ParsedMapArg | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (![server, DEFAULT_SERVER, "https://www.dias.travel"].includes(url.origin)) return null;
  if (SHARE_PATH.test(url.pathname)) {
    throw new DiasError("usage", "A share link can't be used here", {
      hint: "Use the map's own link or @owner/slug",
    });
  }
  const match = MAP_PATH.exec(url.pathname);
  return match ? parseRefText(`@${match[1]}/${match[2]}`) : null;
}

export function parseMapArg(arg: string, server: string): ParsedMapArg {
  const text = arg.trim();
  if (UUID.test(text)) return { kind: "id", id: text.toLowerCase() };
  if (MAP_SLUG.test(text)) return { kind: "slug", slug: text.toLowerCase() };
  const parsed = parseRefText(text) ?? parseMapUrl(text, server);
  if (parsed) return parsed;
  throw new DiasError("usage", `"${cleanText(arg)}" is not a map`, {
    hint: "Use a slug, @owner/slug, an id or a map link",
  });
}

/** The part of a map's ref after the slash. */
export function slugOf(map: { ref: string }): string {
  return map.ref.slice(map.ref.indexOf("/") + 1);
}

export async function focusedMap(ctx: CommandContext): Promise<FocusedMap | null> {
  const me = await currentIdentity(ctx);
  return ctx.config.focus(ctx.session.server, me.id);
}

export async function focusMap(ctx: CommandContext, map: ApiMap): Promise<void> {
  const me = await currentIdentity(ctx);
  ctx.config.setFocus(ctx.session.server, me.id, { map_id: map.id, ref: map.ref, title: map.title });
}

/** Clears the focus when it is on this map. True when it was. */
export async function clearFocusIf(ctx: CommandContext, mapId: string): Promise<boolean> {
  const me = await currentIdentity(ctx);
  if (ctx.config.focus(ctx.session.server, me.id)?.map_id !== mapId) return false;
  ctx.config.clearFocus(ctx.session.server, me.id);
  return true;
}

async function mapInFocus(ctx: CommandContext): Promise<ApiMap> {
  const hint = "Run: dias map use <map>";
  const focus = await focusedMap(ctx);
  if (!focus) throw new DiasError("no_focused_map", "No map in focus", { hint });
  let map: ApiMap;
  try {
    map = await ctx.api.map(focus.map_id);
  } catch (error) {
    if (!isDiasError(error) || error.code !== "not_found") throw error;
    await clearFocusIf(ctx, focus.map_id);
    throw new DiasError("no_focused_map", "The map in focus is gone", { hint, cause: error });
  }
  // Renamed elsewhere: a new title moves the ref too.
  if (map.title !== focus.title || map.ref !== focus.ref) await focusMap(ctx, map);
  return map;
}

/** The map a command works on: its argument, else `--map`, else the focus. */
export async function resolveMap(ctx: CommandContext, arg?: string): Promise<ApiMap> {
  const text = arg ?? ctx.globals.map;
  if (text === undefined) return mapInFocus(ctx);
  const parsed = parseMapArg(text, ctx.session.server);
  if (parsed.kind === "id") return ctx.api.map(parsed.id);
  const ref =
    parsed.kind === "ref" ? parsed.ref : `@${(await currentIdentity(ctx)).username}/${parsed.slug}`.toLowerCase();
  const [map] = await ctx.api.maps({ ref });
  if (!map) throw new DiasError("not_found", `No map "${ref}"`, { hint: "Run: dias map list" });
  return map;
}

/** One table row: focus marker, title, ref, visibility, counts, and `editor` on someone else's map. */
export function mapLine(style: Style, map: ApiMap, focusedId?: string | null): string[] {
  const { items, spots, routes } = map.counts;
  const counts = joinDot([
    plural(items, "place"),
    spots > 0 ? plural(spots, "spot") : "",
    routes > 0 ? plural(routes, "route") : "",
  ]);
  return [
    map.id === focusedId ? style.accent(STAR) : " ",
    style.clean(map.title),
    style.dim(style.clean(map.ref)),
    style.dim(style.clean(map.visibility)),
    style.dim(counts),
    ...(map.role === "owner" ? [] : [style.dim("editor")]),
  ];
}

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

export type ParsedRef = { kind: "catalog" | "spot" | "external" | "id"; ref: string };

// The API's own rules for the part after the slash.
const PLACE_SLUG = /^[^\s/,"\\()]{1,200}$/;
const OVERTURE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const WIKIDATA_ID = /^q[1-9]\d*$/i;

/** Null when the text is a name to look up rather than a ref. */
export function parseRef(text: string): ParsedRef | null {
  const value = text.trim();
  if (UUID.test(value)) return { kind: "id", ref: value.toLowerCase() };
  const slash = value.indexOf("/");
  if (slash < 1) return null;
  const head = value.slice(0, slash).toLowerCase();
  const rest = value.slice(slash + 1);
  if (head === "spot") return UUID.test(rest) ? { kind: "spot", ref: `spot/${rest.toLowerCase()}` } : null;
  if (head === "overture") return OVERTURE_ID.test(rest) ? { kind: "external", ref: `overture/${rest}` } : null;
  if (head === "wikidata") {
    return WIKIDATA_ID.test(rest) ? { kind: "external", ref: `wikidata/${rest.toUpperCase()}` } : null;
  }
  if ((API_PLACE_TYPES as readonly string[]).includes(head) && PLACE_SLUG.test(rest)) {
    return { kind: "catalog", ref: `${head}/${rest.toLowerCase()}` };
  }
  return null;
}
