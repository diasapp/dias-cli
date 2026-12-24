import { hostname, homedir } from "node:os";
import type { Runtime } from "./core/types.ts";
import { COMMIT, VERSION } from "./version.ts";

const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);

if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(`dias needs Node 22.18 or newer (this is ${process.versions.node})\n`);
  process.exitCode = 1;
} else {
  // `dias map list | head -1` closes the pipe early; that is not an error.
  for (const stream of [process.stdout, process.stderr])
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") throw error;
    });

  // A sign-in or a prompt that listens for Ctrl-C itself decides what it does.
  process.on("SIGINT", () => {
    if (process.listenerCount("SIGINT") === 1) process.exit(130);
  });

  const rt: Runtime = {
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    fetch: globalThis.fetch,
    platform: process.platform,
    hostname: hostname(),
    homedir: homedir(),
    now: Date.now,
    version: VERSION,
    commit: COMMIT,
  };

  // Imported here so an older Node reaches the message above.
  const { main } = await import("./main.ts");
  process.exitCode = await main(rt, process.argv.slice(2));

  // A request nobody waits for any more (the version check) must not hold the process open.
  process.stdout.write("", () => setTimeout(() => process.exit(), 200).unref());
}
