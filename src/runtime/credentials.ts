// Where the sign-in is kept: the system keychain, or a file only the user can
// read when there is no usable keychain. Also the lock that keeps two `dias`
// processes from refreshing the same token at once.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ConfigStore, CredentialStore, Identity, Runtime, StoredCredentials } from "../core/types.ts";
import { isObject, readJsonObject, writeJsonFile } from "./config.ts";

const SERVICE = "dias-cli";
const FILE = "credentials.json";
const LOCK_FILE = "refresh.lock";

interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
  /** False means the entry was absent; a store that refuses throws. */
  deletePassword(): boolean;
}

/** The part of `@napi-rs/keyring` used here. */
export interface KeyringModule {
  Entry: new (service: string, account: string, options?: { linux?: { store?: "secret-service" } }) => KeyringEntry;
}

export interface CredentialStoreDeps {
  loadKeyring?: () => Promise<KeyringModule | null>;
  /** Milliseconds. */
  lock?: { retry?: number; wait?: number; stale?: number };
}

async function loadSystemKeyring(): Promise<KeyringModule | null> {
  try {
    return await import("@napi-rs/keyring");
  } catch {
    // The platform's native binary is not installed.
    return null;
  }
}

/** The member in `value` (stored credentials, or the data of `GET /me`); null when it is not one. */
export function parseIdentity(value: unknown): Identity | null {
  if (!isObject(value) || typeof value.id !== "string" || typeof value.username !== "string") return null;
  if (!value.id || !value.username) return null;
  const identity: Identity = {
    id: value.id,
    username: value.username,
    display_name: typeof value.display_name === "string" ? value.display_name : null,
  };
  if (typeof value.avatar_url === "string") identity.avatar_url = value.avatar_url;
  return identity;
}

/** Null unless every field is there and the credentials were issued by `server`. */
function parseCredentials(value: unknown, server: string): StoredCredentials | null {
  if (!isObject(value) || value.server !== server) return null;
  const user = parseIdentity(value.user);
  if (!user) return null;
  if (value.kind === "pat") {
    return typeof value.token === "string" && value.token ? { kind: "pat", server, user, token: value.token } : null;
  }
  const { accessToken, accessExpiresAt, refreshToken, scope } = value;
  if (value.kind !== "oauth") return null;
  if (typeof accessToken !== "string" || typeof refreshToken !== "string" || !refreshToken) return null;
  if (typeof accessExpiresAt !== "number") return null;
  return {
    kind: "oauth",
    server,
    user,
    accessToken,
    accessExpiresAt,
    refreshToken,
    scope: typeof scope === "string" ? scope : "",
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createCredentialStore(
  rt: Runtime,
  config: ConfigStore,
  warn: (line: string) => void,
  deps: CredentialStoreDeps = {},
): CredentialStore {
  const loadKeyring = deps.loadKeyring ?? loadSystemKeyring;
  const { retry = 75, wait = 10_000, stale = 30_000 } = deps.lock ?? {};
  const file = path.join(config.dir, FILE);
  const lockPath = path.join(config.dir, LOCK_FILE);
  const useKeychain = !rt.env.DIAS_NO_KEYCHAIN;

  let backend: "keychain" | "file" = useKeychain ? "keychain" : "file";
  let warned = false;
  /** Servers whose sign-in was seen in the keychain, so a failed delete there is worth a warning. */
  const inKeychain = new Set<string>();

  let keyring: Promise<KeyringModule | null> | undefined;

  /** Throws when the keychain can't be used. */
  async function entry(server: string): Promise<KeyringEntry> {
    keyring ??= loadKeyring().catch(() => null);
    const module = await keyring;
    if (!module) throw new Error("no keychain");
    // Pinned to the Secret Service: the library's own fallback, the kernel keyring, is emptied on reboot.
    return rt.platform === "linux"
      ? new module.Entry(SERVICE, server, { linux: { store: "secret-service" } })
      : new module.Entry(SERVICE, server);
  }

  function loadFile(server: string): StoredCredentials | null {
    const all = readJsonObject(file);
    return Object.hasOwn(all, server) ? parseCredentials(all[server], server) : null;
  }

  function clearFile(server: string): boolean {
    const all = readJsonObject(file);
    if (!Object.hasOwn(all, server)) return false;
    delete all[server];
    writeJsonFile(config.dir, FILE, all);
    return true;
  }

  return {
    backend: () => backend,

    async load(server) {
      let stored: StoredCredentials | null = null;
      backend = "file";
      if (useKeychain) {
        try {
          const text = (await entry(server)).getPassword();
          backend = "keychain";
          if (text !== null) inKeychain.add(server);
          stored = text === null ? null : parseCredentials(parseJson(text), server);
        } catch {
          // Locked, denied or missing: the file is the only place left.
        }
      }
      // A save to the keychain removes the file's copy, so a copy in the file is always the newer
      // one. Using the older keychain copy would replay a spent refresh token and end the sign-in.
      const fromFile = loadFile(server);
      if (!fromFile) return stored;
      backend = "file";
      return fromFile;
    },

    async save(credentials) {
      const { server } = credentials;
      if (useKeychain) {
        let saved = false;
        try {
          (await entry(server)).setPassword(JSON.stringify(credentials));
          saved = true;
        } catch {
          // Falls through to the file.
        }
        if (saved) {
          backend = "keychain";
          inKeychain.add(server);
          clearFile(server);
          return;
        }
      }
      writeJsonFile(config.dir, FILE, { ...readJsonObject(file), [server]: credentials });
      backend = "file";
      if (!warned) {
        warned = true;
        warn(`No system keychain: sign-in is stored in ${file} (readable only by you)`);
      }
    },

    async clear(server) {
      let removed = false;
      if (useKeychain) {
        try {
          removed = (await entry(server)).deletePassword();
          inKeychain.delete(server);
        } catch {
          if (inKeychain.has(server)) warn(`Couldn't remove the sign-in from the system keychain (item "${SERVICE}")`);
        }
      }
      return clearFile(server) || removed;
    },

    async withLock(_server, fn) {
      const owner = randomUUID();
      const held = await acquire(lockPath, owner, { retry, wait, stale, windows: rt.platform === "win32" });
      try {
        return await fn();
      } finally {
        if (held) release(lockPath, owner);
      }
    },
  };
}

interface LockTiming {
  retry: number;
  wait: number;
  stale: number;
  windows: boolean;
}

/** False when the lock could not be taken: the caller goes on without it, since the server accepts a double refresh within 10 s. */
async function acquire(lockPath: string, owner: string, timing: LockTiming): Promise<boolean> {
  const deadline = performance.now() + timing.wait;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, owner);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows answers EPERM or EBUSY while another process is deleting the file.
      const taken = code === "EEXIST" || (timing.windows && (code === "EPERM" || code === "EBUSY"));
      if (!taken) return false;
    }
    if (isStale(lockPath, timing.stale)) {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        return false;
      }
      continue;
    }
    if (performance.now() >= deadline) return false;
    await sleep(timing.retry);
  }
}

function isStale(lockPath: string, staleMs: number): boolean {
  try {
    // The system clock, not `rt.now()`: it is compared with a time the file system wrote.
    return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

/** Removes the lock only if it is still ours: a run longer than the stale limit may have lost it to another process. */
function release(lockPath: string, owner: string): void {
  try {
    if (fs.readFileSync(lockPath, "utf8") === owner) fs.rmSync(lockPath, { force: true });
  } catch {
    // Already gone.
  }
}
