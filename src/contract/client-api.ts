// The `/api/v1` contract the Chrome extension and the CLI build against: types
// and constants only, no imports, so another package can copy the file as is.
// Endpoint reference: docs/API.md.

/** Every kind of catalog place. */
export const API_PLACE_TYPES = [
  "continent",
  "country",
  "state",
  "region",
  "city",
  "park",
  "poi",
  "airport",
  "station",
] as const;
export type ApiPlaceType = (typeof API_PLACE_TYPES)[number];

export const API_LIMITS = {
  mapsPage: 100,
  itemsPageDefault: 100,
  itemsPage: 500,
  searchDefault: 5,
  search: 10,
  externalResults: 8,
  resolveQueries: 25,
  resolveAlternatives: 3,
  queryMinLength: 2,
  queryMaxLength: 100,
  /** Items in one add or remove. */
  writeItems: 25,
  /** Items of one add that can become spots: typed ones and open-data refs. */
  writeSpots: 10,
  bodyBytes: 64 * 1024,
} as const;

/** `Dias-Limit-Reason` on a 429. */
export type ApiLimitReason = "burst" | "daily-units" | "class-daily" | "service-daily" | "enumeration-suspected";

/** `error.code`. New codes may be added. */
export type ApiErrorCode =
  | "invalid_request"
  | "invalid_token"
  | "insufficient_scope"
  | "token_suspended"
  | "not_open"
  | "not_found"
  | "not_allowed"
  | "confirmation_required"
  | "confirm_mismatch"
  | "limit_reached"
  | "idempotency_in_flight"
  | "idempotency_mismatch"
  /** One item of a batch: the ref fits several check-ins. */
  | "ambiguous"
  | "cli_outdated"
  | "rate_limited"
  | "server_error"
  | "unavailable";

export type ApiResponse<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: {
        code: ApiErrorCode;
        message: string;
        hint?: string;
        retry_after?: number;
        minimum?: string;
        /** On the two `confirm` errors of a delete. */
        planned?: ApiDeletePlan;
      };
    };

export interface ApiPoint {
  lat: number;
  lng: number;
}

export interface ApiMeta {
  api: "v1";
  /** The oldest version each app may run; null = any. */
  clients: { cli: { minimum: string | null }; extension: { minimum: string | null } };
}

export interface ApiMap {
  id: string;
  /** `@owner/slug`. */
  ref: string;
  title: string;
  description: string | null;
  visibility: "draft" | "unlisted" | "public";
  role: "owner" | "editor";
  is_default: boolean;
  url: string;
  owner: { username: string; display_name: string | null };
  counts: { items: number; routes: number; spots: number; members: number };
  thumbnail_url: string | null;
  /** The colour the map prints on, as a hex, for a dark and for a light interface. */
  paper: { dark: string; light: string };
  created_at: string;
  updated_at: string;
}

/** A check-in on a map. */
export interface ApiItem {
  item_id: string;
  /** `{type}/{slug}` or `spot/{uuid}`. */
  ref: string;
  kind: "catalog" | "spot";
  type: ApiPlaceType | "spot";
  name: string;
  name_local: string | null;
}

export interface ApiCandidate {
  ref: string;
  id: string;
  kind: "catalog";
  type: ApiPlaceType;
  name: string;
  name_local: string | null;
  subtitle: string | null;
  /** ISO 3166-1 alpha-2. */
  country: string | null;
  /** Names, nearest first. */
  parents: string[];
  /** Airport code. */
  code: string | null;
  point: ApiPoint;
  score: number;
  /** Null without a `map_id`. */
  on_map: boolean | null;
}

/** An open-data place that is not in the catalog. */
export interface ApiExternalCandidate {
  kind: "external";
  /** `overture/{id}` or `wikidata/{QID}`. */
  provider_ref: string;
  name: string;
  name_local: string | null;
  category: string;
  locality: string | null;
  region: string | null;
  country: string | null;
  point: ApiPoint;
  score: number;
  on_map: boolean | null;
}

export type ApiResolveStatus = "matched" | "ambiguous" | "none";
export type ApiConfidence = "exact" | "high" | "low";

export interface ApiResolveQuery {
  q: string;
  /** `Q…`; looked up before the name. */
  wikidata_id?: string;
  type?: ApiPlaceType | ApiPlaceType[];
  /** ISO 3166-1 alpha-2. */
  country?: string;
  /** A place the match must be in: its name or ISO code ("California", "US-CA"). */
  within?: string;
  near?: ApiPoint;
  /** Also look in open data when the catalog has no match. */
  external?: boolean;
}

export interface ApiResolved {
  q: string;
  status: ApiResolveStatus;
  confidence: ApiConfidence | null;
  best: ApiCandidate | ApiExternalCandidate | null;
  alternatives: (ApiCandidate | ApiExternalCandidate)[];
  /** More places fit than are listed. */
  more: boolean;
  /** The open-data limit (a minute's or a day's) was reached, so only the catalog was searched. */
  external_skipped?: true;
  /** The search ran out of time: `none` here doesn't mean the place is unknown. Ask again. */
  timed_out?: true;
}

export interface ApiMapsData {
  maps: ApiMap[];
  next_cursor: string | null;
}
export interface ApiItemsData {
  items: ApiItem[];
  next_cursor: string | null;
}
export interface ApiSearchData {
  results: ApiCandidate[];
  external?: ApiExternalCandidate[];
  /** Show it wherever `external` places are shown. */
  attribution?: string;
}
export interface ApiResolveData {
  results: ApiResolved[];
  attribution?: string;
  limits: { per_call: number; remaining_today: number };
}

// Writes. POST /maps, POST /maps/{id}/duplicate and POST /maps/{id}/items take
// an `Idempotency-Key` header: 16 to 128 of A-Z a-z 0-9 _ -, one per request.

export type ApiVisibility = ApiMap["visibility"];

export interface ApiNewMap {
  title: string;
  /** Default `draft`. */
  visibility?: ApiVisibility;
}
/** At least one field. A new title changes the map's ref and url. */
export interface ApiMapChange {
  title?: string;
  visibility?: ApiVisibility;
}
export interface ApiMapWriteData {
  map: ApiMap;
  /** The map was made, but stayed a draft: set its visibility again. */
  visibility_failed?: true;
}

export interface ApiDeletePlan {
  map: { id: string; ref: string; title: string };
  /** What goes with the map. */
  removed: { items: number; spots: number; routes: number };
}
export interface ApiMapDelete {
  /** The map's slug: the part of its ref after the slash. */
  confirm?: string;
}
export type ApiMapDeleteData = ApiDeletePlan;

export type ApiSpotCategory =
  | "park"
  | "campground"
  | "food_drink"
  | "lodging"
  | "trail"
  | "attraction"
  | "business"
  | "other";

export type ApiNewItem = (
  | {
      /** `{type}/{slug}`, a catalog id, `overture/{id}`, `wikidata/{QID}` or `spot/{uuid}`. */
      ref: string;
    }
  | { spot: { name: string; lat: number; lng: number; category?: ApiSpotCategory; address?: string } }
) & {
  /** Add it even if the map has it. */
  allow_duplicate?: boolean;
};

export interface ApiItemError {
  code: ApiErrorCode;
  message: string;
}

interface ApiItemResult {
  /** The ref, id or spot name as sent. */
  input: string;
  ref: string | null;
  name: string | null;
  item_id: string | null;
  /** With `failed`. */
  error?: ApiItemError;
}
export interface ApiAddResult extends ApiItemResult {
  status: "added" | "already_on_map" | "not_found" | "failed";
  /** The map already counted this place through a smaller one. */
  credited?: true;
}
export interface ApiRemoveResult extends ApiItemResult {
  status: "removed" | "not_found" | "failed";
  /** It was the spot's last check-in, so the spot went too. */
  spot_removed?: true;
  /** With the error `ambiguous`: up to 25 of the check-ins that fit. Send one as the item. */
  item_ids?: string[];
}

export interface ApiAddData {
  map: { id: string; ref: string };
  /** True: nothing was written, and `added` means it would be. */
  dry_run: boolean;
  items: ApiAddResult[];
  /** `failed` counts `not_found` too. */
  summary: { added: number; already: number; failed: number };
}
export interface ApiRemoveData {
  map: { id: string; ref: string };
  dry_run: boolean;
  items: ApiRemoveResult[];
  summary: { removed: number; failed: number };
}
