// Reads the list of places a command works on: arguments, a file, stdin.
import { readFile } from "node:fs/promises";
import { API_LIMITS, API_PLACE_TYPES } from "../contract/client-api.ts";
import type { ApiPlaceType, ApiResolveQuery, ApiSpotCategory } from "../contract/client-api.ts";
import { DiasError } from "../core/errors.ts";
import type { CommandContext, CommandInput, FlagSpec, FlagValues } from "../core/types.ts";
import { cleanText } from "../output/style.ts";
import { parseRef } from "./refs.ts";

export interface SpotInput {
  name: string;
  lat: number;
  lng: number;
  category?: ApiSpotCategory;
  address?: string;
}

/** `source` is the text as given, for reporting. */
export type Entry =
  | { kind: "ref"; ref: string; source: string }
  | { kind: "query"; query: ApiResolveQuery; source: string }
  | { kind: "spot"; spot: SpotInput; source: string };

export const SPOT_CATEGORIES: readonly ApiSpotCategory[] = [
  "park",
  "campground",
  "food_drink",
  "lodging",
  "trail",
  "attraction",
  "business",
  "other",
];

export const HINT_FLAGS: FlagSpec[] = [
  { name: "type", type: "string", value: "<types>", description: `Only these kinds of place, comma-separated: ${API_PLACE_TYPES.join(", ")}` },
  { name: "country", type: "string", value: "<code>", description: "Only this country, as a two-letter code" },
  { name: "within", type: "string", value: "<name>", description: "Only places inside this one, by name or code" },
  { name: "near", type: "string", value: "<lat,lng>", description: "Prefer places close to this point" },
  { name: "include-external", type: "boolean", description: "Also look in open data" },
];

/** Messages quote what was read, and a file can hold control characters. */
const usage = (message: string, hint?: string) =>
  new DiasError("usage", cleanText(message), hint === undefined ? {} : { hint });

export function chunk<T>(list: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
}

// ---------------------------------------------------------------------------
// Field checks, shared by flags and JSON lines
// ---------------------------------------------------------------------------

const inRange = (value: unknown, limit: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit;

const NUMBER = /^[+-]?\d+(\.\d+)?$/;

export function parseLatLng(text: string, flag = "--near"): { lat: number; lng: number } {
  const parts = text.split(",").map((part) => part.trim());
  const [lat, lng] = parts.map((part) => (NUMBER.test(part) ? Number(part) : NaN));
  if (parts.length !== 2 || !inRange(lat, 90) || !inRange(lng, 180))
    throw usage(`${flag} must be <lat,lng>, like 35.01,135.77`);
  return { lat, lng };
}

function parseTypes(names: string[]): ApiPlaceType[] {
  return names.map((name) => {
    const type = API_PLACE_TYPES.find((known) => known === name.trim().toLowerCase());
    if (!type) throw usage(`"${name.trim()}" is not a type of place`, `Pick: ${API_PLACE_TYPES.join(", ")}`);
    return type;
  });
}

function parseCountry(text: string): string {
  if (!/^[a-z]{2}$/i.test(text.trim())) throw usage("The country must be a two-letter code, like JP");
  return text.trim().toUpperCase();
}

function checkQuery(q: string): string {
  const trimmed = q.trim();
  const length = [...trimmed].length;
  if (length < API_LIMITS.queryMinLength || length > API_LIMITS.queryMaxLength)
    throw usage(`A name to look up is ${API_LIMITS.queryMinLength} to ${API_LIMITS.queryMaxLength} characters`);
  return trimmed;
}

/** Checks a spot's fields. Used by `add spot` and by JSON lines. */
export function checkSpot(spot: {
  name: string;
  lat: number;
  lng: number;
  category?: string | undefined;
  address?: string | undefined;
}): SpotInput {
  const name = spot.name.trim();
  if (name === "" || [...name].length > 120) throw usage("A spot's name is 1 to 120 characters");
  if (!inRange(spot.lat, 90) || !inRange(spot.lng, 180))
    throw usage("A spot needs a lat from -90 to 90 and a lng from -180 to 180");
  const checked: SpotInput = { name, lat: spot.lat, lng: spot.lng };
  if (spot.category !== undefined) {
    const category = SPOT_CATEGORIES.find((known) => known === spot.category);
    if (!category) throw usage(`"${spot.category}" is not a category`, `Pick: ${SPOT_CATEGORIES.join(", ")}`);
    checked.category = category;
  }
  const address = spot.address?.trim();
  if (address) {
    if ([...address].length > 300) throw usage("An address is at most 300 characters");
    checked.address = address;
  }
  return checked;
}

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

export function hintsFromFlags(flags: FlagValues): Partial<ApiResolveQuery> {
  const hints: Partial<ApiResolveQuery> = {};
  if (typeof flags.type === "string") hints.type = parseTypes(flags.type.split(","));
  if (typeof flags.country === "string") hints.country = parseCountry(flags.country);
  if (typeof flags.within === "string") {
    const within = flags.within.trim();
    if (!within) throw usage("--within needs a place, like California or US-CA");
    hints.within = within;
  }
  if (typeof flags.near === "string") hints.near = parseLatLng(flags.near);
  if (flags["include-external"] === true) hints.external = true;
  return hints;
}

// ---------------------------------------------------------------------------
// JSON lines
// ---------------------------------------------------------------------------

type Fields = Record<string, unknown>;

function asObject(value: unknown, what: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw usage(`${what} must be an object`);
  return value as Fields;
}

function onlyFields(object: Fields, known: readonly string[], prefix = ""): void {
  for (const key of Object.keys(object))
    if (!known.includes(key)) throw usage(`unknown field "${prefix}${key}"`);
}

function stringField(object: Fields, key: string, prefix = ""): string | undefined {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw usage(`"${prefix}${key}" must be text`);
  return value;
}

function numberField(object: Fields, key: string, prefix = ""): number {
  const value = object[key];
  if (typeof value !== "number") throw usage(`"${prefix}${key}" must be a number`);
  return value;
}

function jsonEntry(source: string, options: { refs: boolean; hints: Partial<ApiResolveQuery> }): Entry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw usage("not valid JSON");
  }
  const object = asObject(parsed, "the entry");

  if (("ref" in object || "spot" in object) && !options.refs)
    throw usage(`"${"ref" in object ? "ref" : "spot"}" works only with dias add`);

  if ("ref" in object) {
    onlyFields(object, ["ref"]);
    const text = stringField(object, "ref") ?? "";
    const ref = parseRef(text.trim());
    if (!ref) throw usage(`"${text}" is not a ref`);
    return { kind: "ref", ref: ref.ref, source };
  }

  if ("spot" in object) {
    onlyFields(object, ["spot"]);
    const spot = asObject(object.spot, `"spot"`);
    onlyFields(spot, ["name", "lat", "lng", "category", "address"], "spot.");
    return {
      kind: "spot",
      spot: checkSpot({
        name: stringField(spot, "name", "spot.") ?? "",
        lat: numberField(spot, "lat", "spot."),
        lng: numberField(spot, "lng", "spot."),
        category: stringField(spot, "category", "spot."),
        address: stringField(spot, "address", "spot."),
      }),
      source,
    };
  }

  onlyFields(object, ["q", "type", "country", "within", "near", "wikidata_id"]);
  const q = stringField(object, "q");
  if (q === undefined) throw usage(options.refs ? `needs "q", "ref" or "spot"` : `needs "q"`);
  const query: ApiResolveQuery = { q: checkQuery(q), ...options.hints };

  const { type } = object;
  if (typeof type === "string") query.type = parseTypes(type.split(","));
  else if (Array.isArray(type) && type.length > 0 && type.every((name) => typeof name === "string"))
    query.type = parseTypes(type);
  else if (type !== undefined) throw usage(`"type" must be text or a list of text`);

  const country = stringField(object, "country");
  if (country !== undefined) query.country = parseCountry(country);
  const within = stringField(object, "within")?.trim();
  if (within === "") throw usage(`"within" is empty`);
  if (within !== undefined) query.within = within;
  if (object.near !== undefined) {
    const near = asObject(object.near, `"near"`);
    onlyFields(near, ["lat", "lng"], "near.");
    const { lat, lng } = near;
    if (!inRange(lat, 90) || !inRange(lng, 180))
      throw usage(`"near" needs a lat from -90 to 90 and a lng from -180 to 180`);
    query.near = { lat, lng };
  }
  const wikidataId = stringField(object, "wikidata_id");
  if (wikidataId !== undefined) {
    if (!/^Q\d+$/.test(wikidataId)) throw usage(`"wikidata_id" must look like Q42`);
    query.wikidata_id = wikidataId;
  }
  return { kind: "query", query, source };
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

function textEntry(source: string, options: { refs: boolean; hints: Partial<ApiResolveQuery> }): Entry {
  const ref = options.refs ? parseRef(source) : null;
  if (ref) return { kind: "ref", ref: ref.ref, source };
  return { kind: "query", query: { q: checkQuery(source), ...options.hints }, source };
}

/** Runs `read`, putting where the text came from in front of a usage error. */
function located(where: string, read: () => Entry): Entry {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof DiasError)) throw error;
    throw new DiasError(error.code, `${where}: ${error.message}`, error.hint === undefined ? {} : { hint: error.hint });
  }
}

async function readStdin(ctx: CommandContext): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const part of ctx.rt.stdin) chunks.push(typeof part === "string" ? Buffer.from(part) : (part as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

async function readList(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (cause) {
    throw new DiasError("usage", `Can't read ${cleanText(path)}`, { cause });
  }
}

export async function readEntries(
  ctx: CommandContext,
  input: CommandInput,
  options: { refs: boolean; hints: Partial<ApiResolveQuery> },
): Promise<Entry[]> {
  const entries: Entry[] = [];
  const readLine = (source: string) => (source.startsWith("{") ? jsonEntry(source, options) : textEntry(source, options));

  for (const arg of input.args) {
    const source = arg.trim();
    if (source === "" || source === "-") continue;
    entries.push(source.startsWith("{") ? located("Argument", () => readLine(source)) : readLine(source));
  }

  const lists: string[] = [];
  const file = input.flags.file;
  if (typeof file === "string" && file !== "-") lists.push(await readList(file));
  if (file === "-" || input.args.some((arg) => arg.trim() === "-")) lists.push(await readStdin(ctx));
  for (const list of lists)
    list
      .replace(/^\ufeff/, "")
      .split(/\r\n|\n|\r/)
      .forEach((line, index) => {
        const source = line.trim();
        if (source === "" || source.startsWith("#")) return;
        entries.push(located(`Line ${index + 1}`, () => readLine(source)));
      });

  if (entries.length === 0)
    throw options.refs
      ? usage("Nothing to add", `Try: dias add "Kyoto"`)
      : usage("Nothing to look up", `Try: dias resolve "Kyoto" "Nara"`);
  return entries;
}
