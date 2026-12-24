// Regression tests for bin/board (focusing on `board stale`). Runs the real script
// against fake `gh` and `workmux` binaries on PATH in a throwaway directory.
//   node --test test/board.test.mjs
import "./isolate.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "board");

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FIXTURE, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + "\\n");
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
if (fx.down && a.join(" ").includes(fx.down.on)) { process.stderr.write(fx.down.err + "\\n"); process.exit(1); }
if (a[0] === "api" && a[1] === "user") out((fx.user || "KKogaa") + "\\n");
else if (a[0] === "api" && a[1] === "graphql") {
  const q = a.find((x) => x.startsWith("query=")) || "";
  if (q.includes("projectsV2")) {
    out({ data: { repository: { projectsV2: { nodes: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }] } } } });
  } else if (q.includes("repositoryOwner")) {
    const fields = fx.projectFields || [{ name: "Title" }, { id: "FLD_S", name: "Status", options: fx.statusOptions || [
      { id: "OPT_TODO", name: "Todo" },
      { id: "OPT_IP", name: "In Progress" },
      { id: "OPT_DONE", name: "Done" },
    ] }];
    if (fx.graphqlError) out({ errors: [{ message: fx.graphqlError }] });
    else out({ data: { repositoryOwner: fx.noOwner ? null : { projectV2: { id: "PVT_1", url: "https://github.com/users/KKogaa/projects/1", title: "Board", fields: { nodes: fields } } } } });
  } else {
    out({ data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: fx.items } } } });
  }
} else if (a[0] === "pr" && a[1] === "list") {
  if (fx.failPrList) process.exit(1);
  const stateIdx = a.indexOf("--state");
  const wantState = stateIdx >= 0 ? a[stateIdx + 1] : "open";
  const prs = fx.allPrs || fx.openPrs || [];
  out(wantState === "all" ? prs : prs.filter((p) => !p.state || p.state.toLowerCase() === wantState.toLowerCase()));
} else if (a[0] === "api" && a[1].includes("/branches")) {
  out((fx.branches || []).join("\\n") + "\\n");
} else if (a[0] === "issue" && a[1] === "reopen") {
  if ((fx.failReopen || []).includes(Number(a[2]))) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  out("ok\\n");
} else if (a[0] === "issue" && a[1] === "view") {
  if ((fx.failIssueView || []).includes(Number(a[2]))) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  out({ comments: fx.comments?.[a[2]] || [] });
} else if (a[0] === "issue" && a[1] === "comment") {
  if ((fx.failComment || []).includes(Number(a[2]))) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  out("ok\\n");
} else if (a[0] === "issue" && a[1] === "edit") {
  if ((fx.failIssueEdit || []).includes(Number(a[2]))) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  out("ok\\n");
} else if (a[0] === "project" && a[1] === "item-edit") {
  if ((fx.failItemEdit || []).includes(a[a.indexOf("--id") + 1])) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  out("ok\\n");
} else process.exit(1);
`;

const FAKE_WORKMUX = `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
if (a[0] === "list" && a.includes("--all") && a.includes("--json")) process.stdout.write(fs.readFileSync(process.env.FAKE_WM_FIXTURE, "utf8"));
else process.exit(1);
`;

function item(num, status, assignees = ["KKogaa"], { state = "OPEN", stateReason = null } = {}) {
  return {
    id: `ITEM_${num}`,
    fieldValues: { nodes: [{ name: status, field: { name: "Status" } }] },
    content: {
      number: num,
      title: `Story ${num}`,
      url: `https://github.com/KKogaa/toktop/issues/${num}`,
      state,
      stateReason,
      body: "",
      repository: { nameWithOwner: "KKogaa/toktop" },
      assignees: { nodes: assignees.map((login) => ({ login })) },
      labels: { nodes: [] },
    },
  };
}

function setup({ items, openPrs = [], allPrs = null, branches = [], worktrees = [], failPrList = false, ...extra }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-test-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "workmux"), FAKE_WORKMUX, { mode: 0o755 });
  // Main checkouts whose origin tells board which GitHub repo a worktree belongs to.
  const repos = {};
  for (const name of ["toktop", "other"]) {
    repos[name] = path.join(dir, name);
    fs.mkdirSync(repos[name]);
    spawnSync("git", ["-C", repos[name], "init", "-q"]);
    spawnSync("git", ["-C", repos[name], "remote", "add", "origin", `https://github.com/KKogaa/${name}.git`]);
  }
  const ghFixture = path.join(dir, "gh.json");
  const wmFixture = path.join(dir, "workmux.json");
  fs.writeFileSync(ghFixture, JSON.stringify({ items, openPrs, allPrs, branches, failPrList, ...extra }));
  fs.writeFileSync(wmFixture, JSON.stringify(worktrees.map((w) => ({
    project: w.repo, project_path: repos[w.repo], handle: w.handle, branch: w.branch, path: path.join(`${repos[w.repo]}__worktrees`, w.handle),
    is_main: false, mode: "window", has_uncommitted_changes: false, is_open: w.is_open, agent_statuses: w.agent_statuses || [], created_at: 0,
  }))));
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_GH_FIXTURE: ghFixture,
    FAKE_GH_LOG: path.join(dir, "gh.log"),
    FAKE_WM_FIXTURE: wmFixture,
  };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const ghCalls = () => fs.existsSync(env.FAKE_GH_LOG)
    ? fs.readFileSync(env.FAKE_GH_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    : [];
  return { run, ghCalls };
}

test("board stale finds only In Progress stories with no open PR, branch, or live workmux worker", () => {
  const t = setup({
    items: [
      item(10, "Todo"),
      item(11, "In Progress"),
      item(12, "In Progress"),
      item(13, "In Progress"),
      item(19, "In Progress"),
      item(24, "In Progress"),
    ],
    openPrs: [{ number: 50, headRefName: "feat/11-has-pr", title: "Has PR", body: "Closes #11" }],
    branches: ["main", "feat/12-has-branch"],
    worktrees: [
      { repo: "toktop", handle: "feat-13-active", branch: "feat/13-active", is_open: true, agent_statuses: ["working"] },
      { repo: "toktop", handle: "feat-19-dead", branch: "feat/19-dead", is_open: false },
      { repo: "toktop", handle: "chore-cleanup", branch: "chore/cleanup", is_open: true },
      { repo: "other", handle: "feat-24-other", branch: "feat/24-other", is_open: true, agent_statuses: ["working"] },
    ],
  });

  const r = t.run("stale", "--repo", "KKogaa/toktop", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.stale.map((s) => s.number), [19, 24]);
  assert.deepEqual(res.stale.map((s) => s.fix), ["board release 19", "board release 24"]);
  assert.deepEqual(res.released, []);

  const text = t.run("stale", "--repo", "KKogaa/toktop");
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /#19.*board release 19/);
  assert.match(text.out, /#24.*board release 24/);
});

test("board stale --release unassigns and moves stale stories back to Todo", () => {
  const t = setup({
    items: [
      item(11, "In Progress"),
      item(19, "In Progress"),
    ],
    openPrs: [{ number: 50, headRefName: "feat/11-ok", title: "OK", body: "" }],
    branches: ["main"],
  });

  const r = t.run("stale", "--repo", "KKogaa/toktop", "--release", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.stale.map((s) => s.number), [19]);
  assert.deepEqual(res.released, [{ number: 19, status: "Todo" }]);

  const calls = t.ghCalls();
  assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "edit" && c[2] === "19" && c.includes("--remove-assignee")));
  assert.ok(calls.some((c) => c[0] === "project" && c[1] === "item-edit" && c.includes("ITEM_19") && c.includes("OPT_TODO")));
  assert.ok(!calls.some((c) => c.includes("ITEM_11")));
});

test("board stale --release fails closed if gh pr list fails", () => {
  const t = setup({
    items: [item(11, "In Progress")],
    failPrList: true,
  });
  const r = t.run("stale", "--repo", "KKogaa/toktop", "--release");
  assert.equal(r.code, 1);
  assert.ok(!t.ghCalls().some((c) => c[0] === "project" && c[1] === "item-edit"));
});

test("board move done refuses when a linked PR is open", () => {
  const t = setup({
    items: [item(75, "In Progress")],
    allPrs: [{ number: 101, state: "OPEN", mergedAt: null, headRefName: "fix/75-done-on-merge", title: "fix: done on merge", body: "Closes #75" }],
  });
  const r = t.run("move", "75", "done", "--repo", "KKogaa/toktop");
  assert.notEqual(r.code, 0);
  assert.match(r.err, /#101/);
  assert.match(r.err, /open/i);
  assert.ok(!t.ghCalls().some((c) => c[0] === "project" && c[1] === "item-edit"));
});

test("board move done refuses when a linked PR was closed without merging", () => {
  const t = setup({
    items: [item(75, "In Progress")],
    allPrs: [{ number: 102, state: "CLOSED", mergedAt: null, headRefName: "fix/75-old", title: "old attempt", body: "Closes #75" }],
  });
  const r = t.run("move", "75", "done", "--repo", "KKogaa/toktop");
  assert.notEqual(r.code, 0);
  assert.match(r.err, /#102/);
  assert.match(r.err, /closed without merging/i);
  assert.ok(!t.ghCalls().some((c) => c[0] === "project" && c[1] === "item-edit"));
});

test("board move done --force overrides an unmerged linked PR and says so", () => {
  const t = setup({
    items: [item(75, "In Progress")],
    allPrs: [{ number: 101, state: "OPEN", mergedAt: null, headRefName: "fix/75-done-on-merge", title: "fix: done on merge", body: "Closes #75" }],
  });
  const r = t.run("move", "75", "done", "--force", "--repo", "KKogaa/toktop");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /forced/i);
  assert.match(r.out, /#101/);
  assert.ok(t.ghCalls().some((c) => c[0] === "project" && c[1] === "item-edit" && c.includes("ITEM_75") && c.includes("OPT_DONE")));
});

test("board move done moves the card when the story has no linked PR", () => {
  const t = setup({
    items: [item(75, "In Progress")],
    allPrs: [{ number: 99, state: "OPEN", mergedAt: null, headRefName: "feat/99-unrelated", title: "unrelated", body: "" }],
  });
  const r = t.run("move", "75", "done", "--repo", "KKogaa/toktop");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /#75 -> "Done"/);
  assert.ok(t.ghCalls().some((c) => c[0] === "project" && c[1] === "item-edit" && c.includes("ITEM_75") && c.includes("OPT_DONE")));
});

test("board move done moves the card when the linked PR is merged", () => {
  const t = setup({
    items: [item(75, "In Progress")],
    allPrs: [
      { number: 102, state: "CLOSED", mergedAt: null, headRefName: "fix/75-old", title: "old attempt", body: "Closes #75" },
      { number: 103, state: "MERGED", mergedAt: "2026-12-21T00:00:00Z", headRefName: "fix/75-done-on-merge", title: "fix: done on merge", body: "Closes #75" },
    ],
  });
  const r = t.run("move", "75", "done", "--repo", "KKogaa/toktop");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /#75 -> "Done"/);
  assert.ok(t.ghCalls().some((c) => c[0] === "project" && c[1] === "item-edit" && c.includes("ITEM_75") && c.includes("OPT_DONE")));
});

test("board move done refuses if an open linked PR exists even alongside a merged one", () => {
  const t = setup({
    items: [item(75, "In Progress")],
    allPrs: [
      { number: 103, state: "MERGED", mergedAt: "2026-12-21T00:00:00Z", headRefName: "fix/75-part1", title: "part 1", body: "Refs #75" },
      { number: 104, state: "OPEN", mergedAt: null, headRefName: "fix/75-part2", title: "part 2", body: "Closes #75" },
    ],
  });
  const r = t.run("move", "75", "done", "--repo", "KKogaa/toktop");
  assert.notEqual(r.code, 0);
  assert.match(r.err, /#104/);
  assert.ok(!t.ghCalls().some((c) => c[0] === "project" && c[1] === "item-edit"));
});

test("board reconcile repairs #103 closed with PR #108 open, releases stale #104, marks merged #99 Done, skips not planned", () => {
  const t = setup({
    statusOptions: [
      { id: "OPT_TODO", name: "Todo" },
      { id: "OPT_IP", name: "In Progress" },
      { id: "OPT_REVIEW", name: "In Review" },
      { id: "OPT_DONE", name: "Done" },
    ],
    items: [
      item(103, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "COMPLETED" }),
      item(102, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "NOT_PLANNED" }),
      item(104, "In Progress", ["KKogaa"]),
      item(99, "In Progress", ["KKogaa"]),
    ],
    allPrs: [
      { number: 108, state: "OPEN", headRefName: "feat/103-incident", title: "Fix #103", body: "", baseRefName: "main", closingIssuesReferences: [] },
      { number: 107, state: "OPEN", headRefName: "feat/102-wontfix", title: "Wontfix", body: "Closes #102", baseRefName: "main", closingIssuesReferences: [] },
      { number: 110, state: "MERGED", headRefName: "feat/99-develop", title: "Merged to develop", body: "", baseRefName: "develop", closingIssuesReferences: [{ number: 99 }] },
    ],
    branches: ["main", "develop"],
  });

  const r = t.run("reconcile", "--repo", "KKogaa/toktop", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.equal(res.dryRun, false);
  assert.deepEqual(res.failures, []);
  assert.equal(res.summary, "reopened #103; done #99; released #104");
  assert.deepEqual(res.actions.map((a) => [a.kind, a.number, a.status]), [
    ["reopened", 103, "In Review"],
    ["done", 99, "Done"],
    ["released", 104, "Todo"],
  ]);

  const calls = t.ghCalls();
  assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "reopen" && c[2] === "103"));
  assert.ok(calls.some((c) => c[0] === "project" && c[1] === "item-edit" && c.includes("ITEM_103") && c.includes("OPT_REVIEW")));
  assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "comment" && c[2] === "103"));
  assert.ok(!calls.some((c) => c[2] === "102" || c.includes("ITEM_102")));
  assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "edit" && c[2] === "104" && c.includes("--remove-assignee")));
  assert.ok(calls.some((c) => c[0] === "project" && c[1] === "item-edit" && c.includes("ITEM_104") && c.includes("OPT_TODO")));
  assert.ok(calls.some((c) => c[0] === "project" && c[1] === "item-edit" && c.includes("ITEM_99") && c.includes("OPT_DONE")));
  assert.ok(!calls.some((c) => c[0] === "issue" && c[1] === "close"));
});

test("board reconcile falls back to In Progress when board has no In Review column and comments once", () => {
  const t = setup({
    items: [item(103, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "COMPLETED" })],
    allPrs: [
      { number: 108, state: "OPEN", headRefName: "feat/103-incident", title: "Fix #103", body: "", baseRefName: "main", closingIssuesReferences: [] },
    ],
    comments: { 103: [{ body: "<!-- board-reconcile:reopened -->\nAlready commented." }] },
  });

  const r = t.run("reconcile", "--repo", "KKogaa/toktop", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.equal(res.actions[0].status, "In Progress");
  assert.match(res.actions[0].note, /no "In review" column/);
  const calls = t.ghCalls();
  assert.ok(calls.some((c) => c[0] === "project" && c[1] === "item-edit" && c.includes("ITEM_103") && c.includes("OPT_IP")));
  assert.ok(!calls.some((c) => c[0] === "issue" && c[1] === "comment"));
});

test("board reconcile prints 'board in sync' when nothing needs repair", () => {
  const t = setup({
    items: [item(10, "Todo"), item(11, "In Progress"), item(12, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "COMPLETED" })],
    allPrs: [
      { number: 50, state: "OPEN", headRefName: "feat/11-ok", title: "OK", body: "", baseRefName: "main", closingIssuesReferences: [] },
      { number: 49, state: "MERGED", headRefName: "feat/12-done", title: "Done", body: "", baseRefName: "main", closingIssuesReferences: [] },
    ],
  });
  const r = t.run("reconcile", "--repo", "KKogaa/toktop");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "board in sync");
  const mutating = t.ghCalls().filter((c) =>
    ["reopen", "comment", "edit", "item-edit"].includes(c[1]));
  assert.deepEqual(mutating, []);
});

test("board reconcile --dry-run reports changes without making any", () => {
  const t = setup({
    items: [
      item(103, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "COMPLETED" }),
      item(104, "In Progress", ["KKogaa"]),
    ],
    allPrs: [
      { number: 108, state: "OPEN", headRefName: "feat/103-incident", title: "Fix #103", body: "", baseRefName: "main", closingIssuesReferences: [] },
    ],
  });
  const r = t.run("reconcile", "--repo", "KKogaa/toktop", "--dry-run");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "reopened #103; released #104");
  const mutating = t.ghCalls().filter((c) =>
    ["reopen", "comment", "edit", "item-edit"].includes(c[1]));
  assert.deepEqual(mutating, []);
});

test("board reconcile processes remaining items and exits non-zero when one item fails", () => {
  const t = setup({
    items: [
      item(103, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "COMPLETED" }),
      item(105, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "COMPLETED" }),
      item(104, "In Progress", ["KKogaa"]),
    ],
    allPrs: [
      { number: 108, state: "OPEN", headRefName: "feat/103-ok", title: "OK", body: "", baseRefName: "main", closingIssuesReferences: [] },
      { number: 109, state: "OPEN", headRefName: "feat/105-fail", title: "Fail", body: "", baseRefName: "main", closingIssuesReferences: [] },
    ],
    failReopen: [105],
  });
  const r = t.run("reconcile", "--repo", "KKogaa/toktop", "--json");
  assert.equal(r.code, 1);
  const res = JSON.parse(r.out);
  assert.equal(res.summary, "reopened #103; released #104");
  assert.equal(res.failures.length, 1);
  assert.equal(res.failures[0].number, 105);
  assert.match(res.failures[0].error, /HTTP 502/);
});

test("board reconcile ignores free-text PR body mentions for reopen and done", () => {
  const t = setup({
    items: [
      item(103, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "COMPLETED" }),
      item(99, "In Progress", ["KKogaa"]),
    ],
    allPrs: [
      { number: 200, state: "OPEN", headRefName: "feat/200-other", title: "Other", body: "Related to #103", baseRefName: "main", closingIssuesReferences: [] },
      { number: 201, state: "MERGED", headRefName: "feat/201-other", title: "Other merged", body: "Mentions #99", baseRefName: "develop", closingIssuesReferences: [] },
    ],
    branches: ["main", "feat/99-active"],
  });
  const r = t.run("reconcile", "--repo", "KKogaa/toktop", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.equal(res.summary, "board in sync");
  assert.deepEqual(res.actions, []);
});

test("board reconcile reports failure count in summary when all planned actions fail", () => {
  const t = setup({
    items: [item(105, "Done", ["KKogaa"], { state: "CLOSED", stateReason: "COMPLETED" })],
    allPrs: [
      { number: 109, state: "OPEN", headRefName: "feat/105-fail", title: "Fail", body: "", baseRefName: "main", closingIssuesReferences: [] },
    ],
    failReopen: [105],
  });
  const r = t.run("reconcile", "--repo", "KKogaa/toktop", "--json");
  assert.equal(r.code, 1);
  const res = JSON.parse(r.out);
  assert.equal(res.summary, "reconcile failed (1)");
  assert.equal(res.failures.length, 1);
});

test("board ready resolves the project with one small query, never project view or field-list", () => {
  const t = setup({ items: [item(10, "Todo", [])] });
  const r = t.run("ready", "--repo", "KKogaa/toktop", "--json");
  assert.equal(r.code, 0, r.err);
  const calls = t.ghCalls();
  assert.deepEqual(calls.filter((c) => c[0] === "project"), []);
  assert.equal(calls.filter((c) => c[0] === "api" && c[1] === "graphql").length, 3, "find the project, read its fields, read its items");
});

test("board --project @me/1 looks up the signed-in user's project", () => {
  const t = setup({ items: [], user: "KKogaa" });
  const r = t.run("status", "--repo", "KKogaa/toktop", "--project", "@me/1", "--json");
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).project.owner, "@me");
  assert.ok(t.ghCalls().some((c) => c.includes("owner=KKogaa") && c.includes("number=1")));
});

test("board exits 1 when the project has no Status field or its owner is unknown", () => {
  const noStatus = setup({ items: [], projectFields: [{ name: "Title" }] }).run("ready", "--repo", "KKogaa/toktop");
  assert.equal(noStatus.code, 1);
  assert.match(noStatus.err, /project KKogaa\/1 has no Status field/);
  const noOwner = setup({ items: [], noOwner: true }).run("ready", "--repo", "KKogaa/toktop", "--project", "nobody/7");
  assert.equal(noOwner.code, 1);
  assert.match(noOwner.err, /project nobody\/7 not found/);
});

const OUTAGES = [
  "gh: API rate limit already exceeded for user ID 1.",
  "gh: You have exceeded a secondary rate limit. (HTTP 403)",
  "gh: HTTP 503",
  "non-200 OK status code: 502 Bad Gateway",
  "error connecting to api.github.com",
  "Post \"https://api.github.com/graphql\": dial tcp: lookup api.github.com: no such host",
  "unknown owner type",
  "stream error: stream ID 1; INTERNAL_ERROR; received from peer",
  "http2: server sent GOAWAY and closed the connection",
  "http2: client connection lost",
  "net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)",
];

test("board exits 3 with one plain line when GitHub is rate limited, down or unreachable", () => {
  for (const err of OUTAGES) {
    const r = setup({ items: [], down: { on: "repositoryOwner", err } }).run("ready", "--repo", "KKogaa/toktop");
    assert.equal(r.code, 3, err);
    assert.equal(r.err, `board: GitHub unavailable: ${err}\n`);
  }
  const inBody = setup({ items: [], graphqlError: "API rate limit exceeded" }).run("ready", "--repo", "KKogaa/toktop");
  assert.equal(inBody.code, 3);
});

test("board exits 1 when gh fails for a reason waiting won't fix", () => {
  for (const err of ["gh: Not Found (HTTP 404)", "gh: Bad credentials (HTTP 401)", "Could not resolve to a Repository with the name 'KKogaa/toktop'."]) {
    const r = setup({ items: [], down: { on: "repositoryOwner", err } }).run("ready", "--repo", "KKogaa/toktop");
    assert.equal(r.code, 1, err);
  }
});

test("board exits 3 instead of treating a dependency it could not read as closed", () => {
  const story = item(10, "Todo", []);
  story.content.body = "Depends on #99";
  const r = setup({ items: [story], down: { on: "issue view 99", err: "HTTP 503" } }).run("ready", "--repo", "KKogaa/toktop");
  assert.equal(r.code, 3, r.out);
});

test("board reconcile --ready lists what ready would after the repairs, from one read of the items", () => {
  const t = setup({
    items: [item(10, "Todo", []), item(104, "In Progress"), item(99, "In Progress")],
    allPrs: [{ number: 201, state: "MERGED", headRefName: "feat/99-x", title: "X", body: "", baseRefName: "develop", closingIssuesReferences: [] }],
    branches: ["main"],
  });
  const r = t.run("reconcile", "--ready", "--repo", "KKogaa/toktop", "--json");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).ready.map((x) => x.number), [10, 104]);
  assert.equal(t.ghCalls().filter((c) => c[1] === "graphql" && c.join(" ").includes("items(")).length, 1);
});

test("board reconcile --ready leaves out a merged story it could not move to Done", () => {
  const t = setup({
    items: [item(10, "Todo", []), item(99, "Todo", [])],
    allPrs: [{ number: 201, state: "MERGED", headRefName: "feat/99-x", title: "X", body: "", baseRefName: "develop", closingIssuesReferences: [] }],
    down: { on: "item-edit", err: "API rate limit exceeded" },
  });
  const res = JSON.parse(t.run("reconcile", "--ready", "--repo", "KKogaa/toktop", "--json").out);
  assert.deepEqual(res.failures.map((f) => f.number), [99]);
  assert.deepEqual(res.ready.map((x) => x.number), [10]);
});
