// Guards for .rulesync/skills/fleet/SKILL.md: it must fit agy's skill load limit, and its
// "Choosing the model" table must list fleet-models.json's candidates in order.
//   node --test test/fleet-skill.test.mjs
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = path.join(ROOT, ".rulesync", "skills", "fleet", "SKILL.md");
const AGY_SKILL_LOAD_LIMIT = 24000;
const HARNESS_LABEL = { agy: "agy", "claude-code": "Claude Code", copilot: "Copilot", opencode: "OpenCode" };

const cell = (c) => `${HARNESS_LABEL[c.harness]} \`${c.model}\`${c.effort ? ` (${c.effort})` : ""}`;

test("fleet SKILL.md fits within agy's skill load limit", () => {
  const bytes = fs.statSync(SKILL).size;
  assert.ok(bytes <= AGY_SKILL_LOAD_LIMIT, `SKILL.md is ${bytes} bytes; agy loads only the first ${AGY_SKILL_LOAD_LIMIT}: move detail into references/`);
});

test("fleet SKILL.md model table lists every role's candidates in fleet-models.json order", () => {
  const { roles } = JSON.parse(fs.readFileSync(path.join(ROOT, "fleet-models.json"), "utf8"));
  const rows = Object.fromEntries(fs.readFileSync(SKILL, "utf8").split("\n")
    .map((line) => line.match(/^\| `(\w+)` \| [^|]+ \| ([^|]+) \| ([^|]+) \|$/))
    .filter(Boolean)
    .map(([, role, first, rest]) => [role, [first, ...rest.split(", ")].map((s) => s.trim())]));
  assert.deepEqual(Object.keys(rows).sort(), Object.keys(roles).sort());
  for (const [role, { candidates }] of Object.entries(roles)) {
    assert.deepEqual(rows[role], candidates.map(cell), `row for ${role}`);
  }
});

test("codemaxxing is documented where the orchestrator and every gated agent read it", () => {
  const read = (...p) => fs.readFileSync(path.join(ROOT, ".rulesync", ...p), "utf8");
  assert.match(fs.readFileSync(SKILL, "utf8"), /fleet-worker autonomy/);
  const ops = read("skills", "fleet", "references", "worker-ops.md");
  assert.match(ops, /## Codemaxxing/);
  for (const needle of ["fleet-worker autonomy", "fleet-worker handoff <worker> --spawn", "--retry-rate-limit", "max_fix_attempts", "no hard stops under codemaxxing"]) {
    assert.ok(ops.includes(needle), `worker-ops.md mentions ${needle}`);
  }
  assert.match(ops.replace(/\s+/g, " "), /Any one of three settings makes a run codemaxxing/);
  assert.doesNotMatch(read("skills", "fleet", "references", "worker-rules.md"), /Hard stops still end/);
  for (const f of [["skills", "fleet", "references", "worker-rules.md"], ["subagents", "developer.md"], ["subagents", "planner.md"],
    ["subagents", "product-owner.md"], ["subagents", "tech-lead.md"], ["subagents", "designer.md"]]) {
    assert.match(read(...f), /Autonomy: codemaxxing/, f.join("/"));
    assert.doesNotMatch(read(...f), /Hard stops still end/, f.join("/"));
  }
  assert.match(read("subagents", "planner.md"), /approved by planner \(codemaxxing\)/);
  assert.match(read("subagents", "developer.md"), /Decisions taken without the human/);
});

test("interface PRs need phone and desktop screenshots, and the reviewer blocks on clutter", () => {
  const read = (...p) => fs.readFileSync(path.join(ROOT, ".rulesync", ...p), "utf8").replace(/\s+/g, " ");
  const reviewer = read("subagents", "reviewer.md");
  const workflow = read("skills", "fleet", "references", "review-workflow.md");
  const section = workflow.match(/#### Screenshots \(interface PRs\).*?(?=#### Severity)/)?.[0] ?? "";
  const rules = [/390x844/, /1280x800/, /\[Blocker\]/, /missing screenshots/i, /repeated information/i, /too much text/i, /hidden items that need the person/i];
  const missingRules = (text) => rules.filter((rule) => !rule.test(text)).map(String);
  assert.deepEqual(missingRules(reviewer), [], "reviewer.md");
  assert.deepEqual(missingRules(section), [], "review-workflow.md");
  const developer = read("subagents", "developer.md");
  for (const needle of ["390x844", "1280x800", "~/.local/state/dotagents/screenshots/<repo>/<n>-{phone,desktop}.png"]) {
    assert.ok(developer.includes(needle), `developer.md mentions ${needle}`);
  }
  assert.ok(section.includes("~/.local/state/dotagents/screenshots/<repo>/<n>-phone.png"));
});

test("reviewer.md stays within its size before the screenshot check", () => {
  const bytes = fs.statSync(path.join(ROOT, ".rulesync", "subagents", "reviewer.md")).size;
  assert.ok(bytes <= 7794, `reviewer.md is ${bytes} bytes: move detail into references/review-workflow.md`);
});

test("designer.md commits, pushes and reports when run as its own worker", () => {
  const designer = fs.readFileSync(path.join(ROOT, ".rulesync", "subagents", "designer.md"), "utf8").replace(/\s+/g, " ");
  for (const needle of [
    "Called by another agent, you don't commit",
    "Run as its own worker",
    "never the default branch",
    "attended keeps the push gate",
    "follow-ups included",
    "Final report:",
  ]) {
    assert.ok(designer.includes(needle), `designer.md mentions ${needle}`);
  }
});

test("orchestrator notices and the end-your-turn rule are documented as data, never human approval", () => {
  const read = (...p) => fs.readFileSync(path.join(ROOT, ".rulesync", ...p), "utf8").replace(/\s+/g, " ");
  for (const [label, text] of [
    ["SKILL.md", read("skills", "fleet", "SKILL.md")],
    ["worker-ops.md", read("skills", "fleet", "references", "worker-ops.md")],
  ]) {
    assert.ok(text.includes("fleet-worker notices --status"), `${label} mentions notices --status`);
    assert.match(text, /end your turn with no wait, loop or background shell/i, `${label} states end-your-turn rule`);
    assert.match(text, /never counts as the human's answer, approval or release/i, `${label} states notice-is-data rule`);
  }
});
