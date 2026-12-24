import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "fleet-route");

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FIXTURE, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + "\\n");
if (a[0] === "auth" && a[1] === "token") {
  process.stdout.write("fake-token\\n");
  process.exit(0);
}
if (a[0] === "pr" && a[1] === "view") {
  const num = Number(a[2]);
  const repoIdx = a.indexOf("-R");
  const slug = repoIdx >= 0 ? a[repoIdx + 1] : null;
  const key = slug ? slug + "#" + num : String(num);
  const pr = (fx.byNumber || {})[key] || (fx.byNumber || {})[String(num)];
  if (!pr) process.exit(1);
  process.stdout.write(JSON.stringify(pr));
  process.exit(0);
}
if (a[0] === "pr" && a[1] === "list") {
  const repoIdx = a.indexOf("-R");
  const headIdx = a.indexOf("--head");
  const slug = repoIdx >= 0 ? a[repoIdx + 1] : null;
  const branch = headIdx >= 0 ? a[headIdx + 1] : null;
  const list = (fx.byBranch || {})[slug + ":" + branch] || [];
  process.stdout.write(JSON.stringify(list));
  process.exit(0);
}
process.exit(1);
`;

function initFakeRepo(dir, name, remoteUrl) {
  const repoDir = path.join(dir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync("git", ["init", "-q", repoDir]);
  spawnSync("git", ["-C", repoDir, "remote", "add", "origin", remoteUrl]);
  return repoDir;
}

function setup(ghFixture = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runs-backfill-test-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  const stateHome = path.join(dir, "state");
  const wmDir = path.join(stateHome, "workmux");
  const daDir = path.join(stateHome, "dotagents");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(wmDir, { recursive: true });
  fs.mkdirSync(daDir, { recursive: true });

  const ghPath = path.join(bin, "gh");
  fs.writeFileSync(ghPath, FAKE_GH);
  fs.chmodSync(ghPath, 0o755);

  const ghFixturePath = path.join(dir, "gh-fixture.json");
  const ghLogPath = path.join(dir, "gh.log");
  fs.writeFileSync(ghFixturePath, JSON.stringify(ghFixture));
  fs.writeFileSync(ghLogPath, "");

  const env = {
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: stateHome,
    FAKE_GH_FIXTURE: ghFixturePath,
    FAKE_GH_LOG: ghLogPath,
  };

  const runsPath = path.join(wmDir, "runs.jsonl");
  const factsPath = path.join(daDir, "run-facts.jsonl");
  const cleanupLogPath = path.join(daDir, "cleanup.log");

  const run = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  const writeJsonl = (filePath, rows) => {
    fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  };

  const readJsonl = (filePath) => {
    if (!fs.existsSync(filePath)) return [];
    return fs.readFileSync(filePath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  };

  return { dir, env, runsPath, factsPath, cleanupLogPath, ghLogPath, run, writeJsonl, readJsonl };
}

test("runs backfill dry-run reports counts and writes nothing, then backfill writes rows idempotently and groups under unknown config", () => {
  const r1 = "6b1f0a00-0000000000000001";
  const r2 = "6b1f0a00-0000000000000002";
  const r3 = "6b1f0a00-0000000000000003";
  const r4 = "6b1f0a00-0000000000000004";
  const r5 = "6b1f0a00-0000000000000005";
  const r6 = "6b1f0a00-0000000000000006";

  const pr1 = {
    number: 11,
    state: "MERGED",
    createdAt: "2026-01-10T10:10:00Z",
    mergedAt: "2026-01-10T11:00:00Z",
    closedAt: "2026-01-10T11:00:00Z",
    mergeCommit: { oid: "deadbeef1234" },
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "test" }],
    reviewDecision: "APPROVED",
    commits: [{ oid: "c1" }, { oid: "c2" }],
    files: [{ additions: 10, deletions: 3 }],
    reviews: [{ state: "COMMENTED", body: "looks good", submittedAt: "2026-01-10T10:30:00Z", commit: { oid: "0bb21b7" } }],
  };
  const pr2 = {
    number: 12,
    state: "CLOSED",
    createdAt: "2026-01-11T10:05:00Z",
    mergedAt: null,
    closedAt: "2026-01-11T10:40:00Z",
    mergeCommit: null,
    statusCheckRollup: [],
    reviewDecision: null,
    commits: [{ oid: "c3" }],
    files: [{ additions: 5, deletions: 1 }],
  };

  const t = setup({
    byBranch: {
      "KKogaa/demo:feat/one": [{ number: 11, state: "MERGED" }],
    },
    byNumber: {
      "KKogaa/demo#11": pr1,
      "KKogaa/demo#12": pr2,
      "KKogaa/demo#16": { ...pr1, number: 16 },
    },
  });

  const repo = initFakeRepo(t.dir, "demo", "https://github.com/KKogaa/demo.git");

  t.writeJsonl(t.runsPath, [
    {
      id: r1, repo, branch: "feat/one", worktree_path: path.join(t.dir, "demo__worktrees", "feat-one"),
      agent: "developer", harness: "claude-code", model: "sonnet", workmux_version: "0.1.100",
      started_at: Date.parse("2026-01-10T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-10T11:00:00Z") / 1000,
    },
    {
      id: r2, repo, branch: "feat/two-renamed", worktree_path: path.join(t.dir, "demo__worktrees", "feat-two"),
      agent: "developer", harness: "agy", model: "gemini",
      started_at: Date.parse("2026-01-11T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-11T10:40:00Z") / 1000,
    },
    {
      id: r3, repo, branch: "feat/no-pr", worktree_path: path.join(t.dir, "demo__worktrees", "feat-no-pr"),
      agent: "developer", harness: "claude-code", model: "sonnet",
      started_at: Date.parse("2026-01-12T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-12T10:20:00Z") / 1000,
    },
    {
      id: r4, repo, branch: "main", worktree_path: repo,
      agent: "orchestrator", harness: "agy", model: "gemini",
      started_at: Date.parse("2026-01-12T12:00:00Z") / 1000, ended_at: Date.parse("2026-01-12T12:15:00Z") / 1000,
    },
    {
      id: r5, repo, branch: "feat/already-done", worktree_path: path.join(t.dir, "demo__worktrees", "feat-done"),
      agent: "developer", harness: "claude-code", model: "sonnet",
      started_at: Date.parse("2026-01-13T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-13T11:00:00Z") / 1000,
    },
    {
      id: r6, repo, branch: "main", worktree_path: repo,
      agent: "developer", harness: "claude-code", model: "sonnet",
      started_at: Date.parse("2026-01-14T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-14T11:00:00Z") / 1000,
    },
  ]);

  fs.writeFileSync(
    t.cleanupLogPath,
    [
      `demo:feat-two pr-closed killed PR #12 (CLOSED) [run: ${r2}]`,
      `demo:main pr-merged killed PR #16 (MERGED) [run: ${r6}]`,
    ].join("\n") + "\n",
  );

  t.writeJsonl(t.factsPath, [
    {
      schema_version: 1, run_id: r4, at: "2026-01-12T12:00:00Z", type: "start",
      agent: "orchestrator", harness: "agy", model: "gemini",
      config: { commit: "abcdef1234567", dirty: false, models_sha256: "abc", workmux_version: "workmux 0.1.200" },
    },
    {
      schema_version: 1, run_id: r5, at: "2026-01-13T10:00:00Z", type: "start",
      agent: "developer", harness: "claude-code", model: "sonnet",
      config: { commit: "1234567abcdef", dirty: false, models_sha256: "xyz", workmux_version: "workmux 0.1.200" },
    },
    {
      schema_version: 1, run_id: r5, at: "2026-01-13T11:00:00Z", type: "outcome",
      stop_reason: "merged", pr: 15, pr_state: "merged", ci: "pass", ended_at: "2026-01-13T11:00:00Z",
    },
  ]);

  const beforeFacts = fs.readFileSync(t.factsPath, "utf8");
  const dry = t.run("runs", "backfill", "--dry-run");
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /would write rows for 5 run\(s\) \(3 with PR, 2 with no PR found\)/i);
  assert.equal(fs.readFileSync(t.factsPath, "utf8"), beforeFacts, "dry-run must not write");

  const first = t.run("runs", "backfill");
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /wrote rows for 5 run\(s\) \(3 with PR, 2 with no PR found\)/i);

  const facts = t.readJsonl(t.factsPath);
  const byRunAndType = (id, type) => facts.filter((f) => f.run_id === id && f.type === type);

  const r1Start = byRunAndType(r1, "start");
  assert.equal(r1Start.length, 1);
  assert.equal(r1Start[0].source, "backfill");
  assert.equal(r1Start[0].config, null);
  assert.equal(r1Start[0].at, "2026-01-10T10:00:00Z");

  const r1Out = byRunAndType(r1, "outcome");
  assert.equal(r1Out.length, 1);
  assert.equal(r1Out[0].source, "backfill");
  assert.equal(r1Out[0].stop_reason, "merged");
  assert.equal(r1Out[0].pr, 11);
  assert.equal(r1Out[0].pr_state, "merged");
  assert.equal(r1Out[0].ci, "pass");
  assert.equal(r1Out[0].spawn_to_merge_seconds, 3600);
  assert.equal(r1Out[0].commits, 2);
  assert.equal(r1Out[0].changed_files, 1);
  assert.equal(r1Out[0].additions, 10);
  assert.equal(r1Out[0].deletions, 3);

  assert.deepEqual(byRunAndType(r1, "review").map(({ round, verdict, commit, findings }) => ({ round, verdict, commit, findings })),
    [{ round: 1, verdict: null, commit: "0bb21b7", findings: null }]);

  const r2Out = byRunAndType(r2, "outcome");
  assert.equal(r2Out.length, 1);
  assert.equal(r2Out[0].source, "backfill");
  assert.equal(r2Out[0].stop_reason, "closed");
  assert.equal(r2Out[0].pr, 12);

  const r3Out = byRunAndType(r3, "outcome");
  assert.equal(r3Out.length, 1);
  assert.equal(r3Out[0].source, "backfill");
  assert.equal(r3Out[0].stop_reason, "abandoned");
  assert.equal(r3Out[0].pr, null);

  const r4Start = byRunAndType(r4, "start");
  assert.equal(r4Start.length, 1, "existing real start row must be preserved");
  assert.equal(r4Start[0].config.commit, "abcdef1234567");
  const r4Out = byRunAndType(r4, "outcome");
  assert.equal(r4Out.length, 1);
  assert.equal(r4Out[0].source, "backfill");
  assert.equal(r4Out[0].stop_reason, "abandoned");

  assert.equal(byRunAndType(r5, "outcome").length, 1, "run with outcome must not be touched");

  const r6Out = byRunAndType(r6, "outcome");
  assert.equal(r6Out.length, 1);
  assert.equal(r6Out[0].pr, 16, "cleanup.log PR must be resolved even on default branch");
  assert.equal(r6Out[0].stop_reason, "merged");

  for (const line of fs.readFileSync(t.factsPath, "utf8").trim().split("\n")) {
    assert.ok(Buffer.byteLength(`${line}\n`) <= 4096, "every fact row must be <= 4096 bytes");
  }

  const afterFirst = fs.readFileSync(t.factsPath, "utf8");
  const second = t.run("runs", "backfill");
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /wrote rows for 0 run\(s\)/i);
  assert.equal(fs.readFileSync(t.factsPath, "utf8"), afterFirst, "second backfill must write nothing");

  const groupedRes = t.run("runs", "--by", "config", "--json");
  assert.equal(groupedRes.code, 0, groupedRes.err);
  const grouped = JSON.parse(groupedRes.out);
  const unknownGroup = grouped.groups.find((g) => g.group === "unknown config");
  assert.ok(unknownGroup, `expected "unknown config" group in ${JSON.stringify(grouped.groups.map((g) => g.group))}`);
  assert.equal(unknownGroup.runs, 4);
});
