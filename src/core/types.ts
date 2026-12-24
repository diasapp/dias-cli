// The contracts every module builds against. Implementations live next to
// their concern; nothing here has behaviour.

import type {
  ApiAddData,
  ApiItemsData,
  ApiMap,
  ApiMapChange,
  ApiMapDeleteData,
  ApiMapWriteData,
  ApiMeta,
  ApiNewItem,
  ApiNewMap,
  ApiPlaceType,
  ApiRemoveData,
  ApiResolveData,
  ApiResolveQuery,
  ApiSearchData,
} from "../contract/client-api.ts";

// ---------------------------------------------------------------------------
// Runtime: everything a module would otherwise take from globals, so tests can
// pass fakes.
// ---------------------------------------------------------------------------

export interface Runtime {
  env: Record<string, string | undefined>;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  fetch: typeof globalThis.fetch;
  platform: NodeJS.Platform;
  hostname: string;
  homedir: string;
  now(): number;
  /** The CLI's own version ("0.1.0") and build commit. */
  version: string;
  commit: string;
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

/** `GET /api/v1/me`. */
export interface Identity {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url?: string | null;
}

export type StoredCredentials =
  | {
      kind: "oauth";
      /** The server's origin, e.g. "https://dias.travel". */
      server: string;
      user: Identity;
      accessToken: string;
      /** Epoch ms. */
      accessExpiresAt: number;
      refreshToken: string;
      scope: string;
    }
  | { kind: "pat"; server: string; user: Identity; token: string };

export interface CredentialStore {
  /** Where the last load or save went. */
  backend(): "keychain" | "file";
  load(server: string): Promise<StoredCredentials | null>;
  save(credentials: StoredCredentials): Promise<void>;
  /** True when something was removed. */
  clear(server: string): Promise<boolean>;
  /** Runs `fn` holding the cross-process refresh lock for this server. */
  withLock<T>(server: string, fn: () => Promise<T>): Promise<T>;
}

export type TokenSource = "env" | "oauth" | "pat";

export interface SignInOptions {
  /** Force the paste-code flow. */
  noBrowser?: boolean;
  /** Called once with the authorize URL, before the browser opens or the code is asked for. */
  onUrl(url: string, flow: "loopback" | "paste"): void;
  /** Paste flow: asks the member for the code. Null = cancelled. */
  readCode(): Promise<string | null>;
  signal?: AbortSignal;
}

export interface SignOutResult {
  /** Stored credentials were removed. */
  cleared: boolean;
  /** The server confirmed the revoke; false when it could not be reached. Null when there was nothing to revoke. */
  revoked: boolean | null;
  /** DIAS_TOKEN is set and still works. */
  envTokenRemains: boolean;
}

export interface Session {
  /** The server's origin. */
  readonly server: string;
  /** Where a token would come from, without a network call. Null = signed out. */
  source(): Promise<TokenSource | null>;
  /** The member the stored credentials belong to. Null for an env token and when signed out. */
  storedIdentity(): Promise<Identity | null>;
  /** A bearer token, refreshed if it is about to expire. Throws `not_signed_in`. */
  token(options?: { forceRefresh?: boolean }): Promise<string>;
  signIn(options: SignInOptions): Promise<Identity>;
  /** Stores a personal access token after checking it against `/me`. */
  signInWithToken(pat: string): Promise<Identity>;
  signOut(): Promise<SignOutResult>;
}

// ---------------------------------------------------------------------------
// Local config
// ---------------------------------------------------------------------------

export interface FocusedMap {
  map_id: string;
  ref: string;
  title: string;
}

export interface ConfigStore {
  /** The config directory (created on first write, 0700). */
  readonly dir: string;
  focus(server: string, userId: string): FocusedMap | null;
  setFocus(server: string, userId: string, map: FocusedMap): void;
  clearFocus(server: string, userId: string): void;
  /** Small CLI state such as the last update check. */
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}

// ---------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------

export interface SearchParams {
  q: string;
  type?: ApiPlaceType[];
  country?: string;
  within?: string;
  near?: { lat: number; lng: number };
  limit?: number;
  external?: boolean;
}

/**
 * `/api/v1`, one method per endpoint. Every method throws a `DiasError` whose
 * `code` is the API's `error.code` (or `network`, `not_signed_in`).
 */
export interface ApiClient {
  /** No token needed. */
  meta(): Promise<ApiMeta>;
  me(): Promise<Identity>;
  /** Every page, in the server's order (newest first). */
  maps(query?: { role?: "owner" | "editor"; ref?: string }): Promise<ApiMap[]>;
  map(id: string): Promise<ApiMap>;
  items(id: string, query?: { type?: ApiPlaceType | "spot"; limit?: number; cursor?: string }): Promise<ApiItemsData>;
  search(params: SearchParams): Promise<ApiSearchData>;
  /** At most 25 queries: the caller chunks. */
  resolve(body: { map_id?: string; queries: ApiResolveQuery[] }): Promise<ApiResolveData>;
  createMap(body: ApiNewMap): Promise<ApiMapWriteData>;
  updateMap(id: string, body: ApiMapChange): Promise<ApiMapWriteData>;
  duplicateMap(id: string, body: { title?: string }): Promise<ApiMapWriteData>;
  /** Without `confirm` the server answers `confirmation_required` with `details.planned`. */
  deleteMap(id: string, confirm?: string): Promise<ApiMapDeleteData>;
  /** At most 25 items, 10 of them spots or open-data refs: the caller chunks. */
  addItems(id: string, body: { items: ApiNewItem[]; dry_run?: boolean }): Promise<ApiAddData>;
  removeItems(id: string, body: { items: string[]; dry_run?: boolean }): Promise<ApiRemoveData>;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type OutputMode = "text" | "json" | "jsonl";

/** Text styling. Every helper returns its input unstyled when colour is off. */
export interface Style {
  /** 0 = none, 4 = 16 colours, 8 = 256, 24 = truecolor. */
  readonly depth: 0 | 4 | 8 | 24;
  /** International orange, the CLI's one accent: only for the chosen row of a list and the loading pulse. */
  accent(text: string): string;
  bold(text: string): string;
  /** Secondary text. */
  dim(text: string): string;
  /** A success line: the star glyph in the accent colour, then the text. */
  ok(text: string): string;
  /**
   * Removes control characters and escape sequences from text that came from
   * the server or a file. EVERY such string goes through this before it is
   * printed in text mode: a map title or a place name is written by strangers.
   */
  clean(text: string): string;
  /** Terminal columns `text` takes (ANSI ignored, wide characters counted as 2). */
  width(text: string): number;
  /** Cuts to `columns`, ending in "…" when cut. */
  truncate(text: string, columns: number): string;
  padEnd(text: string, columns: number): string;
  /** Aligns rows into columns separated by two spaces. Cells may already be styled. */
  table(rows: string[][]): string[];
}

export interface Output {
  readonly mode: OutputMode;
  readonly style: Style;
  /** stdin and stdout are terminals, `--no-input` is absent and no agent was detected. Prompts are allowed only when true. */
  readonly interactive: boolean;
  /** A progress line on stderr. Text mode only; silent with `-q`. */
  progress(line: string): void;
  /** A warning on stderr, in every mode. */
  warn(line: string): void;
  /** A line the person must see (a sign-in URL), on stderr, in every mode, never silenced. */
  notice(line: string): void;
  /**
   * Prints like `notice`, for lines that are needed only until something happens (a sign-in link).
   * The returned function takes them off a person's terminal again, with the `rowsBelow` printed
   * under them since; anywhere else it does nothing. The next line on stderr takes them off too.
   */
  hold(lines: string[]): (rowsBelow?: number) => void;
  /** `--debug` only; on stderr. Never pass a token. */
  debug(line: string): void;
}

/** What a command returns. The printer turns it into text or the JSON envelope. */
export interface CommandResult<T = unknown> {
  /** The envelope's `data`. Shapes follow the API's `data`, plus CLI fields. */
  data: T;
  /** One plain line (no styling): the envelope's `message`, and the text output when `lines` is absent. */
  message: string;
  /** Text mode: the whole output, already styled. Overrides `message`. */
  lines?: string[];
  /**
   * The fields of `data` that are its lists of items. `--format jsonl` prints one line per item,
   * then a summary line with the rest of `data`. Without it, jsonl prints the one JSON envelope.
   */
  lists?: readonly string[];
  /** Defaults to 0. A partial batch returns 7 with its data. */
  exitCode?: number;
  /** With exit 7: where in `data` to look, when that is not `data.items`. */
  partialHint?: string;
}

// ---------------------------------------------------------------------------
// Prompts (only when `Output.interactive`)
// ---------------------------------------------------------------------------

export interface PickOption {
  label: string;
  /** Dimmed, after the label. */
  detail?: string;
}

export interface Prompter {
  /** `[y/N]`. False on Enter, Esc and Ctrl-C. */
  confirm(question: string): Promise<boolean>;
  /** An arrow-key list. Null = cancelled. */
  pick(title: string, options: PickOption[]): Promise<number | null>;
  /** One line of text. Null = cancelled. */
  input(label: string): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface GlobalFlags {
  json: boolean;
  format: OutputMode | undefined;
  /** `--map`: the target for this command only. */
  map: string | undefined;
  yes: boolean;
  noInput: boolean;
  noColor: boolean;
  quiet: boolean;
  verbose: boolean;
  debug: boolean;
}

export interface ArgSpec {
  /** Shown in usage, e.g. "map" renders `<map>`. */
  name: string;
  description: string;
  required?: boolean;
  /** Takes every remaining argument. */
  variadic?: boolean;
}

export interface FlagSpec {
  /** Long name without dashes, e.g. "dry-run". */
  name: string;
  short?: string;
  type: "boolean" | "string";
  /** Placeholder for a string flag's value, e.g. "<lat,lng>". */
  value?: string;
  description: string;
  choices?: readonly string[];
  /** The command cannot run without it; usage shows it without brackets. */
  required?: boolean;
}

export type FlagValues = Record<string, string | boolean | undefined>;

export interface CommandInput {
  args: string[];
  flags: FlagValues;
}

export interface CommandContext {
  rt: Runtime;
  session: Session;
  api: ApiClient;
  config: ConfigStore;
  out: Output;
  prompter: Prompter;
  globals: GlobalFlags;
  /** Every command, for `help` and `commands --json`. */
  commands: readonly CommandDef[];
}

export interface CommandDef {
  /** e.g. ["map", "list"]. */
  path: readonly string[];
  /** One line for the command list. */
  summary: string;
  /** Longer help, plain text. */
  description?: string;
  args?: readonly ArgSpec[];
  flags?: readonly FlagSpec[];
  examples?: readonly string[];
  /** Needs a signed-in member. */
  auth: boolean;
  /** Left out of the command list (still runnable). */
  hidden?: boolean;
  run(ctx: CommandContext, input: CommandInput): Promise<CommandResult>;
}

/** What `dias add` works with after its arguments are read. */
export type AddTarget = ApiNewItem;
