// Cleanup never removes a worktree or branch holding uncommitted or unmerged work.
import { fake, folder } from "./fakes.mjs";
import { agentState, assistant, transcript, user } from "./transcripts.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { addHold } from "../bin/lib/holds.mjs";
import { CONFIG } from "../bin/lib/config.mjs";
import { noticesIn } from "../bin/lib/notices.mjs";
import { cleanup, runCleanup, sendCmd, waitFor } from "../bin/lib/runtime.mjs";
import { readState, writeState } from "../bin/lib/state.mjs";

const HEAD = "a".repeat(40);

function finishedWorker(t, { status = "", gitStatusFails = false, ahead = 0, pr = null, ghFails = false, onRemote = false,
  screen = "", agents = true, patchFails = false, fresh = false, slug = "KKogaa/proj", record = {}, local = "feat", board, removal } = {}) {
  const repo = folder(t, "repo-");
  const worktree = folder(t);
  const f = fake(t, (name, args) => {
    const line = args.join(" ");
    if (name === "workmux" && args[0] === "status") {
      return JSON.stringify({ context: { instance: "test" }, agents: agents ? [{ worktree: "w", project: "proj", status: "done", pane_id: "%1",
        workdir: worktree, updated_ts: fresh ? Math.ceil(f.now() / 1000) + 1 : 1 }] : [] });
    }
    if (name === "workmux" && args[0] === "capture") return screen;
    if (name === "workmux" && args[0] === "remove") return removal;
    if (name === "sh") return "state";
    if (name === "board" && args[0] === "status") return JSON.stringify(board ?? {});
    if (name === "workmux" && args[0] === "list") {
      return "[]";
    }
    if (name === "git") {
      if (line.includes("get-url")) return `https://github.com/${slug}.git`;
      if (line.includes("--show-toplevel")) return args.includes(process.cwd()) ? worktree : repo;
      if (line.includes("read-tree")) return patchFails ? { status: 128 } : "";
      if (line.includes("--abbrev-ref")) return local;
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
    harness: "claude-code", role: "implement", ...record } } });
  const run = () => {
    f.exit(() => cleanup({ kill: true, idle: "0s", json: true }));
    return JSON.parse(f.output.find((o) => o.startsWith("{")));
  };
  return { ...f, run, worktree, removals: () => f.ran(/^workmux remove/) };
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

test("a finished worker whose look the human hasn't approved stays", (t) => {
  const w = finishedWorker(t, { screen: "Final report: mocks ready", fresh: true });
  addHold({ slug: "KKogaa/proj", repo: w.worktree, pr: null, branch: "feat", reason: "look not approved", until: "human" });
  w.exit(() => cleanup({ kill: true, json: true }));
  assert.deepEqual(w.removals(), [], w.text());
});

test("a removal gets a much longer timeout than other workmux commands", (t) => {
  const w = finishedWorker(t, { ahead: 1, pr: merged });
  w.run();
  assert.equal(w.removals()[0].opts.timeout, 600_000);
});

for (const [what, removal, why] of [
  ["a non-zero exit", { status: 2, stderr: "Error: hook failed\n  \u001b[31mdropdb: no server\u001b[0m\n\n" }, "exit 2: dropdb: no server"],
  ["a timeout", { status: null, error: { code: "ETIMEDOUT" } }, "timed out after 600s"],
  ["a long line", { status: 1, stderr: "x".repeat(500) }, `exit 1: ${"x".repeat(200)}`],
  ["a secret on stderr", { status: 1, stderr: `fatal: ghp_${"a1".repeat(15)}` }, "exit 1: (stderr withheld: looks like a secret)"],
]) {
  test(`a removal that fails with ${what} keeps the worker and says why`, (t) => {
    const w = finishedWorker(t, { ahead: 1, pr: merged, removal });
    assert.deepEqual(w.run().skipped, [{ worker: "proj:w", reasons: [`workmux remove failed (${why})`] }], w.text());
    assert.ok(readState().workers["proj:w"]);
  });
}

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

const open = { ...merged, state: "OPEN" };

for (const [what, commit, killed, important = 0] of [
  ["its head commit", HEAD, ["proj:w"]],
  ["an older commit", "b".repeat(40), []],
  ["its head commit with an Important finding left", HEAD, [], 1],
]) {
  test(`cleanup ${killed.length ? "removes" : "keeps"} a work repo's worker whose open PR was reviewed as ready on ${what}`, (t) => {
    const body = `Ready to merge\n<!-- dotagents-review verdict=ready commit=${commit} blocker=0 important=${important} suggestion=0 -->\n<sub>reviewed by the dotagents reviewer</sub>`;
    const w = finishedWorker(t, { ahead: 1, slug: "acme/proj", pr: { ...open, reviews: [{ state: "COMMENTED", authorAssociation: "OWNER", body }] } });
    assert.deepEqual(w.run().killed, killed, w.text());
    assert.equal(w.removals().length, killed.length);
  });
}

test("a finished reviewer of an open PR is removed although the PR's commits are ahead of the base", (t) => {
  const record = { role: "review", pr: 7, branch: "pr-7" };
  const w = finishedWorker(t, { ahead: 1, pr: open, record, local: "pr-7", screen: "Final report: reviewed" });
  assert.deepEqual(w.run().killed, ["proj:w"], w.text());
  const committed = finishedWorker(t, { ahead: 1, pr: { ...open, headRefOid: "b".repeat(40) }, record, local: "pr-7", screen: "Final report: reviewed" });
  assert.deepEqual(committed.run().killed, [], committed.text());
});

const self = (w) => w.exit(() => cleanup({ self: true, json: true }));
const scheduled = (w) => w.ran(/^tmux run-shell/);

test("--self schedules removal only while the worktree is as it was checked", (t) => {
  const w = finishedWorker(t, { ahead: 1, pr: merged });
  assert.equal(self(w), 0, w.text());
  const script = scheduled(w)[0].args.at(-1);
  assert.match(script, /= state \] \|\| \{ echo "kept: the worktree changed after cleanup --self"/);
});

for (const [what, options] of [
  ["an open PR", { ahead: 1, pr: open, onRemote: true }],
  ["uncommitted changes", { status: " M src/a.js\0", pr: merged }],
  ["unpushed commits", { ahead: 1 }],
]) {
  test(`--self keeps a worker with ${what}`, (t) => {
    const w = finishedWorker(t, options);
    assert.equal(self(w), 1, w.text());
    assert.deepEqual(scheduled(w), []);
    assert.deepEqual(w.removals(), []);
  });
}

test("a worker whose uncommitted changes cannot be saved as a patch is kept, even with --kill-dirty", (t) => {
  const w = finishedWorker(t, { status: " M src/a.js\0", pr: merged, patchFails: true });
  w.exit(() => cleanup({ kill: true, "kill-dirty": true, idle: "0s", json: true }));
  assert.match(w.text(), /failed to save a patch/);
  assert.deepEqual(w.removals(), []);
});

const wait = (w, opts = {}) => w.exit(() => waitFor("w", { json: true, interval: "5s", timeout: "1m", ...opts }));

for (const [what, screen] of [["a final report", "● Final report: all done"], ["a merged PR only", "All set."]]) {
  test(`wait keeps a finished worker with ${what} and uncommitted changes`, (t) => {
    const w = finishedWorker(t, { status: " M src/a.js\0", pr: merged, screen, fresh: true });
    assert.equal(wait(w), 0, w.text());
    assert.match(w.text(), /kept the worker: .*uncommitted/);
    assert.deepEqual(w.removals(), []);
  });
}

test("wait keeps a never-started worker that has commits", (t) => {
  const w = finishedWorker(t, { agents: false, ahead: 1, onRemote: true });
  assert.equal(wait(w, { "first-turn": true }), 6, w.text());
  assert.match(w.text(), /it has commits or a PR/);
  assert.deepEqual(w.removals(), []);
});

const LONG_REPORT = "Final report:\n- PR is open and reviewed";
const SCREEN = "- left for the human: nothing";

function offScreen(t, rows, { session = "s1", screen = SCREEN, ...options } = {}) {
  const w = finishedWorker(t, { screen, fresh: true, ...options });
  agentState("%1", w.worktree, session);
  if (rows) transcript(w.worktree, "s1", rows);
  return w;
}

const sweep = (w) => {
  w.exit(() => cleanup({ kill: true, json: true }));
  return JSON.parse(w.output.find((o) => o.startsWith("{")));
};

const report = [user("do it"), assistant("m1", LONG_REPORT)];

test("the sweep removes a worker whose final report starts above the screen", (t) => {
  const w = offScreen(t, report);
  assert.deepEqual(sweep(w).killed, ["proj:w"], w.text());
});

for (const [what, run] of [["wait", wait], ["send", (w) => w.exit(() => sendCmd("w", "go on", { json: true }))]]) {
  test(`${what} removes a worker whose final report starts above the screen`, (t) => {
    const w = offScreen(t, report);
    run(w);
    assert.equal(w.removals().length, 1, w.text());
  });
}

for (const [what, rows, options] of [
  ["a later prompt", [...report, user("one more thing")]],
  ["a later reply without the report line", [...report, user("and?"), assistant("m2", "Looking.")]],
  ["a question above the screen", [assistant("m1", "Final report:\n**Should I merge it?**\n- details")]],
  ["a question on the screen", report, { screen: "Should I push the branch?" }],
  ["a running turn", report, { screen: "✻ Working (esc to interrupt)" }],
  ["a subagent wait", report, { screen: "Waiting for the reviewer subagent." }],
  ["uncommitted changes", report, { status: " M src/a.js\0" }],
  ["an open PR", report, { pr: { ...merged, state: "OPEN" } }],
  ["unpushed commits", report, { ahead: 1 }],
  ["no transcript", null],
  ["a damaged transcript", [assistant("m1", LONG_REPORT), "{"]],
  ["no session id", report, { session: null }],
]) {
  test(`the sweep keeps a worker with an off-screen report and ${what}`, (t) => {
    const w = offScreen(t, rows, options);
    assert.deepEqual(sweep(w).killed, [], w.text());
    assert.deepEqual(w.removals(), []);
  });
}

test("a replacement's open PR on the branch it pushes to is its own", (t) => {
  const pr = { ...merged, state: "OPEN" };
  const own = finishedWorker(t, { ahead: 1, onRemote: true, pr, local: "feat-handoff-1", record: { branch: "feat-handoff-1", pushTo: "feat" } });
  assert.deepEqual(own.run().killed, [], own.text());
  assert.deepEqual(own.removals(), []);
  assert.ok(own.ran(/^gh pr list .*--head feat /).length);
});

for (const [what, others, released] of [["is still recorded", { "proj:old": { name: "old", project: "proj", branch: "feat/12-x" } }, false], ["is gone", {}, true]]) {
  test(`a dead replacement ${released ? "releases" : "does not release"} the story when the worker it continues ${what}`, (t) => {
    const w = finishedWorker(t, { agents: false, local: "feat/12-x-handoff-1", record: { branch: "feat/12-x-handoff-1", continues: "proj:old" },
      board: { columns: { "In Progress": [{ number: 12 }] } } });
    const state = readState();
    writeState({ ...state, workers: { ...state.workers, ...others } });
    w.run();
    assert.equal(w.removals().length, 1, w.text());
    assert.equal(w.ran(/^board release 12/).length, released ? 1 : 0);
  });
}

test("a replacement's open PR from its own branch is its own too", (t) => {
  const pr = { ...merged, state: "OPEN", headRefName: "feat-handoff-1" };
  const own = finishedWorker(t, { ahead: 1, onRemote: true, pr, local: "feat-handoff-1", record: { branch: "feat-handoff-1", pushTo: "feat" } });
  assert.deepEqual(own.run().killed, [], own.text());
});

for (const [what, hours, kept] of [["just started", 1, true], ["was left unfinished for days", 72, false]]) {
  test(`a merged worker whose handoff ${what} is ${kept ? "left alone" : "cleaned up"}`, (t) => {
    const w = finishedWorker(t, { pr: merged });
    writeState({ ...readState(), handoffs: { "proj:w": { to: "proj:w-handoff-1", step: "starting", at: new Date(w.now() - hours * 3600e3).toISOString() } } });
    w.run();
    assert.equal(w.removals().length, kept ? 0 : 1, w.text());
  });
}

const withNotify = (t) => {
  const saved = CONFIG.finish.notify;
  CONFIG.finish.notify = "on";
  t.after(() => { CONFIG.finish.notify = saved; });
};

const PARENT = { pane: "%9", orchestrator: "orch-1" };

test("cleanup records finished with log, ready, merged, and died notices, and skips failed removals and merge-armed", (t) => {
  withNotify(t);
  const fin = finishedWorker(t, { screen: "Final report: plan ready", fresh: true, record: { parent: PARENT, runId: "r-fin" } });
  assert.deepEqual(fin.run().killed, ["proj:w"], fin.text());
  const [finNotice] = noticesIn("pending");
  assert.deepEqual([finNotice.kind, finNotice.orchestrator, Boolean(finNotice.log)], ["finished", "orch-1", true]);

  const readyPr = { ...open, reviews: [{ authorAssociation: "OWNER", submittedAt: "2026-01-01T00:00:00Z",
    body: `Ready to merge\n<!-- dotagents-review verdict=ready commit=${HEAD} blocker=0 important=0 suggestion=0 -->\n<sub>reviewed by the dotagents reviewer</sub>` }], comments: [] };
  const ready = finishedWorker(t, { ahead: 1, onRemote: true, pr: readyPr, slug: "acme/proj", record: { parent: PARENT, runId: "r-ready" } });
  assert.deepEqual(ready.run().killed, ["proj:w"], ready.text());
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.pr]), [["ready", { slug: "acme/proj", number: 7 }]]);

  const m = finishedWorker(t, { ahead: 1, pr: merged, record: { parent: PARENT, runId: "r-merged" } });
  assert.deepEqual(m.run().killed, ["proj:w"], m.text());
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.pr]), [["merged", { slug: "KKogaa/proj", number: 7 }]]);

  const failed = finishedWorker(t, { ahead: 1, pr: merged, removal: { status: 1, stderr: "busy" }, record: { parent: PARENT, runId: "r-fail" } });
  assert.deepEqual(failed.run().killed, []);
  assert.deepEqual(noticesIn("pending"), []);

  const dead = finishedWorker(t, { agents: false, record: { parent: PARENT, runId: "r-dead" } });
  assert.deepEqual(dead.run().killed, ["proj:w"], dead.text());
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.reason]), [["died", "dead-spawn"]]);

  const gone = finishedWorker(t, { agents: false, record: { path: "/no/such/worktree", parent: PARENT, runId: "r-gone" } });
  assert.equal(gone.run().candidates[0].action, "forgotten");
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.reason]), [["died", "worktree-gone"]]);

  const oldPruned = finishedWorker(t, { agents: false, record: { path: "/no/such/worktree", parent: PARENT, runId: "r-pruned", pruned: { at: "2020-01-01T00:00:00Z" } } });
  assert.equal(oldPruned.run().candidates[0].action, "forgotten");
  assert.deepEqual(noticesIn("pending"), []);

  const armed = finishedWorker(t, { ahead: 1, onRemote: true, pr: { ...open, autoMergeRequest: {} }, record: { parent: PARENT, runId: "r-armed" } });
  assert.deepEqual(armed.run().killed, ["proj:w"], armed.text());
  assert.deepEqual(noticesIn("pending"), []);
});

test("an owned reviewer sends no finished notice, while an on-demand reviewer does", (t) => {
  withNotify(t);
  const owned = finishedWorker(t, { screen: "Final report: reviewed", fresh: true, pr: open, record: { role: "review", pr: 7, branch: "pr-7", parent: PARENT, runId: "r-rev1" } });
  writeState({ ...readState(), workers: { ...readState().workers, "proj:dev": { name: "dev", project: "proj", repo: readState().workers["proj:w"].repo, role: "implement", pr: 7, branch: "feat" } } });
  assert.deepEqual(owned.run().killed, ["proj:w"], owned.text());
  assert.deepEqual(noticesIn("pending"), []);

  const onDemand = finishedWorker(t, { screen: "Final report: reviewed", fresh: true, pr: open, record: { role: "review", pr: 7, branch: "pr-7", parent: PARENT, runId: "r-rev2" } });
  assert.deepEqual(onDemand.run().killed, ["proj:w"], onDemand.text());
  assert.deepEqual(noticesIn("pending").map((n) => n.kind), ["finished"]);

  const afterPruned = finishedWorker(t, { screen: "Final report: reviewed", fresh: true, pr: open, record: { role: "review", pr: 7, branch: "pr-7", parent: PARENT, runId: "r-rev3" } });
  writeState({ ...readState(), workers: { ...readState().workers, "proj:dev": { name: "dev", project: "proj", repo: readState().workers["proj:w"].repo, role: "implement", pr: 7, branch: "feat", pruned: { at: "2026-01-01T00:00:00Z" } } } });
  assert.deepEqual(afterPruned.run().killed, ["proj:w"], afterPruned.text());
  assert.deepEqual(noticesIn("pending").map((n) => n.kind), ["finished"]);

  const atLimit = finishedWorker(t, { agents: false, record: { parent: PARENT, runId: "r-lim-rep" } });
  const rep = readState().workers["proj:w"];
  assert.deepEqual(runCleanup({ kill: true }, { worker: rep, mode: "never-started", atLimit: true }).killed, ["proj:w"], atLimit.text());
  assert.deepEqual(noticesIn("pending"), []);
});
