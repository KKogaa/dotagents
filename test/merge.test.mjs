// fleet-merge never merges with failing or missing checks or a changed head commit, and never shows the token.
import { fake, folder, STATE_DIR } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readRows } from "../bin/lib/finding-kinds.mjs";
import { CONFIG } from "../bin/lib/config.mjs";
import { addHold } from "../bin/lib/holds.mjs";
import { merge, mergeWatch } from "../bin/lib/merge.mjs";
import { addNotice, noticesIn } from "../bin/lib/notices.mjs";
import { readState, writeState } from "../bin/lib/state.mjs";

const SLUG = "KKogaa/proj";
const KEY = `${SLUG}#5`;
const HEAD = "a".repeat(40);
const TOKEN = "ghp_FAKEsecretTHATmustNEVERprint";
const GREEN = [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }];
const RED = [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
const RUNNING = [{ name: "test", status: "IN_PROGRESS" }];
const view = (over) => ({ number: 5, state: "OPEN", isDraft: false, headRefOid: HEAD, headRefName: "feat", baseRefName: "main",
  mergeable: "MERGEABLE", autoMergeRequest: null, statusCheckRollup: GREEN, ...over });

function github(t, { pr = {}, repo = {}, required = [], slug = SLUG, actions = true, ref = HEAD, workers = [], notify = 0 } = {}) {
  const dir = folder(t);
  const f = fake(t, (name, args) => {
    if (name === "git" && args.includes("--show-toplevel")) return dir;
    if (name === "git" && args.includes("--git-common-dir")) return `${dir}/.git`;
    if (name === "git" && args.includes("get-url")) return `https://github.com/${slug}.git`;
    if (name === "worker-cli" && args[0] === "notify") return { status: notify };
    if (name === "worker-cli") return args[0] === "list" ? JSON.stringify(workers.map((w) => ({ repo: dir, ...w }))) : JSON.stringify({ autonomy: "attended" });
    if (name !== "gh") return;
    if (args[0] === "auth") return TOKEN;
    if (args[1] === "view") return JSON.stringify(view(typeof pr === "function" ? pr() : pr));
    if (args.at(-1).includes("/pulls/5/reviews")) return JSON.stringify([pr.reviews || []]);
    if (/\/(pulls|issues)\/5\/comments/.test(args.at(-1))) return JSON.stringify([[]]);
    if (args[1].includes("/git/ref/heads/")) return JSON.stringify({ object: { sha: ref } });
    if (args[1].endsWith("/actions/permissions")) return JSON.stringify({ enabled: actions });
    if (args[1].includes("/branches/")) return JSON.stringify({ protection: { required_status_checks: { contexts: required } } });
    if (args[1] === `repos/${slug}`) return JSON.stringify(repo);
  });
  return { ...f, dir, merges: () => f.ran(/^gh pr merge(?!.*--disable-auto)/) };
}

function armed(dir, over = {}, now = Date.now()) {
  writeState({ merges: { [KEY]: { slug: SLUG, pr: 5, head: HEAD, repo: dir, worker: null, autonomy: "attended", mode: "watch",
    token: "t1", log: "log", pid: null, status: "armed", armedAt: new Date(now).toISOString(), ...over } } });
}

function watch(f, over) {
  armed(f.dir, over, f.now());
  f.exit(() => mergeWatch(KEY, "t1"));
  return readState().merges[KEY];
}

for (const [what, options] of [
  ["red checks", { pr: { statusCheckRollup: RED } }],
  ["a draft", { pr: { isDraft: true } }],
  ["a conflict", { pr: { mergeable: "CONFLICTING" } }],
  ["a closed PR", { pr: { state: "CLOSED" } }],
  ["someone else's repo", { slug: "acme/proj" }],
]) {
  test(`merge refuses ${what} and arms nothing`, (t) => {
    const f = github(t, options);
    assert.equal(f.exit(() => merge("5", { repo: f.dir })), 1, f.text());
    assert.deepEqual(f.merges(), []);
    assert.deepEqual(f.ran(/run-shell/), []);
  });
}

for (const [what, head, code] of [["the PR's head", HEAD, 0], ["another commit", "b".repeat(40), 1], ["no value", undefined, 1]]) {
  test(`merge --head with ${what} ${code ? "refuses and arms nothing" : "arms the merge"}`, (t) => {
    const f = github(t);
    assert.equal(f.exit(() => merge("5", { repo: f.dir, head })), code, f.text());
    assert.equal(f.ran(/run-shell/).length, code ? 0 : 1);
    assert.equal(readState().merges?.[KEY]?.head, code ? undefined : HEAD);
  });
}

test("the worker told about a PR is the replacement that pushes to its branch, not the one it continues", (t) => {
  const old = { name: "old", project: "proj", branch: "feat", path: "/gone/old" };
  const f = github(t, { workers: [old, { ...old, name: "new", branch: "feat-handoff-1", pushTo: "feat", path: "/gone/new" }] });
  writeState({ workers: { "proj:new": {} }, handoffs: { "proj:old": { to: "proj:new", step: "confirmed" } } });
  assert.equal(f.exit(() => merge("5", { repo: f.dir })), 0, f.text());
  assert.equal(readState().merges[KEY].worker, "proj:new");
});

const PARENT = { pane: "%9", orchestrator: "id-1" };

test("the worker told about a PR is not its reviewer, nor ours with the same branch name as a fork's", (t) => {
  const reviewer = { name: "r", project: "proj", role: "review", branch: "pr-5", pr: 5, path: "/gone/r" };
  const own = { name: "own", project: "proj", role: "implement", branch: "feat", path: "/gone/own", parent: PARENT };
  const armedFor = (pr) => {
    const f = github(t, { pr, workers: [reviewer, own] });
    assert.equal(f.exit(() => merge("5", { repo: f.dir })), 0, f.text());
    return readState().merges[KEY];
  };
  assert.deepEqual([armedFor({}).worker, armedFor({}).parent], ["proj:own", PARENT]);
  assert.equal(armedFor({ isCrossRepository: true }).worker, null);
});

test("a fixer belongs to the orchestrator the merge was armed under", (t) => {
  const f = github(t, { pr: { statusCheckRollup: RED } });
  watch(f, { autonomy: "codemaxxing", parent: PARENT });
  const [{ args }] = f.ran(/^worker-cli spawn developer/);
  assert.equal(args[args.indexOf("--parent") + 1], "%9,id-1");
});

test("a hold on the first worker's branch also holds a PR from its replacement's own branch", (t) => {
  const f = github(t, { pr: { headRefName: "feat-handoff-1" },
    workers: [{ name: "new", project: "proj", branch: "feat-handoff-1", pushTo: "feat", path: "/gone/new" }] });
  addHold({ slug: SLUG, repo: f.dir, pr: null, branch: "feat", reason: "live job", until: "human" });
  assert.equal(f.exit(() => merge("5", { repo: f.dir })), 1);
  assert.match(f.text(), /held, not merged.*live job/);
  assert.equal(f.ran(/run-shell/).length, 0);
});

test("auto-merge is pinned to the reviewed head and needs required checks", (t) => {
  const f = github(t, { repo: { allow_auto_merge: true }, required: ["test"] });
  assert.equal(f.exit(() => merge("5", { repo: f.dir })), 0, f.text());
  assert.match(f.merges()[0].line, new RegExp(`--auto .*--match-head-commit ${HEAD}`));
  assert.equal(readState().merges[KEY].mode, "auto");
});

test("without required checks nothing is handed to GitHub's auto-merge: a watcher is armed", (t) => {
  const f = github(t, { repo: { allow_auto_merge: true }, pr: { statusCheckRollup: RUNNING } });
  assert.equal(f.exit(() => merge("5", { repo: f.dir })), 0, f.text());
  assert.deepEqual(f.merges(), []);
  assert.equal(f.ran(/^tmux run-shell/).length, 1);
  assert.equal(readState().merges[KEY].mode, "watch");
});

for (const [what, reviews, saved] of [
  ["saves the review kinds", [{ author_association: "OWNER", body: "### [Important] x · kind: `nested-loop`\n<sub>reviewed by the dotagents reviewer</sub>" }], ["nested-loop"]],
  ["stays merged when saving the kinds fails", [null], []],
]) {
  test(`a merge ${what}`, (t) => {
    const f = github(t, { pr: { reviews } });
    assert.equal(watch(f).status, "merged", f.text());
    assert.deepEqual(readRows().map((r) => r.kind), saved);
  });
}

test("the watcher merges green checks, pinned to the head it was armed for", (t) => {
  const f = github(t);
  assert.equal(watch(f).status, "merged", f.text());
  assert.match(f.merges()[0].line, new RegExp(`--squash .*--match-head-commit ${HEAD}`));
  assert.doesNotMatch(f.merges()[0].line, /--admin/);
});

for (const [what, options, why] of [
  ["red checks", { pr: { statusCheckRollup: RED } }, /CI is red/],
  ["no checks at all", { pr: { statusCheckRollup: [] } }, /no check runs appeared/],
  ["checks that never finish", { pr: { statusCheckRollup: RUNNING } }, /timed out/],
  ["a required check that never shows up", { required: ["deploy"] }, /still waiting for deploy/],
  ["Actions disabled", { pr: { statusCheckRollup: [] }, actions: false }, /Actions is disabled/],
  ["a commit pushed after arming", { pr: { headRefOid: "b".repeat(40) } }, /commit was pushed/],
  ["a PR closed after arming", { pr: { state: "CLOSED" } }, /closed/],
]) {
  test(`the watcher never merges with ${what}`, (t) => {
    const f = github(t, options);
    const m = watch(f);
    assert.equal(m.status, "failed");
    assert.match(m.note, why);
    assert.deepEqual(f.merges(), []);
  });
}

test("arming again disables an auto-merge left on an earlier commit", (t) => {
  const f = github(t, { pr: { autoMergeRequest: {}, statusCheckRollup: RUNNING } });
  assert.equal(f.exit(() => merge("5", { repo: f.dir })), 0, f.text());
  assert.equal(f.ran(/^gh pr merge 5 .*--disable-auto/).length, 1);
});

test("a commit pushed while auto-merge is armed turns auto-merge off", (t) => {
  const f = github(t, { pr: { headRefOid: "b".repeat(40) } });
  assert.equal(watch(f, { mode: "auto" }).status, "failed");
  assert.equal(f.ran(/^gh pr merge 5 .*--disable-auto/).length, 1);
  assert.deepEqual(f.merges(), []);
});

for (const [what, ref, deletions] of [["is still at the merged head", HEAD, 1], ["has commits pushed after the merge", "c".repeat(40), 0]]) {
  test(`after GitHub merges, a remote branch that ${what} is ${deletions ? "deleted" : "kept"}`, (t) => {
    const f = github(t, { pr: { state: "MERGED" }, ref });
    assert.equal(watch(f, { mode: "auto" }).status, "merged", f.text());
    assert.equal(f.ran(/DELETE/).length, deletions);
  });
}

test("the token travels in GH_TOKEN only, never in arguments, output or state", (t) => {
  const f = github(t);
  f.exit(() => merge("5", { repo: f.dir }));
  watch(f);
  const ghCalls = f.ran(/^gh (pr|api)/);
  assert.ok(ghCalls.length && ghCalls.every((c) => c.opts.env.GH_TOKEN === TOKEN));
  assert.ok(!f.calls.some((c) => c.line.includes(TOKEN)));
  assert.ok(!f.text().includes(TOKEN));
  assert.ok(!JSON.stringify(readState()).includes(TOKEN));
});

for (const [what, notify, next] of [
  ["sends it to a live worker", 0, /Sent to proj:w\./],
  ["says a live worker's open question comes first", 2, /proj:w can't take a message until its open question or menu is answered/],
  ["says how to resume when the message fails", 1, /Resume with: fleet-worker spawn/],
]) {
  test(`red CI: the ledger ${what}`, (t) => {
    const f = github(t, { pr: { statusCheckRollup: RED }, workers: [{ target: "proj:w", alive: true }], notify });
    watch(f, { worker: "proj:w" });
    assert.match(fs.readFileSync(path.join(STATE_DIR, "orchestrators", `${path.basename(f.dir)}.md`), "utf8"), next);
  });
}

const withNotify = (t) => {
  const saved = CONFIG.finish.notify;
  CONFIG.finish.notify = "on";
  t.after(() => { CONFIG.finish.notify = saved; });
};

test("merge records merged (shared key with finish) and triggers delivery", (t) => {
  withNotify(t);
  const f = github(t);
  assert.equal(watch(f, { worker: "proj:w", parent: PARENT }).status, "merged");
  addNotice({ name: "w", project: "proj", repo: f.dir, parent: PARENT }, { kind: "merged", pr: { slug: SLUG, number: 5 }, key: `${SLUG}#5:merged` });
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.orchestrator, n.pr]), [["merged", "id-1", { slug: SLUG, number: 5 }]]);
  assert.equal(f.ran(/^worker-cli notices --deliver --orchestrator id-1$/).length, 1);
});

test("merge records closed, unmerged when nobody is left or human hold stops it, and none for a live worker or started fixer", (t) => {
  withNotify(t);
  const closed = github(t, { pr: { state: "CLOSED" } });
  watch(closed, { worker: "proj:w", parent: PARENT });
  assert.deepEqual(noticesIn("pending").map((n) => n.kind), ["closed"]);

  const attended = github(t, { pr: { statusCheckRollup: RED } });
  watch(attended, { worker: "proj:w", parent: PARENT, autonomy: "attended" });
  assert.deepEqual(noticesIn("pending").map((n) => n.kind), ["unmerged"]);

  const maxed = github(t, { pr: { statusCheckRollup: RED } });
  watch(maxed, { worker: "proj:w", parent: PARENT, autonomy: "codemaxxing", fixAttempts: 2 });
  assert.deepEqual(noticesIn("pending").map((n) => n.kind), ["unmerged"]);
  assert.match(noticesIn("pending")[0].reason, /fixer attempt/);

  const noStart = github(t, { pr: { statusCheckRollup: RED } });
  const origSpawn = noStart.calls;
  void origSpawn;
  const f2 = fake(t, (name, args) => {
    if (name === "git" && args.includes("--show-toplevel")) return noStart.dir;
    if (name === "git" && args.includes("--git-common-dir")) return `${noStart.dir}/.git`;
    if (name === "git" && args.includes("get-url")) return `https://github.com/${SLUG}.git`;
    if (name === "worker-cli" && args[0] === "spawn") return { status: 3, stderr: "fleet-worker: no disk space\n" };
    if (name === "worker-cli" && args[0] === "list") return "[]";
    if (name === "gh" && args[0] === "auth") return TOKEN;
    if (name === "gh" && args[1] === "view") return JSON.stringify(view({ statusCheckRollup: RED }));
  });
  armed(noStart.dir, { worker: "proj:w", parent: PARENT, autonomy: "codemaxxing" }, f2.now());
  f2.exit(() => mergeWatch(KEY, "t1"));
  assert.deepEqual(noticesIn("pending").map((n) => n.kind), ["unmerged"]);
  assert.match(noticesIn("pending")[0].reason, /could not start a fixer/);

  const started = github(t, { pr: { statusCheckRollup: RED } });
  watch(started, { worker: "proj:w", parent: PARENT, autonomy: "codemaxxing" });
  assert.deepEqual(noticesIn("pending"), []);

  const live = github(t, { pr: { statusCheckRollup: RED }, workers: [{ target: "proj:w", alive: true }], notify: 0 });
  watch(live, { worker: "proj:w", parent: PARENT });
  assert.deepEqual(noticesIn("pending"), []);

  const prHold = github(t);
  addHold({ slug: SLUG, repo: prHold.dir, pr: 5, reason: "merge order", until: 4 });
  watch(prHold, { worker: "proj:w", parent: PARENT });
  assert.deepEqual(noticesIn("pending"), []);

  const humanHold = github(t);
  addHold({ slug: SLUG, repo: humanHold.dir, pr: 5, reason: "live job", until: "human" });
  watch(humanHold, { worker: "proj:w", parent: PARENT });
  assert.deepEqual(noticesIn("pending").map((n) => n.kind), ["unmerged"]);
});
