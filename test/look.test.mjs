import { fake, folder, STATE_DIR } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { claudeDialog } from "../bin/lib/claude-dialog.mjs";
import { parseArgs } from "../bin/lib/cli.mjs";
import { workerState } from "../bin/lib/foreman.mjs";
import { addHold, listHolds } from "../bin/lib/holds.mjs";
import { lookInMessage, lookOnScreen } from "../bin/lib/look.mjs";
import { CONFIG } from "../bin/lib/config.mjs";
import { noticesIn } from "../bin/lib/notices.mjs";
import { handoff } from "../bin/lib/rotate.mjs";
import { answerCmd, holdCmd, notifyCmd, releaseCmd, sendCmd, sendContinue, waitFor } from "../bin/lib/runtime.mjs";
import { readWorkers, writeState } from "../bin/lib/state.mjs";
import { agentState, assistant, transcript, user } from "./transcripts.mjs";

const rule = "─".repeat(80);
const PLAIN = "I made two mock-ups of the home page.\n\nWhich mock should I build, A or B?";
const MARKED = "Final report: the mocks are ready.\nNEEDS DIRECTION: pick A or B in designs/home.html";
const ORDINARY = "Both work.\n\nShould I use a queue or a cron job?";
const FORM = ["Copilot needs information", "Which color palette do you prefer?", "❯ 1. Calm", "  2. Bold", "↑↓ to navigate · Enter to select"].join("\n");
const PLAIN_FORM = FORM.replace("color palette", "database");
const dialog = (...lines) => [rule, ...lines, " ❯ 1. Yes", "   2. No", " esc to cancel"].join("\n");
const COMMAND = dialog(" Bash command", " Build the design page", "╌".repeat(80), "   npm run build", "╌".repeat(80), " Do you want to proceed?");
const LOOK_DIALOG = dialog(" Direction", " Do you want to go with mock A?");

for (const [what, text] of [
  ["a question that names a mock", PLAIN],
  ["the marker in a final report", MARKED],
  ["the marker after a bullet", "● NEEDS DIRECTION: A, B or C"],
  ["the marker right after Final report:", "● **Final report:** NEEDS DIRECTION on the home page"],
  ["options that name mocks, then a plain question", "Mock A: calm\nMock B: bold\n\nWhich do you prefer?"],
  ["a question that isn't the last line", "Which visual direction do you want?\n\nI recommend the calm one."],
  ["a question the terminal wrapped", "Do you approve the new\nlayout, or should it be denser?"],
  ["a report that waits for a pick", "Final report: PR opened.\n\nThe design is waiting for your approval."],
  ["Claude's yes/no question", LOOK_DIALOG],
]) {
  test(`${what} is a question about the look`, () => assert.ok(lookOnScreen(text, "claude-code")));
}

for (const [what, text] of [
  ["an ordinary question", ORDINARY],
  ["a push gate", "The layout is done and tests pass.\n\nShould I push?"],
  ["mocks in tests", "Should I mock the service in the test?"],
  ["an API design", "Is this API design fine to continue with?"],
  ["looking into something", "Should I look into the flaky test?"],
  ["the marker with none", "Final report: done.\nNEEDS DIRECTION: none"],
  ["a report on an approved look", "Final report: built the design the human approved. PR opened."],
  ["a report that needs no approval", "Final report: done. The design doesn't need your approval."],
  ["the marker in the prompt", "❯ Write a line that starts with\n  NEEDS DIRECTION: what\n● Final report: done"],
  ["an answered form", "● User answered Claude's questions:\n⎿ · Which mock do you want? → A\n● Built it."],
  ["a permission dialog", COMMAND],
  ["a file dialog with its top cut off", dialog(" Do you want to create theme.css?").split("\n").slice(1).join("\n")],
]) {
  test(`${what} is not a question about the look`, () => assert.equal(lookOnScreen(text, "claude-code"), null));
}

test("a message is read whole, without a screen's prompt", () => {
  assert.equal(lookInMessage("> quoted\n\n**NEEDS DIRECTION:** A or B"), "**NEEDS DIRECTION:** A or B");
  assert.equal(lookInMessage(null), null);
});

function session(t, { screen, status = "done", codemaxxing = true, closes = true, autoMerge = false, ...record }) {
  const worktree = folder(t);
  const state = { screen, status, at: null };
  const f = fake(t, (name, args) => {
    if (name === "workmux" && args[0] === "status") {
      return JSON.stringify({ context: { instance: "test" }, agents: [{ worktree: "w", project: "proj", status: state.status, pane_id: "%1", workdir: worktree,
        updated_ts: state.at ?? Math.ceil(f.now() / 1000) + 1 }] });
    }
    if (name === "workmux" && args[0] === "capture") return state.screen;
    if (name === "tmux" && args[0] === "list-panes") return "%9 orch-1\n";
    if (name === "tmux" && args[0] === "send-keys") {
      if (closes) Object.assign(state, { screen: "Final report: done", status: "done" });
      return "";
    }
    if (name === "git" && args.includes("get-url")) return "https://github.com/KKogaa/proj.git";
    if (name === "git" && args.includes("--show-toplevel")) return worktree;
    if (name === "git" && args.includes("--git-common-dir")) return path.join(worktree, ".git");
    if (name === "git" && args.includes("status")) return "";
    if (name === "gh" && args[1] === "view") return JSON.stringify({ headRefName: "feat", autoMergeRequest: autoMerge ? {} : null });
    if (name === "gh" || name === "git") return { status: 1 };
  });
  writeState({ workers: { "proj:w": { name: "w", project: "proj", repo: worktree, path: worktree, branch: "feat", runId: "r1",
    harness: "claude-code", role: "implement", ...(codemaxxing ? { autonomy: "codemaxxing" } : {}), ...record } } });
  const run = (action) => {
    f.output.length = 0;
    return f.exit(action);
  };
  const ledger = () => {
    const file = path.join(STATE_DIR, "orchestrators", `${path.basename(worktree)}.md`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  };
  const release = () => run(() => releaseCmd("feat", { repo: worktree, ...parseArgs(["release", "--human", "--look"]).opts }));
  return { ...f, state, worktree, run, ledger, release, touched: () => f.ran(/^workmux send|^tmux send-keys/) };
}

const WAIT = { interval: "5s", timeout: "1m", json: true, any: true };
const wait = (s) => s.run(() => waitFor("w", WAIT));

for (const [what, options] of [
  ["a plain question", { screen: PLAIN }],
  ["a waiting agent whose question isn't its last line", { screen: "Which mock do you want?\n\nI would take A.", status: "waiting" }],
  ["a report that needs a direction", { screen: MARKED }],
  ["a Copilot question form", { screen: FORM, status: "waiting", harness: "copilot" }],
  ["Claude's yes/no question", { screen: LOOK_DIALOG, status: "waiting" }],
]) {
  test(`wait leaves ${what} about the look to the human and records it once`, (t) => {
    const s = session(t, options);
    assert.equal(wait(s), 2, s.text());
    assert.match(s.text(), /waiting on the human.*(mock|palette|DIRECTION)/i);
    assert.match(s.text(), /release feat --human --look/);
    assert.equal(wait(s), 2, s.text());
    assert.deepEqual(s.touched(), []);
    assert.equal(listHolds().length, 1);
    assert.match(listHolds()[0].reason, /^look not approved: /);
    assert.equal(s.ledger().match(/waiting on the human \(codemaxxing\): proj:w asks about the look/g).length, 1);
  });
}

for (const [what, options] of [
  ["an ordinary question", { screen: ORDINARY }],
  ["a permission dialog", { screen: COMMAND, status: "waiting" }],
  ["an ordinary Copilot form", { screen: PLAIN_FORM, status: "waiting", harness: "copilot" }],
]) {
  test(`wait still answers ${what}`, (t) => {
    const s = session(t, options);
    wait(s);
    assert.ok(s.touched().length, s.text());
    assert.deepEqual(listHolds(), []);
  });
}

test("a question about the look that left the screen is read from the worker's own message", (t) => {
  const s = session(t, { screen: "  - bold headings\n  - more white space" });
  agentState("%1", s.worktree, "s1");
  transcript(s.worktree, "s1", [user("go"), assistant("m1", "NEEDS DIRECTION: calm or bold?\n\n- bold headings\n- more white space")]);
  assert.equal(wait(s), 2, s.text());
  assert.match(s.text(), /calm or bold/);
  assert.deepEqual(s.touched(), []);
});

test("a reviewer on a PR held for the look still finishes its turn", (t) => {
  const s = session(t, { screen: "Final report: reviewed.", role: "review" });
  addHold({ slug: "KKogaa/proj", repo: s.worktree, branch: "feat", reason: "look not approved", until: "human" });
  assert.equal(wait(s), 0, s.text());
});

test("an attended wait records no hold", (t) => {
  const s = session(t, { screen: PLAIN, codemaxxing: false });
  assert.equal(wait(s), 2, s.text());
  assert.deepEqual(listHolds(), []);
});

test("a hold on the PR keeps the runtime from answering a question that doesn't name the look", (t) => {
  const s = session(t, { screen: "Shall I go with A or B?" });
  assert.equal(s.run(() => holdCmd("5", { repo: s.worktree, reason: "look not approved", until: "human" })), 0, s.text());
  assert.equal(wait(s), 2, s.text());
  assert.deepEqual(s.touched(), []);
});

test("a permission dialog is still approved while the look is pending", (t) => {
  const s = session(t, { screen: PLAIN });
  wait(s);
  Object.assign(s.state, { screen: COMMAND, status: "waiting" });
  wait(s);
  assert.equal(s.ran(/^tmux send-keys/).length, 1, s.text());
});

test("send is refused until the human's release, and then goes through", (t) => {
  const s = session(t, { screen: PLAIN });
  const send = () => s.run(() => sendCmd("w", "Build A", WAIT));
  assert.equal(send(), 2, s.text());
  assert.match(s.text(), /not sent: waiting on the human/);
  assert.equal(send(), 2);
  assert.deepEqual(s.touched(), []);
  assert.equal(s.release(), 0, s.text());
  send();
  assert.equal(s.ran(/^workmux send .*Build A/).length, 1, s.text());
});

test("after the release nothing is held again, and the runtime still doesn't answer for the human", (t) => {
  const s = session(t, { screen: PLAIN });
  wait(s);
  s.release();
  assert.equal(wait(s), 2, s.text());
  assert.match(s.text(), /the look was released: send it their answer/);
  assert.deepEqual(listHolds(), []);
  assert.deepEqual(s.touched(), []);
});

test("another question about the look after the answer is held again", (t) => {
  const s = session(t, { screen: PLAIN });
  wait(s);
  s.release();
  s.state.screen = "Which font do you want for the headings?";
  assert.equal(wait(s), 2, s.text());
  assert.equal(listHolds().length, 1);
});

test("the look stays pending when its question has scrolled away", (t) => {
  const s = session(t, { screen: PLAIN });
  wait(s);
  s.state.screen = "Final report: PR opened";
  assert.equal(wait(s), 2, s.text());
  assert.match(s.text(), /Which mock should I build/);
});

test("approve and deny leave Claude's question about the look to the human", (t) => {
  const s = session(t, { screen: LOOK_DIALOG, status: "waiting" });
  const human = claudeDialog(LOOK_DIALOG).id;
  for (const verb of ["approve", "deny"]) {
    assert.equal(s.run(() => answerCmd(verb, "w", WAIT)), 2, s.text());
    assert.equal(s.run(() => answerCmd(verb, "w", { ...WAIT, human })), 2, s.text());
  }
  assert.deepEqual(s.touched(), []);
  s.release();
  assert.equal(s.run(() => answerCmd("approve", "w", WAIT)), 2, s.text());
  s.run(() => answerCmd("approve", "w", { ...WAIT, human }));
  assert.equal(s.touched().length, 1, s.text());
});

test("no automatic text reaches a worker that waits on the look", (t) => {
  const s = session(t, { screen: PLAIN });
  assert.equal(sendContinue(readWorkers()["proj:w"]).code, 2);
  s.run(() => notifyCmd("proj:w", "Fix it, push, then run fleet-merge"));
  assert.equal(process.exitCode, 2);
  process.exitCode = 0;
  assert.deepEqual(s.touched(), []);
});

for (const spawn of [false, true]) {
  test(`handoff${spawn ? " --spawn" : ""} is refused while the look is pending`, (t) => {
    const s = session(t, { screen: PLAIN });
    assert.equal(s.run(() => handoff("w", { json: true, spawn })), 2, s.text());
    assert.match(s.text(), /not handed off: waiting on the human/);
    assert.deepEqual(s.ran(/^workmux add/), []);
  });
}

test("a hold on the look and another human hold on the same PR are released apart", (t) => {
  const s = session(t, { screen: "" });
  const hold = (reason) => addHold({ slug: "KKogaa/proj", repo: s.worktree, pr: 5, reason, until: "human" });
  hold("needs a password");
  hold("look not approved");
  assert.equal(listHolds().length, 2);
  const release = (...flags) => s.run(() => releaseCmd("5", { repo: s.worktree, ...parseArgs(["release", ...flags]).opts }));
  assert.equal(release("--look"), 1);
  assert.equal(release("--human", "--look"), 1, "the password hold is still there");
  assert.deepEqual(listHolds().map((h) => h.reason), ["needs a password"]);
});

for (const [what, screen] of [
  ["the task's own text", "❯ Can you also change the button color on the home page?"],
  ["a question it asks itself", "● Which layout fits best here?"],
]) {
  test(`a working agent isn't held for ${what}`, (t) => {
    const s = session(t, { screen, status: "working" });
    s.run(() => notifyCmd("proj:w", "Rebase on main"));
    assert.ok(s.ran(/^workmux send/).length, s.text());
    assert.deepEqual(listHolds(), []);
  });
}

test("a new look hold turns off an armed auto-merge", (t) => {
  const s = session(t, { screen: PLAIN, pr: 7, autoMerge: true });
  assert.equal(wait(s), 2, s.text());
  assert.equal(s.ran(/^gh pr merge 7 .*--disable-auto/).length, 1);
  assert.match(s.ledger(), /held for the look, but could not turn auto-merge off/);
  wait(s);
  assert.equal(s.ran(/^gh pr merge 7 .*--disable-auto/).length, 1);
});

for (const [what, screen, status, expected] of [
  ["a report that needs a direction", MARKED, "done", "gated"],
  ["a finished report", "Final report: done", "done", "ended"],
  ["a working agent", "● Which layout fits best here?", "working", "running"],
]) {
  test(`foreman sees ${what} as ${expected}`, (t) => {
    const s = session(t, { screen, status });
    const agents = [{ worktree: "w", project: "proj", status, pane_id: "%1", workdir: s.worktree, updated_ts: Math.ceil(s.now() / 1000) + 1 }];
    assert.equal(workerState(readWorkers()["proj:w"], agents).state, expected);
  });
}

test("a new look question records one look notice for the worker's orchestrator", (t) => {
  const saved = CONFIG.finish.notify;
  CONFIG.finish.notify = "on";
  t.after(() => { CONFIG.finish.notify = saved; });
  const s = session(t, { screen: PLAIN, pr: 7, parent: { pane: "%9", orchestrator: "orch-1" } });
  assert.equal(wait(s), 2, s.text());
  assert.equal(wait(s), 2, s.text());
  const pending = noticesIn("pending");
  assert.equal(pending.length, 1);
  assert.deepEqual([pending[0].kind, pending[0].orchestrator, pending[0].pr], ["look", "orch-1", { slug: "KKogaa/proj", number: 7 }]);
  assert.match(pending[0].reason, /mock/);
});

const STATEMENTS = [
  "Final report: plan written.\n\nIt keeps look A and needs no new approval of the design.",
  "Final report: backlog updated.\n\n**#287, #312–#315, #323:** the `blocked` label is gone, and each says that option A is approved and a different design needs a new approval.",
  "Final report: backlog created.\n\n| Order | Story | Priority, size | Waits for |\n|---|---|---|---|\n| 1 | [app#114](url): keep a site's photos off until its owner allows them | P0, S |",
];
const DIRECTION = "Final report: mocks ready.\nNEEDS DIRECTION: pick A, B or C";
const ASKED = "**Waiting on the human:** the six blocked screen stories need approved mocks.";

for (const agent of ["planner", "product-owner"]) {
  test(`a ${agent} isn't held by a statement in its report`, () => {
    for (const text of STATEMENTS) {
      assert.equal(lookOnScreen(text, "claude-code", agent), null, text);
      assert.equal(lookInMessage(text, agent), null, text);
    }
  });

  test(`a ${agent} is still held by a direct question about the look`, () => assert.ok(lookOnScreen(PLAIN, "claude-code", agent)));
}

test("every role that mocks or plans is held by NEEDS DIRECTION, and a designer by a report that waits", () => {
  for (const agent of ["planner", "product-owner", "designer"]) assert.ok(lookOnScreen(DIRECTION, "claude-code", agent), agent);
  assert.ok(lookOnScreen(`Final report: done.\n\n${ASKED}`, "claude-code", "designer"));
  assert.equal(lookOnScreen(STATEMENTS[0], "claude-code", "designer"), null);
});

test("a planner's report about an approved look records no hold", (t) => {
  const s = session(t, { screen: STATEMENTS[0], agent: "planner" });
  assert.equal(wait(s), 0, s.text());
  assert.deepEqual(listHolds(), []);
});

for (const [what, screen] of [
  ["a NEEDS DIRECTION report", "Final report: mocks ready.\nNEEDS DIRECTION: pick A, B or C"],
  ["a report that ends in a question", "Final report: mocks ready.\nNEEDS DIRECTION: should I build mock A or B?"],
]) {
  test(`foreman sees ${what} as ended once the human released it`, (t) => {
    const s = session(t, { screen });
    wait(s);
    s.release();
    const agents = [{ worktree: "w", project: "proj", status: "done", pane_id: "%1", workdir: s.worktree, updated_ts: Math.ceil(s.now() / 1000) + 1 }];
    assert.equal(workerState(readWorkers()["proj:w"], agents).state, "ended");
  });
}

test("a second question under a released NEEDS DIRECTION line holds again", (t) => {
  const s = session(t, { screen: MARKED });
  wait(s);
  s.release();
  s.state.screen = `${MARKED}\n\nAlso, which font for the headings?`;
  assert.equal(wait(s), 2, s.text());
  assert.equal(listHolds().length, 1);
});

test("a designer's wait that says it needs no other work still holds", () => {
  assert.ok(lookOnScreen("Final report: done.\n\nWaiting on your pick of mock A, B or C, it needs no other work.", "claude-code", "designer"));
});
