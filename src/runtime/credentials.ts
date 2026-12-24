// Where the sign-in is kept: the system keychain, or a file only the user can
// read when there is no usable keychain. Also the lock that keeps two `dias`
// processes from refreshing the same token at once.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DiasError } from "../core/errors.ts";
import type { ConfigStore, CredentialStore, Identity, Runtime, StoredCredentials } from "../core/types.ts";
import { isObject, readJsonObject, writeJsonFile } from "./config.ts";

const SERVICE = "dias-cli";
const FILE = "credentials.json";
const LOCK_FILE = "refresh.lock";

/** A lock this old is taken over even if its holder still runs. Longer than any refresh or sign-out holds it. */
export const LOCK_STALE_MS = 15_000;
/** Longer than `LOCK_STALE_MS`, so waiting out a stuck holder ends in taking over, not in giving up. */
export const LOCK_WAIT_MS = 20_000;
/** Tells this process from an earlier one that had the same pid. */
const PROCESS_STARTED = Math.round(performance.timeOrigin);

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
  /** Milliseconds, and how to tell whether a process still runs. */
  lock?: { retry?: number; wait?: number; stale?: number; isAlive?: (pid: number) => boolean };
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
  const { retry = 75, wait = LOCK_WAIT_MS, stale = LOCK_STALE_MS, isAlive = processAlive } = deps.lock ?? {};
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

    /** Throws `unavailable` without running `fn` when the lock can't be taken. */
    async withLock(_server, fn) {
      const own = await acquire(lockPath, { retry, wait, stale, isAlive, host: rt.hostname, windows: rt.platform === "win32" });
      try {
        return await fn();
      } finally {
        release(lockPath, own);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The lock file: one JSON line naming its holder
// ---------------------------------------------------------------------------

interface LockOptions {
  retry: number;
  wait: number;
  stale: number;
  isAlive: (pid: number) => boolean;
  host: string;
  windows: boolean;
}

interface SeenLock {
  text: string;
  ino: number;
  mtimeMs: number;
}

/** Signal 0 only asks. EPERM means the process runs as another user. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Takes the lock and returns the text that marks it as ours. */
async function acquire(lockPath: string, options: LockOptions): Promise<string> {
  const own = JSON.stringify({ pid: process.pid, started: PROCESS_STARTED, host: options.host, id: randomUUID() });
  const deadline = performance.now() + options.wait;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch {
    throw cannotLock(lockPath);
  }
  for (;;) {
    if (create(lockPath, own, options.windows)) return own;
    const seen = look(lockPath);
    if (seen && isAbandoned(seen, options) && takeAway(lockPath, seen)) continue;
    if (performance.now() >= deadline) {
      throw new DiasError("unavailable", "Another dias is still refreshing your sign-in", { hint: "Try again shortly" });
    }
    await sleep(options.retry);
  }
}

function cannotLock(lockPath: string): DiasError {
  return new DiasError("unavailable", `Can't write ${lockPath}`, {
    hint: "Check: the folder's permissions, or set DIAS_CONFIG_DIR. Then try again",
  });
}

/** False when the lock is taken. */
function create(lockPath: string, own: string, windows: boolean): boolean {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows answers EPERM or EBUSY while another process is deleting the file.
    if (code === "EEXIST" || (windows && (code === "EPERM" || code === "EBUSY"))) return false;
    throw cannotLock(lockPath);
  }
  try {
    fs.writeSync(fd, own);
  } catch {
    fs.rmSync(lockPath, { force: true });
    throw cannotLock(lockPath);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/** Null when the lock is gone; empty text when it can't be read. */
function look(lockPath: string): SeenLock | null {
  try {
    const { ino, mtimeMs } = fs.statSync(lockPath);
    let text = "";
    try {
      text = fs.readFileSync(lockPath, "utf8");
    } catch {
      // Judged by its age.
    }
    return { text, ino, mtimeMs };
  } catch {
    return null;
  }
}

/** True when the holder is known to be dead, or the lock is too old. */
function isAbandoned({ text, mtimeMs }: SeenLock, { stale, isAlive, host }: LockOptions): boolean {
  const holder = parseJson(text);
  // A pid says nothing about a process on another machine or in another container.
  if (isObject(holder) && holder.host === host && Number.isSafeInteger(holder.pid) && Number(holder.pid) > 0) {
    const pid = Number(holder.pid);
    if (pid === process.pid ? holder.started !== PROCESS_STARTED : !isAlive(pid)) return true;
  }
  // The system clock, not `rt.now()`: it is compared with a time the file system wrote. A lock
  // from the future means the clock was set back.
  return Math.abs(Date.now() - mtimeMs) > stale;
}

/**
 * Removes the abandoned lock `seen`. Of several processes that saw it, one may already have
 * replaced it with its own, so the file is moved aside and checked first, and put back if it is
 * not the one that was seen.
 */
function takeAway(lockPath: string, seen: SeenLock): boolean {
  const aside = `${lockPath}.${randomUUID()}`;
  try {
    fs.renameSync(lockPath, aside);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  const moved = look(aside);
  const same = moved?.text === seen.text && moved.ino === seen.ino && moved.mtimeMs === seen.mtimeMs;
  try {
    // Unlike a rename, a link never replaces a lock taken in the meantime.
    if (!same) fs.linkSync(aside, lockPath);
  } catch {
    // The holder lost its lock. Two refreshes this close together get the same answer.
  }
  try {
    fs.rmSync(aside, { force: true });
  } catch {
    // A leftover file nobody reads.
  }
  return same;
}

/** Removes the lock only if it is still ours: another process may have taken it over. */
function release(lockPath: string, own: string): void {
  try {
    if (fs.readFileSync(lockPath, "utf8") === own) fs.rmSync(lockPath, { force: true });
  } catch {
    // Already gone.
  }
}
