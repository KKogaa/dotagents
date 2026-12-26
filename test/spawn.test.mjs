// The disk, worker and exhausted-harness limits hold before a spawn.
import { fleet } from "./fake-fleet.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { addHold } from "../bin/lib/holds.mjs";
import { readState, saveLastLook, writeState } from "../bin/lib/state.mjs";
import { handoff } from "../bin/lib/rotate.mjs";
import { spawnCmd } from "../bin/lib/runtime.mjs";
import { CONFIG } from "../bin/lib/config.mjs";
import { folder } from "./fakes.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FLEET_ROUTE_TOKTOP = "off";

const workers = (names) => Object.fromEntries(names.map((name) =>
  [`proj:${name}`, { name, project: "proj", harness: "claude-code", model: "opus" }]));

test("a spawn with room goes ahead", (t) => {
  const f = fleet(t);
  assert.equal(f.spawn(), 0, f.text());
  assert.equal(f.added().length, 1);
});

test("a project with codemaxxing on gets an unattended worker", (t) => {
  const f = fleet(t, { codemaxxing: "⚡ Codemaxxing is ON for this project (/repo/.workmux.yaml)\n" });
  assert.equal(f.spawn(), 0, f.text());
  assert.ok(f.added()[0].args.includes("--codemaxxing"), f.added()[0].line);
});

test("a spawn from an orchestrator's window records that window and its id", (t) => {
  process.env.TMUX_PANE = "%9";
  t.after(() => delete process.env.TMUX_PANE);
  const parentOf = (orchestrator) => {
    const f = fleet(t, { respond: (name, args) => (name === "tmux" && args.at(-1) === "@workmux_orchestrator" ? orchestrator : undefined) });
    assert.equal(f.spawn(), 0, f.text());
    return Object.values(readState().workers)[0].parent;
  };
  assert.deepEqual(parentOf("id-1\n"), { pane: "%9", orchestrator: "id-1" });
  assert.equal(parentOf(""), undefined);
});

test("--parent names the orchestrator of a worker spawned for someone else", (t) => {
  const f = fleet(t);
  assert.equal(f.spawn({ parent: "%9,id-1" }), 0, f.text());
  assert.deepEqual(Object.values(readState().workers)[0].parent, { pane: "%9", orchestrator: "id-1" });
  const bad = fleet(t);
  assert.equal(bad.spawn({ parent: "id-1" }), 1);
  assert.deepEqual(bad.added(), []);
});

test("a fork's open PR with our branch name does not block the spawn, our own does", (t) => {
  const spawned = (isCrossRepository) => {
    const f = fleet(t, { respond: (name, args) => {
      if (name === "git" && args.includes("get-url")) return "https://github.com/KKogaa/proj.git";
      if (name === "gh" && args[0] === "auth") return "token";
      if (name === "gh" && args[1] === "list") return JSON.stringify([{ number: 9, headRefName: "feat/thing", isCrossRepository, url: "u" }]);
    } });
    f.spawn();
    return f.added().length;
  };
  assert.deepEqual([spawned(true), spawned(false)], [1, 0]);
});

test("low disk space refuses before anything is created", (t) => {
  const f = fleet(t, { freeGb: 2 });
  assert.equal(f.spawn(), 3, f.text());
  assert.match(f.text(), /low disk space/);
  assert.deepEqual(f.calls, []);
});

test("the worker cap refuses a fifth Claude Code worker", (t) => {
  const f = fleet(t, { live: 4 });
  writeState({ workers: workers(f.names) });
  assert.equal(f.spawn(), 3, f.text());
  assert.match(f.text(), /concurrency cap \(4\/4\)/);
  assert.deepEqual(f.added(), []);
});

test("a harness marked exhausted gets no worker", (t) => {
  const f = fleet(t);
  writeState({ marks: { "claude-code": { until: null, at: new Date(f.now()).toISOString(), source: "manual" } } });
  assert.equal(f.spawn(), 3, f.text());
  assert.match(f.text(), /marked exhausted/);
  assert.deepEqual(f.added(), []);
});

test("a handoff keeps the orchestrator and pushes to the branch of the worker it continues", (t) => {
  const parent = { pane: "%9", orchestrator: "id-1" };
  const next = (old, remote = "origin") => {
    const config = { "branch.pr-7.merge": "refs/heads/feat\n", "branch.pr-7.remote": `${remote}\n` };
    const f = fleet(t, { respond: (name, args) => config[args.at(-1)] });
    writeState({ workers: { "old:w": { name: "w", project: "old", repo: "/repo", harness: "claude-code", parent, ...old } } });
    assert.equal(f.spawn({ from: "old:w" }), 0, f.text());
    return Object.values(readState().workers).find((w) => w.project !== "old");
  };
  assert.deepEqual(next({ branch: "feat" }).parent, parent);
  assert.equal(next({ branch: "feat" }).pushTo, "feat");
  assert.equal(next({ branch: "feat-handoff-1", pushTo: "feat" }).pushTo, "feat");
  assert.equal(next({ branch: "pr-7", pr: 7 }).pushTo, "feat");
  assert.equal(next({ branch: "pr-7", pr: 7 }, "someone").pushTo, "pr-7");
});

test("a worker that waits for the human to approve the look is not continued by another", (t) => {
  const f = fleet(t);
  const old = { name: "w", project: "old", repo: f.repo, harness: "claude-code", branch: "feat", autonomy: "codemaxxing" };
  writeState({ workers: { "old:w": old } });
  addHold({ slug: f.repo, repo: f.repo, pr: null, branch: "feat", reason: "look not approved", until: "human" });
  saveLastLook("old:w", { key: "k", question: "Mock A or B?", runId: null });
  assert.equal(f.spawn({ from: "old:w" }), 2, f.text());
  assert.match(f.text(), /waiting on the human/);
  assert.deepEqual(f.added(), []);
});

test("a second handoff does not take the first worker's branch for the base", (t) => {
  const f = fleet(t);
  const old = { name: "w", project: "old", repo: f.repo, harness: "claude-code", branch: "feat-handoff-1", pushTo: "feat", base: "feat" };
  writeState({ workers: { "old:w": old } });
  assert.equal(f.spawn({ from: "old:w", base: "feat-handoff-1" }), 0, f.text());
  assert.equal(Object.values(readState().workers).find((w) => w.project !== "old").base, null);
});

const AGY_LIST = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
const WORKTREE = "/work/proj__worktrees/pr-5";

function foreignFleet(t, { agyTrusts = [], claudeTrusts = true, dryRunFails = false, working = () => null } = {}) {
  fs.mkdirSync(path.dirname(AGY_LIST), { recursive: true });
  fs.writeFileSync(AGY_LIST, JSON.stringify({ trustedWorkspaces: agyTrusts }));
  const f = fleet(t, { trusted: claudeTrusts, respond: (name, args) => {
    if (name === "sh") return { status: ["agy", "claude"].includes(args.at(-1)) ? 0 : 1 };
    if (name === "workmux" && args[0] === "status" && working()) return JSON.stringify({ agents: [working()] });
    if (name === "workmux" && args.includes("--dry-run")) return dryRunFails ? { status: 1 } : `Worktree: ${WORKTREE}\n`;
  } });
  return {
    ...f,
    spawnPr: (opts = {}) => f.exit(() => spawnCmd("developer", undefined,
      { prompt: "do it", repo: f.repo, "no-sync": true, json: true, pr: "5", ...opts })),
    command: () => f.added()[0].args[f.added()[0].args.indexOf("-a") + 1],
    agyList: () => JSON.parse(fs.readFileSync(AGY_LIST, "utf8")).trustedWorkspaces,
  };
}

test("a --pr worker skips a harness that would ask to trust the folder", (t) => {
  const f = foreignFleet(t);
  assert.equal(f.spawnPr(), 0, f.text());
  assert.match(f.command(), /\bclaude\b.*sonnet/);
  assert.deepEqual(f.agyList(), []);
});

test("a --pr worker keeps a harness that already trusts its exact worktree", (t) => {
  const f = foreignFleet(t, { agyTrusts: [WORKTREE] });
  assert.equal(f.spawnPr(), 0, f.text());
  assert.match(f.command(), /\bagy\b/);
  assert.deepEqual(f.agyList(), [WORKTREE]);
});

test("an agy trust list that can't be read counts as not trusted", (t) => {
  const f = foreignFleet(t);
  fs.writeFileSync(AGY_LIST, "{");
  assert.equal(f.spawnPr(), 0, f.text());
  assert.match(f.command(), /\bclaude\b/);
  assert.equal(fs.readFileSync(AGY_LIST, "utf8"), "{");
});

test("a --pr worker skips agy when the worktree can't be planned", (t) => {
  const f = foreignFleet(t, { agyTrusts: [WORKTREE], dryRunFails: true });
  assert.equal(f.spawnPr(), 0, f.text());
  assert.match(f.command(), /\bclaude\b/);
  assert.match(f.text(), /workmux add --dry-run failed/);
});

test("a --pr spawn fails with the reason when every harness left would ask", (t) => {
  const f = foreignFleet(t, { claudeTrusts: false });
  assert.equal(f.spawnPr(), 3, f.text());
  assert.match(f.text(), /agy \S+: would ask to trust the folder/);
  assert.match(f.text(), /claude-code sonnet: would ask to trust the folder/);
  assert.deepEqual(f.added(), []);
});

test("a handoff of a --pr worker picks no such harness and edits no trust list", (t) => {
  const working = () => {
    const name = f?.added()[0]?.args;
    return name ? { worktree: name[name.indexOf("--name") + 1], project: path.basename(f.repo), status: "working" } : null;
  };
  let f = null;
  f = foreignFleet(t, { working });
  writeState({ workers: { "proj:old": { name: "old", project: "proj", repo: f.repo, path: folder(t), branch: "pr-5",
    harness: "copilot", model: "auto", agent: "developer", pr: 5, foreign: true } } });
  assert.equal(f.exit(() => handoff("proj:old", { spawn: true, json: true })), 0, f.text());
  assert.match(f.command(), /\bclaude\b/);
  assert.equal(readState().handoffs["proj:old"].harness, "claude-code");
  assert.deepEqual(f.agyList(), []);
});

test("every role lists a harness without a folder-trust dialog", () => {
  for (const [role, { candidates }] of Object.entries(CONFIG.roles)) {
    assert.ok(candidates.some(({ harness }) =>
      !CONFIG.harnesses[harness].trust_file && !CONFIG.harnesses[harness].project_trust_file), role);
  }
});
