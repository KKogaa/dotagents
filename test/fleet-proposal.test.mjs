import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "bin", "fleet-route");
const SKILL = ".rulesync/skills/fleet/SKILL.md";
const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const { spawnSync } = require("child_process");
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + "\\n");
if (a[0] === "auth") { process.stdout.write("fake-token\\n"); process.exit(0); }
if (a[0] === "repo" && a[1] === "clone") process.exit(spawnSync("git", ["clone", "-q", process.env.FAKE_REMOTE, a[3]]).status);
if (a[0] === "pr" && a[1] === "create") { process.stdout.write("https://github.com/KKogaa/dotagents/pull/31\\n"); process.exit(0); }
process.exit(1);
`;

const AGY = { harness: "agy", model: "gemini-helium-medium" };
const SONNET = { harness: "claude-code", model: "sonnet", effort: "medium" };

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-proposal-test-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "bin");
  const seed = path.join(dir, "seed");
  const remote = path.join(dir, "remote.git");
  const state = path.join(dir, "state");
  const facts = path.join(state, "dotagents", "run-facts.jsonl");
  const log = path.join(dir, "gh.log");
  for (const d of [bin, path.dirname(facts), path.join(seed, path.dirname(SKILL))]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  for (const f of ["fleet-models.json", SKILL]) fs.copyFileSync(path.join(ROOT, f), path.join(seed, f));
  const env = {
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: dir,
    TMPDIR: dir,
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: state,
    FAKE_GH_LOG: log,
    FAKE_REMOTE: remote,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test",
  };
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
  git(seed, "init", "-q", "-b", "main");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "chore: seed");
  git(dir, "clone", "-q", "--bare", seed, remote);

  let n = 0;
  const addRuns = (candidate, total, merged, extra = {}) => {
    const rows = Array.from({ length: total }, (_, i) => {
      const run_id = `6b1f0a00-${String(++n).padStart(16, "0")}`;
      const ok = i < merged;
      return [
        { schema_version: 1, run_id, type: "start", at: "2026-01-15T10:00:00Z", agent: "developer", role: "implement",
          repo: "/home/dev/secret-work-repo", branch: "feat/secret-branch", ...candidate, config: { commit: "abc1234def" } },
        { schema_version: 1, run_id, type: "outcome", at: "2026-01-15T11:00:00Z", pr: n, pr_state: ok ? "merged" : "closed",
          ci: "pass", stop_reason: ok ? "merged" : "closed", ended_at: "2026-01-15T11:00:00Z", ...extra },
      ];
    }).flat();
    fs.appendFileSync(facts, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return {
    dir, remote, seed, git, addRuns, calls,
    run: (...args) => spawnSync(process.execPath, [SCRIPT, "propose", ...args], {
      encoding: "utf8", env: { ...env, WORKMUX_RUN_ID: "6b200000-1a2b3c4d5e6f7081" }, timeout: 60000,
    }),
    proposals: () => fs.readFileSync(facts, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.type === "proposal"),
    branches: () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n"),
  };
}

test("under 10 runs on one side reports not enough data and opens nothing", () => {
  const t = setup();
  t.addRuns(AGY, 12, 2);
  t.addRuns(SONNET, 9, 9);
  const res = t.run("--open");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /implement: .*gemini-helium-medium: 2\/12 .* vs .*sonnet.*: 9\/9 .*: not enough data/);
  assert.match(res.stdout, /No change is supported by the data: no pull request/);
  assert.deepEqual(t.branches(), ["main"]);
  assert.equal(t.calls().some((a) => a[0] === "pr"), false);
  assert.deepEqual(t.proposals(), []);
});

test("quota stops don't count against a candidate", () => {
  const t = setup();
  t.addRuns(AGY, 10, 10);
  t.addRuns(AGY, 20, 0, { stop_reason: "quota" });
  t.addRuns(SONNET, 10, 10);
  const res = t.run("--open");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /10\/10 succeeded \(100%\) vs .*10\/10 .*: no clear difference/);
  assert.deepEqual(t.branches(), ["main"]);
});

test("without --open a supported change is only reported", () => {
  const t = setup();
  t.addRuns(AGY, 10, 4);
  t.addRuns(SONNET, 10, 9);
  const res = t.run();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Dry run/);
  assert.deepEqual(t.branches(), ["main"]);
  assert.deepEqual(t.proposals(), []);
});

test("--open pushes the reorder, opens a PR with the evidence, records it and never merges", () => {
  const t = setup();
  t.addRuns(AGY, 10, 4);
  t.addRuns(SONNET, 10, 9);
  const base = t.git(t.seed, "rev-parse", "--short=7", "HEAD");
  const res = t.run("--open");
  assert.equal(res.status, 0, res.stderr);

  const branch = `chore/fleet-proposal-${base}-implement`;
  assert.deepEqual(t.branches(), [branch, "main"]);
  assert.deepEqual(t.git(t.remote, "diff", "--name-only", "main", branch).split("\n"), [SKILL, "fleet-models.json"]);
  const { roles } = JSON.parse(t.git(t.remote, "show", `${branch}:fleet-models.json`));
  assert.deepEqual(roles.implement.candidates.slice(0, 2), [SONNET, AGY]);
  assert.match(t.git(t.remote, "show", `${branch}:${SKILL}`),
    /^\| `implement` \| [^|]+ \| Claude Code `sonnet` \(medium\) \| agy `gemini-helium-medium`, /m);

  const create = t.calls().find((a) => a[0] === "pr" && a[1] === "create");
  const body = create[create.indexOf("--body") + 1];
  for (const expected of ["fleet-models.json", "- Before: agy gemini-helium-medium > ", "- After: claude-code sonnet (effort medium) > ",
    "4/10 succeeded (40%)", "9/10 succeeded (90%)", "agents: developer x10", "configs: abc1234 x10", "Wrong if:"]) {
    assert.ok(body.includes(expected), expected);
  }
  assert.doesNotMatch(body, /secret|\/home\//);
  assert.equal(t.calls().some((a) => a.includes("merge")), false);

  const [{ at, ...row }] = t.proposals();
  assert.deepEqual(row, { schema_version: 1, run_id: "6b200000-1a2b3c4d5e6f7081", type: "proposal", config_commit: base, pr: 31 });
  assert.deepEqual(fs.readdirSync(t.dir).filter((f) => f.startsWith("fleet-proposal-")), []);
  assert.equal(fs.existsSync(path.join(t.dir, ".claude")), false);
});
