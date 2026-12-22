// Regression tests for bin/board (focusing on `board stale`). Runs the real script
// against fake `gh` and `workmux` binaries on PATH in a throwaway directory.
//   node --test test/board.test.mjs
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
if (a[0] === "api" && a[1] === "user") out((fx.user || "KKogaa") + "\\n");
else if (a[0] === "api" && a[1] === "graphql") {
  const q = a.find((x) => x.startsWith("query=")) || "";
  if (q.includes("projectsV2")) {
    out({ data: { repository: { projectsV2: { nodes: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }] } } } });
  } else {
    out({ data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: fx.items } } } });
  }
} else if (a[0] === "project" && a[1] === "view") {
  out({ id: "PVT_1", url: "https://github.com/users/KKogaa/projects/1", title: "Board" });
} else if (a[0] === "project" && a[1] === "field-list") {
  out({ fields: [{ id: "FLD_S", name: "Status", options: [
    { id: "OPT_TODO", name: "Todo" },
    { id: "OPT_IP", name: "In Progress" },
    { id: "OPT_DONE", name: "Done" },
  ] }] });
} else if (a[0] === "pr" && a[1] === "list") {
  if (fx.failPrList) process.exit(1);
  out(a.includes("all") ? (fx.allPrs || fx.openPrs || []) : (fx.openPrs || []));
} else if (a[0] === "api" && a[1].includes("/branches")) {
  out((fx.branches || []).join("\\n") + "\\n");
} else if (a[0] === "issue" && a[1] === "edit") {
  out("ok\\n");
} else if (a[0] === "project" && a[1] === "item-edit") {
  out("ok\\n");
} else process.exit(1);
`;

const FAKE_WORKMUX = `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
if (a[0] === "list" && a.includes("--all") && a.includes("--json")) process.stdout.write(fs.readFileSync(process.env.FAKE_WM_FIXTURE, "utf8"));
else process.exit(1);
`;

function item(num, status, assignees = ["KKogaa"]) {
  return {
    id: `ITEM_${num}`,
    fieldValues: { nodes: [{ name: status, field: { name: "Status" } }] },
    content: {
      number: num,
      title: `Story ${num}`,
      url: `https://github.com/KKogaa/toktop/issues/${num}`,
      state: "OPEN",
      body: "",
      repository: { nameWithOwner: "KKogaa/toktop" },
      assignees: { nodes: assignees.map((login) => ({ login })) },
      labels: { nodes: [] },
    },
  };
}

function setup({ items, openPrs = [], allPrs = null, branches = [], worktrees = [], failPrList = false }) {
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
  fs.writeFileSync(ghFixture, JSON.stringify({ items, openPrs, allPrs, branches, failPrList }));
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
