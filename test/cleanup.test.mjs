// Cleanup never removes a worktree or branch holding uncommitted or unmerged work.
import { fake, folder } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanup } from "../bin/lib/runtime.mjs";
import { readState, writeState } from "../bin/lib/state.mjs";

const HEAD = "a".repeat(40);

function finishedWorker(t, { status = "", gitStatusFails = false, ahead = 0, pr = null, ghFails = false, onRemote = false } = {}) {
  const repo = folder(t, "repo-");
  const worktree = folder(t);
  const f = fake(t, (name, args) => {
    const line = args.join(" ");
    if (name === "workmux" && args[0] === "status") {
      return JSON.stringify({ agents: [{ worktree: "w", project: "proj", status: "done", pane_id: "%1", updated_ts: 1 }] });
    }
    if (name === "git") {
      if (line.includes("get-url")) return "https://github.com/KKogaa/proj.git";
      if (line.includes("--show-toplevel")) return repo;
      if (line.includes("--abbrev-ref")) return "feat";
      if (line.endsWith("rev-parse HEAD")) return HEAD;
      if (line.includes(" status --porcelain")) return gitStatusFails ? { status: 128 } : status;
      if (line.includes("rev-list --count")) return String(ahead);
      if (line.includes("rev-list")) return Array.from({ length: ahead }, (_, i) => `c${i}`).join("\n");
      if (line.includes("for-each-ref")) return "refs/remotes/origin/main";
      if (line.includes(" cherry ")) return onRemote ? "- c0" : "+ c0";
      if (line.includes(" diff ")) return line.includes("merge-base") ? "" : "changed.js";
      if (line.includes(" show ")) return { status: 1 };
    }
    if (name === "gh") {
      if (args[0] === "auth") return "token";
      if (ghFails) return { status: 1 };
      if (args[1] === "view") return JSON.stringify(pr);
      if (args[1] === "list") return JSON.stringify(pr ? [pr] : []);
    }
  });
  writeState({ workers: { "proj:w": { name: "w", project: "proj", repo, path: worktree, branch: "feat", base: "origin/main",
    harness: "claude-code", role: "implement" } } });
  const run = () => {
    f.exit(() => cleanup({ kill: true, idle: "0s", json: true }));
    return JSON.parse(f.output.find((o) => o.startsWith("{")));
  };
  return { ...f, run, removals: () => f.ran(/^workmux remove/) };
}

const merged = { number: 7, state: "MERGED", headRefOid: HEAD, headRefName: "feat", statusCheckRollup: [] };

test("a finished worker with a merged PR and a clean tree is removed, keeping its branch", (t) => {
  const w = finishedWorker(t, { ahead: 1, pr: merged });
  assert.deepEqual(w.run().killed, ["proj:w"], w.text());
  assert.equal(w.removals().length, 1);
  assert.match(w.removals()[0].line, /--keep-branch/);
  assert.deepEqual(readState().workers, {});
  assert.deepEqual(w.ran(/branch -[dD]|push .*--delete/), []);
});

for (const [what, options, reason] of [
  ["uncommitted changes", { status: " M src/a.js\0", pr: merged }, /uncommitted|dirty/],
  ["an untracked file", { status: "?? notes.txt\0", pr: merged }, /uncommitted|dirty/],
  ["a git status that fails", { gitStatusFails: true, pr: merged }, /uncommitted|dirty/],
  ["unpushed commits and no PR", { ahead: 1 }, /unpushed/],
  ["commits after the merged head", { ahead: 1, pr: { ...merged, headRefOid: "b".repeat(40) } }, /does not match merged PR/],
  ["a PR lookup that fails", { ahead: 1, ghFails: true }, /unpushed/],
]) {
  test(`cleanup keeps a worker with ${what}`, (t) => {
    const w = finishedWorker(t, options);
    const summary = w.run();
    assert.deepEqual(summary.killed, []);
    assert.match(summary.skipped[0]?.reasons.join("; ") ?? "", reason, w.text());
    assert.deepEqual(w.removals(), []);
    assert.ok(readState().workers["proj:w"]);
  });
}
