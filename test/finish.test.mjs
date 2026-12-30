// finish reads the worker, git and GitHub and takes one next step; its dry run only says which.
import { fake, folder, STATE_DIR } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG } from "../bin/lib/config.mjs";
import { finishCmd } from "../bin/lib/finish.mjs";
import { addHold, listHolds } from "../bin/lib/holds.mjs";
import { releaseCmd } from "../bin/lib/runtime.mjs";
import { addNotice, noticesIn } from "../bin/lib/notices.mjs";
import { blockedReason } from "../bin/lib/panes.mjs";
import { readState, workerLock, writeState } from "../bin/lib/state.mjs";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const SLUG = "KKogaa/proj";
const REPORT = `Ready to merge
<!-- dotagents-review verdict=ready commit=${HEAD} blocker=0 important=0 suggestion=0 -->
<sub>reviewed by the dotagents reviewer</sub>`;
const PR = { number: 7, state: "OPEN", isDraft: false, headRefOid: HEAD, headRefName: "feat", mergeable: "MERGEABLE",
  statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
  reviews: [{ state: "COMMENTED", authorAssociation: "OWNER", body: REPORT, submittedAt: "2026-01-01T00:00:00Z" }], comments: [] };
const ON = "⚡ Codemaxxing is ON for this project (/repo/.workmux.yaml)\n";
const OFF = "Codemaxxing is OFF for this project (not set)\n";
const DONE = { status: "done", updated_ts: 1 };

function worker(t, { reads = [DONE], codemaxxing = ON, screen = "Final report: PR opened", pr = PR, record = {}, local = "feat",
  remoteHead = HEAD, lsRemote, status = "", ghFails = false, others = {}, live = [], fetched = true, prBranch, respond = () => {} } = {}) {
  const repo = folder(t, "repo-");
  const worktree = folder(t);
  let asked = 0;
  const f = fake(t, (name, args) => {
    const own = respond(name, args);
    if (own !== undefined) return own;
    const line = args.join(" ");
    if (name === "worker-cli") return JSON.stringify({ worker: "proj:new" });
    if (name === "workmux" && line === "codemaxxing status") return codemaxxing;
    if (name === "workmux" && args[0] === "status") {
      const agent = reads[Math.min(asked++, reads.length - 1)];
      if (agent === "fails") return { status: 1 };
      return JSON.stringify({ agents: agent ? [{ worktree: "w", project: "proj", pane_id: "%1", workdir: worktree, ...agent }, ...live] : live });
    }
    if (name === "workmux" && args[0] === "capture") return screen;
    if (name === "git") {
      if (line.includes("get-url")) return `https://github.com/${SLUG}.git`;
      if (line.includes("--abbrev-ref")) return local;
      if (line.endsWith("rev-parse HEAD")) return HEAD;
      if (line.includes(" status --porcelain")) return status;
      if (line.includes("rev-list --count")) return "1";
      if (line.includes("ls-remote")) return lsRemote ?? (remoteHead ? `${remoteHead}\t${args.at(-1)}\n` : "");
      if (line.includes("--is-ancestor")) return { status: args.at(-1) === args.at(-2) ? 0 : 1 };
      if (line.includes("cat-file")) return fetched ? "" : { status: 1 };
      if (line.includes(" show ")) return { status: 1 };
      if (line.includes(" diff ")) return "a.js";
    }
    if (name === "gh") {
      if (args[0] === "auth") return "token";
      if (ghFails) return { status: 1 };
      if (args[1] === "view") return JSON.stringify(pr);
      if (args[1] === "list") return JSON.stringify(pr && (!prBranch || args.includes(prBranch)) ? [pr] : []);
    }
  });
  writeState({ workers: { "proj:w": { name: "w", project: "proj", repo, path: worktree, branch: "feat", base: "origin/main",
    harness: "claude-code", role: "implement", autonomy: "codemaxxing", ...record },
    ...Object.fromEntries(Object.entries(others).map(([key, other]) => [key, { repo, ...other }])) } });
  const dryRun = (opts = {}) => {
    const code = f.exit(() => finishCmd("w", { "dry-run": true, json: true, ...opts }));
    assert.equal(code, 0, f.text());
    return opts.json === false ? f.text() : JSON.parse(f.text());
  };
  const finish = (opts = {}) => {
    f.output.length = 0;
    const code = f.exit(() => finishCmd("w", { json: true, ...opts }));
    return { code, ...JSON.parse(f.text()) };
  };
  return { ...f, dryRun, finish, sends: () => f.ran(/^workmux send/), started: () => f.ran(/^worker-cli/), entry: () => readState().finishes?.["proj:w"] };
}

const stateFiles = () => Object.fromEntries(fs.readdirSync(STATE_DIR, { recursive: true })
  .map((name) => path.join(STATE_DIR, name)).filter((p) => fs.statSync(p).isFile()).map((p) => [p, fs.readFileSync(p, "utf8")]));

const FINISH_LOG = path.join(STATE_DIR, "finish.jsonl");

const READS = [
  /^workmux (status|capture|codemaxxing status)/,
  /^git -C \S+ (remote get-url|rev-parse|status|rev-list|ls-remote|merge-base|cat-file|show|symbolic-ref)/,
  /^gh (auth token|pr view|pr list)/,
  /^tmux (display-message|show-options)/,
];

test("a passed PR prints the state, one next step and the facts, and changes nothing", (t) => {
  const w = worker(t);
  const before = stateFiles();
  const text = w.dryRun({ json: false });
  assert.match(text, /^state: passed$/m);
  assert.equal(text.match(/^step: /gm).length, 1);
  assert.match(text, new RegExp(`^why: run fleet-merge 7 --head ${HEAD}`, "m"));
  assert.match(text, /^ {2}review: .*"verdict":"ready"/m);
  const { [FINISH_LOG]: log, ...after } = stateFiles();
  assert.deepEqual(after, before);
  assert.equal(JSON.parse(log).step, "merge");
  assert.deepEqual(w.calls.map((c) => c.line).filter((line) => !READS.some((re) => re.test(line))), []);
});

test("codemaxxing off now does nothing, whatever the worker's record says", (t) => {
  const w = worker(t, { codemaxxing: OFF });
  const { step, facts } = w.dryRun();
  assert.deepEqual([step, facts.autonomy], ["none", "attended"]);
  assert.deepEqual(w.ran(/^gh |workmux status/), []);
});

for (const [what, second] of [
  ["its status", { ...DONE, status: "working" }],
  ["only its time", { ...DONE, updated_ts: 2 }],
  ["to gone", null],
]) {
  test(`a status that changes ${what} between the two reads does nothing`, (t) => {
    const w = worker(t, { reads: [DONE, second] });
    const start = w.now();
    assert.equal(w.dryRun().step, "none");
    assert.ok(w.now() - start >= 20_000);
    assert.deepEqual(w.ran(/^gh /), []);
  });
}

for (const [what, options, turn] of [
  ["a working agent", { reads: [{ ...DONE, status: "working" }] }, "working"],
  ["a question", { screen: "Which one should I use, A or B?" }, "gate"],
  ["a closed window", { reads: [null] }, "gone"],
]) {
  test(`${what} is read as ${turn}`, (t) => assert.equal(worker(t, options).dryRun().facts.turn, turn));
}

test("a Blocked: line in the report parks the worker with its reason", (t) => {
  const { step, why } = worker(t, { screen: "Final report: stopped\nBlocked: the push was refused" }).dryRun();
  assert.deepEqual([step, why], ["park", "the push was refused"]);
});

test("a Blocked: line answered by a later prompt no longer parks the worker", (t) => {
  const screen = "Final report: stopped\nBlocked: the push was refused\n\n❯ push it now\n● Pushed.";
  assert.equal(worker(t, { screen }).dryRun().step, "merge");
  assert.equal(blockedReason("Final report: done\nBlocked: none"), null);
  assert.equal(blockedReason("Final report: a\nBlocked: no login\n❯ go on\nBlocked: the push was refused"), "the push was refused");
  assert.equal(blockedReason("Final report: a\n❯ go on\nFinal report: b\nBlocked: no login"), "no login");
});

for (const [what, options] of [
  ["GitHub", { ghFails: true }],
  ["origin", { lsRemote: { status: 128 } }],
  ["git status", { status: { status: 128 } }],
  ["a remote commit that isn't fetched", { remoteHead: OTHER, pr: null, fetched: false }],
  ["workmux on its third read", { reads: [DONE, DONE, "fails"] }],
  ["a PR on another commit than origin's branch", { pr: { ...PR, headRefOid: OTHER } }],
]) {
  test(`${what} unreadable or out of step does nothing`, (t) => {
    const { state, step } = worker(t, options).dryRun();
    assert.deepEqual([state, step], ["unreadable", "none"]);
  });
}

test("a branch with no copy on origin is unpushed, an unknown remote commit has diverged", (t) => {
  assert.equal(worker(t, { remoteHead: null, pr: null }).dryRun().state, "unpushed commits");
  assert.equal(worker(t, { remoteHead: OTHER, pr: null }).dryRun().state, "wrong branch");
});

test("a worker started with --pr is compared with the PR's branch, not its local name", (t) => {
  const w = worker(t, { record: { pr: 7, branch: "pr-7", base: null }, local: "pr-7" });
  assert.equal(w.dryRun().step, "merge");
  assert.match(w.ran(/ls-remote/)[0].line, /refs\/heads\/feat$/);
});

test("a review that says ready with an Important finding left is not passed", (t) => {
  const reviews = [{ ...PR.reviews[0], body: REPORT.replace("important=0", "important=1") }];
  assert.equal(worker(t, { pr: { ...PR, reviews } }).dryRun().step, "rework");
});

test("a handoff worker's PR is the one on the branch it pushes to", (t) => {
  const record = { branch: "feat-handoff-1", base: "feat", pushTo: "feat" };
  const handoff = { record, local: "feat-handoff-1", prBranch: "feat" };
  const pushed = worker(t, handoff);
  assert.equal(pushed.dryRun().step, "merge");
  assert.match(pushed.ran(/rev-list --count/)[0].line, /origin\/develop\.\./);
  const unpushed = worker(t, { ...handoff, remoteHead: OTHER, pr: { ...PR, headRefOid: OTHER } }).dryRun();
  assert.equal(unpushed.facts.git.pushTo, "feat");
});

test("a hold on the first worker's branch stops the merge of its replacement's PR", (t) => {
  const record = { branch: "feat-handoff-1", base: "feat", pushTo: "feat" };
  const w = worker(t, { record, local: "feat-handoff-1", pr: { ...PR, headRefName: "feat-handoff-1" }, prBranch: "feat-handoff-1" });
  addHold({ slug: SLUG, repo: "/repo", pr: null, branch: "feat", reason: "live job", until: "human" });
  const held = w.dryRun();
  assert.notEqual(held.step, "merge");
  assert.match(JSON.stringify(held.facts.holds), /live job/);
});

test("a PR merged with later commits on top still holds the worker's commit", (t) => {
  const pr = { ...PR, state: "MERGED", headRefOid: OTHER, commits: [{ oid: HEAD }, { oid: OTHER }] };
  assert.equal(worker(t, { pr, remoteHead: null }).dryRun().state, "merged");
});

test("commits a fixer pushed on top of the worker's are not a divergence", (t) => {
  const pr = { ...PR, headRefOid: OTHER, commits: [{ oid: HEAD }, { oid: OTHER }] };
  assert.equal(worker(t, { pr, remoteHead: OTHER, fetched: false }).dryRun().state, "not reviewed");
});

const REVIEWER = { role: "review", pr: 7, branch: "pr-7" };
const author = { name: "author", project: "proj", role: "implement", branch: "feat" };

test("a reviewer points at the worker that owns its PR, or is cleaned up when none does", (t) => {
  assert.match(worker(t, { record: REVIEWER, others: { "proj:author": author } }).dryRun().why, /finish for proj:author/);
  const elsewhere = { ...author, repo: "/other" };
  assert.equal(worker(t, { record: REVIEWER, others: { "proj:author": elsewhere } }).dryRun().step, "cleanup");
});

test("a reviewer finds the replacement that opened the PR from its own branch", (t) => {
  const replacement = { ...author, branch: "feat-handoff-1", pushTo: "feat" };
  const pr = { ...PR, headRefName: "feat-handoff-1" };
  assert.match(worker(t, { record: REVIEWER, pr, others: { "proj:author": replacement } }).dryRun().why, /finish for proj:author/);
});

test("a reviewer is not sent to a worker that was handed off", (t) => {
  const others = { "proj:next": { ...author, name: "next", branch: "feat-handoff-1", pushTo: "feat" }, "proj:author": author };
  const w = worker(t, { record: REVIEWER, others });
  writeState({ ...readState(), handoffs: { "proj:author": { to: "proj:next", step: "confirmed" } } });
  assert.match(w.dryRun().why, /finish for proj:next/);
});

test("a replacement is compared with the base of the worker it continues", (t) => {
  const record = { branch: "feat-handoff-1", pushTo: "feat", continues: "proj:old", base: "origin/release" };
  const w = worker(t, { record, local: "feat-handoff-1" });
  w.dryRun();
  assert.match(w.ran(/rev-list --count/)[0].line, /release/);
});

test("a live reviewer worker on the PR is waited for", (t) => {
  const step = (status) => worker(t, { pr: { ...PR, reviews: [] }, others: { "proj:r": { ...REVIEWER, name: "r", project: "proj" } },
    live: [{ worktree: "r", project: "proj", status }] }).dryRun().step;
  assert.equal(step("working"), "none");
  assert.equal(step("done"), "ask");
});

test("a worker already handed off gets no next step", (t) => {
  const w = worker(t);
  writeState({ ...readState(), handoffs: { "proj:w": { to: "proj:w-handoff-1", step: "closed" } } });
  const r = w.dryRun();
  assert.equal(r.step, "none");
  assert.match(JSON.stringify(r), /handed off to proj:w-handoff-1/);
});

const PUSH_IT = 'Both commits are done.\n\nJust tell me "push it" and I\'ll open the PR.';
const unpushed = () => ({ screen: PUSH_IT, remoteHead: null, reads: [DONE], pr: { ...PR, state: "MERGED", headRefOid: OTHER } });
const nextTurn = (options, at) => options.reads.push({ ...DONE, updated_ts: at });

test("a worker that waits for \"push it\" is told once per turn, and after two turns finish pushes it", (t) => {
  const options = unpushed();
  const w = worker(t, options);
  const first = w.finish();
  assert.deepEqual([first.code, first.step, first.taken], [0, "ask", true], w.text());
  assert.match(w.sends()[0].line, /push this branch to feat, open the PR, get the review/);
  assert.equal(w.finish().step, "none");
  assert.equal(w.sends().length, 1);
  nextTurn(options, 2);
  assert.equal(w.finish().step, "ask");
  nextTurn(options, 3);
  const third = w.finish();
  assert.deepEqual([third.code, third.step, third.taken], [0, "push", true]);
  assert.equal(w.sends().length, 2);
  assert.equal(w.finish().step, "none");
  assert.deepEqual(w.ran(/^git (push|.* commit )/).map((c) => c.line), ["git push origin HEAD:refs/heads/feat"]);
});

test("ask tells a non-planner worker to publish the review on the PR for its head commit", (t) => {
  const w = worker(t, { pr: { ...PR, reviews: [], comments: [] } });
  const r = w.finish();
  assert.deepEqual([r.code, r.step, r.taken], [0, "ask", true], w.text());
  const msg = w.sends()[0].line;
  assert.match(msg, /publish it on the PR for its current head commit/i);
  assert.match(msg, /COMMENT, never approve/);
  assert.match(msg, /<!-- dotagents-review \.\.\. -->/);
  assert.match(msg, /<sub>reviewed by the dotagents reviewer<\/sub>/);
  assert.match(msg, /only in chat does not count/i);
  assert.match(msg, /already done, publish it/i);
});

function abandoned(t, options = {}) {
  const now = { head: HEAD, status: " M a.js\0?? notes.md\0", remote: null, pr: null, subjects: ["feat: x"] };
  const w = worker(t, { reads: [null], ...options, respond: (name, args) => {
    const line = args.join(" ");
    if (name === "workmux" && args[0] === "list") return "[]";
    if (name === "git") {
      if (line.endsWith("rev-parse HEAD")) return now.head;
      if (line.includes(" status --porcelain")) return now.status;
      if (line.includes("ls-remote")) return now.remote ? `${now.remote}\tref\n` : "";
      if (line.includes(" log ")) return now.subjects.join("\n");
      if (line.includes(" commit ")) {
        Object.assign(now, { head: OTHER, status: "?? notes.md\0" });
        now.subjects.push(args[args.indexOf("-m") + 1]);
      }
      if (line.startsWith("push ")) now.remote = now.head;
    }
    if (name === "gh" && args[1] === "list") return JSON.stringify(now.pr ? [now.pr] : []);
    if (name === "gh" && args[1] === "view") return JSON.stringify(now.pr);
    if (name === "gh" && args[1] === "create") now.pr = { ...PR, headRefOid: now.head, isDraft: args.includes("--draft"), reviews: [] };
  } });
  return { ...w, now, writes: () => w.ran(/^git (push|.*commit )|^gh pr create|^worker-cli/).map((c) => c.line) };
}

const developer = { name: "pr-7-rework-abc", project: "proj", role: "implement", branch: "pr-7", pr: 7 };
const start = (others) => writeState({ ...readState(), workers: { ...readState().workers, ...others } });

test("a gone agent's work is committed, pushed and opened as a draft that one developer is started on", (t) => {
  const w = abandoned(t);
  assert.deepEqual([1, 2, 3, 4].map(() => w.finish()).map((r) => [r.step, r.taken]), [["commit", true], ["push", true], ["open-pr", true], ["rework", true]], w.text());
  assert.equal(w.writes().length, 4);
  assert.equal(w.now.pr.isDraft, true);
  assert.match(w.started()[0].line, /^worker-cli spawn developer --pr 7 .*--name pr-7-rework-.*mark it ready/);
  start({ "proj:pr-7-rework-abc": { ...developer, repo: readState().workers["proj:w"].repo } });
  assert.deepEqual([w.finish().state, w.finish().step], ["replaced", "none"]);
  assert.equal(w.writes().length, 4);
});

test("a dry run of a fallback, or codemaxxing off, changes nothing", (t) => {
  const dry = abandoned(t);
  const before = stateFiles();
  assert.equal(dry.dryRun().step, "commit");
  const { [FINISH_LOG]: _, ...after } = stateFiles();
  assert.deepEqual([dry.writes(), after], [[], before]);
  const off = abandoned(t, { codemaxxing: OFF });
  assert.equal(off.finish().step, "none");
  assert.deepEqual(off.writes(), []);
});

test("an agent that is back before the commit keeps its work", (t) => {
  const w = abandoned(t, { reads: [null, null, null, { status: null }] });
  assert.match(w.finish().why, /its agent is back/);
  assert.deepEqual(w.writes(), []);
});

test("a commit that keeps failing is tried twice, then parked", (t) => {
  const w = worker(t, { reads: [null], status: " M a.js\0", respond: (name, args) => {
    if (name === "workmux" && args[0] === "list") return "[]";
    if (name === "git" && args.includes("commit")) return { status: 1, stderr: "lint failed" };
  } });
  assert.deepEqual([1, 2, 3].map(() => w.finish()).map((r) => [r.code, r.step]), [[1, "commit"], [1, "commit"], [0, "park"]]);
  assert.equal(w.ran(/^git .*commit /).length, 2);
});

test("a branch that would push to a default one is parked, also when only origin says it is the default", (t) => {
  const respond = (name, args) => (args.includes("symbolic-ref") ? "origin/trunk\n" : undefined);
  for (const pushTo of ["main", "trunk"]) {
    const w = worker(t, { reads: [null], record: { pushTo, base: "develop" }, remoteHead: null, pr: null, respond });
    const r = w.finish();
    assert.deepEqual([r.step, r.why], ["park", `it would push to the default branch ${pushTo}`]);
    assert.deepEqual(w.ran(/^git push/), []);
  }
});

test("the text finish sends does not read as the worker's own report", (t) => {
  const w = worker(t, unpushed());
  w.finish();
  const sent = w.sends()[0].args.at(-1);
  for (const width of [40, 60, 80, 100]) {
    const wrapped = sent.replace(new RegExp(`(.{1,${width}})( |$)`, "g"), "$1\n  ").trim();
    assert.equal(blockedReason(`❯ ${wrapped}\n● On it.`), null, `${width}`);
  }
});

test("a send that fails exits 1 and may be tried again on the same turn, twice in all", (t) => {
  const w = worker(t, { ...unpushed(), respond: (name, args) => (name === "workmux" && args[0] === "send" ? { status: 1, stderr: "no pane" } : undefined) });
  const first = w.finish();
  assert.deepEqual([first.code, first.taken], [1, false]);
  assert.match(first.note, /no pane/);
  assert.equal(w.finish().code, 1);
  assert.equal(w.finish().step, "push");
});

test("codemaxxing turned off while the facts were read takes no step", (t) => {
  let gh = 0;
  const w = worker(t, { ...unpushed(), respond: (name, args) => {
    if (name === "gh") gh++;
    if (gh && args.join(" ") === "codemaxxing status") return OFF;
  } });
  const r = w.finish();
  assert.deepEqual([r.step, r.taken], ["none", false]);
  assert.match(r.why, /turned off/);
  assert.deepEqual(w.sends(), []);
});

test("a turn that changes while the facts were read takes no step", (t) => {
  const w = worker(t, { ...unpushed(), reads: [DONE, DONE, DONE, { ...DONE, updated_ts: 2 }] });
  assert.match(w.finish().why, /its turn changed/);
  assert.deepEqual(w.sends(), []);
});

test("the default branch and a diverged branch are parked, never pushed", (t) => {
  for (const options of [{ local: "main" }, { remoteHead: OTHER, pr: null }]) {
    const w = worker(t, options);
    const r = w.finish();
    assert.deepEqual([r.step, r.taken], ["park", true]);
    assert.deepEqual(w.ran(/^git .* push |^workmux send|^worker-cli|^fleet-merge/), []);
  }
});

test("a worker another command has locked is left alone", (t) => {
  const w = worker(t);
  const unlock = workerLock("proj:w");
  const r = w.finish();
  unlock();
  assert.deepEqual([r.code, r.state, r.step], [0, "busy", "none"]);
  assert.deepEqual(w.ran(/^(gh|fleet-merge) /), []);
  assert.equal(w.finish().step, "merge");
});

const red = { ...PR, statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] };
const withEntry = (w, entry) => writeState({ ...readState(), finishes: { "proj:w": { head: HEAD, turnId: null, step: null, tries: {}, actions: 0, parked: null, ...entry } } });

test("a step tried too often parks the worker until --retry", (t) => {
  const w = worker(t, { pr: red });
  withEntry(w, { tries: { rework: 2 }, actions: 2 });
  assert.match(w.finish().why, /rework was tried 2 times/);
  assert.equal(w.entry().parked.head, HEAD);
  assert.deepEqual([w.finish().state, w.finish().step], ["parked", "none"]);
  assert.deepEqual(w.sends(), []);
  const again = w.finish({ retry: true });
  assert.deepEqual([again.step, again.taken], ["rework", true]);
  assert.deepEqual([w.entry().parked, w.entry().tries], [null, { rework: 1 }]);
});

test("a new commit gives new tries but not new steps in all", (t) => {
  const w = worker(t, { pr: red });
  withEntry(w, { head: OTHER, tries: { rework: 2 }, actions: 3, parked: { why: "tried", head: OTHER } });
  assert.equal(w.finish().step, "rework");
  withEntry(w, { head: OTHER, actions: 12 });
  assert.match(w.finish().why, /finish took 12 steps/);
  assert.equal(w.sends().length, 1);
});

test("a dry run saves no try, and --retry with it changes nothing", (t) => {
  const w = worker(t, { pr: red });
  withEntry(w, { tries: { rework: 2 }, parked: { why: "tried", head: HEAD } });
  const before = w.entry();
  assert.equal(w.dryRun({ retry: true }).step, "rework");
  assert.deepEqual(w.entry(), before);
});

const removable = (name, args) => {
  if (name === "fleet-merge") {
    writeState({ ...readState(), merges: { [`${SLUG}#7`]: { status: "armed", head: HEAD, slug: SLUG, pr: 7, mode: "watch", updatedAt: new Date(Date.now()).toISOString() } } });
    return "armed #7\n";
  }
  if (name === "workmux" && args[0] === "list") return "[]";
};

test("a passed PR is handed to fleet-merge at its reviewed head and the worker is removed", (t) => {
  const w = worker(t, { respond: removable });
  const r = w.finish();
  assert.deepEqual([r.step, r.taken], ["merge", true], JSON.stringify(r));
  assert.deepEqual(w.ran(/^fleet-merge/)[0].args, ["7", "--head", HEAD]);
  assert.equal(w.ran(/^workmux remove/).length, 1, r.note);
  assert.match(w.ran(/^workmux remove/)[0].line, /--keep-branch/);
});

test("a check worker with a passed PR is merged and removed like a done one", (t) => {
  const w = worker(t, { respond: removable, reads: [CHECK], screen: QUOTING });
  const r = w.finish();
  assert.deepEqual([r.step, r.taken], ["merge", true], JSON.stringify(r));
  assert.equal(w.ran(/^workmux remove/).length, 1, r.note);
});

test("a fleet-merge that refuses keeps the worker and says why", (t) => {
  const w = worker(t, { respond: (name) => (name === "fleet-merge" ? { status: 1, stderr: "#7 is held\nmore" } : undefined) });
  const r = w.finish();
  assert.deepEqual([r.code, r.taken], [1, false]);
  assert.match(r.note, /#7 is held$/);
  assert.deepEqual(w.ran(/^workmux remove/), []);
});

const inRepo = (slug) => (name, args) => (name === "git" && args.includes("get-url") ? `https://github.com/${slug}.git` : removable(name, args));

test("a passed PR in someone else's repo is left for a person and never reaches fleet-merge", (t) => {
  const w = worker(t, { respond: inRepo("acme/proj") });
  const r = w.finish();
  assert.deepEqual([r.step, r.taken], ["stop", true], JSON.stringify(r));
  assert.deepEqual(w.ran(/^fleet-merge/), []);
  assert.equal(w.ran(/^workmux remove/).length, 1, r.note);
});

const PARENT = { pane: "%9", orchestrator: "id-1" };
const orchestrated = (name, args) => {
  if (name === "tmux" && args.at(-1) === "@workmux_orchestrator") return "id-1\n";
};

for (const [what, pr, agent, prompt] of [
  ["no review", { ...PR, reviews: [] }, "reviewer", /^Review PR #7 /],
  ["red CI", red, "developer", /red CI/],
]) {
  test(`a gone worker whose PR has ${what} gets a ${agent} under the same orchestrator`, (t) => {
    const w = worker(t, { reads: [null], pr, record: { parent: PARENT }, respond: orchestrated });
    const r = w.finish();
    assert.equal(r.taken, true, JSON.stringify(r));
    const [{ args, opts }] = w.started();
    assert.deepEqual(args.slice(0, 4), ["spawn", agent, "--pr", "7"]);
    assert.equal(opts.env.GH_TOKEN, "token");
    assert.equal(args[args.indexOf("--parent") + 1], "%9,id-1");
    assert.match(args[args.indexOf("--prompt") + 1], prompt);
  });
}

test("a PR stuck after 3 reviews is handed off, with the worker unlocked for it", (t) => {
  const reviews = [1, 2, 3].map((n) => ({ ...PR.reviews[0], body: REPORT.replace("verdict=ready", "verdict=blockers"), submittedAt: `2026-01-0${n}T00:00:00Z` }));
  let free;
  const w = worker(t, { pr: { ...PR, reviews }, respond: (name) => {
    if (name !== "worker-cli") return;
    const unlock = workerLock("proj:w");
    free = Boolean(unlock);
    unlock?.();
    return "{}";
  } });
  const r = w.finish();
  assert.deepEqual([r.step, r.taken, free], ["handoff", true, true], JSON.stringify(r));
  assert.deepEqual(w.started()[0].args.slice(0, 4), ["handoff", "proj:w", "--agent", "hard"]);
  assert.equal(w.started()[0].opts.env.GH_TOKEN, "token");
});

function finishedReviewer(t, respond) {
  const others = { "proj:author": { ...author, autonomy: "codemaxxing", harness: "claude-code" } };
  const w = worker(t, { record: REVIEWER, others, respond });
  writeState({ ...readState(), workers: { ...readState().workers, "proj:author": { ...readState().workers["proj:author"], path: readState().workers["proj:w"].path } } });
  return w;
}

test("a finished reviewer whose PR's owner could not take its step stays, and says why", (t) => {
  const w = finishedReviewer(t, (name, args) => (name === "fleet-merge" ? { status: 1, stderr: "#7 is held" } : removable(name, args)));
  const r = w.finish();
  assert.deepEqual([r.code, r.step, r.taken], [1, "finish-owner", false]);
  assert.match(r.note, /^proj:author: merge .*#7 is held/);
  assert.deepEqual(w.ran(/^workmux remove/), []);
});

test("a finished reviewer takes the next step of its PR's owner, then is removed", (t) => {
  const w = finishedReviewer(t, removable);
  const r = w.finish();
  assert.equal(r.step, "finish-owner");
  assert.match(r.note, /^proj:author: merge /, JSON.stringify(r));
  assert.equal(w.ran(/^fleet-merge/).length, 1);
  assert.ok(w.ran(/^workmux remove w/).length, r.note);
});

test("a gone worker whose PR another worker is on is left alone", (t) => {
  const others = { "proj:next": { name: "next", project: "proj", role: "implement", branch: "pr-7", pr: 7 } };
  const w = worker(t, { reads: [null], pr: red, others, live: [{ worktree: "next", project: "proj", status: "working" }] });
  const r = w.finish();
  assert.deepEqual([r.state, r.step], ["replaced", "none"]);
  assert.deepEqual(w.started(), []);
});

test("a fork's PR from a branch named like ours is not the worker's", (t) => {
  const r = worker(t, { pr: { ...PR, isCrossRepository: true } }).dryRun();
  assert.deepEqual([r.state, r.facts.pr], ["no open PR", null]);
});

test("agy's open quota menu is a usage limit even while the status says working", (t) => {
  const rule = "─".repeat(60);
  const screen = ["● Working on demo-task", rule, "Quota limit reached", "Resets tomorrow at 12:50 AM.", "", "> Upgrade to Acme Pro", "  Not now", "",
    "Keyboard: ↑/↓ Navigate · Enter Select · Esc Cancel", rule, "? for shortcuts            auto · Some Model · high"].join("\n");
  const r = worker(t, { record: { harness: "agy" }, screen, reads: [{ ...DONE, status: "working" }] }).dryRun();
  assert.deepEqual([r.facts.turn, r.step], ["limit", "rotate"]);
});

const CHECK = { ...DONE, status: "check", detail: "It now ignores quota and usage limit wording." };
const QUOTING = ["● Final report: PR opened.", "", "  It now ignores quota and usage limit wording."].join("\n");

test("a check worker whose final report quotes limit words is finished like any ended turn", (t) => {
  const r = worker(t, { reads: [CHECK], screen: QUOTING }).dryRun();
  assert.deepEqual([r.facts.turn, r.facts.reported, r.step], ["ended", true, "merge"], JSON.stringify(r));
});

test("a check worker at the harness's own limit line is at a usage limit", (t) => {
  const r = worker(t, { record: { harness: "claude-code" }, reads: [CHECK], screen: "● You've hit your 5-hour limit · resets 6:10pm" }).dryRun();
  assert.deepEqual([r.facts.turn, r.step], ["limit", "rotate"], JSON.stringify(r));
});

const LOOK_QUESTION = "Which mock should I build, A or B?";
const STEPS = /^(git .*(push|commit)|gh pr (create|merge|ready)|fleet-merge|worker-cli|workmux (send|remove|add))/;
const holdLook = (over = {}) => addHold({ slug: SLUG, repo: "/repo", pr: null, branch: "feat", reason: "look not approved", until: "human", ...over });

test("finish leaves a question about the look to the human and holds the branch", (t) => {
  const w = worker(t, { screen: LOOK_QUESTION });
  const r = w.finish();
  assert.deepEqual([r.code, r.step, r.taken], [0, "none", false], JSON.stringify(r));
  assert.match(r.why, /only the human approves the look.*Which mock/);
  assert.equal(listHolds().length, 1);
  assert.equal(w.finish().step, "none");
  assert.equal(listHolds().length, 1);
  assert.deepEqual(w.ran(STEPS), []);
});

test("a dry run names the question about the look and saves nothing", (t) => {
  const w = worker(t, { screen: LOOK_QUESTION });
  assert.equal(w.dryRun().step, "none");
  assert.deepEqual(listHolds(), []);
});

for (const [what, options] of [
  ["a passed PR", {}],
  ["unpushed commits", { remoteHead: null, pr: null }],
  ["unpushed commits of a gone agent", { reads: [null], remoteHead: null, pr: null }],
  ["uncommitted work of a gone agent", { reads: [null], status: " M a.js\0", pr: null }],
  ["a branch with no PR and a gone agent", { reads: [null], pr: null }],
  ["a usage limit", { screen: "● You've hit your 5-hour limit · resets 6:10pm" }],
  ["a rate limit", { screen: "HTTP 429 too many requests" }],
  ["a subagent whose result never came", { screen: "Opened PR #7. Waiting for the reviewer subagent." }],
  ["an ordinary question", { screen: "Which one should I use, A or B?" }],
]) {
  test(`finish does nothing for ${what} while the look is held`, (t) => {
    const w = worker(t, options);
    holdLook();
    const r = w.finish();
    assert.deepEqual([r.code, r.step, r.taken], [0, "none", false], JSON.stringify(r));
    assert.match(r.why, /only the human approves the look/);
    assert.deepEqual(w.ran(STEPS), []);
  });
}

test("a look hold on the PR's number stops finish too", (t) => {
  const w = worker(t);
  holdLook({ pr: 7, branch: null });
  assert.equal(w.finish().step, "none");
  assert.deepEqual(w.ran(STEPS), []);
});

test("a hold until the human for another reason stops the merge and nothing before it", (t) => {
  const reason = "needs a password";
  const w = worker(t, unpushed());
  holdLook({ reason });
  assert.equal(w.finish().step, "ask");
  const passed = worker(t);
  holdLook({ reason });
  assert.equal(passed.finish().step, "none");
  assert.deepEqual(passed.ran(/^fleet-merge/), []);
});

test("a worker that has not reported a turn yet is not finished", (t) => {
  assert.equal(worker(t, { reads: [{ ...DONE, status: null }], screen: "" }).dryRun().facts.turn, "working");
});

for (const [what, screen, step, sent] of [
  ["a question", "Which one should I use, A or B?", "answer", /Proceed with your recommended option/],
  ["a transient rate limit", "HTTP 429 too many requests", "continue", /Continue where you left off/],
  ["a subagent whose result never came", "Opened PR #7. Waiting for the reviewer subagent.", "none", /Collect the pending subagent result/],
]) {
  test(`a worker stopped at ${what} is told to go on, once per turn`, (t) => {
    const w = worker(t, { screen });
    const r = w.finish();
    assert.deepEqual([r.code, r.step, r.taken], [0, step, true], JSON.stringify(r));
    assert.equal(w.finish().taken, false);
    assert.equal(w.sends().length, 1);
    assert.match(w.sends()[0].line, sent);
  });
}

test("a finished reviewer whose PR's owner is locked by another command stays, and it costs no try", (t) => {
  const w = finishedReviewer(t, removable);
  const unlock = workerLock("proj:author");
  for (let i = 0; i <= CONFIG.finish.max_tries; i++) {
    const r = w.finish();
    assert.deepEqual([r.code, r.step, r.taken], [0, "finish-owner", false]);
    assert.match(r.note, /^proj:author: none \(another fleet-worker command is on it\)/);
  }
  unlock();
  assert.deepEqual(w.ran(/^(workmux remove|fleet-merge)/), []);
  assert.equal(w.finish().taken, true);
});

test("a question finish can't answer parks the worker", (t) => {
  const w = worker(t, { screen: "Which one should I use, A or B?", respond: (name, args) => (name === "workmux" && args[0] === "send" ? { status: 1, stderr: "no pane" } : undefined) });
  const r = w.finish();
  assert.deepEqual([r.code, r.step, r.taken], [0, "park", true], JSON.stringify(r));
  assert.equal(w.entry().parked.why, r.why);
  assert.deepEqual([w.finish().state, w.sends().length], ["parked", 1]);
});

const logged = () => (fs.existsSync(FINISH_LOG) ? fs.readFileSync(FINISH_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);

function automatic(t, w, mode, opts, env = {}) {
  CONFIG.finish.mode = mode;
  Object.assign(process.env, { WORKMUX_WORKTREE: readState().workers["proj:w"].path, WORKMUX_TURN: "tmux:default:%1:1", ...env });
  t.after(() => {
    CONFIG.finish.mode = "dry-run";
    delete process.env.WORKMUX_WORKTREE;
    delete process.env.WORKMUX_TURN;
    delete process.env.WORKMUX_ORCHESTRATOR;
  });
  return w.exit(() => finishCmd(undefined, opts));
}

function withNotice(t, respond = () => {}) {
  CONFIG.finish.notify = "on";
  t.after(() => { CONFIG.finish.notify = "dry-run"; });
  const w = worker(t, { pr: red, respond: (name, args) => {
    if (name === "tmux" && args[0] === "list-panes") return "%9 orch-1\n";
    if (name === "workmux" && args.join(" ") === "send --help") return "--if-idle";
    return respond(name, args);
  }, live: [{ worktree: "main", project: "proj", pane_id: "%9", ...DONE }] });
  addNotice({ ...readState().workers["proj:w"], parent: { pane: "%9", orchestrator: "orch-1" } }, { kind: "limit", key: "a" });
  return { ...w, notices: () => w.ran(/^workmux send %9 --if-idle/).length };
}

test("finish.notify is dry-run unless the config says otherwise", () => assert.equal(CONFIG.finish.notify, "dry-run"));

for (const flag of ["hook", "all"]) {
  test(`--${flag} delivers notices after its steps, and --dry-run doesn't`, (t) => {
    const w = withNotice(t);
    automatic(t, w, "on", { [flag]: true, "dry-run": true });
    assert.deepEqual([w.notices(), noticesIn("pending").length], [0, 1]);
    assert.equal(automatic(t, w, "on", { [flag]: true }), 0, w.text());
    assert.equal(w.notices(), 1);
    assert.match(w.sends().at(-1).line, /^workmux send %9/);
    assert.equal(logged().at(-1).taken, true);
  });
}

test("a failed step still delivers notices before exit 1", (t) => {
  const w = withNotice(t, (name, args) => {
    if (name === "workmux" && args[0] === "capture") throw new Error("no such pane");
  });
  assert.equal(automatic(t, w, "on", { all: true }), 1, w.text());
  assert.equal(w.notices(), 1);
});

test("a notice that can't be delivered never fails finish", (t) => {
  const w = withNotice(t);
  CONFIG.finish.notify = "On";
  assert.equal(automatic(t, w, "on", { hook: true }), 0, w.text());
  assert.match(w.text(), /warning: notices not delivered: finish\.notify "On"/);
});

test("--hook for an orchestrator only delivers, even in a worker's folder", (t) => {
  const w = withNotice(t);
  assert.equal(automatic(t, w, "on", { hook: true }, { WORKMUX_ORCHESTRATOR: "orch-1" }), 0, w.text());
  assert.deepEqual([w.notices(), w.sends().filter((c) => c.args[1] !== "%9" && c.args[1] !== "--help").length], [1, 0]);
  assert.deepEqual([logged(), w.entry(), w.ran(/^gh /)], [[], undefined, []]);
});

test("finish.mode is dry-run unless the config says otherwise", () => assert.equal(CONFIG.finish.mode, "dry-run"));

for (const [flag, trigger] of [["hook", "hook"], ["all", "sweep"]]) {
  test(`--${flag} in dry-run only reads, and logs the step it would take`, (t) => {
    const w = worker(t, { pr: red });
    const before = stateFiles();
    assert.equal(automatic(t, w, "dry-run", { [flag]: true }), 0, w.text());
    const { [FINISH_LOG]: log, ...after } = stateFiles();
    assert.deepEqual(after, before);
    assert.deepEqual(logged().map((r) => [r.worker, r.trigger, r.dryRun, r.step, r.taken]), [["proj:w", trigger, true, "rework", false]]);
    assert.deepEqual(w.calls.map((c) => c.line).filter((line) => !READS.some((re) => re.test(line))), []);
    assert.match(w.text(), /^finish proj:w: PR needs work: rework \(dry run, not taken\)/);
  });

  test(`--${flag} takes the step when finish.mode is on, and --dry-run still doesn't`, (t) => {
    const w = worker(t, { pr: red });
    automatic(t, w, "on", { [flag]: true, "dry-run": true });
    assert.equal(w.sends().length, 0);
    assert.equal(automatic(t, w, "on", { [flag]: true }), 0, w.text());
    assert.equal(w.sends().length, 1);
    assert.equal(logged().at(-1).taken, true);
  });

  test(`--${flag} does nothing when finish.mode is off or not a mode`, (t) => {
    const w = worker(t, { pr: red });
    assert.equal(automatic(t, w, "off", { [flag]: true }), 0);
    assert.equal(automatic(t, w, "On", { [flag]: true }), 1);
    assert.match(w.text(), /finish\.mode "On" is not off, dry-run or on/);
    assert.deepEqual([w.calls, logged()], [[], []]);
  });
}

test("a typed finish acts whatever finish.mode says", (t) => {
  const w = worker(t, { pr: red });
  CONFIG.finish.mode = "off";
  t.after(() => { CONFIG.finish.mode = "dry-run"; });
  assert.equal(w.finish().taken, true);
});

function exclude(t, value) {
  const saved = CONFIG.finish.exclude;
  CONFIG.finish.exclude = value;
  t.after(() => { CONFIG.finish.exclude = saved; });
}

const worktreeOf = () => readState().workers["proj:w"].path;

test("finish.exclude is empty unless the config says otherwise", () => assert.deepEqual(CONFIG.finish.exclude, []));

for (const [name, opts] of [["typed", null], ["--hook", { hook: true }], ["--all", { all: true }]]) {
  test(`a ${name} finish leaves an excluded worktree alone and reads nothing for it`, (t) => {
    const w = worker(t, { pr: red });
    exclude(t, [worktreeOf()]);
    const result = opts ? (automatic(t, w, "on", opts), logged().at(-1)) : w.finish({ retry: true });
    assert.deepEqual([result.state, result.step, result.taken], ["out of scope", "none", false]);
    assert.match(result.why, /finish\.exclude/);
    assert.equal(w.entry(), undefined);
    assert.deepEqual(w.calls.map((c) => c.line).filter((line) => !/^workmux (status|codemaxxing status)/.test(line)), []);
  });
}

test("finish.exclude compares real paths and allows a leading ~", (t) => {
  const w = worker(t, { pr: red });
  const link = path.join(os.homedir(), "excluded-link");
  fs.symlinkSync(worktreeOf(), link);
  t.after(() => fs.rmSync(link));
  exclude(t, ["~/excluded-link/"]);
  assert.equal(w.dryRun().state, "out of scope");
  exclude(t, [`${worktreeOf()}-2`, path.dirname(worktreeOf())]);
  w.output.length = 0;
  assert.equal(w.dryRun().step, "rework");
});

for (const value of [null, "/a", [1]]) {
  test(`finish.exclude set to ${JSON.stringify(value)} does nothing`, (t) => {
    const w = worker(t, { pr: red });
    exclude(t, value);
    for (const opts of [{ hook: true }, { all: true }]) assert.equal(automatic(t, w, "on", opts), 1);
    assert.equal(w.exit(() => finishCmd("w", {})), 1);
    assert.match(w.text(), /finish\.exclude is not an array/);
    assert.deepEqual([w.calls, logged()], [[], []]);
  });
}

test("--hook finds the worker from a folder inside its worktree and logs workmux's turn", (t) => {
  const w = worker(t);
  const inside = path.join(readState().workers["proj:w"].path, "src");
  automatic(t, w, "dry-run", { hook: true }, { WORKMUX_WORKTREE: inside });
  assert.deepEqual(logged().map((r) => [r.worker, r.turn]), [["proj:w", "tmux:default:%1:1"]]);
});

test("--hook ignores a folder no current worker has, and fails outside workmux", (t) => {
  const w = worker(t);
  const { path: worktree } = readState().workers["proj:w"];
  for (const folder of [`${worktree}-2`, "/elsewhere"]) {
    assert.equal(automatic(t, w, "on", { hook: true }, { WORKMUX_WORKTREE: folder }), 0);
  }
  assert.deepEqual([w.calls, logged()], [[], []]);
  assert.equal(automatic(t, w, "on", { hook: true }, { WORKMUX_WORKTREE: "" }), 1);
});

test("--hook exits 0 when another command has the worker", (t) => {
  const w = worker(t);
  const unlock = workerLock("proj:w");
  assert.equal(automatic(t, w, "on", { hook: true }), 0);
  unlock();
  assert.deepEqual(logged().map((r) => r.state), ["busy"]);
});

test("--all with an unreadable workmux status does nothing, and says so in the log", (t) => {
  const w = worker(t, { reads: ["fails"] });
  assert.equal(automatic(t, w, "on", { all: true }), 0);
  assert.deepEqual(w.calls.map((c) => c.line), ["workmux status --json --all"]);
  assert.deepEqual(logged().map((r) => [r.worker, r.state, r.step]), [[null, "unreadable", "none"]]);
});

test("--all arms the passed PR of a worker whose agent is gone", (t) => {
  const w = worker(t, { reads: [null], respond: removable });
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(w.ran(/^fleet-merge 7 --head/).length, 1);
});

test("--all skips a worker whose worktree is gone", (t) => {
  const w = worker(t, { record: { path: "/gone/w" } });
  assert.equal(automatic(t, w, "on", { all: true }), 0);
  assert.deepEqual(logged(), []);
});

test("--all skips attended, pruned and handed-off workers", (t) => {
  const attended = worker(t, { codemaxxing: OFF });
  automatic(t, attended, "on", { all: true });
  assert.deepEqual(logged(), []);
  const w = worker(t, { record: { pruned: { at: "2026-01-01T00:00:00Z" } }, others: { "proj:old": { name: "old", project: "proj" } } });
  writeState({ ...readState(), handoffs: { "proj:old": { to: "proj:w", step: "closed" } } });
  automatic(t, w, "on", { all: true });
  assert.deepEqual(logged(), []);
});

test("--all goes on after a worker that fails, and exits 1", (t) => {
  const bad = { name: "bad", project: "proj", path: "/", role: "implement", branch: "other", harness: "claude-code" };
  const w = worker(t, { pr: red, others: { "proj:bad": bad }, respond: (name, args) => {
    if (name === "workmux" && args[0] === "capture" && args.includes("proj:bad")) throw new Error("no such pane");
  }, live: [{ worktree: "bad", project: "proj", ...DONE }] });
  const { "proj:w": good, ...rest } = readState().workers;
  writeState({ ...readState(), workers: { ...rest, "proj:w": good } });
  assert.equal(automatic(t, w, "on", { all: true }), 1);
  assert.deepEqual(logged().map((r) => [r.worker, r.state, r.taken]), [["proj:bad", "error", false], ["proj:w", "PR needs work", true]]);
  assert.match(logged()[0].why, /no such pane/);
});

test("finish takes one of a worker, --hook and --all, and --retry only with a worker", (t) => {
  const w = worker(t);
  assert.equal(w.exit(() => finishCmd(undefined, {})), 1);
  assert.equal(w.exit(() => finishCmd("w", { all: true })), 1);
  assert.equal(w.exit(() => finishCmd(undefined, { hook: true, all: true })), 1);
  assert.equal(automatic(t, w, "on", { all: true, retry: true }), 1);
  assert.deepEqual(w.calls, []);
});

const ledgerLines = (w) => {
  const file = path.join(STATE_DIR, "orchestrators", `${path.basename(readState().workers["proj:w"].repo)}.md`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
};

test("an unchanged parked worker is not logged again on sweeps or hooks", (t) => {
  const w = worker(t, { screen: "Final report: stopped\nBlocked: the push was refused" });
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.deepEqual(logged().map((r) => [r.state, r.step, r.taken]), [["blocked", "park", true]]);
  assert.equal(ledgerLines(w).length, 1);

  w.output.length = 0;
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(w.text(), "");
  assert.equal(logged().length, 1);
  assert.equal(ledgerLines(w).length, 1);

  w.output.length = 0;
  assert.equal(automatic(t, w, "on", { all: true, json: true }), 0, w.text());
  assert.deepEqual(JSON.parse(w.text()).map((r) => [r.worker, r.state, r.step]), [["proj:w", "parked", "none"]]);
  assert.equal(logged().length, 1);
  assert.equal(ledgerLines(w).length, 1);

  w.output.length = 0;
  assert.equal(automatic(t, w, "on", { hook: true }), 0, w.text());
  assert.equal(w.text(), "");
  assert.equal(logged().length, 1);
  assert.equal(ledgerLines(w).length, 1);

  const typed = w.finish();
  assert.deepEqual([typed.code, typed.state, typed.step], [0, "parked", "none"]);
  assert.equal(typed.quiet, undefined);
  assert.equal(logged().length, 1);
});

test("a parked worker logs once when pre-existing without logged key, and wakes on new commit, --retry, or changed cause", (t) => {
  const w = worker(t, { pr: red });
  withEntry(w, { tries: { rework: 2 }, parked: { why: "old cause", head: HEAD } });
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(logged().length, 1);
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(logged().length, 1);

  withEntry(w, { ...w.entry(), parked: { ...w.entry().parked, why: "new cause" } });
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(logged().length, 2);
  assert.match(logged().at(-1).why, /new cause/);
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(logged().length, 2);

  withEntry(w, { head: OTHER, tries: { rework: 2 }, actions: 2, parked: { why: "new cause", head: OTHER, logged: `${OTHER}\nnew cause` } });
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(logged().length, 3);
  assert.equal(logged().at(-1).step, "rework");

  withEntry(w, { tries: { rework: 2 }, parked: { why: "tried", head: HEAD, logged: `${HEAD}\ntried` } });
  assert.equal(w.finish({ retry: true }).step, "rework");
  assert.equal(logged().length, 4);
});

test("a wrapped Blocked: line keeps the whole reason and ignores refused steps that did not stop the work", (t) => {
  const nonBlocking = [
    "Final report: done",
    "Blocked: board claim 99 was refused because #99 is labelled blocked; I didn't retry it, and it didn't stop the",
    "work.",
  ].join("\n");
  assert.equal(blockedReason(nonBlocking), null);
  assert.equal(worker(t, { screen: nonBlocking }).dryRun().step, "merge");

  const blocking = [
    "Final report: stopped",
    "Blocked: publishing the review was refused by a deny rule; I didn't retry it, so PR #42 has no",
    "review published.",
    "Checks: green",
  ].join("\n");
  const expected = "publishing the review was refused by a deny rule; I didn't retry it, so PR #42 has no review published.";
  assert.equal(blockedReason(blocking), expected);
  const { step, why } = worker(t, { screen: blocking }).dryRun();
  assert.deepEqual([step, why], ["park", expected]);
});

const notifyOn = (t) => {
  const saved = CONFIG.finish.notify;
  CONFIG.finish.notify = "on";
  t.after(() => { CONFIG.finish.notify = saved; });
};

const PARENT_REC = { parent: { pane: "%9", orchestrator: "orch-1" }, runId: "run-1" };

test("parking records one notice across sweeps and a second after --retry", (t) => {
  notifyOn(t);
  const w = worker(t, {
    screen: "Final report: stopped\nBlocked: the push was refused",
    record: PARENT_REC,
    respond: (name, args) => (name === "tmux" && args[0] === "list-panes" ? "%9 orch-1\n" : undefined),
  });
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.equal(automatic(t, w, "on", { all: true }), 0, w.text());
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.orchestrator, n.pr]), [["parked", "orch-1", null]]);

  assert.equal(w.finish({ retry: true }).step, "park");
  assert.equal(noticesIn("pending").filter((n) => n.kind === "parked").length, 2);
});

test("a closed PR records closed instead of parked, and a plain turn end records nothing", (t) => {
  notifyOn(t);
  const plain = worker(t, { pr: red, record: PARENT_REC });
  assert.equal(plain.finish().step, "rework");
  assert.deepEqual(noticesIn("pending"), []);

  const w = worker(t, { pr: { ...PR, state: "CLOSED" }, record: PARENT_REC });
  const r = w.finish();
  assert.deepEqual([r.state, r.step, r.taken], ["PR closed", "park", true]);
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.pr]), [["closed", { slug: SLUG, number: 7 }]]);
  addNotice({ ...readState().workers["proj:w"] }, { kind: "closed", pr: { slug: SLUG, number: 7 }, reason: "dup", key: `${SLUG}#7:closed` });
  assert.equal(noticesIn("pending").length, 1);
});

test("held records a notice only for a hold until the human", (t) => {
  notifyOn(t);
  const order = worker(t, { record: PARENT_REC });
  addHold({ slug: SLUG, repo: "/repo", pr: 7, reason: "merge order", until: 4 });
  assert.equal(order.finish().state, "held");
  assert.deepEqual(noticesIn("pending"), []);

  const human = worker(t, { record: PARENT_REC });
  addHold({ slug: SLUG, repo: "/repo", pr: 7, reason: "live job", until: "human" });
  assert.equal(human.finish().state, "held");
  assert.equal(human.finish().state, "held");
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.pr, n.orchestrator]), [["held", { slug: SLUG, number: 7 }, "orch-1"]]);
  assert.match(noticesIn("pending")[0].reason, /live job/);
});

test("a finish-started reviewer or developer carries the worker's parent, and finish-owner emits no finished notice", (t) => {
  notifyOn(t);
  const rev = worker(t, { pr: { ...PR, reviews: [] }, record: { ...PARENT_REC, role: "implement" }, reads: [null] });
  assert.equal(rev.finish().step, "review");
  const args = rev.started()[0].args;
  assert.equal(args[args.indexOf("--parent") + 1], "%9,orch-1");
  assert.deepEqual(noticesIn("pending"), []);

  const owned = finishedReviewer(t, removable);
  const state = readState();
  state.workers["proj:w"].parent = PARENT_REC.parent;
  writeState(state);
  assert.equal(owned.finish().step, "finish-owner");
  assert.deepEqual(noticesIn("pending").filter((n) => n.kind === "finished"), []);
});

for (const [what, screen] of [
  ["a NEEDS DIRECTION report", "Final report: mocks ready.\nNEEDS DIRECTION: pick A, B or C"],
  ["a report that ends in a question", "Final report: mocks ready.\nNEEDS DIRECTION: should I build mock A or B?"],
]) {
  test(`after the human's release, ${what} no longer blocks finish; a different one holds again`, (t) => {
    let shown = screen;
    const s = worker(t, { pr: null, record: { agent: "designer", runId: "r1" }, respond: (name, args) => {
      if (name === "workmux" && args[0] === "capture") return shown;
      if (name === "git" && args.includes("rev-list")) return "0";
      return name === "git" && args.includes("--show-toplevel") ? args[1] : undefined;
    } });
    assert.equal(s.finish().state, "waiting on the look");
    const repo = listHolds()[0].repo;
    const release = () => s.exit(() => releaseCmd("feat", { repo, human: true, look: true }));
    assert.equal(release(), 0, s.text());
    assert.deepEqual(listHolds(), []);
    const after = () => {
      s.output.length = 0;
      return s.dryRun();
    };
    assert.equal(after().step, "cleanup", s.text());
    assert.equal(release(), 1, "nothing is left to release");
    shown = "Final report: new mocks.\nNEEDS DIRECTION: calm or bold?";
    assert.equal(after().state, "waiting on the look");
    assert.equal(s.finish().state, "waiting on the look");
    assert.equal(listHolds().length, 1);
  });
}
