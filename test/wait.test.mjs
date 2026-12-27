// wait reports done, needs the human, timed out and gone.
import { fake, folder } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG } from "../bin/lib/config.mjs";
import { addNotice, noticesIn } from "../bin/lib/notices.mjs";
import { agentFor, answerCmd, notifyCmd, resolveWorker, resolveWorktreeOwner, sendCmd, waitFor } from "../bin/lib/runtime.mjs";
import { readWorkers, writeState } from "../bin/lib/state.mjs";

const RULE = "─".repeat(80);
const prompt = (text) => `● ${text}\n\n${RULE}\n❯ \n${RULE}\n  ⏵⏵ auto mode on`;

/** turns(now) is what workmux status shows: null for no agent, "-" for one without a status, else its status. */
function wait(t, turns, { screen = "All set." , pane = prompt(screen), harness = "claude-code", opts = {} } = {}) {
  const worktree = folder(t);
  let polls = 0;
  const f = fake(t, (name, args) => {
    if (name === "workmux" && args[0] === "status") {
      const status = turns(polls++);
      return JSON.stringify({ agents: status ? [{ worktree: "w", project: "proj", status: status === "-" ? null : status, pane_id: "%1",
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

test("wait and send mark pending notices seen for the parent orchestrator, and deliver for anyone else", (t) => {
  const saved = CONFIG.finish.notify;
  CONFIG.finish.notify = "on";
  process.env.TMUX_PANE = "%9";
  t.after(() => {
    CONFIG.finish.notify = saved;
    delete process.env.TMUX_PANE;
  });
  const worktree = folder(t);
  let caller = "orch-1";
  const f = fake(t, (name, args) => {
    if (name === "tmux" && args[0] === "show-options") return caller;
    if (name === "tmux" && args[0] === "list-panes") return "%9 orch-1\n";
    if (name === "workmux" && args[0] === "status") {
      return JSON.stringify({ agents: [
        { worktree: "w", project: "proj", status: "done", pane_id: "%1", workdir: worktree, updated_ts: Math.ceil(f.now() / 1000) + 1 },
        { worktree: "orch", project: "proj", status: "done", pane_id: "%9", workdir: worktree, updated_ts: 1 },
      ] });
    }
    if (name === "workmux" && args[0] === "capture") return prompt("All set.");
    if (name === "workmux" && args[0] === "send" && args[1] === "--help") return "--if-idle";
    if (name === "workmux" && args[0] === "send") return "";
    if (name === "gh" || name === "git") return { status: 1 };
  });
  const w = { name: "w", project: "proj", repo: worktree, path: worktree, branch: "feat", harness: "claude-code", role: "implement", parent: { pane: "%9", orchestrator: "orch-1" } };
  writeState({ workers: { "proj:w": w } });

  addNotice(w, { kind: "parked", reason: "stopped", key: "k1" });
  f.exit(() => waitFor("w", { json: true, interval: "5s", timeout: "1m" }));
  assert.deepEqual([noticesIn("pending").length, noticesIn("seen").length], [0, 1]);

  addNotice(w, { kind: "parked", reason: "stopped again", key: "k2" });
  caller = "orch-2";
  f.exit(() => waitFor("w", { json: true, interval: "5s", timeout: "1m" }));
  assert.deepEqual([noticesIn("pending").length, noticesIn("delivered").length], [0, 1]);
  assert.ok(f.ran(/^workmux send %9/).length);

  addNotice(w, { kind: "parked", reason: "third", key: "k3" });
  caller = "orch-1";
  f.exit(() => sendCmd("w", "go on", { json: true, interval: "5s", timeout: "1m" }));
  assert.deepEqual([noticesIn("pending").length, noticesIn("seen").length], [0, 2]);

  const busyWt = folder(t);
  let statusNow = "working";
  const f2 = fake(t, (name, args) => {
    if (name === "tmux" && args[0] === "show-options") return "orch-1";
    if (name === "workmux" && args[0] === "status") {
      return JSON.stringify({ agents: [{ worktree: "w", project: "proj", status: statusNow, pane_id: "%1", workdir: busyWt, updated_ts: Math.ceil(f2.now() / 1000) + 1 }] });
    }
    if (name === "workmux" && args[0] === "capture") return prompt("Working...");
    if (name === "gh" || name === "git") return { status: 1 };
  });
  const w2 = { name: "w", project: "proj", repo: busyWt, path: busyWt, branch: "feat", harness: "claude-code", role: "implement", parent: { pane: "%9", orchestrator: "orch-1" } };
  writeState({ workers: { "proj:w": w2 } });
  addNotice(w2, { kind: "parked", reason: "wait-timeout", key: "k4" });
  assert.equal(f2.exit(() => waitFor("w", { json: true, interval: "5s", timeout: "10s" })), 5);
  assert.equal(noticesIn("pending").length, 1);

  statusNow = "done";
  writeState({ workers: { "proj:w": { ...w2, gate: { at: 1, hash: "other" } } } });
  assert.equal(f2.exit(() => sendCmd("w", "yes", { json: true, interval: "5s", timeout: "10s" })), 2);
  assert.equal(noticesIn("pending").length, 1);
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

test("a check turn that is waiting on a subagent is waited on like a done one", (t) => {
  const pane = agyPane("Waiting for the reviewer subagent.", [REVIEWER_ROW]);
  const { code, report } = wait(t, () => "check", { pane, harness: "agy", opts: { any: true } });
  assert.equal(code, 5, report.outcome);
  assert.match(report.outcome, /waiting on a subagent/);
  assert.ok(report.waitedSeconds > 0, report.outcome);
});

test("done: agy's subagent row is gone", (t) => {
  const { code, report } = wait(t, () => "done", { pane: agyPane("The review passed."), harness: "agy", opts: { any: true } });
  assert.equal(code, 0, report.outcome);
});

test("needs the human: agy asks above its mode line", (t) => {
  const { code, report } = wait(t, () => "done", { pane: agyPane("Should I push the branch?"), harness: "agy", opts: { any: true } });
  assert.equal(code, 2, report.outcome);
});

for (const opts of [{}, { any: true }, { "first-turn": true }]) {
  const how = Object.keys(opts)[0] ?? "a plain wait";
  test(`a worker that has not reported a turn yet is not done (${how})`, (t) => {
    const starting = wait(t, () => "-", { screen: "Welcome", opts });
    assert.equal(starting.code, 5, starting.report.outcome);
    assert.match(starting.report.outcome, /has not reported a turn yet/);
    const { code, report } = wait(t, (n) => (n < 3 ? "-" : n < 6 ? "working" : "done"), { opts });
    assert.equal(code, 0, report.outcome);
    assert.ok(report.waitedSeconds > 0);
  });
}

test("gone: the agent disappeared mid-turn", (t) => {
  const { code, report } = wait(t, (n) => (n < 2 ? "working" : null));
  assert.equal(code, 6, report.outcome);
  assert.equal(report.status, "gone");
});

test("gone: it never started", (t) => {
  const { code, report } = wait(t, () => null, { opts: { "first-turn": true } });
  assert.equal(code, 6, report.outcome);
});

const AGY_QUOTA_MENU = [
  RULE,
  "Quota limit reached",
  "Your 5-hour third-party quota limit has been reached.",
  "Resets tomorrow at 12:50 AM.",
  "",
  "> Upgrade to Acme Pro",
  "  Not now",
  "",
  "Keyboard: ↑/↓ Navigate · Enter Select · Esc Cancel",
  RULE,
  "? for shortcuts            auto · Claude Opus 5.5 · high",
].join("\n");

function agyMenuWorker(t, { codemaxxing = false, captureSeq, sendExit = 0, status = "check" } = {}) {
  const worktree = folder(t);
  let captures = 0;
  const f = fake(t, (name, args) => {
    if (name === "workmux" && args[0] === "status") {
      return JSON.stringify({ agents: [{ worktree: "w", project: "proj", status, pane_id: "%1",
        workdir: worktree, agent_kind: "agy", updated_ts: Math.ceil(f.now() / 1000) + 1 }] });
    }
    if (name === "workmux" && args[0] === "capture") return captureSeq ? captureSeq(captures++) : AGY_QUOTA_MENU;
    if (name === "workmux" && args[0] === "send") return { status: sendExit };
    if (name === "gh" || name === "git") return { status: 1 };
  });
  writeState({ workers: { "proj:w": { name: "w", project: "proj", repo: worktree, path: worktree, branch: "feat",
    harness: "agy", model: "claude-opus-5-5-high", role: "implement", ...(codemaxxing ? { autonomy: "codemaxxing" } : {}) } } });
  return f;
}

test("agy quota menu: send sends no keys even with --force", (t) => {
  const f = agyMenuWorker(t, { codemaxxing: true });
  assert.equal(f.exit(() => sendCmd("w", "continue", { json: true, force: true })), 4, f.text());
  assert.deepEqual(f.ran(/^(workmux send|tmux send-keys)/), []);
});

test("agy quota menu: send exit 3 sends no keys when the menu opened mid-send", (t) => {
  const f = agyMenuWorker(t, {
    codemaxxing: true,
    sendExit: 3,
    captureSeq: (n) => (n === 0 ? "All set." : AGY_QUOTA_MENU),
  });
  assert.equal(f.exit(() => sendCmd("w", "continue", { json: true })), 4, f.text());
  assert.deepEqual(f.ran(/^tmux send-keys/), []);
});

test("agy quota menu: approve and deny send no keys", (t) => {
  const f = agyMenuWorker(t, { codemaxxing: true });
  assert.equal(f.exit(() => answerCmd("approve", "w", { json: true })), 4, f.text());
  assert.equal(f.exit(() => answerCmd("deny", "w", { json: true })), 4, f.text());
  assert.deepEqual(f.ran(/^(workmux send|tmux send-keys)/), []);
});

test("agy quota menu: codemaxxing auto-answer sends no keys", (t) => {
  const f = agyMenuWorker(t, { codemaxxing: true });
  assert.equal(f.exit(() => waitFor("w", { json: true, interval: "5s", timeout: "1m", any: true })), 4, f.text());
  assert.deepEqual(f.ran(/^(workmux send|tmux send-keys)/), []);
});

test("agy quota menu: rate-limit retry sends no keys when the menu appears before continue", (t) => {
  const f = agyMenuWorker(t, {
    codemaxxing: true,
    captureSeq: (n) => (n === 0 ? "HTTP 429 too many requests" : AGY_QUOTA_MENU),
  });
  assert.equal(f.exit(() => waitFor("w", { json: true, interval: "5s", timeout: "1m", any: true, "retry-rate-limit": true, backoff: "5s", "max-retries": 1 })), 4, f.text());
  assert.deepEqual(f.ran(/^(workmux send|tmux send-keys)/), []);
});

test("agy quota menu: wait settles as usage limit even when status is working", (t) => {
  const f = agyMenuWorker(t, { codemaxxing: true, status: "working" });
  assert.equal(f.exit(() => waitFor("w", { json: true, interval: "5s", timeout: "1m", any: true })), 4, f.text());
  assert.deepEqual(f.ran(/^(workmux send|tmux send-keys)/), []);
});

test("agy quota menu: notify sends no keys", (t) => {
  const f = agyMenuWorker(t);
  process.exitCode = undefined;
  notifyCmd("proj:w", "PR failed");
  assert.equal(process.exitCode, 4, f.text());
  assert.deepEqual(f.ran(/^(workmux send|tmux send-keys)/), []);
  process.exitCode = undefined;
});

const agentIn = (worktree, a) => ({ worktree, project: "proj", status: "done", agent_kind: "claude", ...a });

function shared(t, agents) {
  const worktree = folder(t);
  const f = fake(t, (name, args) => (name === "workmux" && args[0] === "status" ? JSON.stringify({ agents }) : ""));
  writeState({ workers: { "proj:w": { name: "w", project: "proj", repo: worktree, path: worktree, branch: "feat",
    harness: "claude-code", role: "implement" } } });
  return f;
}

test("agentFor finds a worker's own agent when another one shares its worktree", () => {
  const w = { name: "w", project: "proj" };
  const own = agentIn("w", { name: "proj:w", pane_id: "%2" });
  const other = agentIn("w", { name: "proj:lead", pane_id: "%1" });
  assert.equal(agentFor(w, [other, own]), own);
  assert.equal(agentFor(w, [agentIn("w", { pane_id: "%1" }), agentIn("w", { pane_id: "%2" })])?.pane_id, "%1");
});

test("agentFor still finds an agent known by its pane ID once it has a name", () => {
  const named = agentIn("main", { name: "proj:lead", pane_id: "%5" });
  assert.equal(agentFor({ name: "main", project: "proj", address: "%5" }, [named]), named);
});

test("agentFor gives nothing for an agent that ended, not its neighbour", () => {
  const w = { name: "main", project: "proj", address: "proj:lead-a" };
  assert.equal(agentFor(w, [agentIn("main", { name: "proj:lead-b", pane_id: "%2" })]), undefined);
});

const LEADS = [agentIn("main", { name: "proj:lead-a", pane_id: "%1" }), agentIn("main", { name: "proj:lead-b", pane_id: "%2" })];

test("notify reaches one of two agents in a worktree by name or pane ID", (t) => {
  const f = shared(t, LEADS);
  notifyCmd("proj:lead-b", "PR failed");
  notifyCmd("%1", "PR failed");
  assert.deepEqual(f.ran(/^workmux send/).map((c) => c.args[1]), ["proj:lead-b", "proj:lead-a"]);
  assert.equal(process.exitCode, 0);
  process.exitCode = undefined;
});

test("notify sends nothing for a worktree with two agents and names them", (t) => {
  const f = shared(t, LEADS);
  notifyCmd("proj:main", "PR failed");
  const code = process.exitCode;
  process.exitCode = undefined;
  assert.equal(code, 1);
  assert.deepEqual(f.ran(/^workmux send/), []);
  assert.match(f.text(), /ambiguous; use one of: proj:lead-a, proj:lead-b/);
});

test("a worktree with two agents is ambiguous and the error names them", (t) => {
  const f = shared(t, [agentIn("main", { pane_id: "%1" }), LEADS[1]]);
  assert.equal(f.exit(() => resolveWorker("proj:main")), 1);
  assert.match(f.text(), /ambiguous; use one of: %1, proj:lead-b/);
});

test("a recorded worker's pane ID gives the worker", (t) => {
  shared(t, [...LEADS, agentIn("w", { name: "proj:w", pane_id: "%3" })]);
  assert.equal(resolveWorker("%3").role, "implement");
});

test("notify by pane ID reaches that agent, not the recorded worker of its worktree", (t) => {
  const f = shared(t, [agentIn("w", { pane_id: "%1" }), agentIn("w", { pane_id: "%2" })]);
  notifyCmd("%1", "PR failed");
  notifyCmd("%2", "PR failed");
  process.exitCode = undefined;
  assert.deepEqual(f.ran(/^workmux send/).map((c) => c.args[1]), ["%1", "%2"]);
});

test("a command on the whole worktree refuses an agent that shares it", (t) => {
  const f = shared(t, LEADS);
  assert.equal(f.exit(() => resolveWorktreeOwner("proj:lead-a")), 1);
  assert.match(f.text(), /shares its worktree with other agents \(proj:lead-a, proj:lead-b\)/);
});

test("a command on the whole worktree refuses an agent left there after the recorded worker ended", (t) => {
  const f = shared(t, [agentIn("w", { name: "proj:w/2", pane_id: "%2" }), agentIn("w", { name: "proj:w/3", pane_id: "%3" })]);
  assert.equal(f.exit(() => resolveWorktreeOwner("proj:w/2")), 1);
  assert.match(f.text(), /shares its worktree with other agents/);
});
