// The update notice: at most once a day, a person at a terminal hears about a
// newer release. dias never updates itself.
import type { ConfigStore, Output, Runtime } from "../core/types.ts";
import { detectAgent } from "../output/mode.ts";
import { upgradeHint } from "./channel.ts";
import { isObject } from "./config.ts";

const LATEST_RELEASE = "https://api.github.com/repos/julianbialowas/dias-cli/releases/latest";
const DAY_MS = 24 * 60 * 60_000;
/** The check runs next to the command, so this is the longest it can hold up a quick one. */
const CHECK_TIMEOUT_MS = 1_500;
/** Config key: when the last check was started, in epoch ms. */
const CHECKED_KEY = "update_checked_at";

/** Compares x.y.z numerically; anything after a dash or plus is ignored. */
export function isOlder(version: string, minimum: string): boolean {
  const parts = (text: string) => (text.split(/[-+]/)[0] ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < 3; i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

function wanted(rt: Runtime, out: Output): boolean {
  if (rt.env.CI || rt.env.DIAS_NO_UPDATE_NOTIFIER || detectAgent(rt.env)) return false;
  return out.mode === "text" && Boolean(rt.stdout.isTTY) && Boolean(rt.stderr.isTTY);
}

/**
 * The latest release when it is newer than this copy. Null when it is not, when the last check was
 * less than a day ago, and after any failure: this never throws.
 */
export async function newerRelease(
  rt: Runtime,
  out: Output,
  config: ConfigStore,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<string | null> {
  if (!wanted(rt, out)) return null;
  try {
    const now = rt.now();
    const last = config.get<unknown>(CHECKED_KEY);
    // A time in the future means the clock was set back.
    if (typeof last === "number" && last <= now && now - last < DAY_MS) return null;
    // Before the request: a check that fails, or can't be recorded, must not be repeated on every run.
    config.set(CHECKED_KEY, now);
    const response = await rt.fetch(LATEST_RELEASE, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": `dias-cli/${rt.version}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const tag = isObject(body) && typeof body.tag_name === "string" ? body.tag_name : "";
    const latest = /^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
    return latest && isOlder(rt.version, latest) ? latest : null;
  } catch {
    return null;
  }
}

export function printUpdateNotice(rt: Runtime, out: Output, latest: string): void {
  out.notice(`dias ${latest} is out. You have ${rt.version}.`);
  out.notice(upgradeHint());
}
