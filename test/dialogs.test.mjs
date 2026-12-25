// Attended runs never answer a permission dialog on their own; codemaxxing answers within limits.
import { fake, folder } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { answerCmd, handoff, waitFor } from "../bin/lib/runtime.mjs";
import { claudeDialog } from "../bin/lib/claude-dialog.mjs";
import { writeState } from "../bin/lib/state.mjs";

const rule = "─".repeat(80);
// A pane as Claude Code 2.1.348 draws it.
const RISKY = [rule, " Bash command", " Remove the build folder", "╌".repeat(80), "   rm -rf /home/someone/build", "╌".repeat(80),
  " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " esc to cancel"].join("\n");

function session(t, { codemaxxing = false, closes = true, project, orchestratorOn = false } = {}) {
  if (orchestratorOn) {
    process.env.TMUX_PANE = "%9";
    t.after(() => delete process.env.TMUX_PANE);
  }
  const worktree = folder(t);
  let open = true;
  const f = fake(t, (name, args) => {
    if (name === "workmux" && args[0] === "status") {
      return JSON.stringify({ agents: [{ worktree: "w", project: "proj", status: open ? "waiting" : "done", pane_id: "%1",
        workdir: worktree, updated_ts: Math.ceil(f.now() / 1000) + 1 }] });
    }
    if (name === "workmux" && args[0] === "capture") return open ? RISKY : "Finished.";
    if (name === "workmux" && args.join(" ") === "codemaxxing status") return project;
    if (name === "tmux" && args[0] === "send-keys") open = !closes;
    if (name === "tmux" && orchestratorOn && args.at(-1) === "@workmux_orchestrator_codemaxxing") return "1\n";
    if (name === "git" && args.includes("status")) return "";
    if (name === "gh" || name === "git") return { status: 1 };
  });
  writeState({ workers: { "proj:w": { name: "w", project: "proj", repo: worktree, path: worktree, branch: "feat",
    harness: "claude-code", role: "implement", ...(codemaxxing ? { autonomy: "codemaxxing" } : {}) } } });
  return { ...f, keys: () => f.ran(/^tmux send-keys/) };
}

const WAIT = { interval: "5s", timeout: "1m", json: true };

test("the fixture is an open dialog", () => {
  assert.ok(claudeDialog(RISKY));
});

test("an attended wait reports the dialog and presses nothing", (t) => {
  const s = session(t);
  assert.equal(s.exit(() => waitFor("w", WAIT)), 2, s.text());
  assert.deepEqual(s.keys(), []);
});

test("an attended approve of an unsafe dialog is refused without the human's id", (t) => {
  const s = session(t);
  assert.equal(s.exit(() => answerCmd("approve", "w", WAIT)), 2, s.text());
  assert.equal(s.exit(() => answerCmd("approve", "w", { ...WAIT, human: "not-this-one" })), 2);
  assert.deepEqual(s.keys(), []);
});

test("an attended approve with the human's id for this dialog is sent", (t) => {
  const s = session(t);
  s.exit(() => answerCmd("approve", "w", { ...WAIT, human: claudeDialog(RISKY).id }));
  assert.equal(s.keys().length, 1, s.text());
});

test("codemaxxing approves the dialog itself", (t) => {
  const s = session(t, { codemaxxing: true });
  s.exit(() => waitFor("w", WAIT));
  assert.equal(s.keys().length, 1, s.text());
});

test("codemaxxing stops after two keys on a dialog that stays open", (t) => {
  const s = session(t, { codemaxxing: true, closes: false });
  assert.notEqual(s.exit(() => waitFor("w", WAIT)), 0);
  assert.ok(s.keys().length <= 2, `${s.keys().length}`);
});

test("a wrong human id is refused under codemaxxing too", (t) => {
  const s = session(t, { codemaxxing: true });
  assert.equal(s.exit(() => answerCmd("approve", "w", { ...WAIT, human: "not-this-one" })), 2);
  assert.deepEqual(s.keys(), []);
});

const PROJECT_ON = "Codemaxxing is ON for this project (/repo/.workmux.yaml)\n";

test("a project with codemaxxing on leaves an attended worker's dialog to the human", (t) => {
  const s = session(t, { project: PROJECT_ON });
  assert.equal(s.exit(() => waitFor("w", WAIT)), 2, s.text());
  assert.deepEqual(s.keys(), []);
});

test("a project with codemaxxing on hands an attended worker off attended", (t) => {
  const s = session(t, { project: PROJECT_ON });
  assert.equal(s.exit(() => handoff("w", { json: true })), 0, s.text());
  assert.doesNotMatch(s.text(), /codemaxxing/i);
});

test("an orchestrator whose switch is on answers an attended worker's dialog", (t) => {
  const s = session(t, { orchestratorOn: true });
  s.exit(() => waitFor("w", WAIT));
  assert.equal(s.keys().length, 1, s.text());
});

test("an orchestrator whose switch is on hands an attended worker off unattended", (t) => {
  const s = session(t, { orchestratorOn: true });
  s.exit(() => handoff("w", { json: true }));
  assert.match(s.text(), /"autonomy": "codemaxxing"/);
});
