// A held PR is not merged, spawn records holds and refuses no-merge wording and duplicate stories.
import { fake, folder } from "./fakes.mjs";
import { fleet } from "./fake-fleet.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { addHold, listHolds } from "../bin/lib/holds.mjs";
import { merge, mergeWatch } from "../bin/lib/merge.mjs";
import { holdCmd, listCmd, noMergeOrder, releaseCmd, spawnCmd } from "../bin/lib/runtime.mjs";
import { readState, writeState } from "../bin/lib/state.mjs";
import { parseArgs } from "../bin/lib/cli.mjs";

process.env.FLEET_ROUTE_TOKTOP = "off";

const SLUG = "KKogaa/proj";
const URL = `https://github.com/${SLUG}.git`;
const HEAD = "a".repeat(40);
const view = { number: 5, state: "OPEN", isDraft: false, headRefOid: HEAD, headRefName: "feat/x", baseRefName: "main",
  mergeable: "MERGEABLE", autoMergeRequest: null, statusCheckRollup: [{ name: "t", status: "COMPLETED", conclusion: "SUCCESS" }] };

function github(t, { states = {}, pr = {} } = {}) {
  const dir = folder(t);
  const f = fake(t, (name, args) => {
    if (name === "git" && args.includes("--show-toplevel")) return dir;
    if (name === "git" && args.includes("--git-common-dir")) return `${dir}/.git`;
    if (name === "git" && args.includes("get-url")) return URL;
    if (name === "worker-cli") return args[0] === "list" ? "[]" : JSON.stringify({ autonomy: "codemaxxing" });
    if (name !== "gh") return;
    if (args[1] === "view") return JSON.stringify(args[2] === "5" ? { ...view, ...pr } : { state: states[args[2]] || "OPEN" });
    if (args[1] === `repos/${SLUG}`) return "{}";
  });
  return { ...f, dir, armed: () => f.ran(/run-shell/) };
}

const held = (dir, over = {}) => addHold({ slug: SLUG, repo: dir, pr: 5, reason: "real database", until: "human", ...over });

for (const [what, over] of [["its number", {}], ["its branch", { pr: null, branch: "feat/x" }]]) {
  test(`merge refuses a PR held by ${what} and names the reason`, (t) => {
    const f = github(t);
    held(f.dir, over);
    assert.equal(f.exit(() => merge("5", { repo: f.dir })), 1);
    assert.match(f.text(), /held, not merged.*real database/);
    assert.deepEqual(f.armed(), []);
  });
}

test("a hold on another PR is released once that PR is merged", (t) => {
  const states = {};
  const f = github(t, { states });
  held(f.dir, { until: 4 });
  assert.equal(f.exit(() => merge("5", { repo: f.dir })), 1);
  states[4] = "MERGED";
  assert.equal(f.exit(() => merge("5", { repo: f.dir })), 0, f.text());
  assert.deepEqual(listHolds(), []);
  assert.equal(f.armed().length, 1);
});

test("a hold added after arming stops the watcher without a fixer", (t) => {
  const f = github(t);
  writeState({ merges: { [`${SLUG}#5`]: { slug: SLUG, pr: 5, head: HEAD, repo: f.dir, autonomy: "codemaxxing", mode: "watch",
    token: "t1", status: "armed", armedAt: new Date(f.now()).toISOString() } } });
  held(f.dir);
  f.exit(() => mergeWatch(`${SLUG}#5`, "t1"));
  assert.equal(readState().merges[`${SLUG}#5`].status, "held");
  assert.deepEqual(f.ran(/^gh pr merge|spawn/), []);
});

test("a human hold needs release --human, and can't be weakened by another hold", (t) => {
  const f = github(t);
  assert.equal(f.exit(() => holdCmd("5", { repo: f.dir, reason: "needs a password", until: "human" })), 0, f.text());
  assert.equal(f.exit(() => holdCmd("5", { repo: f.dir, reason: "after #4", until: "4" })), 1);
  assert.equal(f.exit(() => releaseCmd("5", { repo: f.dir })), 1);
  assert.equal(listHolds().length, 1);
  f.exit(() => listCmd());
  assert.match(f.text(), /#5 held until the human releases it: needs a password/);
  assert.equal(f.exit(() => releaseCmd("5", { repo: f.dir, ...parseArgs(["release", "--human"]).opts })), 0, f.text());
  assert.deepEqual(listHolds(), []);
});

test("list shows a hold on the branch a replacement pushes to", (t) => {
  const f = github(t);
  held(f.dir, { pr: null, branch: "feat/x" });
  writeState({ ...readState(), workers: { "proj:w": { name: "w", project: "proj", repo: f.dir, branch: "feat/x-handoff-1", pushTo: "feat/x" } } });
  f.exit(() => listCmd());
  assert.equal(JSON.parse(f.output.find((o) => o.startsWith("[")))[0].holds?.length, 1, f.text());
});

test("approve --human still takes a dialog id", () => {
  assert.equal(parseArgs(["approve", "w", "--human", "abc"]).opts.human, "abc");
});

for (const task of ["Do NOT merge until the human approves.", "Don't merge yet.", "Never merge.", "do not merge before #12 is in",
  "Fix it. Do NOT run fleet-merge.", "Open the PR without merging", "Push; the orchestrator merges.", "don't merge it"]) {
  test(`no-merge wording is found in: ${task}`, () => assert.ok(noMergeOrder(task)));
}

for (const task of ["Reject text such as \"do NOT run fleet-merge\".", "Don't merge main by rebasing.", "Run fleet-merge yourself."]) {
  test(`no order not to merge in: ${task}`, () => assert.equal(noMergeOrder(task), null));
}

function spawner(t, { prs = [], workers = [], during } = {}) {
  const inner = [];
  let run;
  const f = fleet(t, {
    respond: (name, args) => {
      if (name === "git" && args.includes("get-url")) return URL;
      if (name === "gh" && args[1] === "list") return JSON.stringify(prs);
      if (name === "workmux" && args[0] === "status") {
        return JSON.stringify({ agents: workers.map((w) => ({ worktree: w, project: "proj", status: "working" })) });
      }
      const adds = name === "workmux" && args[0] === "add" && !args.includes("--dry-run") && !args.includes("--help");
      if (adds && during && !inner.length) {
        inner.push(null);
        inner[0] = during(run);
      }
    },
  });
  run = (branch, opts = {}) => f.exit(() => spawnCmd("developer", branch,
    { prompt: "do it", repo: f.repo, "no-sync": true, json: true, ...opts }));
  writeState({ workers: Object.fromEntries(workers.map((w) => [`proj:${w}`,
    { name: w, project: "proj", repo: f.repo, path: f.repo, branch: w.replace("-", "/"), role: "developer" }])) });
  return { ...f, run, inner };
}

test("a story with a live worker is refused and named", (t) => {
  const f = spawner(t, { workers: ["feat-12-login"] });
  assert.equal(f.run("fix/12-again"), 1);
  assert.match(f.text(), /issue #12 already has a live worker: proj:feat-12-login/);
  assert.deepEqual(f.added(), []);
});

test("a story with an open PR is refused, but its --pr and handoff spawns are not", (t) => {
  const f = spawner(t, { prs: [{ number: 7, headRefName: "other", url: "u", closingIssuesReferences: [{ number: 12 }] }] });
  assert.equal(f.run("feat/12-login"), 1);
  assert.match(f.text(), /already has an open PR: #7/);
  assert.equal(f.run("feat/12-login", { pr: "7" }), 0, f.text());
  assert.equal(f.run("feat/12-login", { from: "proj:old" }), 0, f.text());
});

test("two spawns of one story at the same moment do not both pass", (t) => {
  const f = spawner(t, { during: (run) => run("feat/12-b") });
  assert.equal(f.run("feat/12-a"), 0, f.text());
  assert.deepEqual(f.inner, [1]);
  assert.match(f.text(), /issue #12 is being spawned right now/);
  assert.equal(f.added().length, 1);
});

test("spawn --hold holds the branch, and codemaxxing rejects no-merge wording", (t) => {
  const f = spawner(t);
  assert.equal(f.run("feat/13-x", { codemaxxing: true, prompt: "Do not run fleet-merge." }), 1);
  assert.match(f.text(), /record a hold instead/);
  assert.equal(f.run("feat/13-x", { hold: "live job", until: "human" }), 0, f.text());
  assert.deepEqual(listHolds().map((h) => [h.branch, h.until]), [["feat/13-x", "human"]]);
});

test("a failed spawn puts back the hold it replaced", (t) => {
  const f = fleet(t, { respond: (name, args) => {
    if (name === "git" && args.includes("get-url")) return URL;
    if (name === "workmux" && args[0] === "add" && !args.includes("--help")) return { status: 1 };
  } });
  held(f.repo);
  assert.equal(f.exit(() => spawnCmd("developer", undefined,
    { prompt: "do it", repo: f.repo, "no-sync": true, pr: "5", hold: "other", until: "human" })), 1);
  assert.deepEqual(listHolds().map((h) => h.reason), ["real database"]);
});

test("the watcher retries while auto-merge can't be turned off", (t) => {
  let tries = 0;
  const dir = folder(t);
  const f = fake(t, (name, args) => {
    if (name !== "gh") return;
    if (args.includes("--disable-auto")) return { status: tries++ ? 0 : 1 };
    if (args[1] === "view") return JSON.stringify({ ...view, autoMergeRequest: {} });
  });
  writeState({ merges: { [`${SLUG}#5`]: { slug: SLUG, pr: 5, head: HEAD, repo: dir, autonomy: "codemaxxing", mode: "auto",
    token: "t1", status: "armed", armedAt: new Date(f.now()).toISOString() } } });
  held(dir);
  f.exit(() => mergeWatch(`${SLUG}#5`, "t1"));
  assert.equal(tries, 2);
  assert.equal(readState().merges[`${SLUG}#5`].status, "held");
});
