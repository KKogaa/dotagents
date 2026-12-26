// wait reports done, needs the human, timed out and gone.
import { fake, folder } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { waitFor } from "../bin/lib/runtime.mjs";
import { writeState } from "../bin/lib/state.mjs";

const RULE = "─".repeat(80);
const prompt = (text) => `● ${text}\n\n${RULE}\n❯ \n${RULE}\n  ⏵⏵ auto mode on`;

/** turns(now) is what workmux status shows: null for no agent, else its status. */
function wait(t, turns, { screen = "All set." , pane = prompt(screen), harness = "claude-code", opts = {} } = {}) {
  const worktree = folder(t);
  let polls = 0;
  const f = fake(t, (name, args) => {
    if (name === "workmux" && args[0] === "status") {
      const status = turns(polls++);
      return JSON.stringify({ agents: status ? [{ worktree: "w", project: "proj", status, pane_id: "%1",
        workdir: worktree, updated_ts: Math.ceil(f.now() / 1000) + 1 }] : [] });
    }
    if (name === "workmux" && args[0] === "capture") return pane;
    if (name === "gh" || name === "git") return { status: 1 };
  });
  writeState({ workers: { "proj:w": { name: "w", project: "proj", repo: worktree, path: worktree, branch: "feat",
    harness, role: "implement" } } });
  const code = f.exit(() => waitFor("w", { json: true, interval: "5s", timeout: "2m", ...opts }));
  return { code, report: JSON.parse(f.output.findLast((o) => o.startsWith("{"))), f };
}

test("done: the agent finished its turn", (t) => {
  const { code, report } = wait(t, (n) => (n < 2 ? "working" : "done"));
  assert.equal(code, 0, report.outcome);
  assert.match(report.outcome, /done/);
});

test("needs the human: the turn ended on a question", (t) => {
  const { code, report } = wait(t, () => "done", { screen: "Should I push the branch?" });
  assert.equal(code, 2, report.outcome);
});

test("timed out: still working when the time is up", (t) => {
  const { code, report, f } = wait(t, () => "working", { screen: "Running the build" });
  assert.equal(code, 5, report.outcome);
  assert.ok(report.waitedSeconds >= 120, `${report.waitedSeconds}`);
  assert.deepEqual(f.ran(/^workmux (send|remove)/), []);
});

const agyPane = (text, rows = []) => [
  "● Ran 7 commands (+4 · git diff · git add · gh pr create --base ...)", "● Spawned 1 subagent (ctrl+o to expand)", "",
  `  ${text}`, "", RULE, "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)", RULE,
  ...rows.map((r) => `  ● Agent(${r}`), ...(rows.length ? [RULE] : []),
  `? for shortcuts            auto · Gemini Helium · medium${rows.length ? ` · ${rows.length} subagent · /agents` : ""}`,
].join("\n");
const REVIEWER_ROW = "reviewer: PR Reviewer) · Gemini Helium  Running command · 6s";

for (const [what, text, rows] of [
  ["a running command", "Waiting for the reviewer subagent.", [REVIEWER_ROW]],
  ["another activity", "Opened PR #7.", ["reviewer: PR (small) Reviewer) · Gemini Helium  Fetch PR 7 diff · 1m12s"]],
  ["a nested subagent", "Opened PR #7.", ["review-verifier: Verifier) · Gemini 3.5 Flas...  Working · 22s", REVIEWER_ROW]],
  ["no row yet", "Waiting for the reviewer subagent.", []],
]) {
  test(`timed out: agy shows done while its subagent runs (${what})`, (t) => {
    const { code, report, f } = wait(t, () => "done", { pane: agyPane(text, rows), harness: "agy", opts: { any: true } });
    assert.equal(code, 5, report.outcome);
    assert.match(report.outcome, /waiting on a subagent/);
    assert.deepEqual(f.ran(/^workmux (send|remove)/), []);
  });
}

test("done: agy's subagent row is gone", (t) => {
  const { code, report } = wait(t, () => "done", { pane: agyPane("The review passed."), harness: "agy", opts: { any: true } });
  assert.equal(code, 0, report.outcome);
});

test("needs the human: agy asks above its mode line", (t) => {
  const { code, report } = wait(t, () => "done", { pane: agyPane("Should I push the branch?"), harness: "agy", opts: { any: true } });
  assert.equal(code, 2, report.outcome);
});

test("gone: the agent disappeared mid-turn", (t) => {
  const { code, report } = wait(t, (n) => (n < 2 ? "working" : null));
  assert.equal(code, 6, report.outcome);
  assert.equal(report.status, "gone");
});

test("gone: it never started", (t) => {
  const { code, report } = wait(t, () => null, { opts: { "first-turn": true } });
  assert.equal(code, 6, report.outcome);
});
