import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "fleet-route");
const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FIXTURE, "utf8"));
const a = process.argv.slice(2);
const answer = (value) => { if (value === undefined) process.exit(1); process.stdout.write(JSON.stringify(value)); process.exit(0); };
if (a[0] === "auth") { process.stdout.write("fake-token\\n"); process.exit(0); }
if (a[0] === "pr" && a[1] === "view") answer(fx.views[a[2]]);
if (a[0] === "pr" && a[1] === "list") answer(fx.merged);
if (a[0] === "api" && a.at(-1).includes("/commits?")) answer(fx.commits && [fx.commits]);
if (a[0] === "api" && a.at(-1).includes("/files?")) answer(fx.apiFiles && [fx.apiFiles]);
process.exit(1);
`;

const DAY = 86400e3;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const daysAgo = (n) => iso(Date.now() - n * DAY);
const files = (...paths) => paths.map((p) => ({ path: p }));

function view(number, mergedAt, paths = ["a.mjs"]) {
  return { number, mergedAt, mergeCommit: { oid: `sha${number}` }, baseRefName: "main", files: files(...paths) };
}

const runId = (n) => `6b1f0a00-${String(n).padStart(16, "0")}`;

function setup(fixture, prs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runs-rework-test-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "bin");
  const repo = path.join(dir, "repo");
  const state = path.join(dir, "state");
  const facts = path.join(state, "dotagents", "run-facts.jsonl");
  for (const d of [bin, repo, path.dirname(facts)]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  const env = {
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: dir,
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: state,
    FAKE_GH_FIXTURE: path.join(dir, "fixture.json"),
    FLEET_ROUTE_TOKTOP: "off",
  };
  spawnSync("git", ["-C", repo, "init", "-q"], { env });
  spawnSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/KKogaa/demo.git"], { env });
  const rows = prs.flatMap((pr, i) => [
    { schema_version: 1, run_id: runId(i), at: daysAgo(40), type: "start", repo, model: "sonnet" },
    { schema_version: 1, run_id: runId(i), at: daysAgo(30), type: "outcome", pr, pr_state: "merged", ci: "pass", stop_reason: "merged", ended_at: daysAgo(30) },
  ]);
  fs.writeFileSync(facts, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  const setFixture = (value) => fs.writeFileSync(env.FAKE_GH_FIXTURE, JSON.stringify(value));
  setFixture(fixture);
  return {
    setFixture,
    run: (...args) => spawnSync(process.execPath, [SCRIPT, "runs", ...args], { encoding: "utf8", env }),
    reworks: () => fs.readFileSync(facts, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.type === "rework"),
  };
}

test("refresh records a revert and the fix PRs on the same files inside the window, then stops", () => {
  const mergedAt = daysAgo(20);
  const inside = daysAgo(15);
  const t = setup({
    views: { 10: view(10, mergedAt) },
    commits: [{ commit: { message: "Revert x\n\nThis reverts commit sha10." } }],
    merged: [
      { number: 11, title: "fix(x): same file", mergedAt: inside, files: files("a.mjs") },
      { number: 12, title: "fix: other file", mergedAt: inside, files: files("b.mjs") },
      { number: 13, title: "feat: same file", mergedAt: inside, files: files("a.mjs") },
      { number: 14, title: "fix: too late", mergedAt: daysAgo(1), files: files("a.mjs") },
    ],
  }, [10]);
  const res = t.run("--refresh", "--json");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /checked 1 run\(s\), could not check 0/);
  assert.equal(JSON.parse(res.stdout).runs.length, 1);
  const [row] = t.reworks();
  const { at, ...rest } = row;
  assert.deepEqual(rest, {
    schema_version: 1, run_id: runId(0), type: "rework",
    reverted: true, fix_prs: [11], window_days: 14, complete: true,
  });
  t.run("--refresh");
  assert.equal(t.reworks().length, 1);
});

test("a revert PR is found by its body when no commit message names it", () => {
  const t = setup({
    views: { 10: view(10, daysAgo(20)) },
    commits: [],
    merged: [{ number: 11, title: 'Revert "x"', body: "Reverts KKogaa/demo#10", baseRefName: "main", mergedAt: daysAgo(15), files: files("a.mjs") }],
  }, [10]);
  t.run("--refresh");
  assert.equal(t.reworks()[0].reverted, true);
});

test("inside the window the row is incomplete and each refresh appends another", () => {
  const t = setup({ views: { 10: view(10, daysAgo(2)) }, commits: [], merged: [] }, [10]);
  t.run("--refresh");
  t.run("--refresh");
  assert.deepEqual(t.reworks().map((r) => r.complete), [false, false]);
});

test("a failed gh lookup writes no row and is counted", () => {
  const t = setup({ views: { 10: view(10, daysAgo(20)), 20: view(20, daysAgo(20)) }, merged: [] }, [10, 20, 30]);
  const res = t.run("--refresh");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /checked 0 run\(s\), could not check 3/);
  assert.deepEqual(t.reworks(), []);
});

test("a PR with 100 listed files is read in full from the API", () => {
  const many = Array.from({ length: 100 }, (_, i) => `f${i}`);
  const t = setup({
    views: { 10: view(10, daysAgo(20), many) },
    apiFiles: [{ filename: "f100" }],
    commits: [],
    merged: [{ number: 11, title: "fix: the 101st file", mergedAt: daysAgo(15), files: files("f100") }],
  }, [10]);
  t.run("--refresh");
  assert.deepEqual(t.reworks()[0].fix_prs, [11]);
});

test("runs --by shows rework rate in its own column without lowering success", () => {
  const t = setup({
    views: { 10: view(10, daysAgo(20)), 20: view(20, daysAgo(20), ["z.mjs"]) },
    commits: [],
    merged: [{ number: 11, title: "fix: a", mergedAt: daysAgo(15), files: files("a.mjs") }],
  }, [10, 20]);
  const json = t.run("--refresh", "--by", "model", "--min-n", "1", "--json");
  const [group] = JSON.parse(json.stdout).groups;
  assert.equal(group.success_rate, 1);
  assert.equal(group.rework_rate, 0.5);
  assert.equal(group.rework_checked, 2);
  assert.match(t.run("--by", "model", "--min-n", "1").stdout, /WAIT%\s+REWORK\s+ROUNDS\/RUN\s+BLOCKERS\/RUN\n.*100%.*50%/);
});
