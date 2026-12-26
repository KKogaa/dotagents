// The finish dry run reads the worker, git and GitHub, says one next step and changes nothing.
import { fake, folder, STATE_DIR } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { finishCmd } from "../bin/lib/finish.mjs";
import { addHold } from "../bin/lib/holds.mjs";
import { blockedReason } from "../bin/lib/panes.mjs";
import { readState, writeState } from "../bin/lib/state.mjs";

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
  remoteHead = HEAD, lsRemote, status = "", ghFails = false, others = {}, live = [], fetched = true, prBranch } = {}) {
  const repo = folder(t, "repo-");
  const worktree = folder(t);
  let asked = 0;
  const f = fake(t, (name, args) => {
    const line = args.join(" ");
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
  return { ...f, dryRun };
}

const stateFiles = () => Object.fromEntries(fs.readdirSync(STATE_DIR, { recursive: true })
  .map((name) => path.join(STATE_DIR, name)).filter((p) => fs.statSync(p).isFile()).map((p) => [p, fs.readFileSync(p, "utf8")]));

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
  assert.deepEqual(stateFiles(), before);
  assert.deepEqual(w.calls.map((c) => c.line).filter((line) => !READS.some((re) => re.test(line))), []);
});

test("without --dry-run it exits 1 and says why, before reading anything", (t) => {
  const w = worker(t);
  assert.equal(w.exit(() => finishCmd("w", {})), 1);
  assert.match(w.text(), /can't act on a worker yet/);
  assert.deepEqual(w.ran(/^gh /), []);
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
