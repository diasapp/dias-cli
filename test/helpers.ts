// Shared fakes for tests. A test builds a Runtime and a CommandContext from
// these and overrides only what it exercises.
import { PassThrough } from "node:stream";
import type {
  ApiClient,
  CommandContext,
  CommandDef,
  ConfigStore,
  FocusedMap,
  GlobalFlags,
  Identity,
  Output,
  OutputMode,
  Prompter,
  Runtime,
  Session,
} from "../src/core/types.ts";
import type { ApiMap } from "../src/contract/client-api.ts";
import { DiasError } from "../src/core/errors.ts";
import { createStyle } from "../src/output/style.ts";

export interface FakeStream extends PassThrough {
  isTTY: boolean;
  columns: number;
  /** Everything written so far. */
  text(): string;
}

export function fakeStream(isTTY = false, columns = 80): FakeStream {
  const stream = new PassThrough() as FakeStream;
  const chunks: string[] = [];
  const write = stream.write.bind(stream);
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stream.write;
  stream.isTTY = isTTY;
  stream.columns = columns;
  stream.text = () => chunks.join("");
  return stream;
}

export interface FakeRuntime extends Runtime {
  out: FakeStream;
  err: FakeStream;
  in: FakeStream;
}

export function fakeRuntime(overrides: Partial<Runtime> & { tty?: boolean } = {}): FakeRuntime {
  const { tty = false, ...rest } = overrides;
  const out = fakeStream(tty);
  const err = fakeStream(tty);
  const input = fakeStream(tty);
  let clock = 1_800_000_000_000;
  return {
    env: {},
    stdin: input as unknown as NodeJS.ReadStream,
    stdout: out as unknown as NodeJS.WriteStream,
    stderr: err as unknown as NodeJS.WriteStream,
    fetch: async () => {
      throw new Error("fetch is not faked in this test");
    },
    platform: "darwin",
    hostname: "test-mac",
    homedir: "/nonexistent-home",
    now: () => (clock += 1),
    version: "0.1.0",
    commit: "test",
    ...rest,
    out,
    err,
    in: input,
  };
}

export const ME: Identity = { id: "11111111-1111-4111-8111-111111111111", username: "julian", display_name: "Julian" };

export function fakeMap(overrides: Partial<ApiMap> = {}): ApiMap {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    ref: "@julian/japan-trip",
    title: "Japan Trip",
    description: null,
    visibility: "draft",
    role: "owner",
    is_default: false,
    url: "https://dias.travel/u/julian/japan-trip",
    owner: { username: "julian", display_name: "Julian" },
    counts: { items: 12, routes: 0, spots: 1, members: 1 },
    thumbnail_url: null,
    paper: { dark: "#1c1c18", light: "#ffffff" },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

export function memoryConfig(): ConfigStore {
  const focus = new Map<string, FocusedMap>();
  const state = new Map<string, unknown>();
  const key = (server: string, userId: string) => `${server}|${userId}`;
  return {
    dir: "/nonexistent-config",
    focus: (server, userId) => focus.get(key(server, userId)) ?? null,
    setFocus: (server, userId, map) => void focus.set(key(server, userId), map),
    clearFocus: (server, userId) => void focus.delete(key(server, userId)),
    get: <T>(k: string) => state.get(k) as T | undefined,
    set: (k, value) => void state.set(k, value),
  };
}

export function fakeSession(overrides: Partial<Session> = {}): Session {
  return {
    server: "https://dias.travel",
    source: async () => "oauth",
    storedIdentity: async () => ME,
    token: async () => "test-token",
    signIn: async () => ME,
    signInWithToken: async () => ME,
    signOut: async () => ({ cleared: true, revoked: true, envTokenRemains: false }),
    ...overrides,
  };
}

/** Every method throws unless the test supplies it, so an unexpected call fails loudly. */
export function fakeApi(overrides: Partial<ApiClient> = {}): ApiClient {
  const missing = (name: string) => async () => {
    throw new DiasError("internal", `api.${name} is not faked in this test`);
  };
  const names = [
    "meta",
    "me",
    "maps",
    "map",
    "items",
    "search",
    "resolve",
    "createMap",
    "updateMap",
    "duplicateMap",
    "deleteMap",
    "addItems",
    "removeItems",
  ] as const;
  const api = Object.fromEntries(names.map((name) => [name, missing(name)])) as unknown as ApiClient;
  return { ...api, ...overrides };
}

export function fakeOutput(rt: FakeRuntime, mode: OutputMode = "json", interactive = false): Output {
  return {
    mode,
    style: createStyle(0),
    interactive,
    progress: (line) => void rt.err.write(`${line}\n`),
    warn: (line) => void rt.err.write(`${line}\n`),
    notice: (line) => void rt.err.write(`${line}\n`),
    hold(lines) {
      for (const line of lines) rt.err.write(`${line}\n`);
      return () => {};
    },
    debug: () => {},
  };
}

export const NO_GLOBALS: GlobalFlags = {
  json: false,
  format: undefined,
  map: undefined,
  yes: false,
  noInput: false,
  noColor: false,
  quiet: false,
  verbose: false,
  debug: false,
};

export const NO_PROMPTS: Prompter = {
  confirm: async () => {
    throw new Error("confirm was called without a terminal");
  },
  pick: async () => {
    throw new Error("pick was called without a terminal");
  },
  input: async () => {
    throw new Error("input was called without a terminal");
  },
};

export interface ContextParts {
  rt?: FakeRuntime;
  session?: Partial<Session>;
  api?: Partial<ApiClient>;
  config?: ConfigStore;
  out?: Output;
  prompter?: Prompter;
  globals?: Partial<GlobalFlags>;
  commands?: readonly CommandDef[];
}

export function fakeContext(parts: ContextParts = {}): CommandContext & { rt: FakeRuntime } {
  const rt = parts.rt ?? fakeRuntime();
  return {
    rt,
    session: fakeSession(parts.session),
    api: fakeApi(parts.api),
    config: parts.config ?? memoryConfig(),
    out: parts.out ?? fakeOutput(rt),
    prompter: parts.prompter ?? NO_PROMPTS,
    globals: { ...NO_GLOBALS, ...parts.globals },
    commands: parts.commands ?? [],
  };
}
