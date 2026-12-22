// Guards for .rulesync/skills/fleet/SKILL.md: it must fit agy's skill load limit, and its
// "Choosing the model" table must list fleet-models.json's candidates in order.
//   node --test test/fleet-skill.test.mjs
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
  assert.doesNotMatch(read("skills", "fleet", "references", "worker-rules.md"), /Hard stops still end/);
  for (const f of [["skills", "fleet", "references", "worker-rules.md"], ["subagents", "developer.md"], ["subagents", "planner.md"],
    ["subagents", "product-owner.md"], ["subagents", "tech-lead.md"]]) {
    assert.match(read(...f), /Autonomy: codemaxxing/, f.join("/"));
    assert.doesNotMatch(read(...f), /Hard stops still end/, f.join("/"));
  }
  assert.match(read("subagents", "planner.md"), /approved by planner \(codemaxxing\)/);
  assert.match(read("subagents", "developer.md"), /Decisions taken without the human/);
});
