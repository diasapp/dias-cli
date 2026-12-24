import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AGENT_GUIDE } from "../../src/commands/agent-guide.ts";
import { COMMANDS } from "../../src/commands/registry.ts";

const skill = readFileSync(new URL("../../skills/dias/SKILL.md", import.meta.url), "utf8");

test("the guide is the body of SKILL.md", () => {
  const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(skill)?.[0];
  assert.ok(frontmatter, "SKILL.md starts with frontmatter");
  assert.match(frontmatter, /^name: dias$/m);
  assert.match(frontmatter, /^description: \S/m);
  assert.equal(AGENT_GUIDE, skill.slice(frontmatter.length).replace(/^\n/, ""));
});

test("the guide's table lists every command", () => {
  // Each row starts "| `dias map use <map>` |": the words before the first argument are the path.
  const listed = [...AGENT_GUIDE.matchAll(/^\| `dias ([a-z ]+?)(?: [<[][^`]*)?` \|/gm)].map((match) => match[1]);
  const paths = COMMANDS.filter((def) => !def.hidden).map((def) => def.path.join(" "));
  assert.deepEqual(listed.sort(), paths.sort());
});
