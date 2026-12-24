// Prints the GitHub release notes: this version's part of CHANGELOG.md, how to install it, and
// how the Mac binaries are signed (release/signing.txt, from sign-macos.sh).
import { readFileSync } from "node:fs";
import path from "node:path";

const read = (file) => readFileSync(path.join(import.meta.dirname, "..", file), "utf8");
const { version } = JSON.parse(read("package.json"));

const section = read("CHANGELOG.md")
  .split(/^## /m)
  .find((part) => part.split("\n", 1)[0].trim() === version);
if (!section) throw new Error(`CHANGELOG.md has no "## ${version}"`);
const changes = section
  .slice(section.indexOf("\n"))
  .trim()
  // GitHub shows a line break in release notes as one, so wrapped lines are joined.
  .replace(/(?<=[^\n])\n[ \t]*(?![-*#\s])/g, " ");

const signing = {
  "developer-id": "The macOS binaries are signed with a Developer ID certificate and notarized by Apple.",
  "ad-hoc":
    "The macOS binaries in this release are not signed by a known developer or notarized by Apple. " +
    "They run when installed with Homebrew or the install script. macOS blocks an archive downloaded in a browser. " +
    "After an upgrade, macOS can ask again whether dias may read its sign-in from the keychain.",
}[read("release/signing.txt").trim()];
if (!signing) throw new Error("release/signing.txt is not what sign-macos.sh writes");

console.log(`${changes}

## Install

\`\`\`bash
brew install julianbialowas/tap/dias
curl -fsSL https://dias.travel/install.sh | sh
npm install -g @bialowas/dias-cli
\`\`\`

Use one of the three. ${signing}

To check that a file was built from this repository: \`gh attestation verify <file> --repo julianbialowas/dias-cli\`.`);
