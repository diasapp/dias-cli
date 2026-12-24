// How this copy of dias was installed, which decides how it is upgraded.
import fs from "node:fs";

/** True in the standalone binaries; the npm bundle does not define it. */
declare const __DIAS_BINARY__: boolean | undefined;

export type InstallChannel = "npm" | "brew" | "binary";

const UPGRADE: Record<InstallChannel, string> = {
  npm: "npm update -g @bialowas/dias-cli",
  brew: "brew upgrade dias",
  binary: "curl -fsSL https://dias.travel/install.sh | sh",
};

export interface ChannelFacts {
  /** This is a standalone binary. */
  binary?: boolean;
  execPath?: string;
  realpath?: (path: string) => string;
}

export function installChannel({
  binary = typeof __DIAS_BINARY__ !== "undefined" && __DIAS_BINARY__,
  execPath = process.execPath,
  realpath = fs.realpathSync,
}: ChannelFacts = {}): InstallChannel {
  if (!binary) return "npm";
  let file = execPath;
  try {
    // Homebrew runs a link in its bin folder that points into the Cellar.
    file = realpath(execPath);
  } catch {
    // Judged by the path it was started with.
  }
  return file.includes("/Cellar/") ? "brew" : "binary";
}

/** "Run: …" with the command that upgrades this copy. */
export function upgradeHint(channel: InstallChannel = installChannel()): string {
  return `Run: ${UPGRADE[channel]}`;
}
