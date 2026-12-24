// Builds the standalone `dias` executables into release/<target>/dias.
//
//   node scripts/build-binaries.mjs                 all four targets
//   node scripts/build-binaries.mjs darwin-arm64    one or more of them
//
// Each one is the bundle of src/cli.ts with the Bun runtime and that platform's keychain addon
// inside, so it runs without Node. Any machine can build all targets. Everything that ends up in
// an executable comes from package-lock.json and is checked against the hashes there: Bun on its
// own would download the runtime for another platform without them.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const out = path.join(root, "release");
const cache = path.join(root, "node_modules/.cache/dias-binaries");

/** Bun's names say aarch64. The Linux pair needs glibc; Alpine would need the -musl packages. */
const TARGETS = {
  "darwin-arm64": { bun: "darwin-aarch64", keyring: "darwin-arm64" },
  "darwin-x64": { bun: "darwin-x64", keyring: "darwin-x64" },
  "linux-arm64": { bun: "linux-aarch64", keyring: "linux-arm64-gnu" },
  "linux-x64": { bun: "linux-x64", keyring: "linux-x64-gnu" },
};

const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")).packages;
const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

const names = process.argv.slice(2);
const unknown = names.filter((name) => !Object.hasOwn(TARGETS, name));
if (unknown.length > 0) {
  console.error(`Unknown target: ${unknown.join(", ")}. Targets: ${Object.keys(TARGETS).join(", ")}`);
  process.exit(2);
}

/** The folder of an npm package, unpacked from the exact tarball package-lock.json names. */
async function lockedPackage(name) {
  const entry = lock[`node_modules/${name}`];
  if (!entry?.resolved || !entry.integrity?.startsWith("sha512-")) throw new Error(`${name} is not in package-lock.json`);
  const dir = path.join(cache, `${name.replace("/", "+")}@${entry.version}`);
  const done = path.join(dir, ".integrity");
  if (existsSync(done) && readFileSync(done, "utf8") === entry.integrity) return path.join(dir, "package");

  console.log(`Downloading ${name} ${entry.version}`);
  const response = await fetch(entry.resolved);
  if (!response.ok) throw new Error(`${entry.resolved}: HTTP ${response.status}`);
  const tarball = Buffer.from(await response.arrayBuffer());
  const actual = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  if (actual !== entry.integrity) throw new Error(`${name}: the download does not match package-lock.json`);

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "package.tgz");
  writeFileSync(file, tarball);
  execFileSync("tar", ["-xzf", file, "-C", dir]);
  rmSync(file);
  // Written last, so an interrupted run starts over.
  writeFileSync(done, entry.integrity);
  return path.join(dir, "package");
}

const bunBinary = async (platform) => path.join(await lockedPackage(`@oven/bun-${platform}`), "bin/bun");

const host = TARGETS[`${process.platform}-${process.arch}`];
if (!host) throw new Error(`Can't run Bun on ${process.platform}-${process.arch}`);
const bun = await bunBinary(host.bun);

mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, ".gitignore"), "*\n");

const work = path.join(out, "work");
rmSync(work, { recursive: true, force: true });

let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
} catch {
  // Not a git checkout: keep "unknown".
}

const bundle = path.join(work, "dias.js");
await build({
  absWorkingDir: root,
  entryPoints: ["src/cli.ts"],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.18",
  external: ["@napi-rs/keyring"],
  define: {
    __DIAS_VERSION__: JSON.stringify(version),
    __DIAS_COMMIT__: JSON.stringify(commit),
    __DIAS_BINARY__: "true",
  },
  legalComments: "none",
});

for (const name of names.length > 0 ? names : Object.keys(TARGETS)) {
  const { bun: bunPlatform, keyring } = TARGETS[name];
  const addon = await lockedPackage(`@napi-rs/keyring-${keyring}`);

  // The bundle resolves `@napi-rs/keyring` to this stand-in. The real package picks an addon at
  // run time, by trying names that a compiled executable would look for on the user's disk.
  const dir = path.join(work, name);
  const standIn = path.join(dir, "node_modules/@napi-rs/keyring");
  mkdirSync(standIn, { recursive: true });
  copyFileSync(bundle, path.join(dir, "dias.js"));
  copyFileSync(path.join(addon, `keyring.${keyring}.node`), path.join(standIn, "keyring.node"));
  writeFileSync(path.join(standIn, "package.json"), '{ "name": "@napi-rs/keyring", "main": "index.js" }\n');
  writeFileSync(path.join(standIn, "index.js"), 'module.exports = require("./keyring.node");\n');

  const outfile = path.join(out, name, "dias");
  rmSync(path.dirname(outfile), { recursive: true, force: true });
  mkdirSync(path.dirname(outfile), { recursive: true });
  execFileSync(
    bun,
    [
      "build",
      "--compile",
      "--bytecode",
      "--format=esm",
      `--target=bun-${name}`,
      `--compile-executable-path=${await bunBinary(bunPlatform)}`,
      // By default the executable reads .env and bunfig.toml from the folder it runs in. The first
      // could point DIAS_API_URL at another server, the second can run code.
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--reject-unresolved",
      `--outfile=${outfile}`,
      "dias.js",
    ],
    { cwd: dir, stdio: ["ignore", "ignore", "inherit"] },
  );
  writeFileSync(
    path.join(out, name, "THIRD_PARTY_LICENSES.md"),
    [
      "# Software inside dias",
      `dias contains the Bun runtime ${lock["node_modules/bun"].version}. Its licence, and those of the libraries in it, such as JavaScriptCore (LGPL-2): https://github.com/oven-sh/bun/blob/bun-v${lock["node_modules/bun"].version}/LICENSE.md`,
      `It also contains @napi-rs/keyring ${lock["node_modules/@napi-rs/keyring"].version}:`,
      readFileSync(path.join(root, "node_modules/@napi-rs/keyring/LICENSE"), "utf8").trim(),
      readFileSync(path.join(addon, "LICENSE.third-party.md"), "utf8").trim(),
      "",
    ].join("\n\n"),
  );
  console.log(`release/${name}/dias ${version} (${commit}), ${(statSync(outfile).size / 1e6).toFixed(1)} MB`);
}
rmSync(work, { recursive: true, force: true });
