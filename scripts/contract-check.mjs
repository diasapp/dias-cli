// `npm run contract:check`: fails when src/contract/client-api.ts is not the file
// that src/contract/manifest.json was written for. Both come from the Dias server
// repo, which writes them together, so a difference means one was edited here.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const contract = new URL("../src/contract/", import.meta.url);
const { version, sha256 } = JSON.parse(readFileSync(new URL("manifest.json", contract), "utf8"));
const actual = createHash("sha256").update(readFileSync(new URL("client-api.ts", contract))).digest("hex");

if (actual === sha256) {
  console.log(`contract:check OK: src/contract/client-api.ts is client API v${version}`);
} else {
  console.error(
    `contract:check FAILED: src/contract/client-api.ts does not match src/contract/manifest.json (v${version}).\n` +
      "Do not edit either file here: undo the change. They are updated by a pull request from the bot/contract-sync branch.",
  );
  process.exitCode = 1;
}
