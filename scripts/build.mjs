// Bundles src/cli.ts into one executable ESM file for Node. The keychain addon
// stays external: Node resolves it from node_modules at run time.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
} catch {
  // Not a git checkout (an npm tarball): keep "unknown".
}

await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/dias.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.18",
  external: ["@napi-rs/keyring"],
  banner: { js: "#!/usr/bin/env node" },
  define: {
    __DIAS_VERSION__: JSON.stringify(version),
    __DIAS_COMMIT__: JSON.stringify(commit),
  },
  legalComments: "none",
});
chmodSync("dist/dias.js", 0o755);
console.log(`dist/dias.js ${version} (${commit})`);
