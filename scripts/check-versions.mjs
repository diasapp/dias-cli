// Fails when a plugin manifest names another version than package.json. The release workflows
// run it, because each manifest is read by a different app and nothing else compares them.
import { readFileSync } from "node:fs";

const versionIn = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")).version;
const expected = versionIn("package.json");

for (const file of ["plugin.json", "gemini-extension.json", ".claude-plugin/plugin.json"]) {
  const found = versionIn(file);
  if (found === expected) continue;
  console.error(`${file} has version ${found}, but package.json has ${expected}`);
  process.exitCode = 1;
}
if (!process.exitCode) console.log(`All manifests have version ${expected}`);
