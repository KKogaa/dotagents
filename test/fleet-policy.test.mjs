// Merge policy (who merges, and how) is written only in the fleet profiles.
//   node --test test/fleet-policy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FLEET = ".rulesync/skills/fleet";
const DEVELOPER = ".rulesync/subagents/developer.md";
const FALLBACK = "(none: never merge)";

const POLICY_TEXT = [
  /fleet-route merge(?![-\w])/,
  /fleet-merge (merge )?(<|\d)/,
  /never (merge|run `gh pr merge)/i,
  /merging (always )?stays/i,
  /human merges|human's merge/i,
  /developer merges|you merge|merge personal PRs/i,
  /unlocks auto-merge/i,
  /## Merge policy/,
];

const flatten = (text) => text.replaceAll("**", "").replace(/\s+/g, " ");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const violations = (file, text) => POLICY_TEXT.filter((re) => re.test(flatten(text).replaceAll(file === DEVELOPER ? FALLBACK : "", "")))
  .map((re) => `${file}: ${re}`);

const instructionFiles = execFileSync("git", ["ls-files", "-co", "--exclude-standard", ".rulesync"], { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter((f) => f.endsWith(".md") && !f.startsWith(`${FLEET}/profiles/`) && !f.includes("/.curated/"));

test("merge policy text appears only in the profiles", () => {
  assert.ok(instructionFiles.includes(DEVELOPER));
  assert.deepEqual(instructionFiles.flatMap((f) => violations(f, read(f))), []);
});

test("the policy check catches the wordings it guards against", () => {
  for (const sample of ["run `~/.aiglobal/bin/fleet-route merge <pr>`", "~/.aiglobal/bin/fleet-merge <n>", "**never\n  merge** the PR",
    "merging stays with the human", "## Merge policy"]) {
    assert.notDeepEqual(violations("x.md", sample), [], sample);
  }
  assert.deepEqual(violations(DEVELOPER, "follow the profile's merge policy (none: never merge)"), []);
});

test("only developer.md defines Done", () => {
  assert.deepEqual(instructionFiles.filter((f) => /Done =/.test(read(f))), [DEVELOPER]);
});

test("the personal profile holds the merge command and developer.md points to the profile", () => {
  assert.match(read(`${FLEET}/profiles/personal.md`), /^## Merge policy$[\s\S]*fleet-merge <n>/m);
  assert.match(flatten(read(DEVELOPER)), /follow the profile's merge policy/);
});
