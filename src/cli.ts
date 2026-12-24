import { hostname, homedir } from "node:os";
import type { Runtime } from "./core/types.ts";
import { COMMIT, VERSION } from "./version.ts";

const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);

if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(`dias needs Node 22.18 or newer (this is ${process.versions.node})\n`);
  process.exitCode = 1;
} else {
  // Imported here, like main below, so an older Node reaches the message above.
  const { createLeaving } = await import("./runtime/session.ts");

  // Every way out goes through here: exiting during a token refresh could end the sign-in.
  const leaving = createLeaving((code) => process.exit(code));

  for (const stream of [process.stdin, process.stdout, process.stderr])
    stream.on("error", (error: NodeJS.ErrnoException) => {
      // `dias map list | head -1` closes the pipe early; that is not an error.
      if (error.code === "EPIPE" || leaving.started) return;
      // The terminal is gone. This can arrive before the SIGHUP that says so.
      if (error.code === "EIO") return void leaving.leave(129);
      // Whoever reads stdin handles its errors.
      if (stream === process.stdin && stream.listenerCount("error") > 1) return;
      throw error;
    });

  // A sign-in or a prompt that listens for Ctrl-C itself decides what it does.
  process.on("SIGINT", () => {
    if (leaving.started || process.listenerCount("SIGINT") === 1) leaving.interrupt();
  });
  process.on("SIGTERM", () => void leaving.leave(143));
  process.on("SIGHUP", () => void leaving.leave(129));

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

  const { main } = await import("./main.ts");
  process.exitCode = await main(rt, process.argv.slice(2));

  // A request nobody waits for any more (the version check) must not hold the process open.
  process.stdout.write("", () => setTimeout(() => void leaving.leave(), 200).unref());
}
