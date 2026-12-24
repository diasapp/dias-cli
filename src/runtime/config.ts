// The config directory and `config.json`: the focused map per server and
// member, and small CLI state. Nothing secret is stored here.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DiasError } from "../core/errors.ts";
import type { ConfigStore, FocusedMap, Runtime } from "../core/types.ts";

type JsonObject = Record<string, unknown>;

export function configDir(rt: Pick<Runtime, "env" | "platform" | "homedir">): string {
  const { env } = rt;
  if (env.DIAS_CONFIG_DIR) return env.DIAS_CONFIG_DIR;
  if (rt.platform === "win32") {
    return path.win32.join(env.APPDATA || path.win32.join(rt.homedir, "AppData", "Roaming"), "dias");
  }
  return path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(rt.homedir, ".config"), "dias");
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object in `file`; empty when the file is missing, unreadable or not an object. */
export function readJsonObject(file: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Writes `value` to `dir/name`, readable only by the user. The rename makes it
 * atomic: another `dias` process reads the old file or the new one, never half.
 */
export function writeJsonFile(dir: string, name: string, value: JsonObject): void {
  const target = path.join(dir, name);
  const temp = path.join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
  } catch {
    fs.rmSync(temp, { force: true });
    throw new DiasError("internal", `Can't write ${target}`, { hint: "Check: the folder's permissions, or set DIAS_CONFIG_DIR" });
  }
}

function own(object: JsonObject, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function child(object: JsonObject, key: string): JsonObject {
  const value = own(object, key);
  return isObject(value) ? value : {};
}

export function createConfigStore(rt: Runtime): ConfigStore {
  const dir = configDir(rt);
  const file = path.join(dir, "config.json");
  const read = () => readJsonObject(file);

  /** Rereads before writing, so a change made by another process since is kept. */
  const writeFocus = (server: string, change: (users: JsonObject) => void) => {
    const config = read();
    const focus = { ...child(config, "focus") };
    const users = { ...child(focus, server) };
    change(users);
    if (Object.keys(users).length > 0) focus[server] = users;
    else delete focus[server];
    writeJsonFile(dir, "config.json", { ...config, focus });
  };

  return {
    dir,
    focus(server, userId) {
      const saved = own(child(child(read(), "focus"), server), userId);
      if (!isObject(saved)) return null;
      const { map_id, ref, title } = saved;
      if (typeof map_id !== "string" || typeof ref !== "string" || typeof title !== "string") return null;
      return { map_id, ref, title } satisfies FocusedMap;
    },
    setFocus(server, userId, map) {
      writeFocus(server, (users) => {
        users[userId] = { map_id: map.map_id, ref: map.ref, title: map.title };
      });
    },
    clearFocus(server, userId) {
      if (own(child(child(read(), "focus"), server), userId) === undefined) return;
      writeFocus(server, (users) => {
        delete users[userId];
      });
    },
    get<T>(key: string) {
      return own(child(read(), "state"), key) as T | undefined;
    },
    set(key, value) {
      const config = read();
      writeJsonFile(dir, "config.json", { ...config, state: { ...child(config, "state"), [key]: value } });
    },
  };
}
