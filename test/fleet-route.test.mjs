// Regression tests for bin/fleet-route. They run the real script against a fake `workmux`
// (and `gh`, `toktop`) on PATH and a throwaway HOME and XDG_STATE_HOME, so no real worker,
// tmux window or state is touched.
//   node --test test/fleet-route.test.mjs
import "./isolate.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveImplRole } from "../bin/lib/router.mjs";
import { STOP_REASON_ORDER, stopReasonFor } from "../bin/lib/runtime.mjs";
import { diskShortage } from "../bin/lib/worker-disk.mjs";

const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "fleet-route");
const SECRET = "ghp_FAKEsecretVALUEthatMustNeverPrint";
const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();
const ts = (msFromNow) => Math.floor((Date.now() + msFromNow) / 1000);
const utcPlus8 = (msFromNow) => new Date(Date.now() + msFromNow + 8 * 3600e3).toISOString().replace("T", " ").slice(0, 19);

const FAKE_WORKMUX = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_WM_FIXTURE, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_WM_LOG, JSON.stringify({ args: a, cwd: process.cwd() }) + "\\n");
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
const opt = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
if (a[0] === "--version") out((fx.version || "workmux 9.9.9-fake") + "\\n");
else if (a[0] === "status") {
  if (Array.isArray(fx.statusQueue) && fx.statusQueue.length) {
    const [next, ...statusQueue] = fx.statusQueue;
    const current = { ...fx, ...next, statusQueue };
    fs.writeFileSync(process.env.FAKE_WM_FIXTURE, JSON.stringify(current));
    if (next.exit) process.exit(next.exit);
    out({ agents: current.agents || [] });
    process.exit(0);
  }
  if (fx.statusFailures > 0) {
    fs.writeFileSync(process.env.FAKE_WM_FIXTURE, JSON.stringify({ ...fx, statusFailures: fx.statusFailures - 1 }));
    process.exit(1);
  }
  out({ agents: fx.agents || [] });
}
else if (a[0] === "capture") {
  const t = (fx.captures || {})[a[1]];
  if (t == null) { process.stderr.write("agent_not_found\\n"); process.exit(5); }
  out(t);
} else if (a[0] === "add" && a.includes("--help")) {
  out("Usage: workmux add [OPTIONS]\\n" + (fx.labelSupport ? "      --label <LABEL>  Dashboard label\\n" : "") +
    (fx.metaSupport ? "      --meta <KEY=VALUE>\\n          Run metadata (KEY=VALUE: agent, parent_run_id" + (fx.runIdSupport ? ", run_id" : "") + ")\\n  -w, --with-changes\\n" : ""));
} else if (a[0] === "add" && a.includes("--dry-run")) {
  out("Worktree: " + path.join(process.cwd() + "__worktrees", opt("--name")) + "\\nBranch:   x\\n");
} else if (a[0] === "add") {
  if (fx.addFails) { process.stderr.write("Error: boom\\n"); process.exit(1); }
  if (fx.addDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, fx.addDelayMs);
  fs.mkdirSync(path.join(process.cwd() + "__worktrees", opt("--name")), { recursive: true });
  if (fx.ledger) {
    const id = a.map((v) => v.startsWith("run_id=") && v.slice(7)).find(Boolean) || fx.ledger;
    const dir = path.join(process.env.XDG_STATE_HOME, "workmux");
    fs.mkdirSync(dir, { recursive: true });
    const row = { id, worktree_path: path.join(process.cwd() + "__worktrees", opt("--name")), started_at: Math.floor(Date.now() / 1000) };
    const stale = { ...row, id: "old-run", started_at: 1 };
    fs.appendFileSync(path.join(dir, "runs.jsonl"), "not json\\n" + JSON.stringify(row) + "\\n" + JSON.stringify(stale) + "\\n");
  }
  if (fx.recordAdds) {
    const current = JSON.parse(fs.readFileSync(process.env.FAKE_WM_FIXTURE, "utf8"));
    const command = String(opt("-a")).split(/\\s+/)[0];
    current.agents = [...(current.agents || []), {
      worktree: opt("--name"), project: path.basename(process.cwd()), status: "working",
      agent_kind: command, branch: "feat/test", project_path: process.cwd(), workdir: process.cwd(),
    }];
    fs.writeFileSync(process.env.FAKE_WM_FIXTURE, JSON.stringify(current));
  }
  out("created\\n");
} else if (a[0] === "path") out(path.join(process.cwd() + "__worktrees", a[1]) + "\\n");
else if (a[0] === "list") out(fx.list || []);
else if (a[0] === "board" && fx.board) out(a[1] === "schema" ? { v: 1 } : fx.board);
else if (a[0] === "remove") out("removed\\n");
else if (a[0] === "send" && a.includes("--help")) {
  out("Usage: workmux send [OPTIONS]\\n      --until <UNTIL>  [possible values: working, waiting, done" + (fx.checkSupport ? ", check" : "") + "]\\n");
} else if (a[0] === "send") {
  if (Array.isArray(fx.afterSendQueue) && fx.afterSendQueue.length) {
    const [next, ...rest] = fx.afterSendQueue;
    fs.writeFileSync(process.env.FAKE_WM_FIXTURE, JSON.stringify({ ...fx, ...next, afterSendQueue: rest }));
  } else if (fx.afterSend) {
    fs.writeFileSync(process.env.FAKE_WM_FIXTURE, JSON.stringify({ ...fx, ...fx.afterSend, afterSend: null }));
  }
  process.exit(fx.sendExit || 0);
} else process.exit(1);
`;

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FIXTURE, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args: a, hasToken: !!process.env.GH_TOKEN, cwd: process.cwd() }) + "\\n");
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
if (fx.down && a.join(" ").includes(fx.down.on)) {
  process.stderr.write(fx.down.err + "\\n");
  process.exit(1);
} else if (a[0] === "auth" && a[1] === "token") {
  const u = a[a.indexOf("-u") + 1];
  if (fx.tokens && fx.tokens[u]) out(fx.tokens[u] + "\\n");
  else process.exit(1);
} else if (a[0] === "pr" && a[1] === "view") {
  const pr = (fx.prs || []).find((p) => p.number === Number(a[2]));
  if (!pr) process.exit(1);
  out(pr);
} else if (a[0] === "pr" && a[1] === "list") {
  if (fx.failPrList) process.exit(1);
  const head = a.includes("--head") ? a[a.indexOf("--head") + 1] : null;
  out((fx.prs || []).filter((p) => !head || p.headRefName === head));
} else if (a[0] === "run" && a[1] === "list") {
  if (fx.failRunList) { process.stderr.write("HTTP 404\\n"); process.exit(1); }
  out(fx.runList || []);
} else if (a[0] === "api" && a[1].includes("/code-scanning/")) {
  if (fx.scanError) { process.stderr.write(fx.scanError + "\\n"); process.exit(1); }
  if (a[1].includes("/analyses")) out([{ created_at: fx.analysedAt || "2026-01-01T00:00:00Z" }]);
  else out((fx.alerts || []).map((x) => JSON.stringify(x) + "\\n").join(""));
} else if (a[0] === "api" && a[1] === "user") {
  out((fx.user || "KKogaa") + "\\n");
} else if (a[0] === "api" && a[1] === "graphql") {
  const q = a.find((x) => x.startsWith("query=")) || "";
  if (q.includes("projectsV2")) out({ data: { repository: { projectsV2: { nodes: fx.boardProjects || [] } } } });
  else if (q.includes("repositoryOwner")) out({ data: { repositoryOwner: { projectV2: { id: "PVT_1", url: "https://github.com/users/KKogaa/projects/1", title: "Board",
    fields: { nodes: fx.boardFields || [{ id: "FLD_S", name: "Status", options: [{ id: "OPT_TODO", name: "Todo" }, { id: "OPT_IP", name: "In Progress" }, { id: "OPT_DONE", name: "Done" }] }] } } } } });
  else out({ data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: fx.boardItems || [] } } } });
} else if (a[0] === "api" && a[1] === "-X") {
  out("");
} else if (a[0] === "api" && a[1].startsWith("repos/")) {
  const [, , , kind, ...rest] = a[1].split("?")[0].split("/");
  const flows = fx.workflows || {};
  if (!kind) out({ default_branch: "main", ...(fx.repo || { allow_auto_merge: false }) });
  else if (kind === "git") out({ object: { sha: fx.refSha || "" } });
  else if (kind === "branches") {
    if (a.includes("--paginate")) out((fx.branches || []).join("\\n") + "\\n");
    else out(fx.branch || { protected: false });
  }
  else if (kind === "issues") {
    if (!fx.issueLabels) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
    out(fx.issueLabels);
  }
  else if (kind === "commits") out({ check_runs: fx.checkRuns || [] });
  else if (kind === "actions" && rest[0] === "permissions") {
    if (fx.actionsError) { process.stderr.write(fx.actionsError + "\\n"); process.exit(1); }
    out({ enabled: fx.actionsEnabled !== false });
  } else if (kind === "actions") {
    const qs = new URLSearchParams(a[1].split("?")[1] || "");
    const ev = qs.get("event");
    const runs = (fx.runs || []).filter((r) => !ev || r.event === ev);
    out({ total_count: runs.length, workflow_runs: runs });
  } else if (rest.join("/") === ".github/workflows") {
    if (!Object.keys(flows).length) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
    out(Object.keys(flows).map((f) => ({ name: f, path: ".github/workflows/" + f })));
  } else out({ content: Buffer.from(flows[rest.at(-1)]).toString("base64") });
} else if (a[0] === "pr" && a[1] === "merge") {
  if (a.includes("--squash") && !a.includes("--auto")) {
    const prs = fx.prs.map((p) => (p.number === Number(a[2]) ? { ...p, state: "MERGED" } : p));
    fs.writeFileSync(process.env.FAKE_GH_FIXTURE, JSON.stringify({ ...fx, prs }));
  }
} else if (a[0] === "project" && a[1] === "item-edit") out("ok\\n");
else if (a[0] === "issue" && a[1] === "list") {
  if (fx.failIssueList) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  const state = a[a.indexOf("--state") + 1];
  out((fx.issueList || []).filter((i) => (i.state || "open") === state));
} else if (a[0] === "issue" && a[1] === "create") {
  if (fx.missingLabels) { process.stderr.write("could not add label: 'needs-decision' not found\\n"); process.exit(1); }
  fx.issueList = fx.issueList || [];
  const number = 100 + fx.issueList.length;
  fx.issueList.push({ number, state: "open", title: a[a.indexOf("--title") + 1], body: a[a.indexOf("--body") + 1], createdAt: new Date().toISOString(), author: { login: "KKogaa" } });
  fs.writeFileSync(process.env.FAKE_GH_FIXTURE, JSON.stringify(fx));
  out("https://github.com/" + a[a.indexOf("-R") + 1] + "/issues/" + number + "\\n");
} else if (a[0] === "label" && a[1] === "create") {
  delete fx.missingLabels;
  fs.writeFileSync(process.env.FAKE_GH_FIXTURE, JSON.stringify(fx));
} else if (a[0] === "project" && a[1] === "item-add") {
  if (fx.failItemAdd) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  out({ id: "PVTI_new" });
} else if (a[0] === "issue" && a[1] === "reopen") {
  if ((fx.failReopen || []).includes(Number(a[2]))) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  out("ok\\n");
} else if (a[0] === "issue" && (a[1] === "edit" || a[1] === "comment")) {
  if (a[1] === "edit" ? fx.failIssueEdit : fx.failIssueComment) { process.stderr.write("HTTP 502\\n"); process.exit(1); }
  const issue = fx.issues?.[a[2]];
  if (issue && a[1] === "edit") issue.labels.push({ name: a[a.indexOf("--add-label") + 1] });
  if (issue && a[1] === "comment") {
    issue.comments.push({ url: "c" + (issue.comments.length + 1), viewerDidAuthor: true, body: a[a.indexOf("--body") + 1] });
  }
  if (issue) fs.writeFileSync(process.env.FAKE_GH_FIXTURE, JSON.stringify(fx));
  out("ok\\n");
} else if (a[0] === "issue" && a[1] === "view") {
  if (fx.issueViewError) { process.stderr.write(fx.issueViewError + "\\n"); process.exit(1); }
  out(fx.issues?.[a[2]] || { state: fx.issueState || "CLOSED", labels: [], comments: [] });
}
else process.exit(1);
`;

const FAKE_TOKTOP = `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.FAKE_TOKTOP_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(fs.readFileSync(process.env.FAKE_TOKTOP_FIXTURE, "utf8"));
`;

const FAKE_TMUX = `#!/usr/bin/env node
const a = process.argv.slice(2);
require("fs").appendFileSync(process.env.FAKE_TMUX_LOG, JSON.stringify(a) + "\\n");
if (a[0] === "show-options") {
  const panes = JSON.parse(process.env.FAKE_TMUX_OPTS || "{}");
  process.stdout.write((panes[a[a.indexOf("-t") + 1]] || "") + "\\n");
}
`;

// A fake harness CLI on PATH, so every harness counts as installed.
const FAKE_CLI = "#!/bin/sh\\nexit 0\\n";

/** A live workmux agent as `workmux status --json` reports it. */
const agent = (worktree, kind, status, extra = {}) => ({
  worktree, branch: `feat/${worktree}`, project: "proj", project_path: "/nowhere/proj", status, pane_id: "%1",
  workdir: `/nowhere/proj__worktrees/${worktree}`, agent_kind: kind, updated_ts: ts(-60e3), ...extra,
});

const PINNED_ROLES = JSON.parse(fs.readFileSync(new URL("./fixtures/fleet-roles.json", import.meta.url), "utf8"));
const pinRoles = (models) => Object.entries(structuredClone(PINNED_ROLES)).forEach(([role, r]) => { models.roles[role].candidates = r.candidates; });

function setup(fx = {}, { copilotUsers = [], gh = null, toktop = null, workers = {}, state: initial = {}, config = null, shipped = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-route-test-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, ".copilot"), { recursive: true });
  fs.writeFileSync(path.join(bin, "workmux"), FAKE_WORKMUX, { mode: 0o755 });
  // the fakes start with `env node`, and PATH below has no Node where it is installed outside /usr/bin
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  for (const cli of ["claude", "agy", "copilot-fleet", "opencode"]) fs.writeFileSync(path.join(bin, cli), FAKE_CLI, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "gh"), gh ? FAKE_GH : "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "tmux"), FAKE_TMUX, { mode: 0o755 });
  // Never the real toktop: it would start claude and agy. Off unless a test gives quotas.
  const toktopBin = path.join(dir, "toktop-bin", "toktop");
  if (toktop) {
    fs.mkdirSync(path.dirname(toktopBin));
    fs.writeFileSync(toktopBin, FAKE_TOKTOP, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "toktop.json"), JSON.stringify({ schema_version: 1, offline: false, quotas: toktop }));
  }
  fs.writeFileSync(path.join(home, ".copilot", "config.json"),
    JSON.stringify({ loggedInUsers: copilotUsers, authTokens: { "github.com:x": SECRET } }));
  const fixture = path.join(dir, "fixture.json");
  const ghFixture = path.join(dir, "gh-fixture.json");
  const stateFile = path.join(dir, "state", "dotagents", "fleet-route.json");
  const write = (f) => fs.writeFileSync(fixture, JSON.stringify(f));
  write(fx);
  if (gh) fs.writeFileSync(ghFixture, JSON.stringify(gh));
  if (Object.keys(workers).length || Object.keys(initial).length) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ marks: {}, ...initial, workers }));
  }
  const env = {
    PATH: `${bin}:/usr/bin:/bin`, HOME: home,
    XDG_CONFIG_HOME: path.join(dir, "config"), XDG_STATE_HOME: path.join(dir, "state"),
    FAKE_WM_FIXTURE: fixture, FAKE_WM_LOG: path.join(dir, "workmux.log"),
    FAKE_GH_FIXTURE: ghFixture, FAKE_GH_LOG: path.join(dir, "gh.log"),
    FAKE_TMUX_LOG: path.join(dir, "tmux.log"),
    FLEET_ROUTE_TOKTOP: toktop ? toktopBin : "off",
    FAKE_TOKTOP_FIXTURE: path.join(dir, "toktop.json"), FAKE_TOKTOP_LOG: path.join(dir, "toktop.log"),
  };
  // fleet-route reads fleet-models.json next to its own bin/, so an edited config needs a copy.
  let script = SCRIPT;
  if (config) {
    const models = JSON.parse(fs.readFileSync(path.join(path.dirname(SCRIPT), "..", "fleet-models.json"), "utf8"));
    pinRoles(models);
    models.workers.min_free_gb = 0;
    config(models);
    fs.mkdirSync(path.join(dir, "repo", "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "repo", "fleet-models.json"), JSON.stringify(models));
    const rules = path.join(dir, "repo", ".rulesync", "skills", "fleet", "references");
    fs.mkdirSync(rules, { recursive: true });
    fs.copyFileSync(path.join(path.dirname(SCRIPT), "..", ".rulesync", "skills", "fleet", "references", "worker-rules.md"),
      path.join(rules, "worker-rules.md"));
    script = path.join(dir, "repo", "bin", "fleet-route.mjs");
    fs.copyFileSync(SCRIPT, script);
    fs.copyFileSync(path.join(path.dirname(SCRIPT), "board"), path.join(dir, "repo", "bin", "board"));
    fs.copyFileSync(path.join(path.dirname(SCRIPT), "fleet-merge"), path.join(dir, "repo", "bin", "fleet-merge"));
    fs.cpSync(path.join(path.dirname(SCRIPT), "lib"), path.join(dir, "repo", "bin", "lib"), { recursive: true });
  }
  if (!config && !shipped) {
    const overlay = path.join(env.XDG_CONFIG_HOME, "dotagents", "fleet-models.local.json");
    fs.mkdirSync(path.dirname(overlay), { recursive: true });
    fs.writeFileSync(overlay, JSON.stringify({ roles: PINNED_ROLES, workers: { min_free_gb: 0 } }));
  }
  const run = (...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8", cwd: dir });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const runIn = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8", cwd });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const runAsyncIn = (cwd, ...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, cwd });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
  const feed = (input, ...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { env, input, encoding: "utf8", cwd: dir });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const wmCalls = () => lines(env.FAKE_WM_LOG);
  const ghCalls = () => lines(env.FAKE_GH_LOG);
  const tmuxCalls = () => lines(env.FAKE_TMUX_LOG);
  return { dir, home, env, feed, run, runIn, runAsyncIn, state, write, wmCalls, ghCalls, tmuxCalls };
}

const git = (cwd, ...a) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...a], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

/** A repo whose worktree is the worker's (tests don't need a separate main checkout). */
function repoAt(dir, { branch = "main", origin = "https://github.com/KKogaa/proj.git", base = "main" } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", base);
  git(dir, "remote", "add", "origin", origin);
  git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  if (branch !== base) git(dir, "checkout", "-q", "-b", branch);
  return dir;
}

/** Test env as run inside a pane whose window has (or lacks) the codemaxxing option. */
const inPane = (t, pane, opts) => {
  Object.assign(t.env, { TMUX_PANE: pane, FAKE_TMUX_OPTS: JSON.stringify(opts) });
};

const worker = (name, harness, model, extra = {}) => ({
  name, project: "proj", repo: `/nowhere/proj`, path: `/nowhere/proj__worktrees/${name}`, branch: `feat/${name}`,
  base: "main", pr: null, harness, model, effort: null, role: "implement", agent: "developer",
  prompt: null, spawnedAt: iso(-3600e3), ...extra,
});

test("mark without a reset keeps the harness unavailable and never invents a reset time", () => {
  const t = setup();
  assert.match(t.run("mark", "agy", "exhausted", "--reason", "quota").out, /reset time unknown/);
  assert.equal(t.state().marks.agy.until, null);
  const pick = JSON.parse(t.run("pick", "developer", "--json", "--no-sync").out);
  assert.notEqual(pick.harness, "agy");
  assert.match(pick.skipped.find((s) => s.harness === "agy").skipped, /reset time unknown/);
  t.run("mark", "agy", "ok");
  assert.equal(t.state().marks.agy, undefined);
});

test("--until needs an explicit zone and is stored in UTC", () => {
  const t = setup();
  const bad = t.run("mark", "agy", "exhausted", "--until", "2099-12-01 10:00:14");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /needs an ISO time with a zone/);
  t.run("mark", "agy", "exhausted", "--until", "2099-12-01T10:00:00-05:00");
  assert.equal(t.state().marks.agy.until, "2099-12-01T15:00:00.000Z");
  assert.equal(t.run("mark", "agy", "exhausted", "--until", "2099-12-01T10:00:00Z", "--for", "1h").code, 1);
});

test("pick --agent-cmd prints the harness CLI with the candidate's model and effort for workmux add -a", () => {
  const t = setup();
  assert.equal(t.run("pick", "developer", "--no-sync", "--agent-cmd").out.trim(),
    "agy --dangerously-skip-permissions --model gemini-helium-medium");
  assert.equal(t.run("pick", "developer", "--no-sync", "--agent-cmd", "--skip", "agy").out.trim(),
    "claude --autocompact 200k --model sonnet --effort medium");
  const json = JSON.parse(t.run("pick", "reviewer", "--no-sync", "--json", "--skip", "agy").out);
  assert.equal(json.agentCmd, "claude --autocompact 200k --model opus --effort high");
});

test("worker launch settings apply to Copilot and OpenCode without changing other harnesses", () => {
  const t = setup({}, { copilotUsers: [{ host: "https://github.com", login: "someone" }] });
  const copilot = t.run("pick", "developer", "--no-sync", "--agent-cmd", "--skip", "agy,claude-code");
  assert.equal(copilot.out.trim(), "env COPILOT_LARGE_OUTPUT_THRESHOLD_BYTES=8192 copilot-fleet --model auto");
  const opencode = t.run("pick", "developer", "--no-sync", "--agent-cmd", "--skip", "agy,claude-code,copilot");
  assert.match(opencode.out.trim(),
    /^env 'OPENCODE_CONFIG_CONTENT=.*"reserved":850000.*' opencode --model zai-coding-plan\/glm-5\.4$/);
});

test("sync marks only the agy pool a 'resets in' error in a worker's output names, without printing it", () => {
  const at = ts(-60e3);
  const t = setup({
    agents: [agent("a1", "agy", "done", { updated_ts: at })],
    captures: { "proj:a1": `working...\nRESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h10m5s. ${SECRET}\n> `},
  });
  const r = t.run("sync");
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes(SECRET) && !r.out.includes("RESOURCE_EXHAUSTED"));
  const marks = t.state().marks;
  assert.equal(marks["agy:gemini"].until, new Date(at * 1000 + (2 * 3600 + 10 * 60 + 5) * 1e3).toISOString());
  assert.equal(marks["agy:gemini"].source, "capture");
  assert.ok(!marks.agy && !marks["agy:claude"]);
});

test("sync marks opencode from a z.ai window error until the window's end", () => {
  const at = ts(-60e3);
  const t = setup({
    agents: [agent("o1", "opencode", "done", { updated_ts: at })],
    captures: { "proj:o1": `Error: Usage limit reached for 5 hour. Your limit will reset at ${utcPlus8(2 * 3600e3)}` },
  });
  t.run("sync");
  assert.equal(t.state().marks.opencode.until, new Date(at * 1000 + 5 * 3600e3).toISOString());
  const pick = JSON.parse(t.run("pick", "implement", "--json", "--no-sync", "--skip", "agy,claude-code,copilot").out);
  assert.equal(pick.available, false);
});

test("stale quota errors in scrollback or with an already-passed reset time never mark opencode", () => {
  const stalePastReset = setup({
    agents: [agent("o1", "opencode", "done")],
    captures: { "proj:o1": `Error: Usage limit reached for 5 hour. Your limit will reset at ${utcPlus8(-9 * 60e3)}` },
  }, { workers: { "proj:o1": worker("o1", "opencode", "zai-coding-plan/glm-5.4") } });
  const syncPast = JSON.parse(stalePastReset.run("sync", "--json").out);
  assert.deepEqual([syncPast.changes, syncPast.suspected], [[], []]);
  assert.equal(stalePastReset.state().marks.opencode, undefined);
  assert.equal(stalePastReset.run("wait", "o1", "--any").code, 0);

  const staleExplicitZone = setup({
    agents: [agent("o1", "opencode", "done")],
    captures: { "proj:o1": `Error: Usage limit reached for 5 hour. Your limit will reset at ${iso(-5 * 60e3)}` },
  }, { workers: { "proj:o1": worker("o1", "opencode", "zai-coding-plan/glm-5.4") } });
  assert.equal(staleExplicitZone.run("wait", "o1", "--any").code, 0);
  assert.equal(staleExplicitZone.state().marks.opencode, undefined);

  const futureReset = utcPlus8(2 * 3600e3);
  const stalePriorTurn = setup({
    agents: [agent("o1", "opencode", "done")],
    captures: { "proj:o1": `Error: Usage limit reached for 5 hour. Your limit will reset at ${futureReset}\n❯ run the full test suite\nAll 66 tests pass.` },
  }, { workers: { "proj:o1": worker("o1", "opencode", "zai-coding-plan/glm-5.4") } });
  assert.equal(stalePriorTurn.run("wait", "o1", "--any").code, 0);
  assert.equal(stalePriorTurn.state().marks.opencode, undefined);

  const buried = [
    `Error: Usage limit reached for 5 hour. Your limit will reset at ${futureReset}`,
    ...Array.from({ length: 14 }, (_, i) => `output line ${i + 1}`),
  ].join("\n");
  const staleBuried = setup({
    agents: [agent("o1", "opencode", "done")],
    captures: { "proj:o1": buried },
  }, { workers: { "proj:o1": worker("o1", "opencode", "zai-coding-plan/glm-5.4") } });
  assert.equal(staleBuried.run("wait", "o1", "--any").code, 0);
  assert.equal(staleBuried.state().marks.opencode, undefined);
});

test("a worker that only talks about quotas is not a quota error, and working workers are not read", () => {
  const t = setup({
    agents: [agent("d1", "claude", "done"), agent("d2", "claude", "working")],
    captures: { "proj:d1": "I fixed the quota detection and the rate limit docs.\nAll tests pass.", "proj:d2": "You've hit your limit" },
  });
  const res = JSON.parse(t.run("sync", "--json").out);
  assert.deepEqual([res.changes, res.suspected], [[], []]);
  assert.ok(!t.wmCalls().some((c) => c.args[0] === "capture" && c.args[1] === "proj:d2"));
});

test("quota errors with no reset from two workers trip the breaker, and a later finished turn clears it", () => {
  const t = setup({
    agents: [agent("p1", "copilot", "done"), agent("p2", "copilot", "done")],
    captures: { "proj:p1": "Error: out of credits", "proj:p2": "Error: out of credits" },
  }, { copilotUsers: [{ host: "h", login: "l" }] });
  const one = setup({ agents: [agent("p1", "copilot", "done")], captures: { "proj:p1": "Error: out of credits" } });
  assert.deepEqual(JSON.parse(one.run("sync", "--json").out).suspected.map((s) => s.session), ["proj:p1"]);
  t.run("sync");
  const m = t.state().marks.copilot;
  assert.deepEqual([m.source, m.until], ["breaker", null]);
  t.write({ agents: [agent("p3", "copilot", "done", { updated_ts: ts(-1e3) })], captures: { "proj:p3": "Done." } });
  assert.match(t.run("sync").out, /copilot: cleared/);
  assert.ok(!t.state().marks.copilot);
});

test("sync never overrides a manual mark", () => {
  const t = setup({ agents: [agent("a1", "agy", "done")], captures: { "proj:a1": "Individual quota reached. Resets in 1h." } });
  t.run("mark", "agy:gemini", "exhausted", "--for", "2d");
  const before = t.state().marks["agy:gemini"];
  t.run("sync");
  assert.deepEqual(t.state().marks["agy:gemini"], before);
});

test("sync reads agy quota errors from agy's own logs", () => {
  const t = setup();
  const dir = path.join(t.home, ".gemini", "antigravity-cli", "log");
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 3600e3);
  at.setMilliseconds(0);
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = `${at.getFullYear()}${p2(at.getMonth() + 1)}${p2(at.getDate())}_000000`;
  const glog = `E${p2(at.getMonth() + 1)}${p2(at.getDate())} ${p2(at.getHours())}:${p2(at.getMinutes())}:${p2(at.getSeconds())}.702009     755 errorreport.go:282]`;
  fs.writeFileSync(path.join(dir, `cli-${stamp}-1.log`), [
    "I0101 00:00:00.000000 1 serve.go:30] Starting",
    `${glog} agent executor error: transport error (ResourceExhausted, HTTP 429): Third-party quota reached. Please switch to Gemini models. Resets in 10h0m0s.: RESOURCE_EXHAUSTED`,
  ].join("\n"));
  assert.match(t.run("sync").out, /agy:claude: exhausted until/);
  const m = t.state().marks["agy:claude"];
  assert.deepEqual([m.source, m.until], ["agy-log", new Date(at.getTime() + 10 * 3600e3).toISOString()]);
});

test("copilot counts as signed in from its config, without printing its tokens", () => {
  const t = setup({}, { copilotUsers: [{ host: "https://github.com", login: "someone" }] });
  const r = t.run("usage", "--json");
  const s = JSON.parse(r.out).copilot;
  assert.equal(s.available, true);
  assert.equal(s.authSource, "copilot sign-in");
  assert.ok(!r.out.includes(SECRET));
  assert.equal(JSON.parse(setup().run("usage", "--json").out).copilot.available, false);
});

test("permissions shows modes and counts only", () => {
  const t = setup();
  fs.mkdirSync(path.join(t.home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(t.home, ".claude", "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "acceptEdits", allow: [`Bash(echo ${SECRET})`], deny: [] } }));
  const r = t.run("permissions", "--json");
  const p = JSON.parse(r.out);
  assert.deepEqual([p.harnesses["claude-code"].defaultMode, p.harnesses["claude-code"].allow], ["acceptEdits", 1]);
  assert.ok(!r.out.includes(SECRET));
  assert.deepEqual(p.harnesses.agy.worker_args, ["--dangerously-skip-permissions"]);
});

test("spawn starts a workmux worker on the picked harness from origin/develop, with the worker rules, and records it", () => {
  const t = setup();
  const repo = repoAt(path.join(t.dir, "proj"));
  git(repo, "update-ref", "refs/remotes/origin/develop", "HEAD");
  const r = t.runIn(repo, "spawn", "developer", "feat/7-login", "--prompt", "Implement story #7", "--no-sync");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /proj:feat-7-login: developer on agy gemini-helium-medium/);
  const add = t.wmCalls().find((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
  const arg = (f) => add.args[add.args.indexOf(f) + 1];
  assert.deepEqual([add.args[1], arg("--name"), arg("-a"), arg("--base")],
    ["feat/7-login", "feat-7-login", "agy --dangerously-skip-permissions --model gemini-helium-medium", "origin/develop"]);
  assert.ok(add.args.includes("-b"));
  const prompt = fs.readFileSync(arg("-P"), "utf8");
  assert.match(prompt, /Act directly as the `developer` agent/);
  assert.match(prompt, /## Task\n\nImplement story #7/);
  const w = t.state().workers["proj:feat-7-login"];
  assert.deepEqual([w.harness, w.model, w.role, w.agent, w.repo, w.path],
    ["agy", "gemini-helium-medium", "implement", "developer", fs.realpathSync(repo), path.join(fs.realpathSync(repo) + "__worktrees", "feat-7-login")]);

  const pr = t.runIn(repo, "spawn", "reviewer", "--pr", "12", "--prompt", "Review PR #12", "--no-sync", "--skip", "agy", "--json");
  assert.equal(pr.code, 0, pr.err);
  const prAdd = t.wmCalls().filter((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"))[1];
  assert.deepEqual([prAdd.args[1], prAdd.args[prAdd.args.indexOf("--pr") + 1], prAdd.args.includes("--base")], ["pr-12", "12", false]);
  assert.equal(JSON.parse(pr.out).agent, "reviewer");

  const failed = setup({ addFails: true });
  const repo2 = repoAt(path.join(failed.dir, "proj"));
  const f = failed.runIn(repo2, "spawn", "developer", "feat/8", "--prompt", "x", "--no-sync");
  assert.equal(f.code, 1);
  assert.match(f.err, /workmux add failed .*boom/);
});

const factsFile = (t) => path.join(t.env.XDG_STATE_HOME, "dotagents", "run-facts.jsonl");
const facts = (t) => fs.readFileSync(factsFile(t), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const spawnJson = (t, cwd, ...extra) => {
  const r = t.runIn(cwd, "spawn", "developer", "feat/facts", "--prompt", "x", "--no-sync", "--json", ...extra);
  assert.equal(r.code, 0, r.err);
  return { ...JSON.parse(r.out), err: r.err };
};
const addedRunId = (t) => t.wmCalls().find((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"))
  .args.find((a) => a.startsWith("run_id="))?.slice("run_id=".length);

test("spawn appends one start row with the run id, the worker and the config version, and none of the prompt", () => {
  const t = setup({ metaSupport: true, runIdSupport: true, ledger: "unused", version: "workmux 1.2.3" }, { shipped: true });
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const w = spawnJson(t, repo, "--prompt", `Use ${SECRET} to log in`);
  const [row, ...more] = facts(t);
  assert.deepEqual(more, []);
  assert.match(w.runId, /^[0-9a-f]+-[0-9a-f]{16}$/);
  assert.equal(addedRunId(t), w.runId);
  assert.equal(t.state().workers["proj:feat-facts"].runId, w.runId);
  const { at, config, ...fields } = row;
  assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(fields, {
    schema_version: 1, run_id: w.runId, type: "start", agent: "developer", role: w.role, harness: w.harness,
    model: w.model, effort: w.effort, repo, branch: "feat/facts", base: "main", worktree_path: w.path,
    prompt_path: w.prompt, prompt_bytes: fs.statSync(w.prompt).size, spawn_cwd: repo,
  });
  const root = path.dirname(path.dirname(SCRIPT));
  assert.equal(config.commit, git(root, "rev-parse", "--short", "HEAD"));
  assert.equal(typeof config.dirty, "boolean");
  assert.equal(config.models_sha256, createHash("sha256").update(fs.readFileSync(path.join(root, "fleet-models.json"))).digest("hex"));
  assert.equal(config.workmux_version, "workmux 1.2.3");
  assert.ok(!fs.readFileSync(factsFile(t), "utf8").includes(SECRET));
});

test("on a workmux without --meta run_id=, spawn takes the id workmux recorded for the worktree", () => {
  const t = setup({ metaSupport: true, ledger: "6b1f0a00-9f2c4e1ab37d5c80" });
  const w = spawnJson(t, repoAt(path.join(t.dir, "proj")));
  assert.equal(addedRunId(t), undefined);
  assert.deepEqual([w.runId, facts(t)[0].run_id], ["6b1f0a00-9f2c4e1ab37d5c80", "6b1f0a00-9f2c4e1ab37d5c80"]);
});

test("the start row's dirty flag follows uncommitted changes to the fleet skill, worker rules and model table", () => {
  const changes = [null, "fleet-models.json", ".rulesync/skills/fleet/SKILL.md", ".rulesync/skills/fleet/references/worker-rules.md", "unrelated.txt"];
  const dirty = changes.map((change) => {
    const t = setup({}, { config: () => {} });
    const checkout = path.join(t.dir, "repo");
    git(checkout, "init", "-q");
    git(checkout, "add", "-A");
    git(checkout, "commit", "-q", "-m", "base");
    if (change) fs.appendFileSync(path.join(checkout, change), "\n");
    spawnJson(t, repoAt(path.join(t.dir, "proj")));
    return facts(t)[0].config.dirty;
  });
  assert.deepEqual(dirty, [false, true, true, true, false]);
});

test("spawn writes no start row when workmux add fails", () => {
  const t = setup({ addFails: true });
  const r = t.runIn(repoAt(path.join(t.dir, "proj")), "spawn", "developer", "feat/facts", "--prompt", "x", "--no-sync");
  assert.notEqual(r.code, 0);
  assert.ok(!fs.existsSync(factsFile(t)));
});

test("spawn still succeeds, with one warning line, when the facts file can't be written", () => {
  const t = setup();
  fs.mkdirSync(factsFile(t), { recursive: true });
  const w = spawnJson(t, repoAt(path.join(t.dir, "proj")));
  assert.equal(w.err.split("\n").filter((l) => l.includes("run facts not written")).length, 1, w.err);
  assert.ok(t.state().workers["proj:feat-facts"].runId);
});

test("a start row over 4096 bytes is skipped with a warning and the spawn still succeeds", () => {
  const t = setup();
  const w = spawnJson(t, repoAt(path.join(t.dir, "proj")), "--base", "x".repeat(5000));
  assert.match(w.err, /run facts not written: row is \d+ bytes, over 4096/);
  assert.ok(!fs.existsSync(factsFile(t)));
  assert.ok(t.state().workers["proj:feat-facts"].runId);
});

test("spawn warns when the task exceeds the configured character limit in text and JSON", () => {
  const t = setup({}, { config: (models) => { models.prompt.max_task_chars = 10; } });
  const repo = repoAt(path.join(t.dir, "proj"));
  const short = t.runIn(repo, "spawn", "developer", "feat/short", "--prompt", "1234567890", "--no-sync");
  assert.doesNotMatch(short.err, /task prompt/);

  const text = t.runIn(repo, "spawn", "developer", "feat/long", "--prompt", "12345678901", "--no-sync");
  assert.match(text.err, /warning: task prompt is 11 characters \(limit 10\)/);

  const json = t.runIn(repo, "spawn", "developer", "feat/json", "--prompt", "12345678901", "--no-sync", "--json");
  assert.equal(JSON.parse(json.out).warnings[0], "task prompt is 11 characters (limit 10); keep handoffs concise and point to files or PRs");
});

test("spawn passes supported label and effort metadata to workmux add (and the dry run)", () => {
  const t = setup({ labelSupport: true, metaSupport: true });
  const repo = repoAt(path.join(t.dir, "proj"));
  const r = t.runIn(repo, "spawn", "developer", "feat/7", "--prompt", "x", "--no-sync", "--skip", "agy");
  assert.equal(r.code, 0, r.err);
  const w = t.state().workers["proj:feat-7"];
  const adds = t.wmCalls().filter((c) => c.args[0] === "add" && !c.args.includes("--help"));
  assert.ok(adds.length >= 1);
  const label = `developer · ${w.model}/${w.effort}`;
  assert.ok(w.effort);
  adds.forEach((c) => assert.equal(c.args[c.args.indexOf("--label") + 1], label));
  const add = adds.find((c) => !c.args.includes("--dry-run"));
  const metas = add.args.flatMap((arg, i) => arg === "--meta" ? [add.args[i + 1]] : []);
  assert.deepEqual(metas, [`agent=developer`, `harness=${w.harness}`, `model=${w.model}`, `effort=${w.effort}`]);
});

test("spawn labels without /effort when the worker has none", () => {
  const t = setup({ labelSupport: true });
  const repo = repoAt(path.join(t.dir, "proj"));
  const r = t.runIn(repo, "spawn", "developer", "feat/7", "--prompt", "x", "--no-sync");
  assert.equal(r.code, 0, r.err);
  const w = t.state().workers["proj:feat-7"];
  const add = t.wmCalls().find((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
  assert.equal(add.args[add.args.indexOf("--label") + 1], w.effort ? `developer · ${w.model}/${w.effort}` : `developer · ${w.model}`);
});

test("spawn omits --label on a workmux that does not know it, and checks support once", () => {
  const t = setup();
  const repo = repoAt(path.join(t.dir, "proj"));
  const r = t.runIn(repo, "spawn", "developer", "feat/7", "--prompt", "x", "--no-sync");
  assert.equal(r.code, 0, r.err);
  const calls = t.wmCalls();
  assert.ok(calls.filter((c) => c.args[0] === "add" && !c.args.includes("--help")).every((c) => !c.args.includes("--label")));
  assert.equal(calls.filter((c) => c.args[0] === "add" && c.args.includes("--help")).length, 1);
});

test("spawn passes supported workmux cost metadata and omits the label when unsupported", () => {
  const t = setup({ metaSupport: true });
  const repo = repoAt(path.join(t.dir, "proj"));
  const r = t.runIn(repo, "spawn", "developer", "feat/metadata", "--prompt", "x", "--no-sync");
  assert.equal(r.code, 0, r.err);
  const add = t.wmCalls().find((c) => c.args[0] === "add" && !c.args.includes("--help") && !c.args.includes("--dry-run"));
  const metas = add.args.flatMap((arg, i) => arg === "--meta" ? [add.args[i + 1]] : []);
  assert.deepEqual(metas, ["agent=developer", "harness=agy", "model=gemini-helium-medium"]);
  assert.ok(!add.args.includes("--label"));
});

test("handoff spawn passes workmux cost metadata when supported", () => {
  const t = setup({
    metaSupport: true,
    agents: [agent("c1", "claude", "done")],
    captures: { "proj:c1": "You've hit your limit · resets 3pm" },
  }, { copilotUsers: [{ host: "h", login: "l" }] });
  const wt = repoAt(path.join(t.dir, "proj"), { branch: "feat/c1" });
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: {}, workers: { "proj:c1": worker("c1", "claude-code", "sonnet", {
      repo: fs.realpathSync(wt), path: fs.realpathSync(wt), branch: "feat/c1",
    }) },
  }));
  const r = t.run("handoff", "c1", "--json", "--spawn");
  assert.equal(r.code, 0, r.err);
  const add = t.wmCalls().find((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
  const metas = add.args.flatMap((arg, i) => arg === "--meta" ? [add.args[i + 1]] : []);
  const plan = JSON.parse(r.out);
  assert.deepEqual(metas, [
    "agent=developer",
    `harness=${plan.to.harness}`,
    `model=${plan.to.model}`,
  ]);
});

test("spawn trusts an agy worker's exact worktree path before starting it, once, keeping agy's other settings", () => {
  const t = setup();
  const repo = repoAt(path.join(t.dir, "proj"));
  const settingsFile = path.join(t.home, ".gemini", "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ model: "x", permissions: { allow: ["a"] }, trustedWorkspaces: ["/elsewhere"] }));
  const wtPath = path.join(fs.realpathSync(repo) + "__worktrees", "feat-7");
  const r = t.runIn(repo, "spawn", "developer", "feat/7", "--prompt", "x", "--no-sync");
  assert.equal(r.code, 0, r.err);
  const calls = t.wmCalls().filter((c) => c.args[0] === "add" && !c.args.includes("--help"));
  assert.deepEqual(calls.map((c) => c.args.includes("--dry-run")), [true, false], "trusted before the real add");
  const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  assert.deepEqual(settings, { model: "x", permissions: { allow: ["a"] }, trustedWorkspaces: ["/elsewhere", wtPath] });
  assert.equal(t.state().workers["proj:feat-7"].trusted, wtPath);

  t.runIn(repo, "spawn", "developer", "feat/7", "--prompt", "x", "--no-sync");
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")).trustedWorkspaces, ["/elsewhere", wtPath], "idempotent");

  const claude = t.runIn(repo, "spawn", "developer", "feat/8", "--prompt", "x", "--no-sync", "--skip", "agy");
  assert.equal(claude.code, 0, claude.err);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).trustedWorkspaces.length, 2, "only agy workers are trusted");

  const fresh = setup();
  const repo2 = repoAt(path.join(fresh.dir, "proj"));
  assert.equal(fresh.runIn(repo2, "spawn", "developer", "feat/9", "--prompt", "x", "--no-sync").code, 0);
  const created = path.join(fresh.home, ".gemini", "antigravity-cli", "settings.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(created, "utf8")).trustedWorkspaces, [path.join(fs.realpathSync(repo2) + "__worktrees", "feat-9")]);

  fs.writeFileSync(created, "{ not json");
  const bad = fresh.runIn(repo2, "spawn", "developer", "feat/10", "--prompt", "x", "--no-sync");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /not valid JSON/);
  assert.equal(fs.readFileSync(created, "utf8"), "{ not json", "a broken file is never overwritten");
  assert.ok(!fresh.wmCalls().some((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && c.args[1] === "feat/10"));
});

test("spawn never trusts a --pr agy worker, and takes the trust back when workmux add fails", () => {
  const t = setup();
  const repo = repoAt(path.join(t.dir, "proj"));
  const settingsFile = path.join(t.home, ".gemini", "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ model: "x", trustedWorkspaces: ["/elsewhere"] }));
  const pr = t.runIn(repo, "spawn", "reviewer", "--pr", "12", "--prompt", "Review PR #12", "--no-sync");
  assert.equal(pr.code, 0, pr.err);
  assert.equal(t.state().workers["proj:pr-12"].harness, "agy");
  assert.equal(t.state().workers["proj:pr-12"].trusted, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), { model: "x", trustedWorkspaces: ["/elsewhere"] });
  assert.ok(!t.wmCalls().some((c) => c.args.includes("--dry-run")), "no trust planned for a PR checkout");

  t.write({ addFails: true });
  const failed = t.runIn(repo, "spawn", "developer", "feat/7", "--prompt", "x", "--no-sync");
  assert.equal(failed.code, 1);
  assert.match(failed.err, /workmux add failed/);
  assert.ok(t.wmCalls().some((c) => c.args.includes("--dry-run") && c.args[1] === "feat/7"), "it was trusted before add");
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), { model: "x", trustedWorkspaces: ["/elsewhere"] });
});

const claudeSpawn = (t, repo, ...args) => t.runIn(repo, "spawn", "developer", ...args, "--prompt", "x", "--no-sync", "--skip", "agy");

test("spawn trusts the main checkout for Claude Code, not the worktree, keeping every other key", () => {
  const t = setup();
  const repo = repoAt(path.join(t.dir, "proj"));
  const linked = path.join(t.dir, "linked");
  git(repo, "worktree", "add", "-q", "-b", "side", linked);
  const root = fs.realpathSync(repo);
  const file = path.join(t.home, ".claude.json");
  const others = { "/elsewhere": { hasTrustDialogAccepted: false, history: ["h"] } };
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ userID: "u", projects: others }), { mode: 0o640 });
  fs.chmodSync(file, 0o640);

  const r = claudeSpawn(t, linked, "feat/7");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(read(), { userID: "u", projects: { ...others, [root]: { hasTrustDialogAccepted: true } } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert.equal(t.state().workers["linked:feat-7"].trusted, undefined, "cleanup has nothing to take back");

  fs.writeFileSync(file, JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: false, allowedTools: ["a"] } } }));
  assert.equal(claudeSpawn(t, repo, "feat/8").code, 0);
  assert.deepEqual(read().projects[root], { hasTrustDialogAccepted: true, allowedTools: ["a"] });

  const before = fs.statSync(file).ino;
  assert.equal(claudeSpawn(t, repo, "feat/9").code, 0);
  assert.equal(fs.statSync(file).ino, before, "no write when already trusted");
});

test("spawn writes no Claude Code trust for --pr workers, their handoffs or other harnesses", () => {
  const t = setup({}, { workers: { "proj:pr-12": worker("pr-12", "claude-code", "sonnet", { pr: 12 }) } });
  const repo = repoAt(path.join(t.dir, "proj"));
  const file = path.join(t.home, ".claude.json");

  const pr = t.runIn(repo, "spawn", "reviewer", "--pr", "12", "--name", "review", "--prompt", "x", "--no-sync", "--skip", "agy");
  assert.equal(pr.code, 0, pr.err);
  assert.equal(t.state().workers["proj:review"].harness, "claude-code");
  const handoff = claudeSpawn(t, repo, "pr-12-handoff", "--from", "proj:pr-12");
  assert.equal(handoff.code, 0, handoff.err);
  const again = claudeSpawn(t, repo, "pr-12-again", "--from", "proj:pr-12-handoff");
  assert.equal(again.code, 0, again.err);
  const agy = t.runIn(repo, "spawn", "developer", "feat/7", "--prompt", "x", "--no-sync");
  assert.equal(agy.code, 0, agy.err);
  assert.equal(t.state().workers["proj:feat-7"].harness, "agy");
  assert.ok(!fs.existsSync(file));
});

test("spawn starts no Claude Code worker over an invalid ~/.claude.json", () => {
  const t = setup();
  const repo = repoAt(path.join(t.dir, "proj"));
  const file = path.join(t.home, ".claude.json");
  fs.writeFileSync(file, "{ not json");

  const r = claudeSpawn(t, repo, "feat/7");
  assert.equal(r.code, 1);
  assert.match(r.err, /not valid JSON.*trust the folder by hand/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
  assert.ok(!t.wmCalls().some((c) => c.args[0] === "add" && !c.args.includes("--help")));
});

test("wait settles on done and waiting, and doesn't trust agy's done when its output asks the human", () => {
  const workers = { "proj:c1": worker("c1", "claude-code", "sonnet"), "proj:a1": worker("a1", "agy", "gemini-helium-medium") };
  const done = setup({ agents: [agent("c1", "claude", "done")], captures: { "proj:c1": "All done." } }, { workers });
  assert.equal(done.run("wait", "c1", "--any").code, 0);

  const waiting = setup({
    agents: [agent("c1", "claude", "waiting")],
    captures: { "proj:c1": "Do you want to allow this?\n> Allow once\n  Deny\nEnter to select" },
  }, { workers });
  const w = waiting.run("wait", "c1", "--any");
  assert.equal(w.code, 2);
  assert.match(w.out, /waiting for the human/);

  const gate = setup({ agents: [agent("a1", "agy", "done")], captures: { "proj:a1": "PR is ready.\nShall I push the branch now?\n\n? for shortcuts\n" } }, { workers });
  const g = gate.run("wait", "proj:a1", "--any", "--json");
  assert.equal(g.code, 2);
  assert.match(JSON.parse(g.out).outcome, /agy shows done, but its last output asks the human/);

  const agyDone = setup({ agents: [agent("a1", "agy", "done")], captures: { "proj:a1": "Opened PR #3. Review passed: Ready to merge.\n? for shortcuts" } }, { workers });
  assert.equal(agyDone.run("wait", "a1", "--any").code, 0);

  const fresh = setup({ agents: [agent("c1", "claude", "done", { updated_ts: ts(5e3) })], captures: { "proj:c1": "ok" } }, { workers });
  assert.equal(fresh.run("wait", "c1").code, 0, "a turn that ended after the wait started settles without --any");
});

test("wait only reports a current prompt, not an answered question in the scrollback while working", () => {
  const workers = { "proj:c1": worker("c1", "copilot", "auto") };
  const capture = [
    "● Asked user Which path should I take for the change?",
    "└ Review gate: Allow one reviewer gate agent in this worker",
    "Using tool: Read",
    "◉ Running · ctrl+c interrupt",
  ].join("\n");
  const t = setup({ agents: [agent("c1", "copilot", "waiting")], captures: { "proj:c1": capture } }, { workers });
  const r = t.run("wait", "c1", "--any", "--timeout", "1s", "--interval", "1s");
  assert.equal(r.code, 5, r.out);
  assert.doesNotMatch(r.out, /waiting for the human/);
});

test("a Claude running footer overrides an older question in the transcript", () => {
  const workers = { "proj:c1": worker("c1", "claude-code", "sonnet") };
  const capture = [
    "● Asked user Which path should I take?",
    "└ Review gate: Allow one reviewer gate agent in this worker",
    "Using tool: Read",
    "✻ Working (3s · esc to interrupt)",
  ].join("\n");
  const t = setup({ agents: [agent("c1", "claude", "done")], captures: { "proj:c1": capture } }, { workers });
  const r = t.run("wait", "c1", "--any", "--timeout", "1s", "--interval", "1s");
  assert.equal(r.code, 5, r.out);
  assert.doesNotMatch(r.out, /waiting for the human/);
});

test("a done worker's answered-question marker is not a pending question", () => {
  const workers = { "proj:c1": worker("c1", "copilot", "auto") };
  const capture = [
    "● Asked user Which path should I take?",
    "└ Review gate: Allow one reviewer gate agent in this worker",
  ].join("\n");
  const t = setup({ agents: [agent("c1", "copilot", "done")], captures: { "proj:c1": capture } }, { workers });
  assert.equal(t.run("wait", "c1", "--any").code, 0);
});

test("wait reports an open Copilot selection dialog at the bottom of the pane", () => {
  const workers = { "proj:c1": worker("c1", "copilot", "auto") };
  const capture = [
    "● Asked user Which path should I take?",
    "└ Review gate: Continue with the default",
    "",
    "Copilot needs information.",
    "Do you want to allow this?",
    "> Allow once",
    "  Deny",
    "enter to select",
  ].join("\n");
  const t = setup({ agents: [agent("c1", "copilot", "waiting")], captures: { "proj:c1": capture } }, { workers });
  const r = t.run("wait", "c1", "--any");
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /waiting for the human on a copilot permission dialog/);
});

test("wait reports a Copilot question form as a question, not a permission dialog", () => {
  const workers = { "proj:c1": worker("c1", "copilot", "auto") };
  const capture = [
    "Copilot needs information.",
    "Which storage should the design use?",
    "> 1. Local files",
    "  2. A database",
    "Enter to select",
  ].join("\n");
  const t = setup({ agents: [agent("c1", "copilot", "waiting")], captures: { "proj:c1": capture } }, { workers });
  const r = t.run("wait", "c1", "--any", "--timeout", "1s", "--interval", "1s");
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /waiting for the human: read .* and relay its question/);
});

test("wait reports agy's file access dialog as waiting, and not a pane that moved past it", () => {
  const workers = { "proj:a1": worker("a1", "agy", "gemini-helium-medium") };
  const dialog = [
    "● Read(/repo__worktrees/a1/.git)",
    "───────────────",
    "File access",
    "Read: /repo__worktrees/a1/.git",
    "Allow access to this file?",
    "> 1. Yes, allow access",
    "  2. Yes, and always allow access to '/repo__worktrees/a1'",
    "  3. No, deny permission",
    "↑/↓ Navigate · esc to cancel",
  ].join("\n");
  const wait = (status, pane) => setup({ agents: [agent("a1", "agy", status)], captures: { "proj:a1": pane } }, { workers })
    .run("wait", "a1", "--any", "--timeout", "1s", "--interval", "1s");

  const open = wait("working", dialog);
  assert.equal(open.code, 2, open.out);
  assert.match(open.out, /waiting for the human on an agy permission dialog/);
  assert.equal(wait("working", dialog.replace("> 1.", "❯ 1.")).code, 2, "a ❯ selector is read too");

  for (const after of [
    "● Read(.git)\n  gitdir: /repo/.git/worktrees/a1\n● Edit(a.js)\n  updated\n⣾ Working · esc to interrupt",
    "● Done reading. Editing a.js now.\n  one\n  two\n  three",
    "That was the dialog.\n? for shortcuts",
  ]) {
    const r = wait("working", `${dialog}\n${after}`);
    assert.equal(r.code, 5, `${after}: ${r.out}`);
  }

  const quoting = setup({ agents: [agent("c1", "claude", "done")], captures: { "proj:c1": dialog } },
    { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } });
  assert.equal(quoting.run("wait", "c1", "--any").code, 0, "another harness quoting agy's dialog isn't stuck on it");
});

test("wait reports an open path-permission dialog at the bottom of the pane", () => {
  const workers = { "proj:c1": worker("c1", "copilot", "auto") };
  const capture = [
    "Allow Copilot to access this path?",
    "> 1. Allow once",
    "  2. Always allow for this workspace",
    "  3. Deny",
    "Enter to select",
  ].join("\n");
  const t = setup({ agents: [agent("c1", "copilot", "waiting")], captures: { "proj:c1": capture } }, { workers });
  assert.equal(t.run("wait", "c1", "--any").code, 2);
});

test("wait retries transient workmux status read failures", () => {
  const workers = { "proj:c1": worker("c1", "claude-code", "sonnet") };
  const t = setup({
    statusFailures: 2,
    agents: [agent("c1", "claude", "done", { updated_ts: ts(5e3) })],
    captures: { "proj:c1": "All done." },
  }, { workers });
  const r = t.run("wait", "c1", "--interval", "1s", "--json");
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(t.wmCalls().filter((c) => c.args[0] === "status").length, 4);
  assert.equal(JSON.parse(r.out).retries, undefined);
});

test("wait uses the configured limit for transient status read retries", () => {
  const workers = { "proj:c1": worker("c1", "claude-code", "sonnet") };
  const t = setup({
    statusFailures: 3,
    agents: [agent("c1", "claude", "done", { updated_ts: ts(5e3) })],
    captures: { "proj:c1": "All done." },
  }, {
    workers,
    config: (models) => { models.workmux.status_read_max_retries = 1; },
  });
  const r = t.run("wait", "c1", "--interval", "1s", "--json");
  assert.equal(r.code, 1, r.out);
  assert.match(JSON.parse(r.out).outcome, /could not read workmux status after 1 retries/);
  assert.equal(t.wmCalls().filter((c) => c.args[0] === "status").length, 3);
});

test("wait ignores a transient startup waiting status until the first turn starts", () => {
  const workers = { "proj:c1": worker("c1", "claude-code", "sonnet") };
  const t = setup({
    agents: [agent("c1", "claude", "waiting")],
    statusQueue: [
      { agents: [agent("c1", "claude", "waiting")] },
      { agents: [agent("c1", "claude", "working")] },
    ],
    captures: { "proj:c1": "Starting up..." },
  }, { workers });
  const r = t.run("wait", "c1", "--first-turn", "--interval", "1s");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /took its first turn/);
});

test("wait is bounded and reports a usage limit with its own code", () => {
  const workers = { "proj:c1": worker("c1", "claude-code", "sonnet"), "proj:a1": worker("a1", "agy", "gemini-helium-medium") };
  const busy = setup({ agents: [agent("c1", "claude", "working")], captures: { "proj:c1": "thinking" } }, { workers });
  const started = Date.now();
  assert.equal(busy.run("wait", "c1", "--timeout", "2s", "--interval", "1s").code, 5);
  assert.ok(Date.now() - started < 10e3);

  const limited = setup({
    agents: [agent("a1", "agy", "done")],
    captures: { "proj:a1": `Individual quota reached. Resets in 3h. ${SECRET}` },
  }, { workers });
  const r = limited.run("wait", "a1", "--any");
  assert.equal(r.code, 4);
  assert.match(r.out, /usage limit, resets by/);
  assert.ok(!r.out.includes(SECRET));
  assert.equal(limited.state().marks["agy:gemini"].source, "capture");
});

test("wait --first-turn passes once the worker is working, and fails when it never reports a status", () => {
  const workers = { "proj:w1": worker("w1", "agy", "gemini-helium-medium") };
  const ok = setup({ agents: [agent("w1", "agy", "working")], captures: { "proj:w1": "reading files" } }, { workers });
  const r = ok.run("wait", "w1", "--first-turn");
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /took its first turn/);

  const never = setup({ agents: [] }, { workers });
  const n = never.run("wait", "w1", "--first-turn", "--timeout", "1s", "--interval", "1s");
  assert.equal(n.code, 6);
  assert.match(n.out, /never reported a status/);

  const unknown = setup({ agents: [] });
  assert.equal(unknown.run("wait", "nope").code, 1);
});

test("send maps workmux send's outcome and applies the agy gate check", () => {
  const workers = { "proj:a1": worker("a1", "agy", "gemini-helium-medium") };
  const asks = setup({ agents: [agent("a1", "agy", "done")], captures: { "proj:a1": "Plan:\n1. x\nDo you approve this plan?" } }, { workers });
  const r = asks.run("send", "a1", "yes, push");
  assert.equal(r.code, 2);
  const send = asks.wmCalls().find((c) => c.args[0] === "send" && !c.args.includes("--help"));
  assert.deepEqual(send.args.slice(0, 6), ["send", "proj:a1", "--wait", "--until", "working,done,waiting", "--timeout"]);
  assert.deepEqual(send.args.slice(-2), ["--", "yes, push"]);

  const dialog = setup({ agents: [agent("a1", "agy", "waiting")], sendExit: 3 }, { workers });
  assert.equal(dialog.run("send", "a1", "x").code, 2);
  const slow = setup({ agents: [agent("a1", "agy", "working")], captures: { "proj:a1": "running tests" }, sendExit: 124 }, { workers });
  assert.equal(slow.run("send", "a1", "x").code, 5);
  const gone = setup({ agents: [], sendExit: 7 }, { workers });
  assert.equal(gone.run("send", "a1", "x").code, 6);
});

// The bottom of a Claude Code pane: the turn's timing line, the input box (which can hold
// grey suggested text, wrapped over several lines) and the footer.
const claudeScreen = (message, input = "") => [
  message,
  "",
  "✻ Churned for 3m 3s · done 10:18 AM",
  "",
  "─".repeat(100),
  `❯ ${input}`,
  "─".repeat(100),
  "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt",
  "  PR #8",
].join("\n");

const PUSH_GATE = [
  "● Tests pass and the change is committed locally.",
  "",
  "  Can I push feat/usage-based-routing to KKogaa/dotagents, open a PR into main, run the reviewer",
  "  and publish its comments, and resolve the threads that get fixed?",
].join("\n");

const SUMMARY = [
  "● Done: https://github.com/KKogaa/proj/pull/8",
  "",
  "  Review verdict: Ready to merge. All 62 tests pass and CI is green.",
].join("\n");

const claudeWait = (screen, ...cmd) => {
  const t = setup({ agents: [agent("c1", "claude", "done")], captures: { "proj:c1": screen } },
    { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } });
  return t.run(...cmd);
};

test("a Claude Code worker that shows done but asked its push gate in plain text counts as waiting", () => {
  const screen = claudeScreen(PUSH_GATE, "yes, push it, open the PR and run the reviewer");
  const waited = claudeWait(screen, "wait", "c1", "--any");
  assert.equal(waited.code, 2, waited.out);
  assert.match(waited.out, /claude-code shows done, but its last output asks the human/);
  assert.equal(claudeWait(screen, "send", "c1", "go on").code, 2);
});

const claudeWaiting = (screen, ...cmd) => {
  const t = setup({ agents: [agent("c1", "claude", "waiting")], captures: { "proj:c1": screen } },
    { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } });
  return t.run(...cmd);
};

test("a worker workmux marks waiting that asked a plain-text gate settles as waiting for the human, in wait and send", () => {
  const screen = claudeScreen(PUSH_GATE);
  const waited = claudeWaiting(screen, "wait", "c1", "--timeout", "3s", "--interval", "1s");
  assert.equal(waited.code, 2, waited.out);
  assert.match(waited.out, /last output asks the human/);
  assert.equal(claudeWaiting(screen, "send", "c1", "go on").code, 2);
});

test("a worker marked waiting with no gate keeps polling, and at the timeout is never reported as still working", () => {
  const screen = claudeScreen(SUMMARY);
  const waited = claudeWaiting(screen, "wait", "c1", "--timeout", "2s", "--interval", "1s");
  assert.equal(waited.code, 5, waited.out);
  assert.match(waited.out, /still waiting/);
  assert.doesNotMatch(waited.out, /still working/);
});

test("a finished Claude Code worker stays done, whatever its input box suggests", () => {
  const suggestions = ["", "yes, push it, open the PR and run the reviewer", "can you also confirm the docs are right\n  and should we merge it now?"];
  for (const suggestion of suggestions) {
    const screen = claudeScreen(SUMMARY, suggestion);
    const waited = claudeWait(screen, "wait", "c1", "--any");
    assert.equal(waited.code, 0, `${suggestion}: ${waited.out}`);
    assert.equal(claudeWait(screen, "send", "c1", "thanks").code, 0);
  }
});

test("Claude Code's chrome doesn't push the question out of the lines that are checked", () => {
  const chrome = Array(12).fill("✻ Worked for 1h 2m 3s · done 10:18 AM").join("\n");
  assert.equal(claudeWait(`${PUSH_GATE}\n${chrome}`, "wait", "c1", "--any").code, 2);
});

const agyWait = (screen, { agoMs = 60e3, harness = "agy", fx = {}, cmd = ["wait", "a1", "--any", "--timeout", "3s", "--interval", "1s"] } = {}) => {
  const kind = harness === "agy" ? "agy" : "claude";
  const t = setup({ agents: [agent("a1", kind, "done", { updated_ts: ts(-agoMs) })], captures: { "proj:a1": screen }, ...fx },
    { workers: { "proj:a1": worker("a1", harness, "any") } });
  const r = t.run(...cmd);
  const sends = () => t.wmCalls().filter((c) => c.args[0] === "send" && !c.args.includes("--help"));
  return { ...r, sends: sends(), again: () => ({ ...t.run(...cmd), sends: sends() }) };
};
const agyScreen = (message) => [message, "", "─".repeat(100), ">", "─".repeat(100), "? for shortcuts    auto · Gemini · medium"].join("\n");

test("wait keeps waiting, silently, on an agy worker that shows done while its subagent runs", () => {
  const messages = [
    "Pushed, opened PR #27 and invoked the\nreviewer subagent. Waiting for the review verdict.",
    "PR #28 is open. Running the `reviewer` gate now — waiting for its\nreview result.",
    "Waiting for `review-verifier` to verify the candidate findings.",
    "The `reviewer` is still running.\nWaiting for its completion message so I can resolve the threads and report the result.",
    "Waiting for the `reviewer` subagent.",
    "Re-review requested. Waiting for the re-review verdict.",
  ];
  for (const message of messages) {
    const r = agyWait(agyScreen(message));
    assert.equal(r.code, 5, `${message}: ${r.out}`);
    assert.match(r.out, /waiting on a subagent/);
    assert.equal(r.sends.length, 0, message);
  }
});

test("wait still settles an agy worker whose output isn't waiting on a subagent, or that asks the human", () => {
  const done = [
    "Done: PR #8. Review verdict: Ready to merge.",
    "Done. The PR is waiting on a human reviewer to approve.",
    "PR #8 is open, waiting on the reviewer.",
    "PR #8 is open, waiting for the reviewer's approval.",
    "PR #8 is open, waiting on the review result from your team.",
    "Waiting for the review verdict.\nThe verdict is in: Ready to merge. All checks pass. Nothing left for you.",
  ];
  for (const message of done) assert.equal(agyWait(agyScreen(message)).code, 0, message);
  const asks = agyWait(agyScreen("Waiting for the reviewer subagent. Should I also proceed with the rename?"));
  assert.equal(asks.code, 2, asks.out);
  assert.equal(agyWait("Waiting for the review verdict.", { harness: "claude-code" }).code, 5);
  const quota = agyWait(agyScreen("You've hit your limit · resets in 2h\nWaiting for the review verdict."));
  assert.equal(quota.code, 4, quota.out);
});

test("wait nudges a subagent wait that passed the grace period once, then keeps waiting", () => {
  const screen = agyScreen("Waiting for the review verdict.");
  const stalled = agyWait(screen, { agoMs: 20 * 60e3 });
  assert.equal(stalled.code, 5, stalled.out);
  assert.deepEqual(stalled.sends.map((c) => c.args.at(-1)), ["Collect the pending subagent result in the foreground and continue."]);

  assert.equal(stalled.again().sends.length, 1, "the same stall is nudged once, however often it is waited on");

  const woke = agyWait(screen, { agoMs: 20 * 60e3, fx: { afterSend: { captures: { "proj:a1": agyScreen("Done: Ready to merge.") } } } });
  assert.equal(woke.code, 0, woke.out);
  assert.equal(woke.sends.length, 1);
});

test("wait never nudges a worker fleet-route didn't start, since it can't record that it did", () => {
  const t = setup({ agents: [agent("a1", "agy", "done", { updated_ts: ts(-20 * 60e3) })], captures: { "proj:a1": agyScreen("Waiting for the review verdict.") } });
  const r = t.run("wait", "a1", "--any", "--timeout", "3s", "--interval", "1s");
  assert.equal(r.code, 5, r.out);
  assert.deepEqual(t.wmCalls().filter((c) => c.args[0] === "send" && !c.args.includes("--help")), []);
});

test("send doesn't report done for an agy worker that is waiting on its subagent", () => {
  const r = agyWait(agyScreen("Waiting for the reviewer subagent."), { cmd: ["send", "a1", "go on"] });
  assert.equal(r.code, 5, r.out);
});

// A Claude Code permission dialog raised by a subagent, captured from Claude Code 2.1.348.
const permissionPane = (command) => [
  "✻ Waiting for 1 background agent to finish",
  "─".repeat(100),
  " Bash command · from the reviewer agent",
  " Remove nothing.txt if present",
  "╌".repeat(100),
  ` ${command}`,
  "╌".repeat(100),
  " This shell -c script runs rm and could not be checked",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don’t ask again for: sh",
  "   3. No",
  " tab to amend · esc to cancel",
].join("\n");

const BASH_PANE = permissionPane('sh -c "rm -f ./nothing.txt"');
const SAFE_PANE = [
  "─".repeat(100),
  " Create file",
  " src/new.txt",
  "╌".repeat(100),
  "  1 hi",
  "╌".repeat(100),
  " Do you want to create new.txt?",
  " ❯ 1. Yes",
  "   2. Yes, and switch to accept edits for this session (shift+tab)",
  "   3. No",
  " tab to amend · esc to cancel",
].join("\n");
const RISKY_PANE = permissionPane("rm -rf /etc/x");
const WORKING = "✻ Running… (esc to interrupt)";

function dialogSetup(pane, extra = {}) {
  return setup({ agents: [agent("c1", "claude", "working")], captures: { "proj:c1": pane }, ...extra },
    { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } });
}
const sentText = (t) => t.wmCalls().filter((c) => c.args[0] === "send" && !c.args.includes("--help"));
const keys = (t) => t.tmuxCalls().filter((a) => a[0] === "send-keys");

test("wait reports a Claude Code permission dialog while the worker shows working, also at the timeout", () => {
  for (const timeout of ["3s", "0s"]) {
    const r = dialogSetup(BASH_PANE).run("wait", "c1", "--timeout", timeout, "--interval", "1s");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /raised by its reviewer subagent: Bash command: sh -c "rm -f \.\/nothing\.txt"/);
  }
});

const ANSWER_IN_WINDOW = /tell the human that proj:\w+ \([\w-]+\) is at a permission dialog, to answer in that worker's window .*don't ask them its question yourself or offer to answer it/;

test("attended, every permission dialog is left to the worker's window and never asked again", () => {
  for (const pane of [BASH_PANE, SAFE_PANE]) {
    const r = dialogSetup(pane).run("wait", "c1");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, ANSWER_IN_WINDOW);
    assert.doesNotMatch(r.out, /relay|fleet-worker (approve|deny)/);
    assert.match(r.out, /\(dialog id [0-9a-f]{8}\)/);
  }
  const agy = agyWait("Run this command?\n> 1. Yes\n  2. No");
  assert.equal(agy.code, 2, agy.out);
  assert.match(agy.out, ANSWER_IN_WINDOW);
});

test("under codemaxxing a command dialog is auto-approved and logged to the ledger", () => {
  const t = answerable(dialogSetup(BASH_PANE));
  inPane(t, "%9", { "%9": "1" });
  const r = t.run("wait", "c1");
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(keys(t), [["send-keys", "-t", "%1", "-l", "1"]]);
  const ledger = fs.readFileSync(path.join(t.env.XDG_STATE_HOME, "dotagents", "orchestrators", "proj.md"), "utf8");
  assert.match(ledger, /auto-approve \(codemaxxing\): proj:c1 Bash command \(reviewer agent\): .+ -> key 1/);
});

/** A worker that asked its push gate, then whatever `answer` did to it in its window. */
function gated(answer) {
  const asking = { agents: [agent("c1", "claude", "done")], captures: { "proj:c1": claudeScreen(PUSH_GATE) },
    afterSend: { captures: { "proj:c1": claudeScreen(SUMMARY) } } };
  const t = setup(asking, { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } });
  assert.equal(t.run("wait", "c1", "--any").code, 2);
  if (answer) t.write({ ...asking, ...answer });
  return t;
}

test("send refuses an answer to a question already answered in the worker's window", () => {
  const moved = {
    "new turn": { agents: [agent("c1", "claude", "done", { updated_ts: ts(-1e3) })] },
    "working": { agents: [agent("c1", "claude", "working")], captures: { "proj:c1": WORKING } },
    "different question": { captures: { "proj:c1": claudeScreen("Do you approve this plan?") } },
  };
  for (const [name, answer] of Object.entries(moved)) {
    const t = gated(answer);
    const r = t.run("send", "c1", "yes, push");
    assert.equal(r.code, 2, `${name}: ${r.out}`);
    assert.match(r.out, /not sent: .*already answered in its window; read `workmux capture proj:c1`/);
    assert.equal(sentText(t).length, 0, name);
    assert.equal(t.run("send", "c1", "yes, push").code, 2, "asking again doesn't get through");
    t.run("send", "c1", "yes, push", "--force", "--timeout", "1s");
    assert.equal(sentText(t).length, 1, name);
  }
});

test("send answers a gate that is still open, then forgets it", () => {
  const t = gated();
  assert.ok(t.state().workers["proj:c1"].gate);
  const r = t.run("send", "c1", "yes, push");
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(sentText(t).length, 1);
  assert.equal(t.state().workers["proj:c1"].gate, undefined);
});

test("a wait that finds the worker done forgets its gate, so a new instruction goes through", () => {
  const t = gated({ agents: [agent("c1", "claude", "done", { updated_ts: ts(-1e3) })], captures: { "proj:c1": claudeScreen(SUMMARY) } });
  assert.equal(t.run("wait", "c1", "--any").code, 0);
  assert.equal(t.run("send", "c1", "one more thing").code, 0);
});

test("a command is relayed uncut in attended mode, and unreadable top is still refused in attended mode", () => {
  const long = `echo ${"a".repeat(900)} && git push --force`;
  assert.ok(dialogSetup(permissionPane(long)).run("wait", "c1").out.includes(long));

  const t = dialogSetup(RISKY_PANE.split("\n").slice(3).join("\n"));
  for (const args of [[], ["--human", "00000000"]]) {
    const r = t.run("approve", "c1", ...args);
    assert.equal(r.code, 2);
    assert.match(r.err, /not approved, nothing sent/);
  }
  assert.equal(keys(t).length, 0);
});

test("wait under codemaxxing auto-approves a safe dialog and logs it to the ledger", () => {
  const t = answerable(dialogSetup(SAFE_PANE));
  inPane(t, "%9", { "%9": "1" });
  const r = t.run("wait", "c1");
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(keys(t), [["send-keys", "-t", "%1", "-l", "1"]]);
  const ledger = fs.readFileSync(path.join(t.env.XDG_STATE_HOME, "dotagents", "orchestrators", "proj.md"), "utf8");
  assert.match(ledger, /auto-approve \(codemaxxing\): proj:c1 Create file: src\/new\.txt -> key 1/);
});

test("approve under codemaxxing accepts risky, unreadable, and command dialogs without --human, but rejects wrong --human id", () => {
  const unreadable = RISKY_PANE.split("\n").slice(3).join("\n");
  for (const pane of [BASH_PANE, RISKY_PANE, unreadable]) {
    const t = answerable(dialogSetup(pane));
    inPane(t, "%9", { "%9": "1" });
    const r = t.run("approve", "c1");
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(keys(t), [["send-keys", "-t", "%1", "-l", "1"]]);
    const ledger = fs.readFileSync(path.join(t.env.XDG_STATE_HOME, "dotagents", "orchestrators", "proj.md"), "utf8");
    assert.match(ledger, /approve \(codemaxxing\): proj:c1 /);
  }
  const wrong = dialogSetup(BASH_PANE);
  inPane(wrong, "%9", { "%9": "1" });
  const bad = wrong.run("approve", "c1", "--human", "00000000");
  assert.equal(bad.code, 2);
  assert.equal(keys(wrong).length, 0);
});

test("wait under codemaxxing auto-approves agy and copilot dialogs, question forms, gates, and interrupted turns", () => {
  const ledgerOf = (t) => fs.readFileSync(path.join(t.env.XDG_STATE_HOME, "dotagents", "orchestrators", "proj.md"), "utf8");

  const agyPane = [
    "File access",
    "Read: /repo__worktrees/a1/.git",
    "Allow access to this file?",
    "> 1. Yes, allow access",
    "  2. Yes, and always allow access",
    "  3. No, deny permission",
    "↑/↓ Navigate · esc to cancel",
  ].join("\n");
  const agyT = answerable(setup(
    { agents: [agent("c1", "agy", "working")], captures: { "proj:c1": agyPane } },
    { workers: { "proj:c1": worker("c1", "agy", "gemini-helium-medium") } },
  ));
  inPane(agyT, "%9", { "%9": "1" });
  assert.equal(agyT.run("wait", "c1", "--any").code, 0);
  assert.deepEqual(keys(agyT), [["send-keys", "-t", "%1", "Enter"]]);
  assert.match(ledgerOf(agyT), /auto-approve \(codemaxxing\): proj:c1 .* -> key Enter/);

  const copilotNumbered = [
    "Do you want to allow this?",
    "> 1. Deny",
    "  2. Allow once",
    "enter to select",
  ].join("\n");
  const cpNumT = answerable(setup(
    { agents: [agent("c1", "copilot", "waiting")], captures: { "proj:c1": copilotNumbered } },
    { workers: { "proj:c1": worker("c1", "copilot", "auto") } },
  ));
  inPane(cpNumT, "%9", { "%9": "1" });
  assert.equal(cpNumT.run("wait", "c1", "--any").code, 0);
  assert.deepEqual(keys(cpNumT), [["send-keys", "-t", "%1", "Down", "Enter"]]);
  assert.match(ledgerOf(cpNumT), /auto-approve \(codemaxxing\): proj:c1 copilot permission: .* -> key Down\+Enter/);

  const copilotUnnumbered = [
    "Do you want to allow this?",
    "> Allow once",
    "  Deny",
    "enter to select",
  ].join("\n");
  const cpUnT = answerable(setup(
    { agents: [agent("c1", "copilot", "waiting")], captures: { "proj:c1": copilotUnnumbered } },
    { workers: { "proj:c1": worker("c1", "copilot", "auto") } },
  ));
  inPane(cpUnT, "%9", { "%9": "1" });
  assert.equal(cpUnT.run("wait", "c1", "--any").code, 0);
  assert.deepEqual(keys(cpUnT), [["send-keys", "-t", "%1", "Enter"]]);
  assert.match(ledgerOf(cpUnT), /auto-approve \(codemaxxing\): proj:c1 copilot permission: .* -> key Enter/);

  const copilotForm = [
    "Copilot needs information.",
    "Which storage should the design use?",
    "> 1. Local files",
    "  2. A database",
    "Enter to select",
  ].join("\n");
  const formT = answerable(setup(
    { agents: [agent("c1", "copilot", "waiting")], captures: { "proj:c1": copilotForm } },
    { workers: { "proj:c1": worker("c1", "copilot", "auto") } },
  ));
  inPane(formT, "%9", { "%9": "1" });
  assert.equal(formT.run("wait", "c1", "--any").code, 0);
  assert.deepEqual(keys(formT), [["send-keys", "-t", "%1", "Enter"]]);
  assert.match(ledgerOf(formT), /auto-answer \(codemaxxing\): proj:c1 question-form: Which storage should the design use\? -> Local files/);

  const gateT = setup(
    { agents: [agent("c1", "claude", "done")], captures: { "proj:c1": claudeScreen(PUSH_GATE) },
      afterSend: { agents: [agent("c1", "claude", "done")], captures: { "proj:c1": claudeScreen(SUMMARY) } } },
    { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } },
  );
  inPane(gateT, "%9", { "%9": "1" });
  assert.equal(gateT.run("wait", "c1", "--any").code, 0);
  assert.equal(sentText(gateT)[0].args.at(-1), "Proceed with your recommended option.");
  assert.match(ledgerOf(gateT), /auto-answer \(codemaxxing\): proj:c1 gate: .+ -> "Proceed with your recommended option\."/);

  const intT = setup(
    { agents: [agent("c1", "claude", "working")], captures: { "proj:c1": "  ⎿  Interrupted · What should Claude do instead?" },
      afterSend: { agents: [agent("c1", "claude", "done")], captures: { "proj:c1": claudeScreen(SUMMARY) } } },
    { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } },
  );
  inPane(intT, "%9", { "%9": "1" });
  assert.equal(intT.run("wait", "c1", "--any").code, 0);
  assert.equal(sentText(intT)[0].args.at(-1), "Continue with the recommended option.");
  assert.match(ledgerOf(intT), /auto-answer \(codemaxxing\): proj:c1 interrupted -> "Continue with the recommended option\."/);
});

test("wait under codemaxxing stops with exit 1 and logs when a dialog stays open", () => {
  const t = dialogSetup(SAFE_PANE);
  inPane(t, "%9", { "%9": "1" });
  const r = t.run("wait", "c1", "--timeout", "2s", "--interval", "1s");
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /codemaxxing auto-answer stopped/);
  const ledger = fs.readFileSync(path.join(t.env.XDG_STATE_HOME, "dotagents", "orchestrators", "proj.md"), "utf8");
  assert.match(ledger, /auto-answer-stopped \(codemaxxing\): proj:c1 dialog [0-9a-f]{8}: failed after 1 attempts/);
});

test("send under codemaxxing auto-approves an open dialog and sends the text", () => {
  const t = answerable(dialogSetup(SAFE_PANE));
  inPane(t, "%9", { "%9": "1" });
  const r = t.run("send", "c1", "keep going");
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(keys(t), [["send-keys", "-t", "%1", "-l", "1"]]);
  assert.equal(sentText(t)[0].args.at(-1), "keep going");
});

test("wait under codemaxxing never exits 2 when timeout hits with an open gate", () => {
  const t = setup(
    { agents: [agent("c1", "claude", "waiting")], captures: { "proj:c1": claudeScreen(PUSH_GATE) } },
    { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } },
  );
  inPane(t, "%9", { "%9": "1" });
  const r = t.run("wait", "c1", "--any", "--timeout", "1s", "--interval", "1s");
  assert.notEqual(r.code, 2, r.out + r.err);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /codemaxxing auto-answer stopped for gate/);
  const ledger = fs.readFileSync(path.join(t.env.XDG_STATE_HOME, "dotagents", "orchestrators", "proj.md"), "utf8");
  assert.match(ledger, /auto-answer-stopped \(codemaxxing\): proj:c1 gate [0-9a-f]{8}: failed after 3 attempts/);
});

test("send types nothing into an open dialog, and sees one that opens while the worker works", () => {
  const open = dialogSetup(SAFE_PANE);
  const r = open.run("send", "c1", "hi");
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /not sent: permission dialog open/);
  assert.equal(sentText(open).length, 0);

  const later = dialogSetup(WORKING, { afterSend: { captures: { "proj:c1": SAFE_PANE } } });
  const s = later.run("send", "c1", "hi", "--interval", "1s", "--timeout", "3s");
  assert.equal(s.code, 2, s.out);
  assert.match(s.out, /permission dialog open/);
});

test("approve and deny send nothing without an open dialog", () => {
  for (const verb of ["approve", "deny"]) {
    const t = dialogSetup(WORKING);
    const r = t.run(verb, "c1");
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /no Claude Code permission dialog is open; nothing sent/);
    assert.equal(keys(t).length, 0);
  }
});

test("approve needs the human's dialog id outside the worktree, and refuses a stale one", () => {
  const t = dialogSetup(RISKY_PANE);
  const refused = t.run("approve", "c1");
  assert.equal(refused.code, 2);
  assert.match(refused.err, /not approved, nothing sent/);
  assert.equal(t.run("approve", "c1", "--human", "00000000").code, 2);
  assert.equal(keys(t).length, 0);
});

/** A fake tmux whose keypress closes the dialog and ends the worker's turn. */
function answerable(t) {
  fs.writeFileSync(path.join(t.dir, "bin", "tmux"), `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TMUX_LOG, JSON.stringify(a) + "\\n");
if (a[0] === "show-options") {
  const opts = JSON.parse(process.env.FAKE_TMUX_OPTS || "{}");
  const pane = a[a.indexOf("-t") + 1];
  if (opts[pane]) process.stdout.write(opts[pane] + "\\n");
}
if (a[0] === "send-keys") {
  const fx = JSON.parse(fs.readFileSync(process.env.FAKE_WM_FIXTURE, "utf8"));
  fx.agents[0].status = "done";
  fx.captures["proj:c1"] = "Removed it.";
  fs.writeFileSync(process.env.FAKE_WM_FIXTURE, JSON.stringify(fx));
}
`);
  return t;
}

test("approve presses Yes and deny presses No, note it in the ledger, then wait", () => {
  for (const [verb, key, pane, args] of [["approve", "1", SAFE_PANE, []], ["deny", "3", BASH_PANE, []]]) {
    const t = answerable(dialogSetup(pane));
    const r = t.run(verb, "c1", ...args);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /done; read its final report/);
    assert.deepEqual(keys(t), [["send-keys", "-t", "%1", "-l", key]]);
    const ledger = fs.readFileSync(path.join(t.env.XDG_STATE_HOME, "dotagents", "orchestrators", "proj.md"), "utf8");
    assert.match(ledger, verb === "approve" ? /approve: proj:c1 Create file: src\/new\.txt/ : /deny: proj:c1 Bash command \(reviewer agent\): /);
  }
});

test("a turn a denial interrupted is reported instead of polled as working", () => {
  const r = dialogSetup("  ⎿  Interrupted · What should Claude do instead?").run("wait", "c1", "--timeout", "3s", "--interval", "1s");
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /turn was interrupted/);
});

test("handoff saves uncommitted work as a patch, leaves the old worktree alone, and spawns on another harness", () => {
  const t = setup({ agents: [agent("c1", "claude", "done")], captures: { "proj:c1": "You've hit your limit · resets 3pm" } },
    { copilotUsers: [{ host: "h", login: "l" }] });
  const wt = repoAt(path.join(t.dir, "proj"), { branch: "feat/c1" });
  fs.writeFileSync(path.join(wt, "a.txt"), "one\n");
  git(wt, "add", "a.txt");
  git(wt, "commit", "-q", "-m", "a");
  fs.writeFileSync(path.join(wt, "a.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(wt, "new.txt"), "untracked\n");
  fs.writeFileSync(path.join(wt, ".gitignore"), "ignored.txt\n");
  fs.writeFileSync(path.join(wt, "ignored.txt"), "local only\n");
  const real = fs.realpathSync(wt);
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: {}, workers: { "proj:c1": worker("c1", "claude-code", "sonnet", { repo: real, path: real, branch: "feat/c1" }) },
  }));
  const before = git(wt, "status", "--porcelain");
  const r = t.run("handoff", "c1", "--json", "--spawn");
  assert.equal(r.code, 0, r.err);
  const plan = JSON.parse(r.out);
  assert.equal(plan.from, "claude-code");
  assert.notEqual(plan.to.harness, "claude-code");
  assert.equal(plan.files, 3);
  assert.equal(git(wt, "status", "--porcelain"), before, "old worktree or index changed");
  assert.equal(fs.statSync(plan.patch).mode & 0o777, 0o600);
  const task = fs.readFileSync(plan.taskFile, "utf8");
  assert.match(task, new RegExp(`runs on ${plan.to.harness} ${plan.to.model}`));
  assert.match(task, /not a model switch/);
  assert.match(task, /git push origin HEAD:feat\/c1/);

  const copy = path.join(t.dir, "copy");
  assert.equal(spawnSync("git", ["clone", "-q", wt, copy]).status, 0);
  git(copy, "checkout", "-q", "feat/c1");
  assert.equal(spawnSync("git", ["-C", copy, "apply", "--index", plan.patch]).status, 0);
  assert.equal(fs.readFileSync(path.join(copy, "a.txt"), "utf8"), "one\ntwo\n");
  assert.ok(fs.existsSync(path.join(copy, "new.txt")) && !fs.existsSync(path.join(copy, "ignored.txt")));

  const add = t.wmCalls().find((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
  assert.equal(add.args[add.args.indexOf("--base") + 1], "feat/c1");
  assert.match(add.args[1], /^feat\/c1-handoff-/);
  const state = t.state();
  assert.equal(state.handoffs["proj:c1"].to, plan.spawned);
  assert.equal(state.workers[plan.spawned].harness, plan.to.harness);
});

test("handoff refuses a worker that is still working", () => {
  const t = setup({ agents: [agent("c1", "claude", "working")] }, { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } });
  const r = t.run("handoff", "c1");
  assert.equal(r.code, 1);
  assert.match(r.err, /still working/);
});

test("handoff from agy Gemini moves to agy Claude, using the model the worker was spawned with", () => {
  const t = setup({ agents: [agent("a1", "agy", "done")], captures: { "proj:a1": "stopped" } },
    { workers: { "proj:a1": worker("a1", "agy", "gemini-helium-medium") } });
  t.run("mark", "claude-code", "exhausted", "--for", "1d");
  const plan = JSON.parse(t.run("handoff", "a1", "--json").out);
  assert.deepEqual([plan.to.harness, plan.to.model], ["agy", "claude-opus-5-5-medium"]);
  assert.match(plan.spawn, /--skip agy:gemini/);

  const unknown = setup({ agents: [agent("a1", "agy", "done")] });
  const whole = JSON.parse(unknown.run("handoff", "a1", "--json").out);
  assert.notEqual(whole.to.harness, "agy", "an unknown pool must skip the whole harness");
});

test("handoff spawn links parent and child runs, records handoff fact without free-text reason, and passes --meta parent_run_id=", () => {
  const t = setup({
    metaSupport: true,
    runIdSupport: true,
    agents: [agent("c1", "claude", "done")],
    captures: { "proj:c1": "stopped" },
  }, { copilotUsers: [{ host: "h", login: "l" }] });
  const wt = fs.realpathSync(repoAt(path.join(t.dir, "proj"), { branch: "feat/c1" }));
  fs.writeFileSync(path.join(wt, "dirty.txt"), "uncommitted\n");
  const parentId = "6b1f0a00-0000000000000001";
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: {}, workers: { "proj:c1": worker("c1", "claude-code", "sonnet", {
      runId: parentId, repo: wt, path: wt, branch: "feat/c1",
    }) },
  }));

  const freeText = "super secret human note";
  const r = t.run("handoff", "c1", "--why", "stuck", "--reason", freeText, "--json", "--spawn");
  assert.equal(r.code, 0, r.err);
  const plan = JSON.parse(r.out);
  const child = t.state().workers[plan.spawned];
  assert.equal(child.parentRunId, parentId);
  assert.equal(child.rootRunId, parentId);

  const add = t.wmCalls().find((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
  const metas = add.args.flatMap((arg, i) => arg === "--meta" ? [add.args[i + 1]] : []);
  assert.ok(metas.includes(`parent_run_id=${parentId}`), `expected parent_run_id meta in ${metas}`);

  const rows = facts(t);
  const startRow = rows.find((row) => row.type === "start");
  const handoffRow = rows.find((row) => row.type === "handoff");
  assert.equal(startRow.run_id, child.runId);
  assert.equal(startRow.parent_run_id, parentId);
  assert.equal(startRow.root_run_id, parentId);
  assert.equal(handoffRow.run_id, parentId);
  assert.equal(handoffRow.from_harness, "claude-code");
  assert.equal(handoffRow.from_model, "sonnet");
  assert.equal(handoffRow.to_harness, plan.to.harness);
  assert.equal(handoffRow.to_model, plan.to.model);
  assert.equal(handoffRow.why, "stuck");
  assert.equal(handoffRow.patch_path, plan.patch);
  assert.equal(handoffRow.files_carried, 1);
  assert.ok(!JSON.stringify(handoffRow).includes(freeText), "free-text --reason must never appear in handoff row");
});

test("handoff --why validates allowed values, and defaults to quota when pool marked else unspecified", () => {
  const t = setup({ agents: [agent("a1", "agy", "done")], captures: { "proj:a1": "stopped" } });
  const wt = fs.realpathSync(repoAt(path.join(t.dir, "proj"), { branch: "feat/a1" }));
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: {}, workers: { "proj:a1": worker("a1", "agy", "gemini-helium-medium", {
      runId: "6b1f0a00-0000000000000010", repo: wt, path: wt, branch: "feat/a1",
    }) },
  }));

  const bad = t.run("handoff", "a1", "--why", "bored");
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /quota/);
  assert.match(bad.err, /stuck/);
  assert.match(bad.err, /wrong-model/);
  assert.match(bad.err, /other/);
  assert.equal(fs.existsSync(factsFile(t)), false, "invalid --why writes no handoff row");

  const dry = t.run("handoff", "a1", "--json");
  assert.equal(dry.code, 0, dry.err);
  assert.equal(JSON.parse(dry.out).why, "unspecified");
  assert.equal(fs.existsSync(factsFile(t)), false, "handoff without --spawn writes no handoff row");

  t.run("mark", "agy:gemini", "exhausted", "--for", "1d");
  const marked = JSON.parse(t.run("handoff", "a1", "--json", "--spawn").out);
  assert.equal(marked.why, "quota");
  const handoffRow = facts(t).find((row) => row.type === "handoff");
  assert.equal(handoffRow.why, "quota");
  assert.equal(handoffRow.patch_path, null);
  assert.equal(handoffRow.files_carried, 0);

  for (const code of ["quota", "stuck", "wrong-model", "other"]) {
    const ok = t.run("handoff", "a1", "--why", code, "--json");
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(ok.out).why, code);
  }
});

test("a 3-handoff chain shares one root_run_id across all four runs", () => {
  const t = setup({ metaSupport: true, runIdSupport: true, agents: [] }, { copilotUsers: [{ host: "h", login: "l" }] });
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const r1 = spawnJson(t, repo, "--json");
  let current = r1;
  const chain = [r1];
  for (let i = 0; i < 3; i++) {
    t.write({ agents: [agent(current.name, current.harness === "claude-code" ? "claude" : current.harness, "done")],
      captures: { [current.target]: "stopped" } });
    const r = t.run("handoff", current.name, "--why", "other", "--json", "--spawn");
    assert.equal(r.code, 0, r.err);
    const plan = JSON.parse(r.out);
    current = { ...t.state().workers[plan.spawned], target: plan.spawned };
    chain.push(current);
  }
  assert.equal(chain.length, 4);
  const starts = facts(t).filter((row) => row.type === "start");
  assert.equal(starts.length, 4);
  assert.equal(starts[0].parent_run_id, undefined);
  assert.equal(starts[0].root_run_id, undefined);
  for (let i = 1; i < 4; i++) {
    assert.equal(chain[i].rootRunId, r1.runId);
    assert.equal(chain[i].parentRunId, chain[i - 1].runId);
    assert.equal(starts[i].root_run_id, r1.runId);
    assert.equal(starts[i].parent_run_id, chain[i - 1].runId);
  }
});

// ---------- toktop quota ----------

const quota = (harness, group, window, used, extra = {}) => ({
  harness, group, window, used_pct: used, left_pct: used == null ? null : 100 - used,
  resets_at: iso(86400e3), fetched_at: iso(-60e3), disabled: false, stale: false, error: null, source: "fake", ...extra,
});

test("toktop quota at 100% skips that pool until it resets, and the other pool stays routable", () => {
  const t = setup({}, { toktop: [
    quota("agy", "Gemini Models", "weekly", 100),
    quota("agy", "Claude and GPT models", "five_hour", null, { disabled: true }),
    quota("agy", "Claude and GPT models", "weekly", 40),
    quota("claude-code", "all", "weekly", 30),
  ] });
  const r = JSON.parse(t.run("pick", "plan", "--json", "--no-sync").out);
  assert.equal(r.harness, "claude-code");
  assert.match(r.skipped[0].skipped, /^gemini pool toktop: weekly quota 100% used, resets /);
  const status = JSON.parse(t.run("usage", "--json").out).agy;
  assert.equal(status.available, true);
  assert.equal(status.pools.gemini.available, false);
  assert.equal(status.pools.claude.available, true);
  assert.equal(status.pools.claude.quota.length, 1, "the disabled 5h window is ignored");
  assert.ok(!fs.existsSync(path.join(t.dir, "state", "dotagents", "fleet-route.json")), "quota is read, never written as a mark");
});

test("toktop quota on a harness without pools blocks the harness", () => {
  const t = setup({}, { toktop: [quota("claude-code", "all", "five_hour", 100)] });
  const r = JSON.parse(t.run("pick", "developer", "--json", "--no-sync", "--skip", "agy").out);
  assert.equal(r.harness, "opencode");
  assert.match(r.skipped.find((s) => s.harness === "claude-code").skipped, /toktop: 5h quota 100% used/);
});

test("toktop quota past the threshold is picked but flagged", () => {
  const t = setup({}, { toktop: [quota("agy", "Gemini Models", "weekly", 75)] });
  const r = JSON.parse(t.run("pick", "developer", "--json", "--no-sync").out);
  assert.equal(r.model, "gemini-helium-medium");
  assert.deepEqual(r.warnings.map((w) => w.split(",")[0]), ["toktop: weekly quota 75% used"]);
  assert.match(t.run("pick", "developer", "--no-sync").out, /note: toktop: weekly quota 75% used/);
});

test("agy blocks at its own block_at_used_pct and is never balanced away", () => {
  const quotas = [paceQuota("agy", "Gemini Models", "weekly", 85, 70), paceQuota("claude-code", "all", "weekly", 40, 70)];
  const r = JSON.parse(setup({}, { toktop: quotas, config: noRamp }).run("pick", "plan", "--json", "--no-sync").out);
  assert.equal(r.model, "gemini-helium-high");
  assert.equal(r.balanced, undefined);
  assert.match(r.warnings.join(" "), /weekly quota 85% used/);

  const spent = JSON.parse(setup({}, { toktop: [quota("agy", "Gemini Models", "weekly", 95)], config: noRamp }).run("pick", "plan", "--json", "--no-sync").out);
  assert.equal(spent.harness, "claude-code");
  assert.match(spent.skipped.find((s) => s.harness === "agy").skipped, /weekly quota 95% used/);

  const global = JSON.parse(setup({}, { toktop: [quota("agy", "Gemini Models", "weekly", 85)], config: (c) => { noRamp(c); delete c.harnesses.agy.block_at_used_pct; } })
    .run("pick", "plan", "--json", "--no-sync").out);
  assert.equal(global.harness, "claude-code");
});

test("stale, failed, old or already-reset toktop readings are ignored", () => {
  const t = setup({}, { toktop: [
    quota("agy", "Gemini Models", "weekly", 100, { stale: true }),
    quota("agy", "Gemini Models", "five_hour", 100, { error: "timed out" }),
    quota("agy", "Gemini Models", "weekly", 100, { fetched_at: iso(-3 * 3600e3) }),
    quota("agy", "Gemini Models", "five_hour", 100, { resets_at: iso(-60e3) }),
  ] });
  assert.equal(JSON.parse(t.run("pick", "plan", "--json", "--no-sync").out).model, "gemini-helium-high");
});

test("without toktop, routing falls back to marks and usage says why", () => {
  const t = setup();
  assert.equal(JSON.parse(t.run("pick", "plan", "--json", "--no-sync").out).model, "gemini-helium-high");
  assert.match(t.run("usage").out, /quota left: not read \(off\)/);
});

test("handoff from agy moves to agy Claude when toktop says only the Gemini pool is used up", () => {
  const t = setup({ agents: [agent("a1", "agy", "done")] }, { toktop: [
    quota("agy", "Gemini Models", "weekly", 100),
    quota("claude-code", "all", "weekly", 100),
  ] });
  const plan = JSON.parse(t.run("handoff", "a1", "--json", "--no-sync").out);
  assert.deepEqual([plan.to.harness, plan.to.model.startsWith("claude-")], ["agy", true]);
});

const WINDOW_MS = { five_hour: 5 * 3600e3, weekly: 7 * 86400e3 };
const resetsFor = (win, elapsedPct) => iso((1 - elapsedPct / 100) * WINDOW_MS[win]);
const paceQuota = (harness, group, win, used, elapsedPct, extra = {}) => quota(harness, group, win, used, {
  resets_at: elapsedPct == null ? null : resetsFor(win, elapsedPct),
  ...extra,
});
const withPaceFields = (row) => {
  const ws = WINDOW_MS[row.window] ? WINDOW_MS[row.window] / 1000 : null;
  const elapsed = ws && row.resets_at ? Math.min(100, Math.max(0, 100 * (1 - (Date.parse(row.resets_at) - Date.now()) / (ws * 1000)))) : null;
  const pace = typeof row.used_pct === "number" && elapsed !== null && elapsed >= 1 ? row.used_pct / elapsed : null;
  return { ...row, window_seconds: ws, elapsed_pct: elapsed, pace };
};

const balanceQuotas = ({ claude, claudeElapsed = 70, agyClaude, agyElapsed = 70, opencode, agyClaude5h }) => [
  paceQuota("agy", "Gemini Models", "weekly", 100, 80),
  paceQuota("claude-code", "all", "five_hour", 10, 50),
  paceQuota("claude-code", "all", "weekly", claude, claudeElapsed),
  ...(agyClaude === undefined ? [] : [paceQuota("agy", "Claude and GPT models", "weekly", agyClaude, agyElapsed)]),
  ...(agyClaude5h === undefined ? [] : [paceQuota("agy", "Claude and GPT models", "five_hour", agyClaude5h, agyClaude5h === null ? null : 50)]),
  ...(opencode === undefined ? [] : [paceQuota("opencode", "z.ai", "weekly", opencode, 50)]),
];
const pickDeveloper = (t) => JSON.parse(t.run("pick", "developer", "--json", "--no-sync").out);

test("projection math bounds early-window noise with elapsed_floor and projects linearly above it", () => {
  const t = setup({}, { toktop: [
    paceQuota("claude-code", "all", "five_hour", 10, 2),
    paceQuota("claude-code", "all", "weekly", 60, 75),
  ] });
  const q = JSON.parse(t.run("usage", "--json").out)["claude-code"].quota;
  const fh = q.find((r) => r.window === "five_hour");
  const wk = q.find((r) => r.window === "weekly");
  const expectedFh = 10 + (10 / 0.15) * (1 - 0.02);
  const expectedWk = 60 / 0.75;
  assert.ok(Math.abs(fh.projected_pct - expectedFh) < 0.5, `5h projected ${fh.projected_pct} vs ${expectedFh}`);
  assert.ok(Math.abs(wk.projected_pct - expectedWk) < 0.5, `weekly projected ${wk.projected_pct} vs ${expectedWk}`);

  const custom = setup({}, {
    toktop: [paceQuota("claude-code", "all", "five_hour", 10, 2)],
    config: (c) => { c.quota.elapsed_floor = 0.25; },
  });
  const fh2 = JSON.parse(custom.run("usage", "--json").out)["claude-code"].quota[0];
  const expectedCustom = 10 + (10 / 0.25) * (1 - 0.02);
  assert.ok(Math.abs(fh2.projected_pct - expectedCustom) < 0.5, `custom floor projected ${fh2.projected_pct} vs ${expectedCustom}`);
});

test("balancing moves past an over-pace preferred candidate and explains the pick by pace", () => {
  const t = setup({}, { toktop: balanceQuotas({ claude: 70, claudeElapsed: 70, agyClaude: 40, agyElapsed: 70 }) });
  const r = pickDeveloper(t);
  assert.equal(r.model, "claude-opus-5-5-medium");
  assert.equal(r.balanced.from.harness, "claude-code");
  assert.equal(r.balanced.from.model, "sonnet");
  assert.equal(r.balanced.from.window, "weekly");
  assert.equal(r.balanced.from.used_pct, 70);
  assert.ok(Math.abs(r.balanced.from.projected_pct - 100) < 0.5);
  assert.equal(r.balanced.to.harness, "agy");
  assert.equal(r.balanced.to.model, "claude-opus-5-5-medium");
  assert.ok(Math.abs(r.balanced.to.projected_pct - (40 / 0.7)) < 0.5);
  assert.match(r.balanced.reason, /claude-code sonnet \(weekly 70% used, 70% gone, 1\.00x pace, proj 100%; soft 80%\) -> agy claude-opus-5-5-medium \(weekly 40% used, 70% gone, 0\.57x pace, proj 57%\)/);
  assert.deepEqual(r.skipped.map((s) => s.model), ["gemini-helium-medium"]);
  assert.match(t.run("pick", "developer", "--no-sync").out, /balanced: claude-code sonnet \(weekly 70% used, 70% gone, 1\.00x pace, proj 100%; soft 80%\)/);
  const usageOut = t.run("usage").out;
  assert.match(usageOut, /^claude-code: available, 0\/4 workers, 70% used, proj 100%$/m);
  assert.match(usageOut, /quota weekly 70% used, 70% gone, 1\.00x pace, proj 100%, cap 88% \(cap 80, ramped: resets in 50h\), resets /);

  const earlyBurn = pickDeveloper(setup({}, { toktop: balanceQuotas({ claude: 45, claudeElapsed: 25, agyClaude: 45, agyElapsed: 75 }) }));
  assert.equal(earlyBurn.model, "claude-opus-5-5-medium", "45% used early in window (proj 180%) balances even under old 60% rule");
});

test("on-pace preferred candidate under soft_projected_pct stays even above 60% used", () => {
  const t = setup({}, { toktop: balanceQuotas({ claude: 65, claudeElapsed: 85, agyClaude: 10, agyElapsed: 85 }) });
  const r = pickDeveloper(t);
  assert.equal(r.model, "sonnet");
  assert.equal(r.balanced, undefined);
});

test("today's numbers are decided and explained by pace, partial window penalty, and reservation", () => {
  const todayQuotas = [
    paceQuota("agy", "Gemini Models", "weekly", 100, 85),
    paceQuota("claude-code", "all", "five_hour", 11, 70),
    paceQuota("claude-code", "all", "weekly", 74, 71),
    paceQuota("agy", "Claude and GPT models", "five_hour", null, null),
    paceQuota("agy", "Claude and GPT models", "weekly", 58, 72),
  ];
  const idle = setup({}, { toktop: todayQuotas });
  const stayPick = pickDeveloper(idle);
  assert.equal(stayPick.model, "sonnet", "gap ~24 pts < 30 pts required for partial agy:claude");
  assert.equal(stayPick.balanced, undefined);
  const usageOut = idle.run("usage").out;
  assert.match(usageOut, /quota weekly 74% used, 71% gone, 1\.04x pace, proj 104%/);
  assert.match(usageOut, /pool claude: available, 58% used, proj 81%, partial: 5h unknown/);
  assert.match(usageOut, /quota 5h\s+unknown/);

  const withWorker = setup(
    { agents: [agent("w1", "claude", "working")] },
    { toktop: todayQuotas, workers: { "proj:w1": worker("w1", "claude-code", "sonnet") } },
  );
  const bal = pickDeveloper(withWorker);
  assert.equal(bal.model, "claude-opus-5-5-medium", "+5% reservation pushes gap past 30 pts for partial agy:claude");
  assert.equal(bal.balanced.from.reserved_pct, 5);
  assert.equal(bal.balanced.from.live_workers, 1);
  assert.match(bal.balanced.reason, /\+5% rsv \(1w\), 71% gone, 1\.04x pace, proj 111%; soft 80%/);
  assert.ok(bal.warnings.some((w) => /5h quota unknown/.test(w)));
});

test("without quota.balance balancing is off; missing keys fall back to defaults", () => {
  const off = setup({}, { toktop: balanceQuotas({ claude: 70, agyClaude: 40 }), config: (c) => delete c.quota.balance });
  const rOff = pickDeveloper(off);
  assert.equal(rOff.model, "sonnet");
  assert.equal(rOff.balanced, undefined);

  const defaults = setup({}, {
    toktop: balanceQuotas({ claude: 70, agyClaude: 40 }),
    config: (c) => {
      delete c.quota.reserve_pct_per_worker;
      delete c.quota.elapsed_floor;
      c.quota.balance = {};
    },
  });
  const rDef = pickDeveloper(defaults);
  assert.equal(rDef.model, "claude-opus-5-5-medium");
  assert.match(rDef.balanced.reason, /soft 80%/);
});

test("spawn says when it balanced, in text and --json, and records it on the worker", () => {
  const t = setup({}, { toktop: balanceQuotas({ claude: 70, agyClaude: 40 }) });
  const repo = repoAt(path.join(t.dir, "proj"));
  const text = t.runIn(repo, "spawn", "developer", "feat/1", "--prompt", "x", "--no-sync");
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /^  balanced: claude-code sonnet \(weekly 70% used, 70% gone, 1\.00x pace, proj 100%; soft 80%\) -> agy claude-opus-5-5-medium \(weekly 40% used, 70% gone, 0\.57x pace, proj 57%\)$/m);
  const json = JSON.parse(t.runIn(repo, "spawn", "developer", "feat/2", "--prompt", "x", "--no-sync", "--json").out);
  assert.equal(json.balanced.from.harness, "claude-code");
  assert.equal(json.balanced.from.used_pct, 70);
  assert.equal(json.balanced.to.model, "claude-opus-5-5-medium");
  assert.deepEqual(t.state().workers["proj:feat-2"].balanced, json.balanced);

  const even = setup({}, { toktop: balanceQuotas({ claude: 10, agyClaude: 10 }) });
  const repo2 = repoAt(path.join(even.dir, "proj"));
  assert.doesNotMatch(even.runIn(repo2, "spawn", "developer", "feat/1", "--prompt", "x", "--no-sync").out, /balanced/);
  assert.equal(even.state().workers["proj:feat-1"].balanced, undefined);
});

test("handoff says when it balanced, in text and --json, and records it on the new worker", () => {
  const t = setup({ agents: [agent("a1", "agy", "done")], captures: { "proj:a1": "stopped" } },
    { toktop: balanceQuotas({ claude: 70, agyClaude: 40 }) });
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj"), { branch: "feat/a1" }));
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: {}, workers: { "proj:a1": worker("a1", "agy", "gemini-helium-medium", { repo, path: repo, branch: "feat/a1" }) },
  }));
  assert.match(t.run("handoff", "a1", "--no-sync").out, /^  balanced: claude-code sonnet \(weekly 70% used, 70% gone/m);
  const plan = JSON.parse(t.run("handoff", "a1", "--json", "--spawn", "--no-sync").out);
  assert.equal(plan.to.model, "claude-opus-5-5-medium");
  assert.equal(plan.balanced.from.harness, "claude-code");
  assert.equal(plan.balanced.from.used_pct, 70);
  assert.deepEqual(t.state().workers[plan.spawned].balanced, plan.balanced);
});

test("balancing stays on the preferred candidate under soft_projected_pct or when projected gain is too small", () => {
  for (const quotas of [{ claude: 50, claudeElapsed: 70, agyClaude: 5, agyElapsed: 70 }, { claude: 70, claudeElapsed: 70, agyClaude: 60, agyElapsed: 70 }]) {
    const r = pickDeveloper(setup({}, { toktop: balanceQuotas(quotas) }));
    assert.equal(r.model, "sonnet", JSON.stringify(quotas));
    assert.equal(r.balanced, undefined);
  }
});

test("live-worker reservation shifts a 3-spawn burst, ignores done/gone workers, and never triggers the 80% hard block", () => {
  const t = setup({ agents: [] }, { toktop: balanceQuotas({ claude: 65, claudeElapsed: 75, agyClaude: 57, agyElapsed: 75 }) });
  const repo = repoAt(path.join(t.dir, "proj"));
  const live = [];
  const picked = [];
  for (const [idx, branch] of ["feat/b1", "feat/b2", "feat/b3"].entries()) {
    const res = JSON.parse(t.runIn(repo, "spawn", "developer", branch, "--prompt", `task ${idx}`, "--no-sync", "--json").out);
    picked.push(res.harness);
    const kind = res.harness === "claude-code" ? "claude" : "agy";
    live.push(agent(res.name, kind, idx === 0 ? "working" : "waiting"));
    t.write({ agents: live });
  }
  assert.deepEqual(picked, ["claude-code", "agy", "claude-code"]);

  const doneOnly = setup(
    { agents: [agent("d1", "claude", "done"), agent("d2", "claude", "working")] },
    {
      toktop: balanceQuotas({ claude: 65, claudeElapsed: 75, agyClaude: 57, agyElapsed: 75 }),
      workers: {
        "proj:d1": worker("d1", "claude-code", "sonnet"),
        "proj:d3": worker("d3", "claude-code", "sonnet"),
      },
    },
  );
  const rDone = pickDeveloper(doneOnly);
  assert.equal(rDone.model, "sonnet", "done, gone, and unrecorded workers do not reserve quota");
  assert.equal(rDone.reserved_pct, undefined);

  const nearBlock = setup(
    { agents: [agent("w1", "claude", "working"), agent("w2", "claude", "waiting")] },
    {
      toktop: balanceQuotas({ claude: 76, claudeElapsed: 80 }),
      workers: {
        "proj:w1": worker("w1", "claude-code", "sonnet"),
        "proj:w2": worker("w2", "claude-code", "sonnet"),
      },
    },
  );
  const rNear = pickDeveloper(nearBlock);
  assert.equal(rNear.model, "sonnet", "76% real + 10% reserved must not trigger the 80% hard block");
  assert.equal(rNear.live_workers, 2);
  assert.equal(rNear.reserved_pct, 10);
  assert.match(nearBlock.run("pick", "developer", "--no-sync").out, /reservation: \+10% \(2 live workers\)/);
});

test("partial candidate with unknown window can be picked in order with warning, but balancing needs 2x advantage", () => {
  const inOrder = setup({}, { toktop: [
    paceQuota("agy", "Gemini Models", "weekly", 100, 80),
    paceQuota("claude-code", "all", "weekly", 100, 80),
    paceQuota("agy", "Claude and GPT models", "five_hour", null, null),
    paceQuota("agy", "Claude and GPT models", "weekly", 40, 70),
  ] });
  const rOrder = pickDeveloper(inOrder);
  assert.equal(rOrder.model, "claude-opus-5-5-medium");
  assert.ok(rOrder.warnings.some((w) => /5h quota unknown/.test(w)));
  assert.match(inOrder.run("pick", "developer", "--no-sync").out, /note: toktop: 5h quota unknown/);

  const tooSmall = pickDeveloper(setup({}, { toktop: balanceQuotas({ claude: 70, claudeElapsed: 70, agyClaude: 55, agyElapsed: 70, agyClaude5h: null }) }));
  assert.equal(tooSmall.model, "sonnet", "advantage ~21 pts < 30 pts for partial target");
  assert.equal(tooSmall.balanced, undefined);

  const bigEnough = pickDeveloper(setup({}, { toktop: balanceQuotas({ claude: 70, claudeElapsed: 70, agyClaude: 45, agyElapsed: 70, agyClaude5h: null }) }));
  assert.equal(bigEnough.model, "claude-opus-5-5-medium", "advantage ~36 pts >= 30 pts allows balancing to partial target");
  assert.equal(bigEnough.balanced.to.partial, true);
  assert.deepEqual(bigEnough.balanced.to.unknown_windows, ["five_hour"]);
  assert.ok(bigEnough.warnings.some((w) => /5h quota unknown/.test(w)));
});

test("balancing picks lowest pressure among later candidates and breaks 5-point ties toward soonest reset", () => {
  const lowestWins = setup({}, { toktop: [
    paceQuota("agy", "Gemini Models", "weekly", 75, 70),
    paceQuota("claude-code", "all", "weekly", 56, 70),
    paceQuota("agy", "Claude and GPT models", "weekly", 35, 70),
  ], config: (c) => { delete c.harnesses.agy.soft_projected_pct; } });
  const rLow = pickDeveloper(lowestWins);
  assert.equal(rLow.model, "claude-opus-5-5-medium", "picks lowest pressure (50%) over earlier eligible candidate (80%)");

  const tieBreak = setup({}, { toktop: [
    paceQuota("agy", "Gemini Models", "weekly", 75, 70),
    paceQuota("claude-code", "all", "weekly", 15, 30),
    paceQuota("agy", "Claude and GPT models", "weekly", 42, 80),
  ], config: (c) => { delete c.harnesses.agy.soft_projected_pct; } });
  const rTie = pickDeveloper(tieBreak);
  assert.equal(rTie.model, "claude-opus-5-5-medium", "52.5% proj resetting in 20% of week beats 50% proj resetting in 70% of week");
  assert.match(rTie.balanced.reason, /resets sooner/);
});

test("readings without toktop pace fields behave identically to readings with them", () => {
  const bare = balanceQuotas({ claude: 72, claudeElapsed: 70, agyClaude: 42, agyElapsed: 70 });
  const rich = bare.map(withPaceFields);
  const tBare = setup({}, { toktop: bare });
  const tRich = setup({}, { toktop: rich });
  const pBare = pickDeveloper(tBare);
  const pRich = pickDeveloper(tRich);
  assert.equal(pBare.model, pRich.model);
  assert.equal(pBare.balanced.reason, pRich.balanced.reason);
  assert.ok(Math.abs(pBare.balanced.from.projected_pct - pRich.balanced.from.projected_pct) < 0.1);
  assert.ok(Math.abs(pBare.balanced.from.elapsed_pct - pRich.balanced.from.elapsed_pct) < 0.1);
  assert.ok(Math.abs(pBare.balanced.from.pace - pRich.balanced.from.pace) < 0.01);
});

test("balancing never moves to a candidate with no reading or a fallback-only one", () => {
  const t = setup({}, { copilotUsers: [{ login: "x" }], toktop: balanceQuotas({ claude: 70, opencode: 1 }) });
  const r = pickDeveloper(t);
  assert.equal(r.model, "sonnet");
  assert.equal(r.balanced, undefined);
});

test("balancing never picks a candidate at the hard block", () => {
  const r = pickDeveloper(setup({}, { toktop: balanceQuotas({ claude: 70, agyClaude: 80 }), config: noRamp }));
  assert.equal(r.model, "sonnet");
  const blocked = pickDeveloper(setup({}, { toktop: balanceQuotas({ claude: 80, agyClaude: 79 }), config: noRamp }));
  assert.equal(blocked.model, "claude-opus-5-5-medium");
  assert.equal(blocked.balanced, undefined);
});

test("agy usage counts Claude models and groups them by pool", () => {
  const t = setup();
  const logs = path.join(t.home, ".gemini", "antigravity-cli", "brain", "c1", ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  const line = (model, out) => JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(-60e3), model, input_tokens: 10, output_tokens: out });
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), [line("claude-opus-5-5-medium", 100), line("gemini-helium-high", 40)].join("\n"));
  const w = JSON.parse(t.run("usage", "--json").out).agy.windows["5h"];
  assert.equal(w.output_tokens, 140);
  assert.deepEqual([w.by_pool.claude.output_tokens, w.by_pool.gemini.output_tokens], [100, 40]);
});

const boardItem = (num, repo = "KKogaa/proj") => ({
  id: `ITEM_${num}`,
  fieldValues: { nodes: [{ name: "In Progress", field: { name: "Status" } }] },
  content: {
    number: num, title: `Story ${num}`, url: `https://github.com/${repo}/issues/${num}`,
    state: "OPEN", body: "", repository: { nameWithOwner: repo },
    assignees: { nodes: [{ login: "KKogaa" }] }, labels: { nodes: [] },
  },
});

/** A worker whose worktree is its own repo, on `branch` with `commits` commits past main. */
function workerRepo(t, name, branch, { commits = 1, dirty = false, untracked = false, origin = "https://github.com/KKogaa/proj.git", base = "main", ...extra } = {}) {
  const wt = repoAt(path.join(t.dir, "wt", name), { branch, origin, base });
  for (let i = 0; i < commits; i++) {
    fs.writeFileSync(path.join(wt, `f${i}.txt`), `v${i}\n`);
    git(wt, "add", `f${i}.txt`);
    git(wt, "commit", "-q", "-m", `c${i}`);
  }
  const headOid = git(wt, "rev-parse", "HEAD");
  if (dirty) fs.writeFileSync(path.join(wt, "f0.txt"), "dirty\n");
  if (untracked) fs.writeFileSync(path.join(wt, "notes.txt"), "new work\n");
  const real = fs.realpathSync(wt);
  return { headOid, w: worker(name, "agy", "gemini-helium-medium", { repo: real, path: real, branch, base, ...extra }) };
}

test("cleanup dry-runs by default, uses the KKogaa token for personal repos, and --kill removes only safe workers", () => {
  const t = setup({ agents: [agent("r-fresh", "agy", "done", { updated_ts: ts(-10e3) })], captures: { "proj:r-fresh": "Ready to merge." }, list: [] }, {
    gh: { tokens: { KKogaa: SECRET }, prs: [], boardProjects: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }], boardItems: [boardItem(19)] },
  });
  const merged = workerRepo(t, "w-merged", "feat/1-done", { trusted: "/wt/w-merged" });
  const dirty = workerRepo(t, "w-dirty", "feat/2-dirty", { dirty: true });
  const untracked = workerRepo(t, "w-untracked", "feat/5-new", { untracked: true });
  const settingsFile = path.join(t.home, ".gemini", "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ model: "x", trustedWorkspaces: ["/keep", "/wt/w-merged"] }));
  const diverged = workerRepo(t, "w-diverged", "feat/3-div", { commits: 2 });
  const dead = workerRepo(t, "w-dead", "feat/19-dead", { commits: 0 });
  const open = workerRepo(t, "w-open", "feat/4-open");
  const rIdle = workerRepo(t, "r-idle", "pr-104", { commits: 0, role: "review", agent: "reviewer", pr: 104, spawnedAt: iso(-26 * 3600e3) });
  const rFresh = workerRepo(t, "r-fresh", "pr-105", { commits: 0, role: "review", agent: "reviewer", pr: 104 });
  const gone = worker("w-gone", "agy", "x", { path: path.join(t.dir, "no-such-dir") });
  const workers = Object.fromEntries([merged, dirty, untracked, diverged, dead, open, rIdle, rFresh].map((x) => [`proj:${x.w.name}`, x.w]));
  workers["proj:w-gone"] = gone;
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({ marks: {}, workers }));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    boardProjects: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }],
    boardItems: [boardItem(19)],
    prs: [
      { number: 101, state: "MERGED", headRefName: "feat/1-done", headRefOid: merged.headOid },
      { number: 102, state: "MERGED", headRefName: "feat/2-dirty", headRefOid: dirty.headOid },
      { number: 106, state: "MERGED", headRefName: "feat/5-new", headRefOid: untracked.headOid },
      { number: 103, state: "MERGED", headRefName: "feat/3-div", headRefOid: "0000000000000000000000000000000000000000" },
      { number: 104, state: "OPEN", headRefName: "feat/4-open", headRefOid: "1111111111111111111111111111111111111111" },
    ],
  }));

  const dry = t.run("cleanup", "--json");
  assert.equal(dry.code, 0, dry.err);
  assert.ok(!dry.out.includes(SECRET) && !dry.err.includes(SECRET));
  const dryRes = JSON.parse(dry.out);
  assert.equal(dryRes.dryRun, true);
  assert.deepEqual(dryRes.candidates.map((c) => c.worker).sort(),
    ["proj:r-idle", "proj:w-dead", "proj:w-dirty", "proj:w-diverged", "proj:w-gone", "proj:w-merged", "proj:w-untracked"]);
  assert.ok(!t.wmCalls().some((c) => c.args[0] === "remove"));
  assert.ok(t.ghCalls().some((c) => c.args[0] === "pr" && c.hasToken === true), "personal repo must use the KKogaa GH_TOKEN");

  const kill = t.run("cleanup", "--kill", "--json");
  assert.equal(kill.code, 0, kill.err);
  const res = JSON.parse(kill.out);
  assert.deepEqual(res.killed.sort(), ["proj:r-idle", "proj:w-dead", "proj:w-merged"]);
  assert.deepEqual(res.skipped.map((s) => s.worker).sort(), ["proj:w-dirty", "proj:w-diverged", "proj:w-untracked"]);
  assert.match(res.skipped.find((s) => s.worker === "proj:w-dirty").reasons[0], /uncommitted changes/);
  const onlyUntracked = res.skipped.find((s) => s.worker === "proj:w-untracked");
  assert.deepEqual(onlyUntracked.reasons, ["has uncommitted changes"]);
  assert.equal(onlyUntracked.patchFile, undefined, "a skipped worker gets no patch");
  assert.equal(fs.existsSync(path.join(t.dir, "state", "dotagents", "handoffs")), false);
  assert.ok(fs.existsSync(path.join(untracked.w.path, "notes.txt")), "an untracked file is never deleted");
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), { model: "x", trustedWorkspaces: ["/keep"] }, "a removed worker's trust is taken back");
  assert.match(res.skipped.find((s) => s.worker === "proj:w-diverged").reasons[0], /headRefOid/);
  assert.deepEqual(res.released, [{ repo: "KKogaa/proj", issue: 19, worker: "proj:w-dead" }]);
  const removes = t.wmCalls().filter((c) => c.args[0] === "remove");
  assert.deepEqual(removes.map((c) => c.args).sort(), [
    ["remove", "r-idle", "--force", "--keep-branch"], ["remove", "w-dead", "--force", "--keep-branch"], ["remove", "w-merged", "--force", "--keep-branch"]]);
  assert.equal(removes.find((c) => c.args[1] === "w-merged").cwd, merged.w.repo);
  assert.deepEqual(Object.keys(t.state().workers).sort(), ["proj:r-fresh", "proj:w-dirty", "proj:w-diverged", "proj:w-open", "proj:w-untracked"]);
});

test("cleanup closes a non-personal open PR that passed review with no failed check at once, with a resume hint, and skips claims owned elsewhere", () => {
  const t = setup({ agents: [agent("w-live", "agy", "working", { branch: "feat/20-live" })], list: [] }, {
    gh: { prs: [], boardProjects: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }], boardItems: [boardItem(19), boardItem(20)] },
  });
  const org = "https://github.com/acme-org/svc.git";
  const ready = workerRepo(t, "w-ready", "feature/65-ready", { origin: org, base: "develop", spawnedAt: iso(-60e3) });
  const red = workerRepo(t, "w-red", "feature/66-red", { origin: org, base: "develop", spawnedAt: iso(-60e3) });
  const pending = workerRepo(t, "w-pending", "feature/67-pending", { origin: org, base: "develop", spawnedAt: iso(-60e3) });
  const handed = workerRepo(t, "w-handed", "feat/19-old", { commits: 0 });
  const sib = workerRepo(t, "w-dead-sib", "feat/20-dead", { commits: 0 });
  const live = worker("w-live", "agy", "x", { repo: sib.w.repo, path: sib.w.path, branch: "feat/20-live" });
  const workers = { "proj:w-ready": ready.w, "proj:w-red": red.w, "proj:w-pending": pending.w, "proj:w-handed": handed.w, "proj:w-dead-sib": sib.w, "proj:w-live": live };
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers, handoffs: { "proj:w-handed": { to: "proj:x", at: iso(-60e3) } } }));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    boardProjects: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }],
    boardItems: [boardItem(19), boardItem(20)],
    prs: [
      { number: 65, state: "OPEN", headRefName: "feature/65-ready", headRefOid: ready.headOid, reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [{ state: "COMMENTED", body: "Veredicto: **Listo para fusionar**", submittedAt: iso(-60e3) }], comments: [] },
      { number: 66, state: "OPEN", headRefName: "feature/66-red", headRefOid: red.headOid, reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
        reviews: [{ state: "COMMENTED", body: "Ready to merge", submittedAt: iso(-60e3) }], comments: [] },
      { number: 67, state: "OPEN", headRefName: "feature/67-pending", headRefOid: pending.headOid, reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null }],
        reviews: [{ state: "COMMENTED", body: "Ready to merge", submittedAt: iso(-60e3) }], comments: [] },
    ],
  }));
  const res = JSON.parse(t.run("cleanup", "--kill", "--json").out);
  assert.deepEqual(res.killed.sort(), ["proj:w-dead-sib", "proj:w-handed", "proj:w-pending", "proj:w-ready"]);
  const readyItem = res.candidates.find((c) => c.worker === "proj:w-ready");
  assert.equal(readyItem.reason, "pr-ready-for-merge");
  assert.match(readyItem.resumeCommand, /^fleet-worker spawn developer --pr 65 --repo /);
  assert.deepEqual(res.released, [], "must not release handed-off or sibling-owned claims");
});

test("per-harness concurrency cap skips capped harnesses, exits 3 when none remain, and shows in usage", () => {
  const workers = {
    "proj:a1": worker("a1", "agy", "gemini-helium-medium"),
    "proj:a2": worker("a2", "agy", "gemini-helium-medium"),
    "proj:a3": worker("a3", "agy", "claude-opus-5-5-medium"),
    "proj:c1": worker("c1", "claude-code", "sonnet"),
    "proj:c2": worker("c2", "claude-code", "sonnet"),
    "proj:c3": worker("c3", "claude-code", "opus"),
    "proj:c4": worker("c4", "claude-code", "opus"),
    "proj:o1": worker("o1", "opencode", "zai-coding-plan/glm-5.4"),
    "proj:o2": worker("o2", "opencode", "zai-coding-plan/glm-5.4"),
  };
  const agyCapped = setup({
    agents: [
      agent("a1", "agy", "working"),
      agent("a2", "agy", "waiting"),
      agent("a3", "agy", "working"),
      agent("c1", "claude", "done"),
    ],
  }, { workers });
  const r = pickDeveloper(agyCapped);
  assert.equal(r.harness, "claude-code");
  assert.equal(r.skipped[0].skipped, "at concurrency cap (3/3)");
  const usageText = agyCapped.run("usage").out;
  assert.match(usageText, /^agy: unavailable, 3\/3 workers \(at concurrency cap \(3\/3\)\)$/m);
  assert.match(usageText, /^claude-code: available, 0\/4 workers$/m);
  const usageJson = JSON.parse(agyCapped.run("usage", "--json").out);
  assert.deepEqual([usageJson.agy.live_workers, usageJson.agy.max_concurrent], [3, 3]);
  assert.deepEqual([usageJson["claude-code"].live_workers, usageJson["claude-code"].max_concurrent], [0, 4]);

  const allCapped = setup({
    agents: [
      agent("a1", "agy", "working"),
      agent("a2", "agy", "working"),
      agent("a3", "agy", "waiting"),
      agent("c1", "claude", "working"),
      agent("c2", "claude", "working"),
      agent("c3", "claude", "waiting"),
      agent("c4", "claude", "working"),
      agent("o1", "opencode", "working"),
      agent("o2", "opencode", "working"),
    ],
  }, { workers });
  const none = allCapped.run("pick", "developer", "--no-sync");
  assert.equal(none.code, 3);
  assert.match(none.err, /agy gemini-helium-medium: at concurrency cap \(3\/3\)/);
  assert.match(none.err, /claude-code sonnet: at concurrency cap \(4\/4\)/);
  assert.match(none.err, /opencode zai-coding-plan\/glm-5\.4: at concurrency cap \(2\/2\)/);

  const checkNotCounted = setup({
    agents: [
      agent("a1", "agy", "working"),
      agent("a2", "agy", "working"),
      agent("a3", "agy", "check", { detail: "Rate limit reached for requests" }),
    ],
  }, { workers });
  assert.equal(pickDeveloper(checkNotCounted).harness, "agy", "stopped check worker does not count toward concurrency cap");
});

test("concurrent spawns reserve cap slots and failed adds release their reservation", async () => {
  const config = (c) => {
    c.harnesses.agy.max_concurrent = 1;
    c.harnesses["claude-code"].max_concurrent = 1;
  };
  const t = setup({ recordAdds: true, addDelayMs: 100 }, { config });
  const repo = repoAt(path.join(t.dir, "proj"));
  const [first, second] = await Promise.all([
    t.runAsyncIn(repo, "spawn", "developer", "feat/first", "--prompt", "first", "--no-sync", "--json"),
    t.runAsyncIn(repo, "spawn", "developer", "feat/second", "--prompt", "second", "--no-sync", "--json"),
  ]);
  assert.equal(first.code, 0, first.err);
  assert.equal(second.code, 0, second.err);
  const harnesses = [JSON.parse(first.out).harness, JSON.parse(second.out).harness].sort();
  assert.deepEqual(harnesses, ["agy", "claude-code"]);
  assert.equal(Object.keys(t.state().workers).length, 2);

  const failed = setup({ addFails: true }, { config });
  const failedRepo = repoAt(path.join(failed.dir, "proj"));
  const failure = failed.runIn(failedRepo, "spawn", "developer", "feat/fail", "--prompt", "task", "--no-sync");
  assert.equal(failure.code, 1);
  const reservations = path.join(failed.dir, "state", "dotagents", "fleet-route.json.spawn-reservations");
  assert.deepEqual(fs.readdirSync(reservations).filter((file) => file.endsWith(".json")), []);
  failed.write({ addFails: false });
  const retry = JSON.parse(failed.runIn(failedRepo, "spawn", "developer", "feat/retry", "--prompt", "task", "--no-sync", "--json").out);
  assert.equal(retry.harness, "agy");
});

test("transient rate limits never mark a harness or trip the breaker, while quota errors still do", () => {
  const t = setup({
    agents: [
      agent("o1", "opencode", "done"),
      agent("o2", "opencode", "done"),
      agent("o3", "opencode", "done"),
      agent("o4", "opencode", "done"),
    ],
    captures: {
      "proj:o1": "Error: Rate limit reached for requests",
      "proj:o2": "Error: HTTP 429 Too Many Requests",
      "proj:o3": "Error: concurrency limit exceeded",
      "proj:o4": "Error: rate limit exceeded",
    },
  });
  const res = JSON.parse(t.run("sync", "--json").out);
  assert.deepEqual([res.changes, res.suspected], [[], []]);
  assert.ok(!fs.existsSync(path.join(t.dir, "state", "dotagents", "fleet-route.json")));

  const prose = setup({
    agents: [agent("c1", "claude", "done")],
    captures: { "proj:c1": "Added per-harness concurrency cap and updated rate limit docs.\nAll tests pass." },
  }, { workers: { "proj:c1": worker("c1", "claude-code", "sonnet") } });
  assert.equal(prose.run("wait", "c1", "--any").code, 0);
});

test("wait exits 7 on transient rate limits and --retry-rate-limit backs off, sends continue, and recovers or gives up", () => {
  const workers = { "proj:o1": worker("o1", "opencode", "zai-coding-plan/glm-5.4") };
  const plain = setup({
    agents: [agent("o1", "opencode", "done")],
    captures: { "proj:o1": "Error: Rate limit reached for requests" },
  }, { workers });
  const r7 = plain.run("wait", "o1", "--any", "--json");
  assert.equal(r7.code, 7);
  assert.match(JSON.parse(r7.out).outcome, /rate limited/);
  assert.equal(plain.state().marks.opencode, undefined);

  const recovers = setup({
    agents: [agent("o1", "opencode", "check", { detail: "Rate limit reached for requests", updated_ts: ts(-10e3) })],
    captures: { "proj:o1": "stopped" },
    afterSendQueue: [
      { agents: [agent("o1", "opencode", "check", { detail: "HTTP 429 Too Many Requests", updated_ts: ts(5e3) })], captures: { "proj:o1": "still limited" } },
      { agents: [agent("o1", "opencode", "done", { updated_ts: ts(10e3) })], captures: { "proj:o1": "Error: Rate limit reached for requests\n> Continue where you left off.\nAll tests pass." } },
    ],
  }, { workers });
  const ok = recovers.run("wait", "o1", "--any", "--retry-rate-limit", "--backoff", "0s", "--max-retries", "3", "--interval", "1s", "--json");
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.equal(JSON.parse(ok.out).retries, 2);
  const sends = recovers.wmCalls().filter((c) => c.args[0] === "send");
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].args, ["send", "proj:o1", "--", "Continue where you left off."]);

  const givesUp = setup({
    agents: [agent("o1", "opencode", "check", { detail: "Error: concurrency limit exceeded", updated_ts: ts(-10e3) })],
    captures: { "proj:o1": "stopped" },
    afterSendQueue: [
      { agents: [agent("o1", "opencode", "check", { detail: "Error: concurrency limit exceeded", updated_ts: ts(5e3) })] },
    ],
  }, { workers });
  const fail = givesUp.run("wait", "o1", "--any", "--retry-rate-limit", "--backoff", "0s", "--max-retries", "1", "--interval", "1s", "--json");
  assert.equal(fail.code, 7, fail.out + fail.err);
  assert.equal(JSON.parse(fail.out).retries, 1);
  assert.match(JSON.parse(fail.out).outcome, /gave up after 1 retry/);
});

test("workmux check status classifies detail vs capture across wait, send, sync, handoff, and cleanup", () => {
  const workers = { "proj:o1": worker("o1", "opencode", "zai-coding-plan/glm-5.4") };
  const rateDetail = setup({
    agents: [agent("o1", "opencode", "check", { detail: "Rate limit reached for requests" })],
    captures: { "proj:o1": "earlier output" },
  }, { workers });
  assert.equal(rateDetail.run("wait", "o1", "--any").code, 7);
  assert.equal(rateDetail.state().marks.opencode, undefined);

  const quotaDetail = setup({
    agents: [agent("o1", "opencode", "check", { detail: "Usage limit reached for 5 hour. Resets at 15:00" })],
    captures: { "proj:o1": "earlier output" },
  }, { workers });
  assert.equal(quotaDetail.run("wait", "o1", "--any").code, 4);
  assert.ok(quotaDetail.state().marks.opencode?.until, "quota check detail marks harness");

  const unknownCheck = setup({
    agents: [agent("o1", "opencode", "check", { detail: "Provider paused session" })],
    captures: { "proj:o1": "Provider paused session" },
  }, { workers });
  assert.equal(unknownCheck.run("wait", "o1", "--any").code, 4, "unclassified check is never treated as finished work");

  const syncPreservesMark = setup({
    agents: [agent("o1", "opencode", "check", { detail: "Rate limit reached for requests", updated_ts: ts(5e3) })],
    captures: { "proj:o1": "Rate limit reached for requests" },
  }, {
    workers,
    state: { marks: { opencode: { until: iso(3600e3), source: "capture", at: iso(-60e3), reason: "prior quota" } } },
  });
  syncPreservesMark.run("sync");
  assert.ok(syncPreservesMark.state().marks.opencode, "check status never clears an existing quota mark");

  const sendWithCheck = setup({
    checkSupport: true,
    agents: [agent("o1", "opencode", "check", { detail: "HTTP 429 Too Many Requests" })],
    captures: { "proj:o1": "stopped" },
  }, { workers });
  assert.equal(sendWithCheck.run("send", "o1", "continue").code, 7);
  const sendCall = sendWithCheck.wmCalls().find((c) => c.args[0] === "send" && !c.args.includes("--help"));
  assert.equal(sendCall.args[sendCall.args.indexOf("--until") + 1], "working,done,waiting,check");

  const ho = setup({
    agents: [agent("o1", "opencode", "check", { detail: "Rate limit reached for requests" })],
    captures: { "proj:o1": "stopped" },
  });
  const repo = fs.realpathSync(repoAt(path.join(ho.dir, "proj"), { branch: "feat/o1" }));
  fs.mkdirSync(path.join(ho.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(ho.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: {}, workers: { "proj:o1": worker("o1", "opencode", "zai-coding-plan/glm-5.4", { repo, path: repo, branch: "feat/o1" }) },
  }));
  const hoPlan = JSON.parse(ho.run("handoff", "o1", "--json", "--no-sync").out);
  assert.match(hoPlan.reason, /transient rate limit/);
  assert.equal(ho.state().marks.opencode, undefined);

  const cl = setup({
    agents: [agent("w-check", "opencode", "check", { detail: "Rate limit reached for requests", updated_ts: ts(-30 * 3600e3) })],
    list: [],
  }, { gh: { prs: [] } });
  const chk = workerRepo(cl, "w-check", "feat/check", { commits: 0, spawnedAt: iso(-30 * 3600e3) });
  fs.mkdirSync(path.join(cl.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(cl.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: {}, workers: { "proj:w-check": chk.w },
  }));
  const clRes = JSON.parse(cl.run("cleanup", "--json").out);
  assert.deepEqual(clRes.candidates, [], "cleanup must never treat a check worker as finished work");
});

function pruneSetup(fx, specs, prs = () => []) {
  const t = setup(fx, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  const repos = Object.fromEntries(Object.entries(specs).map(([name, o]) => [name, workerRepo(t, name, `feat/${name}`, o)]));
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: Object.fromEntries(Object.values(repos).map(({ w }) => [`proj:${w.name}`, w])) }));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({ tokens: { KKogaa: SECRET }, prs: prs(repos) }));
  return { t, repos };
}

const pr = (number, state, name, headRefOid) => ({ number, state, headRefName: `feat/${name}`, headRefOid });
const removed = (t) => t.wmCalls().filter((c) => c.args[0] === "remove").map((c) => c.args[1]);

test("cleanup --self schedules removal through tmux for a merged or PR-less worker, and drops its trust", () => {
  const { t, repos } = pruneSetup({ agents: [agent("merged", "agy", "working")], list: [] },
    { merged: { trusted: "/wt/merged" }, nopr: { commits: 0 } },
    (r) => [pr(1, "MERGED", "merged", r.merged.headOid)]);
  const settings = path.join(t.home, ".gemini", "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ trustedWorkspaces: ["/keep", "/wt/merged"] }));

  for (const [name, reason] of [["merged", "pr-merged"], ["nopr", "self-finished"]]) {
    const r = t.runIn(repos[name].w.path, "cleanup", "--self", "--json");
    assert.equal(r.code, 0, r.out + r.err);
    const [c] = JSON.parse(r.out).candidates;
    assert.deepEqual([c.worker, c.reason, c.action], [`proj:${name}`, reason, "scheduled"]);
    const [cmd, flag, script] = t.tmuxCalls().at(-1);
    assert.deepEqual([cmd, flag], ["run-shell", "-b"]);
    assert.match(script, /^sleep 60; /);
    assert.match(script, new RegExp(`capture '?proj:${name}'? -n 200 > '?${c.log}'?`));
    // its output goes to the log, not to tmux, which would show it full-screen over the user's pane
    assert.match(script, new RegExp(`remove --force --keep-branch '?${name}'?; \\} >> '?${c.log}'? 2>&1 && tmux display-message -d 4000 `));
    assert.equal(t.state().workers[`proj:${name}`].pruned.log, c.log);
  }
  assert.deepEqual(removed(t), [], "removal is left to tmux, outside the worker's process");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).trustedWorkspaces, ["/keep"]);

  fs.rmSync(repos.merged.w.path, { recursive: true });
  const w = t.run("wait", "merged");
  assert.equal(w.code, 0, w.out + w.err);
  assert.match(w.out, /pruned itself, its last output is in .*proj-merged-final\.txt/);
});

test("the scheduled --self removal runs only if the worktree is still as it was checked", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] }, { nopr: { commits: 0 } });
  const r = t.runIn(repos.nopr.w.path, "cleanup", "--self", "--json");
  assert.equal(r.code, 0, r.out + r.err);
  const script = t.tmuxCalls().at(-1)[2].replace("sleep 60; ", "").replaceAll("##", "#");
  const fire = () => assert.equal(spawnSync("sh", ["-c", script], { env: t.env }).status, 0);

  const late = path.join(repos.nopr.w.path, "late.txt");
  fs.writeFileSync(late, "follow-up\n");
  fire();
  assert.deepEqual(removed(t), []);
  assert.match(fs.readFileSync(JSON.parse(r.out).candidates[0].log, "utf8"), /kept: the worktree changed/);

  fs.rmSync(late);
  fire();
  const removals = () => t.wmCalls().filter((c) => c.args[0] === "remove").map((c) => c.args);
  assert.deepEqual(removals(), [["remove", "--force", "--keep-branch", "nopr"]]);

  // --kill-dirty: a further edit to an already untracked file isn't in the saved patch
  fs.writeFileSync(late, "in the patch\n");
  const d = t.runIn(repos.nopr.w.path, "cleanup", "--self", "--kill-dirty", "--json");
  assert.equal(d.code, 0, d.out + d.err);
  const dirtyScript = t.tmuxCalls().at(-1)[2].replace("sleep 60; ", "").replaceAll("##", "#");
  fs.writeFileSync(late, "written afterwards\n");
  assert.equal(spawnSync("sh", ["-c", dirtyScript], { env: t.env }).status, 0);
  assert.equal(removals().length, 1);
});

test("cleanup --self keeps a worker with unpushed commits, uncommitted changes or an open PR", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] },
    { unpushed: {}, dirty: { dirty: true }, open: {} },
    (r) => [pr(2, "MERGED", "dirty", r.dirty.headOid), pr(3, "OPEN", "open", r.open.headOid)]);
  for (const [name, why] of [["unpushed", /unpushed commits/], ["dirty", /uncommitted changes/], ["open", /PR #3 is open/]]) {
    const r = t.runIn(repos[name].w.path, "cleanup", "--self", "--json");
    assert.equal(r.code, 1, r.out + r.err);
    const res = JSON.parse(r.out);
    assert.match(res.skipped[0].reasons.join("; "), why);
    assert.equal(res.skipped[0].patchFile, undefined, "a skipped worker gets no patch");
  }
  assert.deepEqual(t.tmuxCalls(), []);
  assert.deepEqual(removed(t), []);

  const outside = t.run("cleanup", "--self");
  assert.equal(outside.code, 1);
  assert.match(outside.err, /inside the worktree of a worker/);
});

test("cleanup ignores an untracked node_modules symlink, but not other untracked files", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] },
    { linked: {}, mixed: { untracked: true }, plain: {} },
    (r) => [pr(1, "MERGED", "linked", r.linked.headOid), pr(2, "MERGED", "mixed", r.mixed.headOid), pr(3, "MERGED", "plain", r.plain.headOid)]);
  for (const name of ["linked", "mixed"]) {
    const docs = path.join(repos[name].w.path, "docs");
    fs.mkdirSync(docs);
    fs.symlinkSync(t.dir, path.join(docs, "node_modules"));
  }
  fs.symlinkSync(t.dir, path.join(repos.linked.w.path, "node_modules"));
  fs.writeFileSync(path.join(repos.plain.w.path, "node_modules"), "a file, not a link\n");

  const res = JSON.parse(t.run("cleanup", "--kill", "--json").out);
  assert.deepEqual(res.killed, ["proj:linked"]);
  assert.deepEqual(res.skipped.map((s) => [s.worker, s.reasons]).sort(),
    [["proj:mixed", ["has uncommitted changes"]], ["proj:plain", ["has uncommitted changes"]]]);
  assert.deepEqual(removed(t), ["linked"]);
});

async function leftoverServer(ctx, fx) {
  const { t, repos } = pruneSetup(fx, { left: {} });
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({ tokens: { KKogaa: SECRET }, prs: [pr(1, "MERGED", "left", repos.left.headOid)] }));
  const main = repos.left.w.repo;
  const worktree = path.join(fs.realpathSync(t.dir), "wt", "left-worktree");
  git(main, "checkout", "-q", "--detach");
  git(main, "worktree", "add", "-q", worktree, "feat/left");
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:left": { ...repos.left.w, path: worktree } } }));
  const server = spawn("sleep", ["30"], { cwd: worktree, detached: true, stdio: "ignore" });
  ctx.after(() => server.kill("SIGKILL"));
  await once(server, "spawn");
  return { t, worktree, server, gone: once(server, "exit") };
}

test("cleanup stops processes a removed worker left running in its worktree", { skip: !fs.existsSync("/proc") }, async (ctx) => {
  const { t, gone } = await leftoverServer(ctx, { agents: [], list: [] });

  const res = JSON.parse(t.run("cleanup", "--kill", "--json").out);

  assert.deepEqual(res.killed, ["proj:left"]);
  assert.equal((await gone)[1], "SIGTERM");
});

test("cleanup --self stops leftover processes only once the worktree is really gone", { skip: !fs.existsSync("/proc") }, async (ctx) => {
  const { t, worktree, server, gone } = await leftoverServer(ctx, { agents: [agent("left", "agy", "working")], list: [] });
  const r = t.runIn(worktree, "cleanup", "--self", "--json");
  assert.equal(r.code, 0, r.out + r.err);
  const script = t.tmuxCalls().at(-1)[2].replace("sleep 60; ", "").replaceAll("##", "#");
  const fire = (body) => assert.equal(spawnSync("sh", ["-c", body], { env: t.env }).status, 0);

  fire(script);
  assert.equal(server.exitCode ?? server.signalCode, null, "a worktree that stayed keeps its processes");

  // the fake workmux leaves the folder, so the removal is completed here
  fire(script.replace(/remove --force --keep-branch '?left'?/, (m) => `${m} && rm -rf '${worktree}'`));
  assert.equal((await gone)[1], "SIGTERM");
});

const WORKMUX_YAML = "agent: claude\nfiles:\n  symlink:\n    - node_modules\n    - docs/node_modules\n  copy:\n    - .env*\n";

function withWorkmuxYaml(wt) {
  fs.writeFileSync(path.join(wt, ".workmux.yaml"), WORKMUX_YAML);
  git(wt, "add", ".workmux.yaml");
  git(wt, "commit", "-q", "-m", "workmux config");
  return git(wt, "rev-parse", "HEAD");
}

test("cleanup ignores what workmux itself changed: the codemaxxing line, files.symlink and files.copy paths", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] },
    { toggled: {}, managed: {}, edited: {}, stray: {} });
  const oids = {};
  for (const name of Object.keys(repos)) oids[name] = withWorkmuxYaml(repos[name].w.path);
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({ tokens: { KKogaa: SECRET },
    prs: Object.keys(repos).map((n, i) => pr(i + 1, "MERGED", n, oids[n])) }));
  const yaml = (name) => path.join(repos[name].w.path, ".workmux.yaml");
  fs.appendFileSync(yaml("toggled"), "codemaxxing: true\n");
  fs.writeFileSync(path.join(repos.managed.w.path, ".env.local"), "SECRET=1\n");
  fs.symlinkSync(t.dir, path.join(repos.managed.w.path, "node_modules"));
  fs.mkdirSync(path.join(repos.managed.w.path, "docs"));
  fs.symlinkSync(t.dir, path.join(repos.managed.w.path, "docs", "node_modules"));
  fs.appendFileSync(yaml("edited"), "codemaxxing: true\nagent: other\n");
  fs.writeFileSync(path.join(repos.stray.w.path, ".env.local"), "x\n");
  fs.writeFileSync(path.join(repos.stray.w.path, "other.txt"), "real work\n");

  const res = JSON.parse(t.run("cleanup", "--kill", "--json").out);
  assert.deepEqual(res.killed.sort(), ["proj:managed", "proj:toggled"]);
  assert.deepEqual(res.skipped.map((s) => s.worker).sort(), ["proj:edited", "proj:stray"]);
  assert.equal(fs.existsSync(path.join(t.dir, "state", "dotagents", "handoffs")), false, "nothing worth a patch");
});

test("--kill-dirty saves a patch of the real changes only, leaving out a copied folder", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] }, { mixed: {} });
  const wt = repos.mixed.w.path;
  fs.writeFileSync(path.join(wt, ".workmux.yaml"), "files:\n  copy:\n    - .claude\n");
  git(wt, "add", ".workmux.yaml");
  git(wt, "commit", "-q", "-m", "workmux config");
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({ tokens: { KKogaa: SECRET },
    prs: [pr(1, "MERGED", "mixed", git(wt, "rev-parse", "HEAD"))] }));
  fs.mkdirSync(path.join(wt, ".claude"));
  fs.writeFileSync(path.join(wt, ".claude", "settings.json"), "{}\n");
  fs.writeFileSync(path.join(wt, "real.txt"), "real work\n");
  const res = JSON.parse(t.run("cleanup", "--kill", "--kill-dirty", "--json").out);
  assert.deepEqual(res.killed, ["proj:mixed"]);
  const patch = fs.readFileSync(res.candidates[0].patchFile, "utf8");
  assert.match(patch, /real\.txt/);
  assert.doesNotMatch(patch, /\.claude/);
});

test("a dry run and a skipped cleanup write no patch; only a removal that goes ahead does", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] }, { dirty: { dirty: true } },
    (r) => [pr(1, "MERGED", "dirty", r.dirty.headOid)]);
  const dry = JSON.parse(t.run("cleanup", "--json").out);
  assert.equal(dry.candidates[0].patchFile, null);
  const self = JSON.parse(t.runIn(repos.dirty.w.path, "cleanup", "--self", "--json").out);
  assert.equal(self.skipped[0].patchFile, undefined);
  assert.equal(fs.existsSync(path.join(t.dir, "state", "dotagents", "handoffs")), false, "nothing written by a dry run or a skip");
  const kill = JSON.parse(t.run("cleanup", "--kill", "--kill-dirty", "--json").out);
  assert.match(fs.readFileSync(kill.candidates[0].patchFile, "utf8"), /\+dirty/);
});

test("a planner left with only workmux's changes is removed with no patch; real changes keep it and are listed", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] },
    { clean: { agent: "planner" }, edited: { agent: "planner" } });
  const oids = Object.fromEntries(["clean", "edited"].map((n) => [n, withWorkmuxYaml(repos[n].w.path)]));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({ tokens: { KKogaa: SECRET },
    prs: [pr(1, "MERGED", "clean", oids.clean), pr(2, "MERGED", "edited", oids.edited)] }));
  const yaml = path.join(repos.clean.w.path, ".workmux.yaml");
  fs.appendFileSync(yaml, "codemaxxing: true\n");
  fs.mkdirSync(path.join(repos.clean.w.path, "docs"));
  fs.symlinkSync(t.dir, path.join(repos.clean.w.path, "docs", "node_modules"));
  fs.writeFileSync(path.join(repos.edited.w.path, "src.js"), "edited code\n");

  const ok = t.runIn(repos.clean.w.path, "cleanup", "--self", "--json");
  assert.equal(ok.code, 0, ok.out + ok.err);
  const [c] = JSON.parse(ok.out).candidates;
  assert.deepEqual([c.action, c.patchFile], ["scheduled", null]);

  const bad = t.runIn(repos.edited.w.path, "cleanup", "--self", "--json");
  assert.equal(bad.code, 1, bad.out + bad.err);
  const [s] = JSON.parse(bad.out).skipped;
  assert.match(s.reasons[0], /planner has uncommitted changes.*src\.js/);
  assert.equal(s.patchFile, undefined);
  assert.equal(fs.existsSync(path.join(t.dir, "state", "dotagents", "handoffs", "proj-edited-final.txt")), false);
});

test("cleanup keeps a worker when git status fails", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] }, { broken: {} },
    (r) => [pr(1, "MERGED", "broken", r.broken.headOid)]);
  fs.writeFileSync(path.join(repos.broken.w.path, ".git", "index"), "not an index");

  const res = JSON.parse(t.run("cleanup", "--kill", "--json").out);
  assert.deepEqual(res.killed, []);
  assert.ok(res.skipped[0].reasons.includes("has uncommitted changes"));
});

test("cleanup --self keeps a worker when the PR lookup fails", () => {
  const { t, repos } = pruneSetup({ agents: [], list: [] }, { nopr: { commits: 0 } });
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), "not json");
  const r = t.runIn(repos.nopr.w.path, "cleanup", "--self");
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /could not check for a PR/);
  assert.deepEqual(t.tmuxCalls(), []);
});

test("wait removes a worker that is done with a merged PR and shows its last output, but not one with an open PR", () => {
  const { t } = pruneSetup({
    agents: [agent("merged", "agy", "done"), agent("open", "agy", "done")],
    captures: { "proj:merged": "Merged. Final report.", "proj:open": "PR ready." }, list: [],
  }, { merged: {}, open: {} }, (r) => [pr(1, "MERGED", "merged", r.merged.headOid), pr(2, "OPEN", "open", r.open.headOid)]);

  const kept = t.run("wait", "open", "--any");
  assert.equal(kept.code, 0, kept.out + kept.err);
  assert.doesNotMatch(kept.out, /removed|kept/);

  const r = t.run("wait", "merged", "--any");
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /removed the worker \(pr-merged\)/);
  assert.match(r.out, /--- last output ---\nMerged\. Final report\./);
  assert.deepEqual(removed(t), ["merged"]);
  assert.deepEqual(Object.keys(t.state().workers), ["proj:open"]);
});

const REPORT = "● Final report:\n  https://github.com/KKogaa/proj/pull/1, ready to merge.";
const CONTINUED = `${REPORT}\n❯ one more thing\n● On it.`;
const ASKING = "● Final report:\n  Can I push the branch and open the PR?";

function finishedSetup(captures, specs, prs, extra = {}) {
  const agents = Object.keys(specs).map((name) => agent(name, "agy", "done"));
  const panes = Object.fromEntries(Object.entries(captures).map(([name, text]) => [`proj:${name}`, text]));
  return pruneSetup({ agents, captures: panes, list: [], ...extra }, specs, prs);
}

const AGY_PLACEHOLDER = [
  REPORT, "", "─".repeat(100), "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)", "─".repeat(100), "? for shortcuts",
].join("\n");

test("the sweep reads past agy's input placeholder, and leaves a working worker with an old report", () => {
  const specs = { boxed: { commits: 0 }, busy: { commits: 0 }, footer: { commits: 0 } };
  const { t } = pruneSetup({
    agents: [agent("boxed", "agy", "done"), agent("busy", "agy", "working"), agent("footer", "agy", "done")],
    captures: { "proj:boxed": AGY_PLACEHOLDER, "proj:busy": REPORT, "proj:footer": `${REPORT}\nWorking (esc to interrupt)` },
    list: [],
  }, specs);

  const res = t.run("cleanup", "--kill");
  assert.equal(res.code, 0, res.out + res.err);
  assert.deepEqual(removed(t), ["boxed"]);
});

test("the sweep removes a worker that ended with a final report at once, and keeps any other", () => {
  const specs = {
    merged: {}, armed: {}, nopr: { commits: 0 }, quiet: { commits: 0 }, continued: { commits: 0 },
    asking: { commits: 0 }, dirty: { commits: 0, untracked: true }, unpushed: {}, open: {},
  };
  const captures = {
    ...Object.fromEntries(Object.keys(specs).map((name) => [name, REPORT])),
    quiet: "● All done.", continued: CONTINUED, asking: ASKING,
  };
  const { t } = finishedSetup(captures, specs, (r) => [
    pr(1, "MERGED", "merged", r.merged.headOid),
    { ...pr(2, "OPEN", "armed", r.armed.headOid), autoMergeRequest: {} },
    pr(3, "OPEN", "open", r.open.headOid),
  ]);

  const res = t.run("cleanup", "--kill", "--json");
  assert.equal(res.code, 0, res.out + res.err);
  assert.deepEqual(removed(t).sort(), ["armed", "merged", "nopr"]);
  const skipped = Object.fromEntries(JSON.parse(res.out).skipped.map((s) => [s.worker, s.reasons.join("; ")]));
  assert.deepEqual(Object.keys(skipped).sort(), ["proj:dirty", "proj:open", "proj:unpushed"]);
  assert.match(skipped["proj:dirty"], /uncommitted changes/);
  assert.match(skipped["proj:open"], /PR #3 is open/);
  assert.match(skipped["proj:unpushed"], /unpushed commits/);
  assert.match(fs.readFileSync(t.state().workers["proj:nopr"].pruned.log, "utf8"), /Final report:/);
});

test("wait removes a worker that ended with a final report, keeps a dirty one with the reason, and not one that asks", () => {
  const specs = { nopr: { commits: 0 }, dirty: { commits: 0, untracked: true }, asking: { commits: 0 } };
  const { t, repos } = finishedSetup({ nopr: REPORT, dirty: REPORT, asking: ASKING }, specs);

  const gone = t.run("wait", "nopr", "--any");
  assert.equal(gone.code, 0, gone.out + gone.err);
  assert.match(gone.out, /removed the worker \(self-finished\), full output in .*proj-nopr-final\.txt/);
  assert.match(gone.out, /--- last output ---\n● Final report:/);
  fs.rmSync(repos.nopr.w.path, { recursive: true });
  assert.match(t.run("wait", "nopr").out, /pruned itself/);

  const kept = t.run("wait", "dirty", "--any");
  assert.match(kept.out, /kept the worker: has uncommitted changes/);
  assert.equal(t.run("wait", "asking", "--any").code, 2);
  assert.deepEqual(removed(t), ["nopr"]);
});

test("send removes a worker whose new turn ended with a final report, not on the previous turn's report", () => {
  const specs = { fresh: { commits: 0 }, stale: { commits: 0 } };
  const { t } = finishedSetup({ fresh: REPORT, stale: REPORT }, specs, () => []);
  const stale = t.run("send", "stale", "go on");
  assert.equal(stale.code, 0, stale.out + stale.err);
  assert.deepEqual(removed(t), []);

  const later = finishedSetup({ fresh: REPORT }, { fresh: { commits: 0 } }, () => [],
    { afterSend: { agents: [agent("fresh", "agy", "done", { updated_ts: ts(5e3) })] } });
  const sent = later.t.run("send", "fresh", "go on");
  assert.equal(sent.code, 0, sent.out + sent.err);
  assert.match(sent.out, /removed the worker \(self-finished\)/);
  assert.deepEqual(removed(later.t), ["fresh"]);
});

test("wait --first-turn removes a dead spawn at once, saving a patch first, and keeps one with commits", () => {
  const { t } = pruneSetup({ agents: [], list: [{ handle: "clean" }] }, { clean: { commits: 0 }, dirty: { commits: 0, untracked: true }, ahead: {} });
  const dead = (name) => t.run("wait", name, "--first-turn", "--timeout", "1s", "--interval", "1s", "--json");

  for (const name of ["clean", "dirty"]) {
    const r = dead(name);
    assert.equal(r.code, 6, r.out + r.err);
    const res = JSON.parse(r.out);
    assert.match(res.outcome, /never started; spawn it again; removed the worker \(dead-spawn\)/);
    if (name === "dirty") assert.match(fs.readFileSync(res.cleanup.patchFile, "utf8"), /\+new work/);
  }
  const kept = dead("ahead");
  assert.equal(kept.code, 6, kept.out + kept.err);
  assert.match(JSON.parse(kept.out).outcome, /kept the worker: it has commits or a PR/);
  assert.deepEqual(removed(t), ["clean", "dirty"]);
  assert.deepEqual(Object.keys(t.state().workers), ["proj:ahead"]);
});

const green = { name: "Full checks", status: "COMPLETED", conclusion: "SUCCESS" };
const PROTECTED = { protection: { required_status_checks: { contexts: ["Full checks"] } } };
const fastMerge = (extra = {}) => (models) => {
  models.merge = { grace_seconds: 0, timeout_minutes: 0.02, poll_seconds: 0.01, max_poll_seconds: 0.01, ...extra };
};

function mergeSetup({ ghFx = {}, prFx = {}, fx = {}, config = fastMerge() } = {}) {
  const t = setup(fx, { gh: { prs: [] }, config });
  const { w, headOid } = workerRepo(t, "w1", "feat/w1");
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w1": w } }));
  const prView = { number: 7, state: "OPEN", headRefName: "feat/w1", headRefOid: headOid, baseRefName: "main",
    statusCheckRollup: [], reviews: [], comments: [], ...prFx };
  const ghFile = path.join(t.dir, "gh-fixture.json");
  const setGh = (change) => {
    const current = JSON.parse(fs.readFileSync(ghFile, "utf8"));
    fs.writeFileSync(ghFile, JSON.stringify({ ...current, ...change }));
  };
  setGh({ tokens: { KKogaa: SECRET }, prs: [prView], ...ghFx });
  const entry = () => t.state().merges["KKogaa/proj#7"];
  const merge = () => t.runIn(w.path, "merge", "7");
  const watch = () => t.runIn(w.path, "merge-watch", "KKogaa/proj#7", entry().token);
  const calls = (...start) => t.ghCalls().map((c) => c.args).filter((a) => start.every((s, i) => a[i] === s));
  const ledger = () => {
    const f = path.join(t.dir, "state", "dotagents", "orchestrators", `${path.basename(w.repo)}.md`);
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  };
  return { t, w, headOid, prView, setGh, entry, merge, watch, calls, ledger };
}

test("merge enables auto-merge when the repo allows it and the base requires checks, and arms a watcher", () => {
  const m = mergeSetup({ ghFx: { repo: { allow_auto_merge: true }, branch: PROTECTED } });
  const r = m.merge();
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /KKogaa\/proj#7: auto-merge armed/);
  assert.deepEqual(m.calls("pr", "merge"), [["pr", "merge", "7", "-R", "KKogaa/proj", "--squash", "--auto",
    "--delete-branch", "--match-head-commit", m.headOid]]);
  const [cmd, flag, script] = m.t.tmuxCalls().at(-1);
  assert.deepEqual([cmd, flag], ["run-shell", "-b"]);
  assert.match(script, /merge-watch 'KKogaa\/proj##7'/);
  assert.equal(m.entry().mode, "auto");
  assert.doesNotMatch(r.out + script, new RegExp(SECRET));
});

test("merge only watches when auto-merge is off or nothing is required, then merges once checks pass", () => {
  for (const ghFx of [{ branch: PROTECTED }, { repo: { allow_auto_merge: true } }]) {
    const m = mergeSetup({ ghFx, prFx: { statusCheckRollup: [{ ...green, name: "GitGuardian" }, green] } });
    assert.match(m.merge().out, /watcher armed/);
    assert.deepEqual(m.calls("pr", "merge"), []);
    const r = m.watch();
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(m.calls("pr", "merge"), [["pr", "merge", "7", "-R", "KKogaa/proj", "--squash", "--delete-branch",
      "--match-head-commit", m.headOid]]);
    assert.equal(m.entry().status, "merged");
  }
});

test("green PR checks merge without starting workflows or using --admin", () => {
  const m = mergeSetup({ ghFx: { branch: PROTECTED }, prFx: { statusCheckRollup: [green] } });
  m.merge();
  const r = m.watch();
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(m.calls("workflow"), []);
  assert.deepEqual(m.calls("pr", "merge"), [["pr", "merge", "7", "-R", "KKogaa/proj", "--squash", "--delete-branch",
    "--match-head-commit", m.headOid]]);
  assert.equal(m.calls("pr", "merge").some((a) => a.includes("--admin")), false);
  assert.equal(m.entry().status, "merged");
});

test("no check runs after grace_seconds escalates at once instead of waiting for timeout", () => {
  const m = mergeSetup({
    config: fastMerge({ grace_seconds: 0, timeout_minutes: 60 }),
    ghFx: { repo: { allow_auto_merge: true }, branch: PROTECTED },
    fx: { agents: [agent("w1", "agy", "done")] },
  });
  m.merge();
  const r = m.watch();
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(m.calls("workflow"), []);
  assert.deepEqual(m.calls("pr", "merge").at(-1), ["pr", "merge", "7", "-R", "KKogaa/proj", "--disable-auto"]);
  assert.equal(m.entry().status, "failed");
  assert.match(m.ledger(), /no check runs appeared on the PR after 0s: enable Actions at https:\/\/github\.com\/KKogaa\/proj\/actions/);
  assert.match(m.ledger(), /Sent to proj:w1/);
  const sent = m.t.wmCalls().filter((c) => c.args[0] === "send").map((c) => c.args[1]);
  assert.deepEqual(sent, ["proj:w1"]);
});

test("Actions disabled escalates at once before grace_seconds or timeout", () => {
  for (const ghFx of [
    { repo: { allow_auto_merge: true }, branch: PROTECTED, actionsEnabled: false },
    { repo: { allow_auto_merge: true }, branch: PROTECTED, actionsError: "HTTP 422: Actions has been disabled for this repository." },
  ]) {
    const m = mergeSetup({
      config: fastMerge({ grace_seconds: 90, timeout_minutes: 60 }),
      ghFx,
      fx: { agents: [agent("w1", "agy", "done")] },
    });
    m.merge();
    const r = m.watch();
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(m.calls("workflow"), []);
    assert.deepEqual(m.calls("pr", "merge").at(-1), ["pr", "merge", "7", "-R", "KKogaa/proj", "--disable-auto"]);
    assert.equal(m.entry().status, "failed");
    assert.match(m.ledger(), /Actions is disabled for KKogaa\/proj: enable Actions at https:\/\/github\.com\/KKogaa\/proj\/actions/);
    assert.match(m.ledger(), /Sent to proj:w1/);
  }
});

test("the watcher waits when a required check is missing from statusCheckRollup", () => {
  const m = mergeSetup({ ghFx: { branch: PROTECTED },
    prFx: { statusCheckRollup: [{ ...green, name: "GitGuardian" }] } });
  m.merge();
  const r = m.watch();
  assert.match(r.out, /not merged: timed out .*Full checks/);
  assert.deepEqual(m.calls("pr", "merge"), []);
  assert.equal(m.entry().status, "failed");
});

test("red CI disarms auto-merge and goes to the live worker, or to the ledger with the respawn command", () => {
  for (const alive of [true, false]) {
    const m = mergeSetup({
      ghFx: { repo: { allow_auto_merge: true }, branch: PROTECTED },
      fx: { agents: alive ? [agent("w1", "agy", "done")] : [] },
    });
    m.merge();
    m.setGh({ prs: [{ ...m.prView, statusCheckRollup: [{ ...green, conclusion: "FAILURE" }] }] });
    const r = m.watch();
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(m.calls("pr", "merge").at(-1), ["pr", "merge", "7", "-R", "KKogaa/proj", "--disable-auto"]);
    const sent = m.t.wmCalls().filter((c) => c.args[0] === "send").map((c) => c.args[1]);
    assert.deepEqual(sent, alive ? ["proj:w1"] : []);
    assert.match(m.ledger(), /CI is red \(Full checks\)/);
    assert.match(m.ledger(), alive ? /Sent to proj:w1/ : /fleet-worker spawn developer --pr 7 --repo /);
  }
});

test("a cancelled check replaced by another run of the same name is not red", () => {
  const m = mergeSetup({ prFx: { statusCheckRollup: [{ ...green, conclusion: "CANCELLED" }, green] } });
  m.merge();
  m.watch();
  assert.equal(m.entry().status, "merged");
});

test("after auto-merge the branch is deleted only if it holds nothing newer, and an unreviewed merge is reported", () => {
  const mergedSha = "f".repeat(40);
  for (const [refSha, deleted] of [[mergedSha, 1], ["a".repeat(40), 0]]) {
    const m = mergeSetup({ ghFx: { repo: { allow_auto_merge: true }, branch: PROTECTED, refSha } });
    m.merge();
    m.setGh({ prs: [{ ...m.prView, state: "MERGED", headRefOid: mergedSha }] });
    m.watch();
    assert.equal(m.calls("api", "-X", "DELETE").length, deleted);
    assert.match(m.ledger(), /was reviewed: check the later commits/);
  }
});

test("a commit pushed after arming is never merged", () => {
  const m = mergeSetup({ prFx: { statusCheckRollup: [green] } });
  m.merge();
  m.setGh({ prs: [{ ...m.prView, headRefOid: "f".repeat(40) }] });
  assert.match(m.watch().out, /a commit was pushed after the merge was armed/);
  assert.deepEqual(m.calls("pr", "merge"), []);
});

test("merge refuses a red, draft, conflicting or non-personal PR", () => {
  for (const [prFx, why] of [
    [{ statusCheckRollup: [{ ...green, conclusion: "FAILURE" }] }, /CI is red/],
    [{ isDraft: true }, /is a draft/],
    [{ mergeable: "CONFLICTING" }, /conflicts with main/],
  ]) {
    const m = mergeSetup({ prFx });
    const r = m.merge();
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, why);
    assert.deepEqual(m.t.tmuxCalls(), []);
  }
  const t = setup({}, { gh: { prs: [] } });
  const repo = repoAt(path.join(t.dir, "org"), { origin: "https://github.com/acme-org/svc.git" });
  const r = t.runIn(repo, "merge", "7");
  assert.equal(r.code, 1);
  assert.match(r.err, /a human merges there/);
});

test("cleanup --self removes a worker whose PR is armed to merge, but not once the watcher gave up", () => {
  const m = mergeSetup({ config: fastMerge({ timeout_minutes: 60 }), fx: { agents: [agent("w1", "agy", "working")], list: [] } });
  m.merge();
  const armed = m.t.runIn(m.w.path, "cleanup", "--self", "--json");
  assert.equal(armed.code, 0, armed.out + armed.err);
  assert.equal(JSON.parse(armed.out).candidates[0].reason, "merge-armed");

  const failed = mergeSetup({ fx: { agents: [agent("w1", "agy", "working")], list: [] } });
  failed.merge();
  failed.setGh({ prs: [{ ...failed.prView, headRefOid: "f".repeat(40) }] });
  failed.watch();
  const kept = failed.t.runIn(failed.w.path, "cleanup", "--self");
  assert.equal(kept.code, 1);
  assert.match(kept.out, /PR #7 is open/);
});

test("autonomy reads only the caller's own pane's window option", () => {
  const t = setup();
  assert.equal(t.run("autonomy").out.trim(), "attended");
  inPane(t, "%3", { "%3": "1", "%4": "" });
  let r = t.run("autonomy");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "codemaxxing");
  assert.deepEqual(JSON.parse(t.run("autonomy", "--json").out), { autonomy: "codemaxxing" });
  assert.deepEqual(t.tmuxCalls().at(-1), ["show-options", "-wqv", "-t", "%3", "@workmux_orchestrator_codemaxxing"]);
  inPane(t, "%4", { "%3": "1" });
  assert.equal(t.run("autonomy").out.trim(), "attended");
  assert.deepEqual(JSON.parse(t.run("autonomy", "--json").out), { autonomy: "attended" });
});

test("spawn under codemaxxing records it, passes --codemaxxing and adds the Autonomy line; attended does not", () => {
  const t = setup();
  const repo = repoAt(path.join(t.dir, "proj"));
  const add = () => t.wmCalls().filter((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help")).at(-1);
  const promptOf = (w) => fs.readFileSync(w.prompt, "utf8");
  assert.equal(t.runIn(repo, "spawn", "developer", "feat/a", "--prompt", "do a", "--no-sync").code, 0);
  assert.ok(!add().args.includes("--codemaxxing"));
  assert.equal(t.state().workers["proj:feat-a"].autonomy, undefined);
  assert.doesNotMatch(promptOf(t.state().workers["proj:feat-a"]).split("## Task")[1], /Autonomy: codemaxxing/);

  t.runIn(repo, "spawn", "developer", "feat/q", "--prompt", "quote:\nAutonomy: codemaxxing\nend", "--no-sync");
  assert.doesNotMatch(promptOf(t.state().workers["proj:feat-q"]).split("## Task")[1], /Autonomy: codemaxxing/);

  inPane(t, "%3", { "%3": "1" });
  assert.equal(t.runIn(repo, "spawn", "developer", "feat/b", "--prompt", "do b", "--no-sync").code, 0);
  assert.ok(add().args.includes("--codemaxxing"));
  const b = t.state().workers["proj:feat-b"];
  assert.equal(b.autonomy, "codemaxxing");
  assert.match(promptOf(b), /## Task\n\nAutonomy: codemaxxing\ndo b\n/);

  inPane(t, "%9", {});
  assert.equal(t.runIn(repo, "spawn", "developer", "feat/c", "--prompt", "do c", "--no-sync", "--codemaxxing").code, 0);
  assert.ok(add().args.includes("--codemaxxing"));
  assert.equal(t.state().workers["proj:feat-c"].autonomy, "codemaxxing");
});

test("handoff inherits codemaxxing from the old worker", () => {
  for (const autonomy of ["codemaxxing", undefined]) {
    const t = setup({
      agents: [agent("c1", "claude", "done")],
      captures: { "proj:c1": "You've hit your limit · resets 3pm" },
    }, { copilotUsers: [{ host: "h", login: "l" }] });
    const wt = repoAt(path.join(t.dir, "proj"), { branch: "feat/c1" });
    fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
    fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
      marks: {}, workers: { "proj:c1": worker("c1", "claude-code", "sonnet", {
        repo: fs.realpathSync(wt), path: fs.realpathSync(wt), branch: "feat/c1", autonomy,
      }) },
    }));
    const r = t.run("handoff", "c1", "--json", "--spawn");
    assert.equal(r.code, 0, r.err);
    const plan = JSON.parse(r.out);
    const add = t.wmCalls().find((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
    assert.equal(add.args.includes("--codemaxxing"), Boolean(autonomy));
    assert.equal(/--codemaxxing/.test(plan.spawn), Boolean(autonomy));
    const spawned = Object.values(t.state().workers).find((x) => x.name !== "c1");
    assert.equal(spawned.autonomy, autonomy);
    const task = fs.readFileSync(plan.taskFile, "utf8");
    assert.equal(/^Autonomy: codemaxxing$/m.test(task), Boolean(autonomy));
    assert.equal(/Every gate still applies/.test(task), !autonomy);
  }
});

test("wait leaves plain-text gates at exit 2 in attended mode and auto-answers them under codemaxxing", () => {
  const t = setup({ agents: [agent("a1", "agy", "done")],
    captures: { "proj:a1": "PR is ready.\nShall I push the branch now?\n\n? for shortcuts\n" } });
  const plain = t.run("wait", "proj:a1", "--any");
  assert.equal(plain.code, 2, plain.out + plain.err);
  assert.doesNotMatch(plain.out + plain.err, /codemaxxing/);
  inPane(t, "%3", { "%3": "1" });
  const auto = t.run("wait", "proj:a1", "--any", "--timeout", "10s", "--interval", "1s");
  assert.equal(auto.code, 1, auto.out + auto.err);
  assert.match(auto.out + auto.err, /codemaxxing auto-answer stopped for gate .* after 3 attempts/);
});

test("codemaxxing merge: a gone worker gets a developer --pr fixer, at most merge.max_fix_attempts times", () => {
  const m = mergeSetup({
    ghFx: { repo: { allow_auto_merge: true }, branch: PROTECTED },
    config: (models) => { fastMerge()(models); models.merge.max_fix_attempts = 2; },
  });
  inPane(m.t, "%3", { "%3": "1" });
  m.merge();
  assert.equal(m.entry().autonomy, "codemaxxing");
  const adds = () => m.t.wmCalls().filter((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
  for (const attempt of [1, 2, 3]) {
    m.setGh({ prs: [{ ...m.prView, statusCheckRollup: [{ ...green, conclusion: "FAILURE" }] }] });
    const r = m.watch();
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(adds().length, Math.min(attempt, 2), `adds after failure ${attempt}: ${m.ledger()}${r.out}${r.err}`);
    m.setGh({ prs: [m.prView] });
    m.merge();
  }
  const add = adds()[0];
  assert.ok(add.args.includes("--codemaxxing") && add.args.includes("--pr") && add.args[add.args.indexOf("--pr") + 1] === "7");
  assert.equal(m.entry().fixAttempts, 2);
  assert.match(m.ledger(), /started codemaxxing fixer .* \(attempt 1 of 2\)/);
  assert.match(m.ledger(), /2 fixer attempt\(s\) failed: escalate to the human/);
});

test("watcher script and fixer run from the main repo dir with KKogaa token after the worktree is deleted", () => {
  const m = mergeSetup({
    fx: { version: "workmux 0.1.148", recordAdds: true },
    toktop: { claude: { "5h": { used_pct: 5 }, weekly: { used_pct: 5 } } },
  });
  const wtPath = path.join(m.t.dir, "wt", "w1-worktree");
  git(m.w.repo, "worktree", "add", "-q", "-b", "feat/w1-wt", wtPath);
  const realWt = fs.realpathSync(wtPath);
  const wtHead = git(realWt, "rev-parse", "HEAD");
  const wtPr = { ...m.prView, headRefName: "feat/w1-wt", headRefOid: wtHead };
  m.setGh({ prs: [wtPr] });
  fs.writeFileSync(path.join(m.t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w1": { ...m.w, path: realWt, branch: "feat/w1-wt" } } }));

  inPane(m.t, "%3", { "%3": "1" });
  const armed = m.t.runIn(realWt, "merge", "7");
  assert.equal(armed.code, 0, armed.out + armed.err);
  const script = m.t.tmuxCalls().at(-1)[2];
  assert.match(script, new RegExp(`^cd ${m.w.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} && exec env `));
  assert.equal(m.entry().repo, m.w.repo);

  const ghStart = m.t.ghCalls().length;
  const wmStart = m.t.wmCalls().length;
  fs.rmSync(realWt, { recursive: true, force: true });
  assert.equal(fs.existsSync(realWt), false);

  m.setGh({ prs: [{ ...wtPr, statusCheckRollup: [{ ...green, conclusion: "FAILURE" }] }] });
  const unescaped = script.replaceAll("##", "#");
  const watched = spawnSync("sh", ["-c", unescaped], {
    cwd: m.t.dir,
    env: { ...process.env, ...m.t.env, XDG_STATE_HOME: path.join(m.t.dir, "state") },
    encoding: "utf8",
  });
  const logText = () => fs.existsSync(m.entry().log) ? fs.readFileSync(m.entry().log, "utf8") : "";
  assert.equal(watched.status, 0, watched.stdout + watched.stderr + logText());
  assert.match(m.ledger(), /started codemaxxing fixer .* \(attempt 1 of 2\)/);
  assert.doesNotMatch(m.ledger(), /could not start a fixer|getcwd/);

  const ghAfter = m.t.ghCalls().slice(ghStart).filter((c) => c.args[0] !== "auth");
  assert.ok(ghAfter.length > 0, "expected gh calls during watcher/fixer run");
  for (const call of ghAfter) {
    assert.equal(call.cwd, m.w.repo, `gh ${call.args.join(" ")} ran in ${call.cwd}`);
    assert.equal(call.hasToken, true, `gh ${call.args.join(" ")} lacked GH_TOKEN`);
  }
  const wmAdds = m.t.wmCalls().slice(wmStart).filter((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
  assert.equal(wmAdds.length, 1);
  assert.equal(wmAdds[0].cwd, m.w.repo);
});

test("attended merge never starts a fixer, and a closed PR gets none under codemaxxing", () => {
  const attended = mergeSetup({ ghFx: { repo: { allow_auto_merge: true }, branch: PROTECTED } });
  attended.merge();
  assert.equal(attended.entry().autonomy, "attended");
  attended.setGh({ prs: [{ ...attended.prView, statusCheckRollup: [{ ...green, conclusion: "FAILURE" }] }] });
  attended.watch();
  assert.equal(attended.t.wmCalls().filter((c) => c.args[0] === "add" && !c.args.includes("--help")).length, 0);

  const closed = mergeSetup({ ghFx: { repo: { allow_auto_merge: true }, branch: PROTECTED } });
  inPane(closed.t, "%3", { "%3": "1" });
  closed.merge();
  closed.setGh({ prs: [{ ...closed.prView, state: "CLOSED" }] });
  closed.watch();
  assert.equal(closed.t.wmCalls().filter((c) => c.args[0] === "add" && !c.args.includes("--help")).length, 0);
});

const story = (num, { status = "Todo", priority = "P1", size = "M", labels = [], body = "", repo = "KKogaa/proj" } = {}) => ({
  id: `ITEM_${num}`,
  fieldValues: { nodes: [["Status", status], ["Priority", priority], ["Size", size]].filter(([, v]) => v)
    .map(([name, value]) => ({ name: value, field: { name } })) },
  content: {
    number: num, title: `Story ${num}`, url: `https://github.com/${repo}/issues/${num}`, state: "OPEN", body,
    repository: { nameWithOwner: repo }, assignees: { nodes: [] }, labels: { nodes: labels.map((name) => ({ name })) },
  },
});

const FOREMAN_GH = {
  tokens: { KKogaa: SECRET }, prs: [],
  boardProjects: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }],
};

const weeklyCap = (elapsed, used = 10, extra = {}) => {
  const t = setup({}, { toktop: [paceQuota("claude-code", "all", "weekly", used, elapsed, extra)] });
  const s = JSON.parse(t.run("usage", "--json").out)["claude-code"];
  return { cap: Math.round(s.quota[0].effective_cap_pct * 100) / 100, available: s.available, reasons: s.reasons };
};

test("ramp: the router's block cap holds to 50% elapsed, rises linearly, and is 95 within 24h of the weekly reset", () => {
  assert.equal(weeklyCap(10).cap, 80);
  assert.equal(weeklyCap(50).cap, 80);
  const at60 = weeklyCap(60).cap;
  assert.ok(Math.abs(at60 - (80 + 15 * (10 / (100 * (1 - 24 / 168) - 50)))) < 0.1, String(at60));
  assert.ok(at60 > 80 && at60 < 95);
  assert.equal(weeklyCap(95).cap, 95);
  assert.equal(weeklyCap(100 * (1 - 2 / 168)).cap, 95);
});

test("ramp: a ramped window stays routable above the configured cap, names both caps, and keeps the reserve", () => {
  assert.equal(weeklyCap(10, 82).available, false);
  assert.equal(weeklyCap(95, 82).available, true);
  const blocked = weeklyCap(95, 95);
  assert.equal(blocked.available, false);
  assert.match(blocked.reasons.join(" "), /weekly quota 95% used.*\(cap 80, ramped: resets in 8h\)/);
  assert.equal(weeklyCap(95, 99).available, false);
});

test("ramp: windows without resets_at or a known length keep the configured cap", () => {
  assert.equal(weeklyCap(null, 10).cap, 80);
  const t = setup({}, { toktop: [quota("claude-code", "all", "weekly", 10, { resets_at: iso(3600e3), window_seconds: null, elapsed_pct: 99 })], config: (c) => { c.quota.window_seconds = {}; } });
  assert.equal(JSON.parse(t.run("usage", "--json").out)["claude-code"].quota[0].effective_cap_pct, 80);
});

test("ramp: reserve_pct is settable per harness and full_within per window", () => {
  assert.equal(weeklyCap(95, 10).cap, 95);
  const t = setup({}, { toktop: [paceQuota("claude-code", "all", "five_hour", 10, 85)], config: (c) => { c.harnesses["claude-code"].reserve_pct = 10; } });
  assert.equal(JSON.parse(t.run("usage", "--json").out)["claude-code"].quota[0].effective_cap_pct, 90);
});

test("usage prints the effective cap per window", () => {
  const t = setup({}, { toktop: [paceQuota("claude-code", "all", "weekly", 62, 90)] });
  assert.match(t.run("usage").out, /quota weekly .*cap 95% \(cap 80, ramped: resets in 17h\)/);
});

test("ramp: the foreman ceiling ramps with the window and the slice stops limiting at the full cap", () => {
  const run = (elapsed, used, state = {}) => foreman("dispatch", {
    ramp: true, items: [story(3)], config: legacyQuotaConfig, input: { orchestrators: [], in_flight: [], policy_state: state },
    toktop: [paceQuota("claude-code", "all", "five_hour", 0, 10), paceQuota("claude-code", "all", "weekly", used, elapsed)],
  }).answer;
  const early = run(10, 62);
  assert.equal(early.action, "pause_until");
  assert.equal(early.reason, "quota ceiling reached (weekly: 62/60)");
  assert.equal(run(60, 62).action, "dispatch");
  const late = run(95, 62);
  assert.equal(late.action, "dispatch");
  const spent = { quota: { weekly: { resets_at: iso(8 * 3600e3), baseline_pct: 20 } } };
  assert.equal(run(60, 62, spent).reason, "quota slice reached (weekly: +42/30)");
  assert.equal(run(95, 62, spent).action, "dispatch");
  const reserve = run(95, 96);
  assert.match(reserve.reason, /^quota ceiling reached \(weekly: 96\/95 \(cap 60, ramped: resets in 8h\)\)$/);
});

const noRamp = (m) => { delete m.quota.ramp; };

const claudeQuota = (fiveHour, weekly, extra = {}) => [
  quota("claude-code", "all", "five_hour", fiveHour, extra), quota("claude-code", "all", "weekly", weekly, extra),
];

const notes = (epic, boundaries, state = "OPEN") => ({
  state, labels: [], comments: [], body: `Story.\n\nBoundaries: ${boundaries}\n\nPart of #${epic}\n`,
});
const NOTED = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, notes(100 + i, `src/story${i + 1}.mjs`)]));

function foreman(name, { items = [], gh = {}, wm = {}, workers = {}, origin, input = {}, args = [], toktop = claudeQuota(0, 0), config = null, ramp = false, facts = [], dirs = [], files = {} } = {}) {
  const withConfig = (m) => {
    if (!ramp) noRamp(m);
    m.foreman.sources = m.foreman.sources.filter((s) => s !== "proposer");
    config?.(m);
  };
  const t = setup(wm, { gh: { ...FOREMAN_GH, boardItems: items, ...gh, issues: { ...NOTED, ...gh.issues } }, workers, toktop, config: withConfig });
  const repo = repoAt(path.join(t.dir, "repo-proj"), origin ? { origin } : {});
  dirs.forEach((d) => fs.mkdirSync(path.join(repo, d), { recursive: true }));
  Object.entries(files).forEach(([name, text]) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  });
  const factRows = typeof facts === "function" ? facts(repo) : facts;
  if (factRows.length) {
    fs.mkdirSync(path.dirname(factsFile(t)), { recursive: true });
    fs.appendFileSync(factsFile(t), factRows.map((r) => JSON.stringify({ schema_version: 1, ...r })).join("\n") + "\n");
  }
  const stdin = { ...JSON.parse(fs.readFileSync(new URL(`./fixtures/foreman/${name}.json`, import.meta.url), "utf8")), repo, ...input };
  const r = t.feed(JSON.stringify(stdin), "foreman-cycle", ...args);
  assert.ok(!r.out.includes(SECRET) && !r.err.includes(SECRET));
  return { ...r, t, repo, answer: r.code === 0 ? JSON.parse(r.out) : null };
}

test("foreman-cycle dispatches the top Ready/Todo story by priority then size, skipping held and labelled ones", () => {
  const r = foreman("dispatch", { items: [
    story(1, { priority: "P1", size: "XS" }),
    story(2, { priority: "P0", size: "M" }),
    story(3, { priority: "P0", size: "S" }),
    story(4, { priority: "P0", size: "XS", labels: ["needs-decision"] }),
    story(5, { priority: "P0", size: "XS", labels: ["blocked"] }),
    story(6, { priority: "P0", size: "XS" }),
    story(7, { priority: "P0", size: "XS" }),
    story(8, { priority: "P0", size: "XS", labels: ["epic"] }),
    story(9, { priority: "P0", size: "XS", status: "In Progress" }),
    story(10, { priority: "P0", size: "XS", status: null }),
  ], gh: { branches: ["feat/9-in-progress"] } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.answer.action, "dispatch");
  assert.equal(r.answer.item, "KKogaa/proj#3");
  assert.match(r.answer.reason, /^board: P0 S #3 \[claude-code sonnet\/high; skipped agy:gemini:/);
  assert.equal(r.answer.harness, "claude-code");
  assert.equal(r.answer.model, "sonnet");
  assert.equal(r.answer.effort, "high");
  assert.equal(r.answer.outcomes, undefined);
  assert.ok(Date.parse(r.answer.policy_state.started["KKogaa/proj#3"]));
  const { prompt } = r.answer;
  for (const part of ["developer agent", "KKogaa/proj#3", "Autonomy: codemaxxing",
    "answer every gate, dialog, and question with the recommended option",
    "fleet-worker spawn developer", "\"Merge policy\" section of the repo's profile"]) {
    assert.ok(prompt.includes(part), part);
  }
  assert.ok(!prompt.includes("Hard stops"), "foreman prompt must not include Hard stops");
});

test("foreman-cycle answers the same with the board store in shadow, and logs how the store compares", async () => {
  const items = [story(1), story(2, { priority: "P0" })];
  const issue = { open: true, labels: [], depends_on: [], priority: "P1", size: "M", state: "todo", conflict: null };
  const board = { v: 1, project: null, outbox: [], items: { 1: issue, 2: { ...issue, state: "parked" } },
    sync: { imported_at: iso(-60e3), etags: {}, failures: 0, retry_at: null, lease: null } };
  const without = foreman("dispatch", { items });
  const shadow = foreman("dispatch", { items, wm: { board } });
  const decision = ({ action, item, reason, harness, model, effort }) => ({ action, item, reason, harness, model, effort });
  assert.deepEqual(decision(shadow.answer), decision(without.answer));
  const log = path.join(shadow.t.dir, "state", "dotagents", "board-sync.jsonl");
  for (let tries = 0; tries < 100 && !fs.existsSync(log); tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  const row = JSON.parse(fs.readFileSync(log, "utf8"));
  assert.deepEqual([row.type, row.repo, row.same, row.github, row.store], ["compare", "KKogaa/proj", false, [2, 1], [1]]);
  assert.equal(fs.existsSync(path.join(without.t.dir, "state", "dotagents", "board-sync.jsonl")), false);
});

const parallel = (issues, items, input = {}) => {
  const r = foreman("dispatch", { items, gh: { issues }, input, dirs: [".rulesync/skills"] });
  assert.equal(r.code, 0, r.err);
  return r.answer;
};

test("foreman-cycle beside work in flight dispatches only another epic with disjoint boundaries", () => {
  const issues = {
    6: notes(50, "`src/events/` and bin/lib/foreman.mjs. Out of bounds: bin/board."),
    1: notes(50, "docs/a.md"),
    2: notes(51, "`settle` in `foreman.mjs`"),
    3: notes(52, "new src/events/{mod,log}.rs"),
    4: notes(53, "the picking logic"),
    5: { state: "OPEN", labels: [], comments: [], body: "Boundaries: docs/b.md" },
    8: notes(54, "bin/board and test/board.test.mjs"),
  };
  const items = [1, 2, 3, 4, 5, 8].map((n) => story(n, { priority: n === 8 ? "P2" : "P0" }));
  assert.equal(parallel(issues, items).item, "KKogaa/proj#8");
});

test("foreman-cycle leaves the slot empty and says why when nothing is disjoint", () => {
  const busy = { 6: notes(50, "bin/lib/foreman.mjs") };
  const answer = parallel({ ...busy, 1: notes(50, "docs/a.md"), 2: notes(51, "bin/lib/") }, [story(1), story(2)]);
  assert.equal(answer.action, "idle");
  assert.equal(answer.reason, "slot left empty, no item is disjoint from the work in flight " +
    "(KKogaa/proj#1: same epic kkogaa/proj#50 as KKogaa/proj#6; KKogaa/proj#2: boundaries overlap with KKogaa/proj#6 at bin/lib)");
  const unknown = parallel({ 6: notes(50, "the loop") }, [story(1)]);
  assert.match(unknown.reason, /KKogaa\/proj#6 in flight names no files under "Boundaries:"/);
});

test("foreman-cycle holds a ui story until the repo has docs/design.md, and never the others", () => {
  const ui = (n) => story(n, { priority: "P0", labels: ["ui"] });
  const alone = { orchestrators: [], in_flight: [] };
  const cycle = (items, opts = {}) => {
    const r = foreman("dispatch", { items, input: alone, ...opts });
    assert.equal(r.code, 0, r.err);
    return r;
  };
  const held = cycle([ui(1), ui(2)]).answer;
  assert.equal(held.action, "idle");
  assert.equal(held.reason,
    "interface stories held (KKogaa/proj#1: waiting for docs/design.md; KKogaa/proj#2: waiting for docs/design.md)");
  assert.equal(cycle([ui(1), story(3)]).answer.item, "KKogaa/proj#3");
  assert.equal(cycle([ui(1), story(3)], { files: { "docs/design.md": "# Design\n" } }).answer.item, "KKogaa/proj#1");

  const busy = cycle([ui(1), story(2)], { input: {}, gh: { issues: { 6: notes(50, "src/a.mjs"), 2: notes(50, "src/b.mjs") } } });
  assert.match(busy.answer.reason, /^interface stories held \(KKogaa\/proj#1: waiting for docs\/design\.md\); slot left empty, .*proj#2: same epic/);
  const viewed = busy.t.ghCalls().filter(({ args }) => args[0] === "issue" && args[1] === "view").map(({ args }) => args[2]);
  assert.ok(viewed.includes("2") && !viewed.includes("1"), viewed.join());
});

test("foreman-cycle reads a file list from any line ending and counts prose slashes as no file", () => {
  const busy = { 6: notes(50, "rulesync.jsonc\r\nand bin/lib/foreman.mjs") };
  const answer = parallel({ ...busy, 1: notes(51, "the input/output and/or retry logic, e.g. the loop"),
    2: notes(52, "rulesync.jsonc"), 3: notes(53, "bin/lib/foreman.mjs") }, [story(1), story(2), story(3)]);
  assert.equal(answer.action, "idle");
  assert.match(answer.reason, /proj#1: names no files.*proj#2: boundaries overlap.*at rulesync\.jsonc.*proj#3: boundaries overlap/);
});

test("foreman-cycle sees an overlap inside a dot folder", () => {
  const answer = parallel({ 6: notes(50, ".rulesync/skills/fleet/SKILL.md"), 1: notes(51, ".rulesync/skills and docs/a.md") }, [story(1)]);
  assert.match(answer.reason, /proj#1: boundaries overlap with KKogaa\/proj#6/);
});

test("foreman-cycle ignores the boundaries of work that just merged", () => {
  const r = foreman("outcomes", { items: [story(1)], gh: { prs: [loopPr(9, "MERGED")], issues: { 1: notes(106, "src/story6.mjs") } } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.answer.item, "KKogaa/proj#1");
});

test("foreman-cycle never dispatches a story with an open dependency beside work in flight", () => {
  const r = foreman("dispatch", { items: [story(1, { body: "Depends on #6" })] });
  assert.notEqual(r.code, 0);
  assert.equal(r.out, "");
  assert.match(r.err, /dependency #6 of KKogaa\/proj#1 is open/);
});

test("foreman-cycle leaves the merge policy to the profile for a non-personal repo", () => {
  const r = foreman("dispatch", { origin: "https://github.com/acme/proj.git", items: [story(3, { repo: "acme/proj" })] });
  assert.equal(r.code, 0, r.err);
  assert.match(r.answer.prompt, /Merge policy: follow the "Merge policy" section of the repo's profile .*none: never merge/);
  assert.doesNotMatch(r.answer.prompt, /fleet-(route|worker|merge) merge|fleet-merge|personal repo/);
});

const fakeExplorer = (log, fixture) => `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), prompt: fs.readFileSync(0, "utf8"), cwd: process.cwd(), files: fs.readdirSync(".") }) + "\\n");
const fx = JSON.parse(fs.readFileSync(${JSON.stringify(fixture)}, "utf8"));
if (fx.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, fx.sleepMs);
process.stdout.write(fx.output ?? "\`\`\`json\\n" + JSON.stringify({ proposals: fx.proposals }) + "\\n\`\`\`\\n");
process.exit(fx.exit || 0);
`;

const proposal = (title) => ({ title, story: "As the owner, I want it, so that @someone is happy.", acceptance: ["Given x, when y, then z"] });
const issue = (number, title, { state = "open", ageDays = 1, marked = false } = {}) => ({
  number, title, state, createdAt: iso(-ageDays * 86400e3), body: marked ? "x\n<!-- foreman-proposal -->" : "x", author: { login: "KKogaa" },
});

function proposing({ proposals = [], explorer = {}, gh = {}, config = null, toktop, items = [], state = {}, input = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-explorer-"));
  tempDirs.push(dir);
  const fixture = path.join(dir, "explorer.json");
  const log = path.join(dir, "explorer.log");
  const script = path.join(dir, "claude");
  fs.writeFileSync(fixture, JSON.stringify({ proposals, ...explorer }));
  fs.writeFileSync(script, fakeExplorer(log, fixture), { mode: 0o755 });
  const configure = (m) => {
    m.foreman.sources = ["board", "proposer"];
    m.foreman.proposer.command[0] = script;
    config?.(m);
  };
  const r = foreman("idle", { items, gh, config: configure, input: { parked: [], policy_state: state, ...input }, ...(toktop ? { toktop } : {}) });
  assert.equal(r.code, 0, r.err);
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const ghCalls = () => lines(r.t.env.FAKE_GH_LOG).map((l) => l.args);
  return { ...r, explorerCalls: () => lines(log), ghCalls, created: () => ghCalls().filter((a) => a[0] === "issue" && a[1] === "create") };
}

const flag = (args, name) => args[args.indexOf(name) + 1];

test("foreman-cycle files needs-decision stories from product-explorer when board and signals are empty", () => {
  const r = proposing({ proposals: [proposal("Add a status page"), proposal("Cache board reads")] });
  assert.equal(r.answer.action, "idle");
  assert.equal(r.answer.reason, "backlog empty; proposer: filed #100, #101 as needs-decision");
  const [run] = r.explorerCalls();
  assert.ok(run.args.includes("--restricted"));
  assert.equal(flag(run.args, "--tools"), "Read,Grep,Glob");
  assert.match(flag(run.args, "--append-system-prompt-file"), /\/\.rulesync\/subagents\/product-explorer\.md$/);
  assert.ok(flag(run.args, "--disallowedTools").includes("Bash"));
  assert.notEqual(run.cwd, fs.realpathSync(r.repo));
  assert.ok(!fs.existsSync(run.cwd));
  assert.match(run.prompt, /Objective: keep improving proj/);
  assert.match(run.prompt, /At most 3 proposals/);
  const [first] = r.created();
  assert.equal(flag(first, "-R"), "KKogaa/proj");
  assert.deepEqual(first.filter((_, i) => first[i - 1] === "--label"), ["needs-decision", "story"]);
  assert.match(flag(first, "--body"), /### Acceptance criteria\n- \[ \] Given x[\s\S]*<!-- foreman-proposal -->/);
  assert.ok(!flag(first, "--body").includes("@someone"));
  assert.ok(r.ghCalls().some((a) => a[0] === "project" && a[1] === "item-add"));
  assert.ok(r.ghCalls().some((a) => a[0] === "project" && a[1] === "item-edit" && a.includes("OPT_TODO")));
  assert.ok(r.answer.policy_state.proposer.last_run_at);
});

test("the explorer sees only committed files of the repo", () => {
  const origin = "https://github.com/KKogaa/proj.git";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-checkout-"));
  tempDirs.push(dir);
  const repo = repoAt(path.join(dir, "repo"), { origin });
  fs.writeFileSync(path.join(repo, "tracked.md"), "x");
  git(repo, "add", "tracked.md");
  git(repo, "commit", "-q", "-m", "add tracked");
  fs.writeFileSync(path.join(repo, "secret.local"), "x");
  const r = proposing({ input: { repo } });
  assert.deepEqual(r.explorerCalls()[0].files.sort(), [".git", "tracked.md"]);
});

test("a filed proposal is not dispatched until needs-decision is removed", () => {
  const action = (labels) => foreman("idle", { items: [story(100, { labels })], input: { parked: [] } }).answer.action;
  assert.equal(action(["story", "needs-decision"]), "idle");
  assert.equal(action(["story"]), "dispatch");
});

test("the proposer files nothing that duplicates an open issue or a rejected proposal", () => {
  const r = proposing({
    proposals: [proposal("Add retries to fleet merge"), proposal("Show a status page"), proposal("Rotate logs daily"), proposal("Rotate the logs daily")],
    gh: { issueList: [issue(1, "Add retry to fleet-merge"), issue(2, "Show a status page", { state: "closed", marked: true, ageDays: 30 })] },
  });
  assert.deepEqual(r.created().map((a) => flag(a, "--title")), ["Rotate logs daily"]);
  assert.match(r.answer.reason, /skipped duplicate "Add retries to fleet merge"/);
});

test("the proposer files only what is left of the weekly limit, then idles and says so", () => {
  const two = [issue(1, "One", { marked: true }), issue(2, "Two", { marked: true, state: "closed" }), issue(3, "Old", { marked: true, ageDays: 8 })];
  const some = proposing({ proposals: [proposal("Alpha"), proposal("Beta")], gh: { issueList: two } });
  assert.deepEqual(some.created().map((a) => flag(a, "--title")), ["Alpha"]);
  const full = proposing({ proposals: [proposal("Alpha")], gh: { issueList: [...two, issue(4, "Three", { marked: true })] } });
  assert.equal(full.answer.reason, "backlog empty; proposer: weekly limit reached (3/3 proposals in 7 days)");
  assert.equal(full.explorerCalls().length, 0);
  assert.equal(full.created().length, 0);
});

test("the proposer does not run while there is approved work, over quota or too soon after a run", () => {
  const busy = proposing({ items: [story(3)] });
  assert.equal(busy.answer.action, "dispatch");
  assert.equal(busy.explorerCalls().length, 0);
  const marked = proposing({
    state: { quota: { "claude-code": { weekly: { resets_at: iso(3600e3), baseline_pct: 0 } } } },
    toktop: claudeQuota(0, 40), proposals: [proposal("Alpha")],
  });
  assert.equal(marked.explorerCalls().length, 0);
  const soon = proposing({ state: { proposer: { last_run_at: iso(-60e3) } } });
  assert.match(soon.answer.reason, /proposer: next explorer run after/);
  assert.ok(!soon.t.ghCalls().some(({ args }) => args[0] === "issue" && args[1] === "list"), "no issue list before the interval has passed");
  assert.equal(soon.explorerCalls().length, 0);
});

test("a failed, unreadable or slow explorer run never breaks the cycle and is not retried at once", () => {
  const runs = [
    [{ exit: 1 }, /proposer: explorer exited 1/],
    [{ output: "I could not decide" }, /proposer: explorer answered without a readable proposals list/],
    [{ sleepMs: 5000 }, /proposer: explorer timed out/],
  ];
  for (const [explorer, reason] of runs) {
    const config = (m) => Object.assign(m.foreman.proposer, { timeout_seconds: 1, min_run_seconds: 0.5 });
    const r = proposing({ explorer, config });
    assert.match(r.answer.reason, reason);
    assert.ok(r.answer.policy_state.proposer.last_run_at);
    assert.equal(r.created().length, 0);
  }
  const noList = proposing({ gh: { failIssueList: true } });
  assert.match(noList.answer.reason, /proposer: could not list the open issues/);
});

test("an issue the proposer could not put on the board is added by a later cycle", () => {
  const failed = proposing({ proposals: [proposal("Alpha")], gh: { failItemAdd: true } });
  assert.match(failed.answer.reason, /filed #100 as needs-decision; #100 not added to the board/);
  assert.deepEqual(failed.answer.policy_state.proposer.unboarded, [100]);
  const retried = proposing({ state: failed.answer.policy_state });
  assert.ok(retried.ghCalls().some((a) => a[0] === "project" && a[1] === "item-add" && a.some((x) => x.endsWith("/issues/100"))));
  assert.equal(retried.answer.policy_state.proposer.unboarded, undefined);
});

test("the proposer starts no issue it has no time left to file", () => {
  const r = proposing({ proposals: [proposal("Alpha")], config: (m) => { m.foreman.proposer.issue_reserve_seconds = 600; } });
  assert.equal(r.created().length, 0);
  assert.match(r.answer.reason, /nothing new to file/);
});

test("a stranger's copy of the proposal marker does not use up the weekly limit", () => {
  const forged = [1, 2, 3].map((n) => ({ ...issue(n, `Forged ${n}`, { marked: true }), author: { login: "stranger" } }));
  const r = proposing({ proposals: [proposal("Alpha")], gh: { issueList: forged } });
  assert.match(r.answer.reason, /filed #103/);
});

test("the proposer creates the labels a repo is missing", () => {
  const r = proposing({ proposals: [proposal("Alpha")], gh: { missingLabels: true } });
  assert.match(r.answer.reason, /filed #100/);
  assert.equal(r.ghCalls().filter((a) => a[0] === "label").length, 2);
});

test("the proposer only files in KKogaa repos", () => {
  const r = foreman("idle", { origin: "https://github.com/other/proj.git", input: { parked: [] }, config: (m) => { m.foreman.sources = ["board", "proposer"]; } });
  assert.match(r.answer.reason, /proposer: only files issues in KKogaa repos/);
});

test("foreman-cycle is idle with 'backlog empty' when nothing is eligible", () => {
  const r = foreman("idle", { items: [story(7), story(8, { labels: ["epic"] })] });
  assert.equal(r.code, 0, r.err);
  const { policy_state, ...answer } = r.answer;
  assert.deepEqual(answer, {
    v: 1, action: "idle", reason: "backlog empty", harness: "claude-code", model: "sonnet", effort: "high",
  });
  assert.deepEqual(policy_state.started, {});
});

const loopPr = (number, state, extra = {}) => ({
  number, state, headRefName: "feat/6-thing", closingIssuesReferences: [], autoMergeRequest: null,
  closedAt: state === "OPEN" ? null : "2026-02-01T00:00:00Z", mergedAt: state === "MERGED" ? "2026-02-01T00:00:00Z" : null, ...extra,
});

test("foreman-cycle reports merged, failed and gated outcomes, and nothing while the item runs", () => {
  const outcomes = (prs, opts = {}) => {
    const r = foreman("outcomes", { gh: { prs }, ...opts });
    assert.equal(r.code, 0, r.err);
    return (r.answer.outcomes || []).map((o) => o.result);
  };
  assert.deepEqual(outcomes([loopPr(9, "MERGED")]), ["merged"]);
  assert.deepEqual(outcomes([loopPr(9, "CLOSED")]), ["failed"]);
  assert.deepEqual(outcomes([]), ["failed"]);
  assert.deepEqual(outcomes([loopPr(9, "MERGED", { headRefName: "fix/12-retry-6-times" })]), ["failed"]);
  assert.deepEqual(outcomes([loopPr(9, "CLOSED", { closedAt: "2025-01-01T00:00:00Z" })]), ["failed"]);
  const before = "2025-01-01T00:00:00Z";
  const dispatched = { started: { "KKogaa/proj#6": "2026-01-01T00:00:00Z" } };
  assert.deepEqual(outcomes([loopPr(9, "MERGED", { mergedAt: before, closedAt: before })]), ["failed"]);
  const unlisted = { orchestrators: [], policy_state: dispatched };
  assert.deepEqual(outcomes([loopPr(9, "MERGED", { mergedAt: before, closedAt: before })], { input: unlisted }), ["failed"]);
  assert.deepEqual(outcomes([loopPr(9, "OPEN", { autoMergeRequest: {} })]), []);
  assert.deepEqual(outcomes([loopPr(9, "OPEN")]), ["gated"]);
  const running = { window: "o6", item: "KKogaa/proj#6", started_at: "2026-01-01T00:00:00Z", state: "running" };
  assert.deepEqual(outcomes([], { input: { orchestrators: [running] } }), []);
});

test("foreman-cycle appends one decision row per cycle: action, source, outcomes by source, parked count, quota used", () => {
  const r = foreman("outcomes", { gh: { prs: [loopPr(9, "MERGED")] }, input: { parked: ["KKogaa/proj#3"] } });
  assert.equal(r.code, 0, r.err);
  const rows = fs.readFileSync(path.join(r.t.env.XDG_STATE_HOME, "dotagents", "foreman-decisions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, "cycle");
  assert.equal(rows[0].action, r.answer.action);
  assert.deepEqual(rows[0].outcomes, [{ item: "KKogaa/proj#6", result: "merged", source: "board", pr: 9 }]);
  assert.equal(rows[0].parked, 1);
  assert.equal(typeof Object.values(rows[0].quota)[0], "number");
});

test("foreman-cycle classifies the item's worker as wait does: a gate is reported, a working one is not", () => {
  const run = (status, screen) => {
    const t = setup();
    const wt = repoAt(path.join(t.dir, "wt"), { branch: "feat/6-thing" });
    const w = worker("feat-6-thing", "claude-code", "opus", { repo: wt, path: wt, branch: "feat/6-thing", spawnedAt: "2026-01-02T00:00:00Z" });
    const r = foreman("outcomes", {
      wm: { agents: [agent(w.name, "claude", status)], captures: { [`proj:${w.name}`]: screen } },
      workers: { [`proj:${w.name}`]: w },
    });
    assert.equal(r.code, 0, r.err);
    return (r.answer.outcomes || []).map((o) => o.result);
  };
  assert.deepEqual(run("done", PUSH_GATE), ["gated"]);
  assert.deepEqual(run("working", "Running the tests."), []);
  assert.deepEqual(run("done", SUMMARY), ["failed"]);
});

const AGY_ORCH_BG_PANE = [
  "Started the #144 worker. Waiting for it to finish.",
  "● [06:05:12] fleet-worker wait workmux:fix-144-per-pane-revision-cas --timeout 25m running",
  "",
  "─".repeat(100),
  ">",
  "─".repeat(100),
  "? for shortcuts    1 task(s) · auto · Gemini · high",
].join("\n");

const AGY_WORKER_BG_PANE = [
  "Running verification tests for #144.",
  "● [06:05:30] just check && just itest tests/test_agent_state.py running",
  "",
  "─".repeat(100),
  ">",
  "─".repeat(100),
  "? for shortcuts    1 task(s) · auto · Gemini · medium",
].join("\n");

const AGY_WORKER_FINISHED_PANE = [
  "● [06:05:30] just check && just itest tests/test_agent_state.py running",
  "Final report: PR #145 opened and Ready to merge. All checks passed.",
  "",
  "─".repeat(100),
  ">",
  "─".repeat(100),
  "? for shortcuts    auto · Gemini · medium",
].join("\n");

test("wait treats agy background tasks as running and leaves other harnesses unchanged", () => {
  const lineOnly = [
    "Running checks.",
    "● [06:05:30] just check running",
    "─".repeat(100),
    ">",
    "─".repeat(100),
    "? for shortcuts    auto · Gemini · medium",
  ].join("\n");
  const footerOnly = [
    "Waiting for background command.",
    "─".repeat(100),
    ">",
    "─".repeat(100),
    "? for shortcuts    2 task(s) · auto · Gemini · medium",
  ].join("\n");
  for (const screen of [AGY_WORKER_BG_PANE, AGY_ORCH_BG_PANE, lineOnly, footerOnly]) {
    const r = agyWait(screen);
    assert.equal(r.code, 5, `${screen}: ${r.out}`);
    assert.match(r.out, /background task is still running/);
  }
  assert.equal(agyWait(AGY_WORKER_FINISHED_PANE).code, 0);
  const zeroTasks = AGY_WORKER_FINISHED_PANE.replace("auto · Gemini · medium", "0 task(s) · auto · Gemini · medium");
  assert.equal(agyWait(zeroTasks).code, 0);
  assert.equal(agyWait("Completed 2 tasks.").code, 0);
  const quotaWithBg = AGY_WORKER_BG_PANE.replace(
    "Running verification tests for #144.",
    "You've hit your limit · resets in 2h",
  );
  assert.equal(agyWait(quotaWithBg).code, 4);
  const asksWithBg = [
    "● [06:05:30] just check running",
    "Should I proceed with the push?",
    "─".repeat(100),
    ">",
    "─".repeat(100),
    "? for shortcuts    1 task(s) · auto · Gemini · medium",
  ].join("\n");
  assert.equal(agyWait(asksWithBg).code, 2);
  for (const harness of ["claude-code", "copilot", "opencode"]) {
    assert.equal(agyWait(AGY_WORKER_BG_PANE, { harness }).code, 0, harness);
  }
});

test("foreman-cycle returns no outcome while agy orchestrator or worker runs a background task", () => {
  const runCase = ({ orchState = "done", orchScreen = null, workerScreen = null, withWorker = true } = {}) => {
    const t = setup();
    const wt = repoAt(path.join(t.dir, "wt"), { branch: "fix/6-per-pane-revision-cas" });
    const w = worker("fix-6-per-pane-revision-cas", "agy", "gemini-helium-medium", {
      repo: wt, path: wt, branch: "fix/6-per-pane-revision-cas", spawnedAt: "2026-01-02T00:00:00Z",
    });
    const agents = [
      { ...agent("orchestrator-foreman-38", "agy", "done"), window_name: "orchestrator-foreman-38", pane_id: "%38" },
      ...(withWorker ? [{ ...agent(w.name, "agy", "done"), pane_id: "%39" }] : []),
    ];
    const captures = {
      ...(orchScreen ? { "%38": orchScreen } : {}),
      ...(withWorker && workerScreen ? { [`proj:${w.name}`]: workerScreen } : {}),
    };
    const r = foreman("outcomes", {
      input: {
        orchestrators: [{ window: "orchestrator-foreman-38", item: "KKogaa/proj#6", started_at: "2026-01-01T00:00:00Z", state: orchState }],
      },
      wm: { agents, captures },
      workers: withWorker ? { [`proj:${w.name}`]: w } : {},
    });
    assert.equal(r.code, 0, r.err);
    return (r.answer.outcomes || []).map((o) => o.result);
  };
  assert.deepEqual(runCase({ orchScreen: AGY_ORCH_BG_PANE, workerScreen: AGY_WORKER_BG_PANE }), []);
  assert.deepEqual(runCase({ orchScreen: AGY_ORCH_BG_PANE, withWorker: false }), []);
  assert.deepEqual(runCase({ orchScreen: AGY_WORKER_FINISHED_PANE, workerScreen: AGY_WORKER_BG_PANE }), []);
  assert.deepEqual(runCase({ orchScreen: AGY_WORKER_FINISHED_PANE, workerScreen: AGY_WORKER_FINISHED_PANE }), ["failed"]);
});

test("foreman-cycle exits non-zero and prints nothing on an unknown version or a board or gh failure", () => {
  const items = [story(3)];
  const failures = [
    foreman("dispatch", { items, input: { v: 2 } }),
    foreman("dispatch", { items, gh: { boardProjects: [] } }),
    foreman("outcomes", { items, gh: { failPrList: true } }),
    foreman("dispatch", { items: [story(3, { body: "Depends on #99" })], gh: { issueViewError: "HTTP 401" } }),
    foreman("dispatch", { items: [story(3, { body: "Depends on #99" })], gh: { issueState: "OPEN" } }),
  ];
  for (const r of failures) {
    assert.notEqual(r.code, 0);
    assert.equal(r.out, "");
    assert.match(r.err, /fleet-route: /);
  }
});

const tool = (t, name, cwd, ...args) => {
  const r = spawnSync(process.execPath, [path.join(path.dirname(SCRIPT), name), ...args], { env: t.env, encoding: "utf8", cwd });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test("fleet-worker spawns and waits, and list and notify reach the worker", () => {
  const t = setup({ recordAdds: true }, { gh: { prs: [] } });
  const { w } = workerRepo(t, "w1", "feat/w1");
  const spawned = tool(t, "fleet-worker", w.repo, "spawn", "developer", "feat/new", "--prompt", "do it", "--name", "n1", "--no-sync", "--json");
  assert.equal(spawned.code, 0, spawned.out + spawned.err);
  const target = "w1:n1";
  const listed = JSON.parse(tool(t, "fleet-worker", w.repo, "list").out);
  assert.deepEqual(listed.map((x) => [x.target, x.alive]), [[target, true]]);
  assert.equal(JSON.parse(spawned.out).harness, listed[0].harness);
  assert.equal(tool(t, "fleet-worker", w.repo, "notify", target, "hello").code, 0);
  assert.deepEqual(t.wmCalls().at(-1).args.slice(0, 2), ["send", target]);

  const workers = { "proj:c1": worker("c1", "claude-code", "sonnet") };
  const done = setup({ agents: [agent("c1", "claude", "done")], captures: { "proj:c1": "All done." } }, { workers });
  assert.equal(tool(done, "fleet-worker", done.dir, "wait", "c1", "--any").code, 0);
});

test("the old fleet-route commands forward with the same exit code and a note on stderr", () => {
  const workers = { "proj:c1": worker("c1", "claude-code", "sonnet") };
  const t = setup({
    agents: [agent("c1", "claude", "waiting")],
    captures: { "proj:c1": "Do you want to allow this?\n> Allow once\n  Deny\nEnter to select" },
  }, { workers });
  const r = t.run("wait", "c1", "--any");
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /fleet-route wait is now fleet-worker wait/);
  assert.doesNotMatch(t.run("merge-watch", "KKogaa/proj#7", "gone").err, /is now/);
});

test("errors are prefixed with the command that owns them", () => {
  const t = setup({});
  assert.match(tool(t, "fleet-worker", t.dir, "wait").err, /^fleet-worker: /);
  assert.match(tool(t, "fleet-merge", t.dir, "merge").err, /^fleet-merge: /);
  assert.match(t.run("wait").err, /fleet-worker: /);
  assert.match(t.run("pick").err, /^fleet-route: /);
});

test("fleet-merge arms a watcher that runs fleet-merge merge-watch", () => {
  const m = mergeSetup({ ghFx: { branch: PROTECTED } });
  const r = tool(m.t, "fleet-merge", m.w.path, "7");
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(m.t.tmuxCalls().at(-1)[2], /fleet-merge'? merge-watch 'KKogaa\/proj##7'/);
});

test("cleanup --self prints no dry run footer while it schedules the removal", () => {
  const m = mergeSetup({ config: fastMerge({ timeout_minutes: 60 }), fx: { agents: [agent("w1", "agy", "working")], list: [] } });
  m.merge();
  const r = m.t.runIn(m.w.path, "cleanup", "--self");
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /dry run/);
});

const legacyQuotaConfig = (m) => {
  m.foreman.quota = { harness: "claude-code", slice_pct: 30, ceiling_pct: 60, cycle_interval_seconds: 600 };
};
const resets = iso(3600e3);
const baseline = (pct, resetsAt = resets) => ({ quota: {
  "5h": { resets_at: resetsAt, baseline_pct: pct }, weekly: { resets_at: resetsAt, baseline_pct: pct },
} });
const quotaRun = (fiveHour, weekly, { state = {}, inFlight = [], config = legacyQuotaConfig, ...opts } = {}) => {
  const r = foreman("dispatch", {
    items: [story(3)], toktop: claudeQuota(fiveHour, weekly, { resets_at: resets }), config,
    input: { orchestrators: [], in_flight: inFlight, policy_state: state }, ...opts,
  });
  assert.equal(r.code, 0, r.err);
  return r.answer;
};

test("foreman-cycle records a per-window baseline and pauses until the reset once the slice is spent", () => {
  const first = quotaRun(10, 20);
  assert.equal(first.action, "dispatch");
  assert.deepEqual(first.policy_state.quota.weekly,
    { resets_at: resets, baseline_pct: 20, used_pct: 20, spent_pct: 0, reserved_pct: 0 });
  const spent = quotaRun(41, 20, { state: first.policy_state });
  assert.equal(spent.action, "pause_until");
  assert.equal(spent.until, resets);
  assert.equal(spent.reason, "quota slice reached (5h: +31/30)");
  assert.equal(spent.policy_state.quota["5h"].spent_pct, 31);
  assert.equal(quotaRun(39, 20, { state: first.policy_state }).action, "dispatch");
});

const budgetConfig = (usd) => (m) => { legacyQuotaConfig(m); if (usd !== undefined) m.foreman.budget = { usd_per_day: usd }; };
const runFacts = (id, repo, ageMs, usd, extra = {}) => [
  { run_id: id, at: new Date(Date.now() - ageMs).toISOString(), type: "start", repo },
  ...(usd === undefined ? [] : [{ run_id: id, at: new Date(Date.now() - ageMs).toISOString(), type: "cost", entries: [{ cost_usd: usd, ...extra }] }]),
];
const budgetRun = (usd, facts = []) => foreman("dispatch", { items: [story(3)], config: budgetConfig(usd),
  input: { orchestrators: [], in_flight: [] }, facts }).answer;
const nextMidnight = () => { const d = new Date(); d.setHours(24, 0, 0, 0); return d.toISOString(); };

test("foreman-cycle pauses until the next local midnight once today's runs reach the daily budget", () => {
  const a = budgetRun(5, (repo) => [...runFacts("a1-0000000000000001", repo, 1000, 3), ...runFacts("a2-0000000000000002", repo, 2000, 2.5)]);
  assert.equal(a.action, "pause_until");
  assert.equal(a.until, nextMidnight());
  assert.equal(a.reason, "daily budget reached ($5.50 of $5.00 today)");
});

test("foreman-cycle counts only priced runs and says the total is partial", () => {
  const a = budgetRun(2, (repo) => [...runFacts("a1-0000000000000001", repo, 1000, 2.5), ...runFacts("a2-0000000000000002", repo, 2000)]);
  assert.equal(a.action, "pause_until");
  assert.equal(a.reason, "daily budget reached ($2.50 of $2.00 today; total is partial, 1 of 2 runs are not fully priced)");
  const under = budgetRun(2, (repo) => [...runFacts("a1-0000000000000001", repo, 1000, 1), ...runFacts("a2-0000000000000002", repo, 2000)]);
  assert.equal(under.action, "dispatch");
});

test("foreman-cycle ignores yesterday's runs, other repos' runs and a budget under the limit", () => {
  const a = budgetRun(5, (repo) => [...runFacts("a1-0000000000000001", repo, 48 * 3600e3, 9), ...runFacts("a2-0000000000000002", "/elsewhere", 1000, 9),
    ...runFacts("a3-0000000000000003", repo, 1000, 4.99)]);
  assert.equal(a.action, "dispatch");
});

test("foreman-cycle skips the budget check when none is configured", () => {
  const a = budgetRun(undefined, (repo) => runFacts("a1-0000000000000001", repo, 1000, 999));
  assert.equal(a.action, "dispatch");
});

test("foreman-cycle rejects a budget that is not a positive number", () => {
  const r = foreman("dispatch", { items: [story(3)], config: budgetConfig(0), input: { orchestrators: [], in_flight: [] } });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /foreman\.budget\.usd_per_day must be a positive number/);
});

test("foreman-cycle takes a new budget day after midnight", () => {
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const lateYesterday = Date.now() - midnight.getTime() + 60e3;
  const a = budgetRun(5, (repo) => [...runFacts("a1-0000000000000001", repo, lateYesterday, 50), ...runFacts("a2-0000000000000002", repo, 1000, 1)]);
  assert.equal(a.action, "dispatch");
});

test("foreman-cycle keeps the later pause and both reasons when the quota and the budget both pause", () => {
  const a = foreman("dispatch", { items: [story(3)], config: budgetConfig(5), toktop: claudeQuota(70, 70, { resets_at: resets }),
    input: { orchestrators: [], in_flight: [] }, facts: (repo) => runFacts("a1-0000000000000001", repo, 1000, 9) }).answer;
  assert.equal(a.action, "pause_until");
  assert.match(a.reason, /^daily budget reached \(\$9\.00 of \$5\.00 today\); quota ceiling reached/);
  assert.equal(a.until, [nextMidnight(), resets].sort().at(-1));
});

test("foreman-cycle takes a new baseline once a window has reset", () => {
  assert.equal(quotaRun(45, 45, { state: baseline(1, iso(-60e3)) }).action, "dispatch");
  assert.equal(quotaRun(5, 5, { state: baseline(40) }).policy_state.quota["5h"].baseline_pct, 5);
});

test("foreman-cycle pauses at the ceiling even with the slice unspent", () => {
  const r = quotaRun(5, 60);
  assert.equal(r.action, "pause_until");
  assert.equal(r.until, resets);
  assert.equal(r.reason, "quota ceiling reached (weekly: 60/60)");
});

test("foreman-cycle reserves quota for each in-flight worker", () => {
  const inFlight = ["KKogaa/proj#8", "KKogaa/proj#9"];
  const gh = { prs: [] };
  const running = inFlight.map((item) => ({ window: item, item, state: "running" }));
  const r = foreman("dispatch", {
    gh, items: [story(3)], toktop: claudeQuota(32, 10, { resets_at: resets }), config: legacyQuotaConfig,
    input: { orchestrators: running, in_flight: inFlight, policy_state: baseline(10) },
  });
  assert.equal(r.answer.reason, "quota slice reached (5h: +32/30)");
  assert.equal(r.answer.policy_state.quota["5h"].reserved_pct, 10);
});

test("foreman-cycle fails closed without a quota reading and keeps the baseline", () => {
  const state = baseline(10);
  const readings = [null, [], [quota("claude-code", "all", "five_hour", 5)], claudeQuota(5, null),
    claudeQuota(5, 5, { stale: true })];
  for (const toktop of readings) {
    const before = Date.now();
    const r = quotaRun(0, 0, { state, toktop });
    assert.equal(r.action, "pause_until");
    assert.match(r.reason, /^quota unknown for claude-code/);
    const wait = Date.parse(r.until) - before;
    assert.ok(wait >= 600e3 && wait < 660e3, r.until);
    assert.deepEqual(r.policy_state.quota, state.quota);
  }
});

test("foreman-cycle exits non-zero when its ceiling is not below the block", () => {
  const r = foreman("dispatch", {
    items: [story(3)],
    config: (m) => { legacyQuotaConfig(m); m.foreman.quota.ceiling_pct = 80; },
  });
  assert.notEqual(r.code, 0);
  assert.equal(r.out, "");
  assert.match(r.err, /config error: foreman\.quota\.ceiling_pct \(80\)/);
});

test("foreman-cycle counts other live workers against the ceiling but not against its slice", () => {
  const names = ["a1", "a2", "a3", "a4", "a5", "a6"];
  const busy = {
    wm: { agents: names.map((n) => agent(n, "claude", "working")) },
    workers: Object.fromEntries(names.map((n) => [`proj:${n}`, worker(n, "claude-code", "opus")])),
  };
  assert.equal(quotaRun(10, 10, busy).action, "dispatch");
  assert.equal(quotaRun(10, 30, busy).reason, "quota ceiling reached (weekly: 60/60)");
});

test("foreman-cycle reserves nothing for an item that has finished", () => {
  const r = foreman("outcomes", {
    gh: { prs: [loopPr(9, "MERGED")] }, items: [story(3)], toktop: claudeQuota(10, 56, { resets_at: resets }),
    config: legacyQuotaConfig, input: { orchestrators: [], policy_state: baseline(10) },
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.answer.outcomes.map((o) => o.result), ["merged"]);
  assert.equal(r.answer.policy_state.quota.weekly.reserved_pct, 0);
  assert.doesNotMatch(r.answer.reason, /quota ceiling/);
});

test("foreman-cycle trips the slice on the weekly window", () => {
  assert.equal(quotaRun(10, 40, { state: baseline(10) }).reason, "quota slice reached (weekly: +30/30)");
});

const PARKED = "KKogaa/proj#6";

function parkLoop({ gh = {}, input = {} } = {}) {
  const first = foreman("idle", { gh: { issues: { 6: { labels: [], comments: [] } }, ...gh }, input: { parked: [PARKED], ...input } });
  assert.equal(first.code, 0, first.err);
  const fixture = path.join(first.t.dir, "gh-fixture.json");
  const read = () => JSON.parse(fs.readFileSync(fixture, "utf8"));
  let { answer } = first;
  const cycle = (parked = [PARKED]) => {
    const stdin = { v: 1, repo: first.repo, orchestrators: [], in_flight: [], parked, attempts: {}, policy_state: answer.policy_state };
    const r = first.t.feed(JSON.stringify(stdin), "foreman-cycle");
    assert.equal(r.code, 0, r.err);
    answer = JSON.parse(r.out);
    return answer;
  };
  const patch = (change) => fs.writeFileSync(fixture, JSON.stringify({ ...read(), ...change }));
  const unlabel = () => patch({ issues: { 6: { ...read().issues[6], labels: [] } } });
  const writes = () => first.t.ghCalls().filter(({ args }) => args[0] === "issue" && args[1] !== "view").map(({ args }) => args[1]);
  return { first, cycle, patch, unlabel, writes, issue: () => read().issues[6] };
}

test("foreman-cycle labels a newly parked item and comments its attempts and PRs, once", () => {
  const prs = [loopPr(9, "CLOSED")];
  const failed = foreman("outcomes", { gh: { prs } });
  const loop = parkLoop({ gh: { prs }, input: { attempts: { [PARKED]: 2 }, policy_state: failed.answer.policy_state } });
  assert.deepEqual(loop.issue().labels, [{ name: "needs-decision" }]);
  const [{ body }] = loop.issue().comments;
  for (const part of ["2 attempt(s)", "1. failed: PR #9 closed unmerged", "https://github.com/KKogaa/proj/pull/9"]) {
    assert.ok(body.includes(part), part);
  }
  assert.equal(loop.cycle().unpark, undefined);
  loop.cycle();
  assert.deepEqual(loop.writes(), ["edit", "comment"]);
  assert.equal(loop.issue().comments.length, 1);
});

test("foreman-cycle unparks an item whose label was removed, and labels it again when it is parked anew", () => {
  const loop = parkLoop();
  loop.unlabel();
  assert.deepEqual(loop.cycle().unpark, [PARKED]);
  assert.deepEqual(loop.cycle().unpark, [PARKED]);
  assert.deepEqual(loop.writes(), ["edit", "comment"]);
  assert.equal(loop.cycle([]).unpark, undefined);
  assert.equal(loop.cycle().unpark, undefined);
  assert.deepEqual(loop.writes(), ["edit", "comment", "edit", "comment"]);
  loop.unlabel();
  assert.deepEqual(loop.cycle().unpark, [PARKED]);
});

test("foreman-cycle answers with the error when the label or comment call fails, and retries later", () => {
  for (const [flag, what, writes] of [
    ["failIssueEdit", "label", ["edit", "edit", "comment"]],
    ["failIssueComment", "comment on", ["edit", "comment", "comment"]],
  ]) {
    const loop = parkLoop({ gh: { [flag]: true } });
    const { answer } = loop.first;
    assert.equal(answer.action, "idle");
    assert.equal(answer.reason, `backlog empty; could not ${what} ${PARKED}: HTTP 502`);
    assert.equal(answer.unpark, undefined);
    loop.patch({ [flag]: false });
    assert.equal(loop.cycle().reason, "backlog empty");
    assert.deepEqual(loop.writes(), writes);
  }
});

test("foreman-cycle never writes to a parked item outside the owner's repos", () => {
  const loop = parkLoop({ input: { parked: ["acme/proj#6"] } });
  assert.match(loop.first.answer.reason, /acme\/proj#6 not labelled/);
  assert.deepEqual(loop.writes(), []);
});

test("foreman-cycle logs one attempt per dispatch for a gate reported on every cycle", () => {
  const first = foreman("outcomes", { gh: { prs: [loopPr(9, "OPEN")] } });
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/foreman/outcomes.json", import.meta.url), "utf8"));
  const stdin = { ...fixture, repo: first.repo, policy_state: first.answer.policy_state };
  const second = JSON.parse(first.t.feed(JSON.stringify(stdin), "foreman-cycle").out);
  assert.deepEqual(second.outcomes.map((o) => o.result), ["gated"]);
  assert.equal(Object.keys(second.policy_state.attempt_log["KKogaa/proj#6"]).length, 1);
});

test("foreman-cycle answers with the error when the issue or PR list cannot be read", () => {
  for (const [gh, error] of [
    [{ issueViewError: "HTTP 502" }, `could not read ${PARKED}: HTTP 502`],
    [{ failPrList: true }, `reconcile failed: board: gh pr list -R failed; could not comment on ${PARKED}: gh could not list the PRs of KKogaa/proj`],
  ]) {
    const { first, issue } = parkLoop({ gh });
    assert.equal(first.answer.reason, `backlog empty; ${error}`);
    assert.equal(issue().comments.length, 0);
  }
});

const reconcileItem = (num, status, { state = "OPEN", stateReason = null } = {}) => ({
  id: `ITEM_${num}`,
  fieldValues: { nodes: [{ name: status, field: { name: "Status" } }] },
  content: {
    number: num, title: `Story ${num}`, url: `https://github.com/KKogaa/proj/issues/${num}`,
    state, stateReason, body: "", repository: { nameWithOwner: "KKogaa/proj" },
    assignees: { nodes: [{ login: "KKogaa" }] }, labels: { nodes: [] },
  },
});

test("foreman-cycle runs board reconcile before picking an item and records changes in reason", () => {
  const r = foreman("idle", {
    items: [
      reconcileItem(103, "Done", { state: "CLOSED", stateReason: "COMPLETED" }),
      reconcileItem(104, "In Progress"),
      reconcileItem(99, "In Progress"),
    ],
    gh: {
      prs: [
        loopPr(108, "OPEN", { headRefName: "feat/103-incident" }),
        loopPr(110, "MERGED", { headRefName: "feat/99-develop", baseRefName: "develop" }),
      ],
      branches: ["main", "develop"],
    },
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.answer.item, "KKogaa/proj#104", "the story just released is ready again");
  assert.match(r.answer.reason, /; reopened #103; done #99; released #104$/);
});

test("foreman-cycle reads the board once per cycle and never runs field-list", () => {
  const r = foreman("dispatch", { items: [story(3)] });
  assert.equal(r.answer.action, "dispatch");
  const calls = r.t.ghCalls().map((c) => c.args);
  assert.equal(calls.filter((a) => a[1] === "graphql").length, 3, "find the project, read its fields, read its items");
  assert.ok(!calls.some((a) => a.includes("field-list")));
});

test("foreman-cycle answers idle with the reason when GitHub is unavailable for the board", () => {
  for (const err of ["gh: API rate limit exceeded for user ID 1.", "gh: HTTP 503", "error connecting to api.github.com", "unknown owner type"]) {
    const r = foreman("dispatch", { items: [story(3)], gh: { down: { on: "graphql", err } } });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.answer.v, 1);
    assert.equal(r.answer.action, "idle");
    assert.equal(r.answer.reason, `GitHub unavailable: ${err}`);
    assert.equal(r.t.ghCalls().filter((c) => c.args[1] === "graphql").length, 1, "one failed read is enough");
  }
});

test("foreman-cycle answers idle when GitHub goes away after the board was read", () => {
  const dependent = [story(3, { body: "Depends on #99" })];
  for (const [name, opts, on] of [
    ["dispatch", { items: dependent }, "issue view 99"],
    ["idle", {}, "run list"],
    ["idle", {}, "/code-scanning/"],
  ]) {
    const r = foreman(name, { ...opts, gh: { down: { on, err: "HTTP 503" } } });
    assert.equal(r.code, 0, on + r.err);
    assert.equal(r.answer.action, "idle", on);
    assert.match(r.answer.reason, /GitHub unavailable: .*HTTP 503/, on);
  }
});

test("foreman-cycle leaves in-flight outcomes for the next cycle when the PR list is unavailable", () => {
  const r = foreman("outcomes", { items: [story(3)], gh: { down: { on: "pr list", err: "HTTP 503" } } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.answer.action, "idle");
  assert.equal(r.answer.outcomes, undefined);
  assert.match(r.answer.reason, /GitHub unavailable/);
});

test("foreman-cycle still fails when the board is misconfigured", () => {
  const r = foreman("dispatch", { items: [story(3)], gh: { boardFields: [{ name: "Title" }] } });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /has no Status field/);
});

test("foreman-cycle still answers and names the failure when board reconcile fails for one item", () => {
  const r = foreman("idle", {
    items: [
      reconcileItem(103, "Done", { state: "CLOSED", stateReason: "COMPLETED" }),
      reconcileItem(105, "Done", { state: "CLOSED", stateReason: "COMPLETED" }),
    ],
    gh: {
      prs: [
        loopPr(108, "OPEN", { headRefName: "feat/103-ok" }),
        loopPr(109, "OPEN", { headRefName: "feat/105-fail" }),
      ],
      failReopen: [105],
    },
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.answer.action, "idle");
  assert.equal(r.answer.reason, "backlog empty; reopened #103; reconcile failed #105: HTTP 502");
});

const ciRun = (workflowName, conclusion, extra = {}) => ({
  workflowName, conclusion, status: conclusion ? "completed" : "in_progress", event: "push", createdAt: "2026-03-01T00:00:00Z",
  url: `https://github.com/KKogaa/proj/actions/runs/${workflowName.length}`, ...extra,
});

const scanAlert = (number, severity, extra = {}) => ({
  number, html_url: `https://github.com/KKogaa/proj/security/code-scanning/${number}`,
  rule: { id: `js/rule-${number}`, severity, ...extra },
  most_recent_instance: { location: { path: "src/a.js", start_line: number } },
});

const RED = [ciRun("Run tests", "failure")];
const ALERTS = [scanAlert(4, "warning"), scanAlert(9, "error"), scanAlert(5, "error")];

function signalRun({ gh = {}, input = {}, ...opts } = {}) {
  const r = foreman("idle", { gh, input: { parked: [], ...input }, ...opts });
  assert.equal(r.code, 0, r.err);
  return r;
}

const writes = (t) => t.ghCalls().filter(({ args }) => ["create", "edit", "comment"].includes(args[1]) || args.includes("-X"));

test("foreman-cycle turns a red default branch into one ci:<workflow> bug fix with the run link", () => {
  const { answer, t } = signalRun({ gh: { runList: RED, alerts: ALERTS } });
  assert.equal(answer.item, "ci:Run tests");
  assert.match(answer.reason, /^ci-main: Run tests failure \[claude-code sonnet\/high; skipped agy:gemini:/);
  for (const part of ["Bug fix", RED[0].url, "spawn developer fix/ci-run-tests-t", "never create issues"]) {
    assert.ok(answer.prompt.includes(part), part);
  }
  assert.ok(answer.policy_state.started["ci:Run tests"]);
  assert.deepEqual(writes(t), []);
});

test("foreman-cycle judges each workflow by its latest finished default-branch run", () => {
  const green = (runList) => signalRun({ gh: { runList } }).answer.action;
  assert.equal(green([ciRun("t", "success"), ciRun("t", "failure")]), "idle");
  assert.equal(green([ciRun("t", ""), ciRun("t", "failure")]), "idle");
  assert.equal(green([ciRun("t", "failure", { event: "pull_request" }), ciRun("u", "failure", { event: "dynamic" })]), "idle");
  assert.equal(green([ciRun("t", "cancelled"), ciRun("t", "failure")]), "dispatch");
});

test("foreman-cycle never has two fixes of one workflow in flight, and skips a parked signal without touching GitHub", () => {
  for (const held of [{ in_flight: ["ci:Run tests"] }, { parked: ["ci:Run tests", "alert:5"] }]) {
    const { answer, t } = signalRun({ gh: { runList: RED, alerts: ALERTS }, input: { orchestrators: [], ...held } });
    assert.equal(answer.item, held.parked ? "alert:9" : "alert:5");
    assert.equal(answer.unpark, undefined);
    assert.deepEqual(writes(t), []);
    assert.ok(!t.ghCalls().some(({ args }) => args[0] === "issue"));
  }
});

test("foreman-cycle dispatches the worst alert at or above min_severity, with rule and location", () => {
  const { answer } = signalRun({ gh: { alerts: ALERTS } });
  assert.equal(answer.item, "alert:5");
  assert.match(answer.reason, /^code-scanning: error #5 js\/rule-5 \[claude-code sonnet\/high; skipped agy:gemini:/);
  for (const part of ["js/rule-5", "src/a.js:5", "fix/alert-5-t"]) assert.ok(answer.prompt.includes(part), part);
  assert.equal(signalRun({ gh: { alerts: [scanAlert(4, "warning")] } }).answer.action, "idle");
  const high = scanAlert(4, "warning", { security_severity_level: "high" });
  assert.equal(signalRun({ gh: { alerts: [high] } }).answer.item, "alert:4");
  const config = (m) => { m.foreman.signals.min_severity = "warning"; };
  assert.equal(signalRun({ gh: { alerts: [scanAlert(4, "warning")] }, config }).answer.item, "alert:4");
});

test("foreman-cycle keeps the order board, ci-main, code-scanning and leaves out unlisted sources", () => {
  const gh = { runList: RED, alerts: ALERTS };
  assert.equal(signalRun({ gh, items: [story(3)] }).answer.item, "KKogaa/proj#3");
  const only = (...sources) => signalRun({ gh, items: [story(3)], config: (m) => { m.foreman.sources = sources; } }).answer;
  assert.equal(only("code-scanning", "ci-main").item, "ci:Run tests");
  assert.equal(only("board", "code-scanning").item, "KKogaa/proj#3");
  assert.equal(only("code-scanning").item, "alert:5");
  assert.equal(only("board").item, "KKogaa/proj#3");
  assert.equal(signalRun({ gh, config: (m) => { m.foreman.sources = ["board"]; } }).answer.action, "idle");
});

test("foreman-cycle reports the outcome of a signal item from its branch", () => {
  const outcomes = (prs) => signalRun({ gh: { prs }, input: { orchestrators: [], in_flight: ["ci:Run tests"] } }).answer.outcomes;
  assert.deepEqual(outcomes([loopPr(9, "MERGED", { headRefName: "fix/ci-run-tests-t1700000000" })]).map((o) => o.result), ["merged"]);
  assert.deepEqual(outcomes([loopPr(9, "MERGED", { headRefName: "fix/ci-run-tests-e2e-t1700000000" })]).map((o) => o.result), ["failed"]);
  const handedOff = "fix/ci-run-tests-t1700000000-handoff-ab12";
  assert.deepEqual(outcomes([loopPr(9, "MERGED", { headRefName: handedOff })]).map((o) => o.result), ["merged"]);
});

test("foreman-cycle waits for new evidence before redoing a merged signal fix", () => {
  const merged = (headRefName) => [loopPr(9, "MERGED", { headRefName, mergedAt: "2026-04-01T00:00:00Z" })];
  const action = (gh) => signalRun({ gh }).answer.action;
  assert.equal(action({ runList: RED, prs: merged("fix/ci-run-tests-t1700000000") }), "idle");
  const later = [ciRun("Run tests", "failure", { createdAt: "2026-04-02T00:00:00Z" })];
  assert.equal(action({ runList: later, prs: merged("fix/ci-run-tests-t1700000000") }), "dispatch");
  const alerts = [scanAlert(5, "error")];
  assert.equal(action({ alerts, prs: merged("fix/alert-5-t1700000000") }), "idle");
  const analysed = signalRun({ gh: { alerts, prs: merged("fix/alert-5-t1700000000"), analysedAt: "2026-04-02T00:00:00Z" } });
  assert.equal(analysed.answer.action, "dispatch");
  assert.ok(analysed.t.ghCalls().some(({ args }) => args[1]?.includes("/analyses?ref=refs/heads/main&")));
});

test("foreman-cycle treats a repo without code scanning as clean and fails on other read errors", () => {
  assert.equal(signalRun({ gh: { scanError: "gh: no analysis found (HTTP 404)" } }).answer.action, "idle");
  const failures = [{ gh: { scanError: "gh: HTTP 401" } }, { gh: { failRunList: true } },
    { config: (m) => { m.foreman.sources = ["ci"]; } }, { gh: { alerts: ALERTS }, config: (m) => { m.foreman.signals.min_severity = "bad"; } }];
  for (const opts of failures) {
    const r = foreman("idle", opts);
    assert.notEqual(r.code, 0);
    assert.equal(r.out, "");
  }
});

const agyQuota = (group, fiveHour, weekly, extra = {}) => [
  quota("agy", group, "five_hour", fiveHour, extra),
  quota("agy", group, "weekly", weekly, extra),
];

const opencodeQuota = (fiveHour, weekly, extra = {}) => [
  quota("opencode", "all", "five_hour", fiveHour, { resets_at: null, ...extra }),
  quota("opencode", "all", "weekly", weekly, extra),
];

test("foreman-cycle selects from roles.orchestrator and rejects disallowed models", () => {
  const toktop = [
    ...agyQuota("Gemini Models", 10, 20, { resets_at: resets }),
    ...claudeQuota(5, 10, { resets_at: resets }),
    ...opencodeQuota(0, 0, { resets_at: resets }),
  ];
  const r = foreman("dispatch", { items: [story(3)], toktop });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.answer.action, "dispatch");
  assert.equal(r.answer.harness, "agy");
  assert.equal(r.answer.model, "gemini-helium-high");
  assert.equal(r.answer.effort, undefined);
  assert.equal(r.answer.reason, "board: P1 M #3 [agy gemini-helium-high]");

  const bad = foreman("dispatch", {
    items: [story(3)], toktop,
    config: (m) => { m.roles.orchestrator.candidates[0].model = "gemini-disallowed-1"; },
  });
  assert.notEqual(bad.code, 0);
  assert.equal(bad.out, "");
  assert.match(bad.err, /outside "allowed"/);
});

test("foreman-cycle fails over across harnesses and isolates agy pools", () => {
  const geminiOver = [
    ...agyQuota("Gemini Models", 10, 86, { resets_at: resets }),
    ...claudeQuota(10, 61, { resets_at: resets }),
    quota("agy", "Claude Models", "five_hour", 0, { disabled: true, resets_at: resets }),
    quota("agy", "Claude Models", "weekly", 12, { resets_at: resets }),
    ...opencodeQuota(0, 0, { resets_at: resets }),
  ];
  const toClaudePool = foreman("dispatch", {
    items: [story(3)], toktop: geminiOver, input: { orchestrators: [], in_flight: [] },
  });
  assert.equal(toClaudePool.code, 0, toClaudePool.err);
  assert.equal(toClaudePool.answer.harness, "agy");
  assert.equal(toClaudePool.answer.model, "claude-opus-5-5-high");
  assert.equal(toClaudePool.answer.effort, undefined);
  assert.match(toClaudePool.answer.reason, /skipped agy:gemini: weekly 86\/85, claude-code: weekly 61\/60/);

  const toOpencode = [
    ...agyQuota("Gemini Models", 10, 86, { resets_at: resets }),
    ...claudeQuota(10, 61, { resets_at: resets }),
    quota("agy", "Claude Models", "five_hour", 0, { disabled: true, resets_at: resets }),
    quota("agy", "Claude Models", "weekly", 86, { resets_at: resets }),
    ...opencodeQuota(0, 5, { resets_at: resets }),
  ];
  const oc = foreman("dispatch", {
    items: [story(3)], toktop: toOpencode, input: { orchestrators: [], in_flight: [] },
  });
  assert.equal(oc.code, 0, oc.err);
  assert.equal(oc.answer.harness, "opencode");
  assert.equal(oc.answer.model, "zai-coding-plan/glm-5.4");
  assert.equal(oc.answer.effort, undefined);
});

test("foreman-cycle pauses until soonest key reset (latest blocker per key) and ignores signed-out copilot", () => {
  const t1 = iso(1800e3);
  const t2 = iso(3600e3);
  const t3 = iso(7200e3);
  const toktop = [
    quota("agy", "Gemini Models", "five_hour", 86, { resets_at: t1 }),
    quota("agy", "Gemini Models", "weekly", 86, { resets_at: t3 }),
    quota("claude-code", "all", "five_hour", 61, { resets_at: t1 }),
    quota("claude-code", "all", "weekly", 61, { resets_at: t2 }),
    quota("agy", "Claude Models", "five_hour", 0, { disabled: true, resets_at: t1 }),
    quota("agy", "Claude Models", "weekly", 86, { resets_at: t3 }),
    quota("opencode", "all", "five_hour", 5, { resets_at: null }),
    quota("opencode", "all", "weekly", 61, { resets_at: t3 }),
  ];
  const r = foreman("dispatch", { items: [story(3)], toktop });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.answer.action, "pause_until");
  assert.equal(r.answer.until, t2);
  assert.equal(r.answer.harness, undefined);
  assert.match(r.answer.reason, /^all harnesses unavailable:/);
  assert.match(r.answer.reason, /claude-code \(/);
  assert.match(r.answer.reason, /copilot \(not signed in\)/);
  assert.match(r.answer.reason, /opencode \(/);
});

test("foreman-cycle validates per-key ceiling_pct against blockAtFor(key)", () => {
  const toktop = [...agyQuota("Gemini Models", 10, 84, { resets_at: resets })];
  const ok = foreman("dispatch", { items: [story(3)], toktop, input: { orchestrators: [], in_flight: [] } });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.answer.action, "dispatch", JSON.stringify(ok.answer));
  assert.equal(ok.answer.harness, "agy");

  const badAgy = foreman("dispatch", {
    items: [story(3)], toktop,
    config: (m) => { m.foreman.quota.limits.agy.ceiling_pct = 95; },
  });
  assert.notEqual(badAgy.code, 0);
  assert.equal(badAgy.out, "");
  assert.match(badAgy.err, /ceiling_pct \(95\) for agy:gemini must be below block_at_used_pct \(95\)/);
});

test("foreman-cycle handles disabled windows, missing enabled windows, and copilot monthly rows", () => {
  const copilotMonthly = [
    quota("copilot", "all", "monthly", 20, { resets_at: resets }),
  ];
  const copilotRes = foreman("dispatch", {
    items: [story(3)], toktop: copilotMonthly,
    config: (m) => { m.roles.orchestrator.candidates = [{ harness: "copilot", model: "auto" }]; },
  });
  assert.equal(copilotRes.code, 0, copilotRes.err);
  assert.equal(copilotRes.answer.action, "pause_until");
  assert.match(copilotRes.answer.reason, /copilot \(not signed in\)/);

  const claudeMissingWeekly = [quota("claude-code", "all", "five_hour", 5, { resets_at: resets })];
  const missing = foreman("dispatch", {
    items: [story(3)], toktop: claudeMissingWeekly,
    config: (m) => { m.roles.orchestrator.candidates = [{ harness: "claude-code", model: "sonnet", effort: "high" }]; },
  });
  assert.equal(missing.code, 0, missing.err);
  assert.equal(missing.answer.action, "pause_until");
  assert.match(missing.answer.reason, /claude-code \(quota unknown \(no weekly reading\)\)/);
});

test("foreman-cycle reserves in-flight quota per harness and migrates flat baseline & assignments", () => {
  const inFlight = ["KKogaa/proj#8", "KKogaa/proj#9"];
  const toktop = [
    ...agyQuota("Gemini Models", 10, 86, { resets_at: resets }),
    ...claudeQuota(10, 52, { resets_at: resets }),
    quota("agy", "Claude Models", "five_hour", 0, { disabled: true, resets_at: resets }),
    quota("agy", "Claude Models", "weekly", 86, { resets_at: resets }),
    ...opencodeQuota(0, 58, { resets_at: resets }),
  ];
  const r = foreman("dispatch", {
    gh: { prs: [] }, items: [story(3)], toktop,
    input: {
      orchestrators: [
        { window: "o8", item: "KKogaa/proj#8", state: "running", harness: "claude", model: "sonnet" },
        { window: "o9", item: "KKogaa/proj#9", state: "running" },
      ],
      in_flight: inFlight,
      policy_state: {
        ...baseline(52),
        assignments: { "KKogaa/proj#9": { harness: "claude-code", model: "sonnet" } },
      },
    },
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.answer.action, "dispatch");
  assert.equal(r.answer.harness, "opencode");
  assert.equal(r.answer.policy_state.quota["claude-code"].weekly.baseline_pct, 52);
  assert.equal(r.answer.policy_state.quota["claude-code"].weekly.reserved_pct, 10);
  assert.equal(r.answer.policy_state.quota.opencode.weekly.reserved_pct, 0);
  assert.deepEqual(r.answer.policy_state.assignments["KKogaa/proj#3"], { harness: "opencode", model: "zai-coding-plan/glm-5.4" });
  assert.deepEqual(r.answer.policy_state.assignments["KKogaa/proj#9"], { harness: "claude-code", model: "sonnet" });

  const unknownToktop = [
    ...agyQuota("Gemini Models", 10, 86, { resets_at: resets }),
    ...claudeQuota(10, 56, { resets_at: resets }),
    quota("agy", "Claude Models", "five_hour", 0, { disabled: true, resets_at: resets }),
    quota("agy", "Claude Models", "weekly", 86, { resets_at: resets }),
    ...opencodeQuota(0, 58, { resets_at: resets }),
  ];
  const unknownItem = foreman("dispatch", {
    gh: { prs: [] }, items: [story(3)], toktop: unknownToktop,
    input: {
      orchestrators: [{ window: "o8", item: "KKogaa/proj#8", state: "running" }],
      in_flight: ["KKogaa/proj#8"],
      policy_state: {},
    },
  });
  assert.equal(unknownItem.code, 0, unknownItem.err);
  assert.equal(unknownItem.answer.action, "pause_until");
  assert.equal(unknownItem.answer.policy_state.quota.opencode.weekly.reserved_pct, 5);
});

test("cleanup appends outcome rows with PR fields, run_id in log output, and skips dry runs and workers without runId", () => {
  const t = setup({ agents: [], list: [{ handle: "w-idle", is_open: true }] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  const spawnedAt = "2026-01-15T10:00:00Z";
  const merged = workerRepo(t, "w-merged", "feat/1-m", { runId: "6b1f0a00-0000000000000001", spawnedAt });
  const closed = workerRepo(t, "w-closed", "feat/2-c", { runId: "6b1f0a00-0000000000000002", spawnedAt });
  git(closed.w.path, "update-ref", "refs/remotes/origin/feat/2-c", closed.headOid);
  const idleOpencode = workerRepo(t, "w-idle", "feat/3-i", {
    commits: 0, harness: "opencode", model: "zai-coding-plan/glm-5.4",
    runId: "6b1f0a00-0000000000000003", spawnedAt: iso(-26 * 3600e3),
  });
  const legacy = workerRepo(t, "w-legacy", "feat/4-l", { spawnedAt });
  const workers = Object.fromEntries([merged, closed, idleOpencode, legacy].map((x) => [`proj:${x.w.name}`, x.w]));
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({ marks: {}, workers }));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [
      {
        number: 11, state: "MERGED", headRefName: "feat/1-m", headRefOid: merged.headOid,
        title: `secret-title-${SECRET}`,
        createdAt: "2026-01-15T10:20:00Z", mergedAt: "2026-01-15T11:00:00Z", closedAt: "2026-01-15T11:00:00Z",
        reviewDecision: "APPROVED", mergeCommit: { oid: "d8bc241" },
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        commits: [{ oid: "a" }, { oid: "b" }],
        files: [{ path: "a.js", additions: 10, deletions: 2 }, { path: "b.js", additions: 5, deletions: 1 }],
      },
      {
        number: 12, state: "CLOSED", headRefName: "feat/2-c", headRefOid: closed.headOid,
        createdAt: "2026-01-15T10:15:00Z", mergedAt: null, closedAt: "2026-01-15T10:45:00Z",
        reviewDecision: "CHANGES_REQUESTED", mergeCommit: null,
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
        commits: [{ oid: "c" }],
        files: [{ path: "c.js", additions: 3, deletions: 4 }],
      },
      {
        number: 13, state: "MERGED", headRefName: "feat/4-l", headRefOid: legacy.headOid,
        createdAt: "2026-01-15T10:10:00Z", mergedAt: "2026-01-15T10:50:00Z", closedAt: "2026-01-15T10:50:00Z",
        reviewDecision: null, mergeCommit: { oid: "abc" }, statusCheckRollup: [], commits: [], files: [],
      },
    ],
  }));

  const dry = t.run("cleanup");
  assert.equal(dry.code, 0, dry.err);
  assert.equal(fs.existsSync(factsFile(t)), false, "dry run writes no outcome row");
  assert.match(dry.out, /6b1f0a00-0000000000000001/);

  const kill = t.run("cleanup", "--kill");
  assert.equal(kill.code, 0, kill.err);
  assert.match(kill.out, /\[run: 6b1f0a00-0000000000000001\]/);
  assert.match(kill.out, /\[run: 6b1f0a00-0000000000000002\]/);
  assert.match(kill.out, /\[run: 6b1f0a00-0000000000000003\]/);
  assert.ok(!fs.readFileSync(factsFile(t), "utf8").includes(SECRET));

  const rows = facts(t);
  const outcomeRows = rows.filter((r) => r.type === "outcome");
  const costRows = rows.filter((r) => r.type === "cost");
  const sessionRows = rows.filter((r) => r.type === "sessions");
  assert.equal(outcomeRows.length, 3, "legacy worker without runId writes no row");
  assert.equal(costRows.length, 3, "each outcome gets a cost row");
  assert.equal(sessionRows.length, 3, "each outcome gets a sessions row");
  assert.ok(costRows.every((r) => r.entries === null && r.scope === undefined && r.missing?.[0] === "cost"));
  assert.ok(sessionRows.every((r) => r.entries === null && r.missing?.[0] === "sessions"));
  const byRun = Object.fromEntries(outcomeRows.map((r) => [r.run_id, r]));

  const m = byRun["6b1f0a00-0000000000000001"];
  assert.equal(m.type, "outcome");
  assert.equal(m.stop_reason, "merged");
  assert.equal(m.pr, 11);
  assert.equal(m.pr_state, "merged");
  assert.equal(m.pr_created_at, "2026-01-15T10:20:00Z");
  assert.equal(m.merged_at, "2026-01-15T11:00:00Z");
  assert.equal(m.closed_at, "2026-01-15T11:00:00Z");
  assert.equal(m.spawn_to_merge_seconds, 3600);
  assert.equal(m.ci, "pass");
  assert.equal(m.review_decision, "approved");
  assert.equal(m.merge_commit, "d8bc241");
  assert.equal(m.commits, 2);
  assert.equal(m.changed_files, 2);
  assert.equal(m.additions, 15);
  assert.equal(m.deletions, 3);
  assert.match(m.ended_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(m.missing, undefined);

  const c = byRun["6b1f0a00-0000000000000002"];
  assert.equal(c.stop_reason, "closed");
  assert.equal(c.pr, 12);
  assert.equal(c.pr_state, "closed");
  assert.equal(c.ci, "fail");
  assert.equal(c.review_decision, "changes_requested");
  assert.equal(c.commits, 1);
  assert.equal(c.changed_files, 1);
  assert.equal(c.additions, 3);
  assert.equal(c.deletions, 4);

  const i = byRun["6b1f0a00-0000000000000003"];
  assert.equal(i.stop_reason, "abandoned");
  assert.equal(i.pr, null);
  assert.equal(i.missing, undefined);
  assert.match(i.ended_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, "opencode worker gets ended_at");

  assert.deepEqual(Object.keys(t.state().workers), []);
});

test("cleanup appends one review row per round, from the machine-readable line, older headings, or nothing for another reviewer", () => {
  const sign = "<sub>reviewed by the dotagents reviewer</sub>";
  const fence = "```";
  const marker = (verdict, blocker) => `<!-- dotagents-review verdict=${verdict} commit=0bb21b7 blocker=${blocker} important=1 suggestion=2 -->`;
  const review = (body, n, extra = {}) => ({ state: "COMMENTED", body, submittedAt: `2026-01-15T1${n}:00:00Z`, commit: { oid: `aaaaaa${n}` }, ...extra });
  const older = ["```inline``` is not a code block", "## Verdict", "Needs discussion · Reviewed commit: `1111111`", "## Previous findings", "### [Blocker] old secret finding",
    "## Findings", "### [Blocker] a", "### [Important] b", fence, "### [Blocker] quoted", marker("ready", 9), fence, sign].join("\n");
  const reviews = [
    review(["## Verdict", "Ready to merge", "### [Important] c", marker("blockers", 3), sign].join("\n"), 3),
    review(older, 1),
    review("", 2),
    review(`free text ${sign}`, 4),
    review("## Verdict\nReady to merge\n### [Blocker] from another reviewer", 5),
    review("draft", 6, { state: "PENDING" }),
  ];
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const gone = worker("w-rev", "copilot", "auto", {
    repo, path: path.join(t.dir, "missing"), branch: "feat/26-rev",
    runId: "6b1f0a00-0000000000000026", spawnedAt: "2026-01-15T10:00:00Z",
  });
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-rev": gone } }));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [{ number: 30, state: "OPEN", headRefName: "feat/26-rev", headRefOid: "111", reviews }],
  }));

  const r = t.run("cleanup", "--kill");
  assert.equal(r.code, 0, r.err);
  const rows = facts(t).filter((f) => f.type === "review");
  assert.deepEqual(rows.map(({ round, verdict, commit, findings }) => ({ round, verdict, commit, findings })), [
    { round: 1, verdict: "discussion", commit: "aaaaaa1", findings: { blocker: 1, important: 1, suggestion: 0 } },
    { round: 2, verdict: "blockers", commit: "0bb21b7", findings: { blocker: 3, important: 1, suggestion: 2 } },
    { round: 3, verdict: null, commit: "aaaaaa4", findings: null },
    { round: 4, verdict: null, commit: "aaaaaa5", findings: null },
  ]);
  assert.doesNotMatch(fs.readFileSync(factsFile(t), "utf8"), /secret finding|quoted|free text/);

  const run = JSON.parse(t.run("runs", "--json").out).runs.find((x) => x.run_id === gone.runId);
  assert.equal(run.review_rounds, 4);
  assert.equal(run.blockers, 4);
  assert.match(t.run("runs").out, /ROUNDS\s+BLOCKERS\n.*\s4\s+4\s*$/m);

  fs.appendFileSync(factsFile(t), `${JSON.stringify({ schema_version: 1, run_id: "6b1f0a00-0000000000000027", at: "2026-01-15T10:00:00Z", type: "start", agent: "reviewer", harness: "copilot" })}\n${JSON.stringify({ ...rows[0], run_id: "6b1f0a00-0000000000000027" })}\n`);
  const reviewer = JSON.parse(t.run("runs", "--json").out).runs.find((x) => x.agent === "reviewer");
  assert.deepEqual([reviewer.review_rounds, reviewer.blockers], [null, null]);

  const grouped = JSON.parse(t.run("runs", "--by", "harness", "--min-n", "1", "--json").out).groups[0];
  assert.equal(grouped.review_rounds_per_run, 4);
  assert.equal(grouped.blockers_per_run, 4);
  assert.match(t.run("runs", "--by", "harness", "--min-n", "1").out, /ROUNDS\/RUN\s+BLOCKERS\/RUN\n.*4\.00\s+4\.00$/m);
});

test("cleanup worktree-gone looks up PR by branch, records missing fields, handles gh failures, and refreshes open/missing outcomes later", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const gonePartial = worker("w-gone-partial", "copilot", "auto", {
    repo, path: path.join(t.dir, "missing-1"), branch: "feat/10-gone",
    runId: "6b1f0a00-0000000000000010", spawnedAt: "2026-01-15T10:00:00Z",
  });
  const goneFail = worker("w-gone-fail", "copilot", "auto", {
    repo, path: path.join(t.dir, "missing-2"), branch: "feat/11-fail",
    runId: "6b1f0a00-0000000000000011", spawnedAt: "2026-01-15T10:00:00Z",
  });
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-gone-partial": gonePartial, "proj:w-gone-fail": goneFail } }));
  fs.writeFileSync(factsFile(t), [
    JSON.stringify({ schema_version: 1, run_id: gonePartial.runId, at: "2026-01-15T10:00:00Z", type: "start", repo, branch: gonePartial.branch, harness: "copilot", model: "auto" }),
    JSON.stringify({ schema_version: 1, run_id: goneFail.runId, at: "2026-01-15T10:00:00Z", type: "start", repo, branch: goneFail.branch, harness: "copilot", model: "auto" }),
    "",
  ].join("\n"));

  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [{ number: 20, state: "OPEN", headRefName: "feat/10-gone", headRefOid: "111" }],
  }));
  const r1 = t.run("cleanup", "--kill");
  assert.equal(r1.code, 0, r1.err);
  assert.deepEqual(Object.keys(t.state().workers), []);

  const afterPartial = facts(t).filter((r) => r.type === "outcome" && r.run_id === gonePartial.runId).at(-1);
  assert.equal(afterPartial.pr, 20);
  assert.equal(afterPartial.pr_state, "open");
  assert.equal(afterPartial.ci, null);
  assert.ok(afterPartial.missing.includes("pr_created_at"));
  assert.ok(afterPartial.missing.includes("ci"));
  assert.ok(afterPartial.missing.includes("commits"));
  assert.match(afterPartial.ended_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-gone-fail": goneFail } }));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({ tokens: { KKogaa: SECRET }, failPrList: true, prs: [] }));
  const r2 = t.run("cleanup", "--kill");
  assert.equal(r2.code, 0, r2.err);
  const afterFail = facts(t).filter((r) => r.type === "outcome" && r.run_id === goneFail.runId).at(-1);
  assert.equal(afterFail.pr, null);
  assert.deepEqual(afterFail.missing, ["pr"]);

  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [
      {
        number: 20, state: "MERGED", headRefName: "feat/10-gone", headRefOid: "111",
        createdAt: "2026-01-15T10:10:00Z", mergedAt: "2026-01-15T11:30:00Z", closedAt: "2026-01-15T11:30:00Z",
        reviewDecision: null, mergeCommit: { oid: "m20" }, statusCheckRollup: [], commits: [{ oid: "x" }], files: [{ path: "x.js", additions: 1, deletions: 0 }],
      },
      {
        number: 21, state: "CLOSED", headRefName: "feat/11-fail", headRefOid: "222",
        createdAt: "2026-01-15T10:10:00Z", mergedAt: null, closedAt: "2026-01-15T11:40:00Z",
        reviewDecision: null, mergeCommit: null, statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null }], commits: [], files: [],
      },
    ],
  }));
  const r3 = t.run("cleanup", "--kill");
  assert.equal(r3.code, 0, r3.err);

  const refreshedMerged = facts(t).filter((r) => r.type === "outcome" && r.run_id === gonePartial.runId).at(-1);
  assert.equal(refreshedMerged.pr_state, "merged");
  assert.equal(refreshedMerged.stop_reason, "merged");
  assert.equal(refreshedMerged.ci, "none");
  assert.equal(refreshedMerged.spawn_to_merge_seconds, 5400);
  assert.equal(refreshedMerged.ended_at, afterPartial.ended_at);

  const refreshedClosed = facts(t).filter((r) => r.type === "outcome" && r.run_id === goneFail.runId).at(-1);
  assert.equal(refreshedClosed.pr_state, "closed");
  assert.equal(refreshedClosed.stop_reason, "closed");
  assert.equal(refreshedClosed.ci, "pending");
  assert.equal(refreshedClosed.ended_at, afterFail.ended_at);
});

test("cleanup --self writes an outcome row before scheduling removal", () => {
  const { t, repos } = pruneSetup({ agents: [agent("merged", "agy", "working")], list: [] },
    { merged: { runId: "6b1f0a00-0000000000000099", spawnedAt: "2026-01-15T10:00:00Z" } },
    (r) => [{
      number: 99, state: "MERGED", headRefName: "feat/merged", headRefOid: r.merged.headOid,
      createdAt: "2026-01-15T10:05:00Z", mergedAt: "2026-01-15T10:30:00Z", closedAt: "2026-01-15T10:30:00Z",
      reviewDecision: "APPROVED", mergeCommit: { oid: "f99" }, statusCheckRollup: [], commits: [{ oid: "1" }], files: [],
    }]);
  const r = t.runIn(repos.merged.w.path, "cleanup", "--self", "--json");
  assert.equal(r.code, 0, r.out + r.err);
  const [row] = facts(t).filter((r) => r.type === "outcome");
  assert.equal(row.type, "outcome");
  assert.equal(row.run_id, "6b1f0a00-0000000000000099");
  assert.equal(row.stop_reason, "merged");
  assert.equal(row.pr, 99);
  assert.equal(row.spawn_to_merge_seconds, 1800);
});

test("stopReasonFor enforces the fixed rule order and covers every rule", () => {
  assert.deepEqual(STOP_REASON_ORDER, [
    "handoff", "merged", "closed", "report-saved", "quota", "dead-spawn", "abandoned", "unknown",
  ]);

  const all = {
    handoff: true,
    prState: "merged",
    reportSaved: true,
    quota: true,
    statusEvents: [{ type: "status", to: "waiting" }],
    tokens: 0,
    reason: "dead-spawn",
    hasPr: false,
  };
  assert.equal(stopReasonFor(all), "handoff");
  assert.equal(stopReasonFor({ ...all, handoff: false }), "merged");
  assert.equal(stopReasonFor({ ...all, handoff: false, prState: "closed" }), "closed");
  assert.equal(stopReasonFor({ ...all, handoff: false, prState: null }), "report-saved");
  assert.equal(stopReasonFor({ ...all, handoff: false, prState: null, reportSaved: false }), "quota");
  assert.equal(stopReasonFor({ ...all, handoff: false, prState: null, reportSaved: false, quota: false }), "dead-spawn");
  assert.equal(stopReasonFor({ ...all, handoff: false, prState: null, reportSaved: false, quota: false, tokens: 100 }), "abandoned");
  assert.equal(stopReasonFor({ ...all, handoff: false, prState: null, reportSaved: false, quota: false, tokens: 100, hasPr: true }), "unknown");

  assert.equal(stopReasonFor({ statusEvents: [{ type: "status", to: "waiting" }], tokens: 0, hasPr: true }), "dead-spawn");
  assert.equal(stopReasonFor({ statusEvents: [{ type: "status", to: "working" }], tokens: 0, hasPr: false }), "abandoned");
  assert.equal(stopReasonFor({ statusEvents: [], tokens: 0, hasPr: false }), "dead-spawn");
  assert.equal(stopReasonFor({ statusEvents: [], tokens: 0, hasPr: true }), "unknown");
  assert.equal(stopReasonFor({ statusEvents: [], tokens: null, reason: "dead-spawn", hasPr: false }), "dead-spawn");
  assert.equal(stopReasonFor({ statusEvents: [], tokens: null, reason: "idle-finished", hasPr: false }), "abandoned");
  assert.equal(stopReasonFor({ hasPr: true }), "unknown");
});

test("cleanup assigns coded stop reasons for handoff, report-saved, quota, dead-spawn, and unknown", () => {
  const paneQuota = "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 30h.\n";
  const paneDone = "Done.\n\nFinal report:\nAll checks passed.\n";
  const t = setup({
    agents: [
      agent("w-report", "opencode", "done", { updated_ts: ts(-26 * 3600e3) }),
      agent("w-quota-mark", "agy", "done", { updated_ts: ts(-26 * 3600e3) }),
      agent("w-quota-text", "claude-code", "done", { updated_ts: ts(-26 * 3600e3) }),
    ],
    list: [
      { handle: "w-dead-ev", is_open: true },
      { handle: "w-worked", is_open: true },
      { handle: "w-dead-fb", is_open: true },
      { handle: "w-open", is_open: true },
    ],
    captures: {
      "proj:w-report": paneDone,
      "proj:w-quota-mark": paneDone,
      "proj:w-quota-text": paneQuota,
    },
  }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });

  const oldAt = iso(-27 * 3600e3);
  const wHandoff = workerRepo(t, "w-handoff", "feat/20-h", { runId: "6b1f0a00-0000000000000021", spawnedAt: oldAt });
  const wReport = workerRepo(t, "w-report", "feat/20-r", {
    commits: 0, harness: "opencode", model: "zai-coding-plan/glm-5.4",
    runId: "6b1f0a00-0000000000000022", spawnedAt: oldAt, kind: "report",
  });
  const wQuotaMark = workerRepo(t, "w-quota-mark", "feat/20-qm", {
    commits: 0, harness: "agy", model: "gemini-3-pro",
    runId: "6b1f0a00-0000000000000023", spawnedAt: oldAt,
  });
  const wQuotaText = workerRepo(t, "w-quota-text", "feat/20-qt", {
    commits: 0, harness: "claude-code", model: "sonnet",
    runId: "6b1f0a00-0000000000000024", spawnedAt: oldAt,
  });
  const wDeadEv = workerRepo(t, "w-dead-ev", "feat/20-de", {
    commits: 0, harness: "copilot", model: "auto",
    runId: "6b1f0a00-0000000000000025", spawnedAt: oldAt,
  });
  const wWorked = workerRepo(t, "w-worked", "feat/20-wk", {
    commits: 0, harness: "copilot", model: "auto",
    runId: "6b1f0a00-0000000000000026", spawnedAt: oldAt,
  });
  const wDeadFb = workerRepo(t, "w-dead-fb", "feat/20-df", {
    commits: 0, harness: "copilot", model: "auto",
    runId: "6b1f0a00-0000000000000027", spawnedAt: oldAt,
  });
  const wOpen = workerRepo(t, "w-open", "feat/20-op", {
    commits: 1, harness: "copilot", model: "auto",
    runId: "6b1f0a00-0000000000000028", spawnedAt: oldAt, pr: 202,
  });
  git(wOpen.w.path, "update-ref", "refs/remotes/origin/feat/20-op", wOpen.headOid);

  const workers = Object.fromEntries(
    [wHandoff, wReport, wQuotaMark, wQuotaText, wDeadEv, wWorked, wDeadFb, wOpen].map((x) => [`proj:${x.w.name}`, x.w]),
  );
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: { "agy:gemini": { until: iso(3600e3), source: "manual" } },
    handoffs: { "proj:w-handoff": { to: "proj:w-handoff-2", at: iso(-3600e3) } },
    workers,
  }));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [
      {
        number: 201, state: "MERGED", headRefName: "feat/20-h", headRefOid: wHandoff.headOid,
        createdAt: oldAt, mergedAt: iso(-25 * 3600e3), closedAt: iso(-25 * 3600e3),
        reviewDecision: "APPROVED", mergeCommit: { oid: "h201" }, statusCheckRollup: [], commits: [], files: [],
      },
      {
        number: 202, state: "OPEN", headRefName: "feat/20-op-other", headRefOid: wOpen.headOid,
        createdAt: oldAt, mergedAt: null, closedAt: null,
        reviewDecision: null, mergeCommit: null, statusCheckRollup: [], commits: [], files: [],
      },
    ],
  }));
  const workmuxStateDir = path.join(t.dir, "state", "workmux");
  fs.mkdirSync(workmuxStateDir, { recursive: true });
  fs.writeFileSync(path.join(workmuxStateDir, "run-events.jsonl"), [
    JSON.stringify({ schema_version: 1, run_id: wDeadEv.w.runId, at: oldAt, type: "status", from: null, to: "waiting" }),
    JSON.stringify({ schema_version: 1, run_id: wWorked.w.runId, at: oldAt, type: "status", from: null, to: "working" }),
    "{not-json",
    "",
  ].join("\n"));
  fs.writeFileSync(factsFile(t), [
    JSON.stringify({ schema_version: 1, run_id: wDeadEv.w.runId, at: oldAt, type: "cost", scope: "run", entries: [] }),
    JSON.stringify({ schema_version: 1, run_id: wWorked.w.runId, at: oldAt, type: "cost", scope: "run", entries: [] }),
    JSON.stringify({ schema_version: 1, run_id: wDeadFb.w.runId, at: oldAt, type: "cost", scope: "run", entries: [] }),
    "",
  ].join("\n"));

  const r = t.run("cleanup", "--kill");
  assert.equal(r.code, 0, r.err);

  const byRun = Object.fromEntries(
    facts(t).filter((row) => row.type === "outcome").map((row) => [row.run_id, row]),
  );
  assert.equal(byRun[wHandoff.w.runId].stop_reason, "handoff");
  assert.equal(byRun[wReport.w.runId].stop_reason, "report-saved");
  assert.equal(byRun[wQuotaMark.w.runId].stop_reason, "quota");
  assert.equal(byRun[wQuotaText.w.runId].stop_reason, "quota");
  assert.equal(byRun[wDeadEv.w.runId].stop_reason, "dead-spawn");
  assert.equal(byRun[wWorked.w.runId].stop_reason, "abandoned");
  assert.equal(byRun[wDeadFb.w.runId].stop_reason, "dead-spawn");
  assert.equal(byRun[wOpen.w.runId].stop_reason, "unknown");
});

function installFakeCostToktop(t, scriptBody) {
  const binDir = path.join(t.dir, "cost-toktop-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, "toktop");
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  t.env.FLEET_ROUTE_TOKTOP = binPath;
  return binPath;
}

const FAKE_COST_SCRIPT = `
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TOKTOP_LOG, JSON.stringify(args) + "\\n");
const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_TOKTOP_COST_CFG, "utf8"));
if (args[0] === "cost" && args[1] === "--help") {
  if (cfg.failHelp) process.exit(1);
  process.stdout.write(cfg.range ? "Usage: toktop cost --since <ts> --until <ts> --window <w>\\n" : "Usage: toktop cost --window <w>\\n");
  process.exit(0);
}
if (args[0] === "cost") {
  if (cfg.failCost) process.exit(2);
  if (cfg.rawStdout !== undefined) {
    process.stdout.write(cfg.rawStdout);
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ schema_version: 1, entries: cfg.entries || [] }));
  process.exit(0);
}
process.exit(1);
`;

test("cleanup records cost row with --window all and separate subagent entries when toktop lacks --since/--until", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  installFakeCostToktop(t, FAKE_COST_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-cost.json");
  t.env.FAKE_TOKTOP_COST_CFG = cfgPath;
  const spawnedAt = "2026-01-15T10:00:00Z";
  const merged = workerRepo(t, "w-cost-wt", "feat/18-wt", { runId: "6b1f0a00-0000000000000101", spawnedAt });
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-cost-wt": merged.w } }));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [{
      number: 18, state: "MERGED", headRefName: "feat/18-wt", headRefOid: merged.headOid,
      createdAt: "2026-01-15T10:10:00Z", mergedAt: "2026-01-15T10:30:00Z", closedAt: "2026-01-15T10:30:00Z",
      reviewDecision: "APPROVED", mergeCommit: { oid: "c18" }, statusCheckRollup: [], commits: [{ oid: "1" }], files: [],
    }],
  }));
  fs.writeFileSync(cfgPath, JSON.stringify({
    range: false,
    entries: [
      {
        cwd: merged.w.path, harness: "claude-code", model: "sonnet", subagent: null,
        input: 1200, output: 5300, cache_read: 238000, cache_write: 82000, cost_usd: 0.28, sessions: 1,
        first_at: "2026-01-15T10:01:00Z", last_at: "2026-01-15T10:25:00Z",
      },
      {
        cwd: merged.w.path, harness: "claude-code", model: "haiku", subagent: "research",
        input: 400, output: 900, cache_read: 12000, cache_write: 0, cost_usd: 0.03, sessions: 2,
      },
    ],
  }));

  const r = t.run("cleanup", "--kill");
  assert.equal(r.code, 0, r.err);
  const calls = fs.readFileSync(t.env.FAKE_TOKTOP_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ["cost", "--help"]);
  assert.deepEqual(calls[1], ["cost", "--cwd", merged.w.path, "--json", "--offline", "--window", "all"]);

  const costRow = facts(t).find((row) => row.type === "cost" && row.run_id === merged.w.runId);
  assert.equal(costRow.scope, "worktree");
  assert.equal(costRow.missing, undefined);
  assert.deepEqual(costRow.entries, [
    {
      harness: "claude-code", model: "sonnet", subagent: null,
      input: 1200, output: 5300, cache_read: 238000, cache_write: 82000, cost_usd: 0.28, sessions: 1,
    },
    {
      harness: "claude-code", model: "haiku", subagent: "research",
      input: 400, output: 900, cache_read: 12000, cache_write: 0, cost_usd: 0.03, sessions: 2,
    },
  ]);
});

test("cleanup records cost row with --since/--until and scope run when supported, including removed worktrees", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  installFakeCostToktop(t, FAKE_COST_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-cost.json");
  t.env.FAKE_TOKTOP_COST_CFG = cfgPath;
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const gonePath = path.join(t.dir, "already-removed-worktree");
  const gone = worker("w-gone-cost", "agy", "gemini-helium-medium", {
    repo, path: gonePath, branch: "feat/18-gone",
    runId: "6b1f0a00-0000000000000102", spawnedAt: "2026-01-15T10:00:00Z",
  });
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-gone-cost": gone } }));
  fs.writeFileSync(cfgPath, JSON.stringify({
    range: true,
    entries: [{
      harness: "agy", model: "gemini-helium-medium", subagent: null,
      input: 500, output: 200, cache_read: 1000, cache_write: 0, cost_usd: 0.05, sessions: 1,
    }],
  }));

  const r = t.run("cleanup", "--kill");
  assert.equal(r.code, 0, r.err);
  const calls = fs.readFileSync(t.env.FAKE_TOKTOP_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ["cost", "--help"]);
  assert.equal(calls[1][0], "cost");
  assert.deepEqual(calls[1].slice(1, 6), ["--cwd", gonePath, "--json", "--offline", "--since"]);
  assert.equal(calls[1][6], "2026-01-15T10:00:00Z");
  assert.equal(calls[1][7], "--until");
  assert.match(calls[1][8], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

  const costRow = facts(t).find((row) => row.type === "cost" && row.run_id === gone.runId);
  assert.equal(costRow.scope, "run");
  assert.equal(costRow.entries.length, 1);
  assert.equal(costRow.entries[0].harness, "agy");
  assert.deepEqual(Object.keys(t.state().workers), []);
});

test("cleanup records missing cost without blocking when toktop is absent, fails, or returns invalid JSON, and preserves prior entries on refresh", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const makeGone = (name, runId) => worker(name, "copilot", "auto", {
    repo, path: path.join(t.dir, `missing-${name}`), branch: `feat/${name}`,
    runId, spawnedAt: "2026-01-15T10:00:00Z",
  });

  t.env.FLEET_ROUTE_TOKTOP = path.join(t.dir, "does-not-exist", "toktop");
  const wMissing = makeGone("w-miss", "6b1f0a00-0000000000000103");
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-miss": wMissing } }));
  assert.equal(t.run("cleanup", "--kill").code, 0);
  const missRow = facts(t).find((row) => row.type === "cost" && row.run_id === wMissing.runId);
  assert.deepEqual(missRow.missing, ["cost"]);
  assert.equal(missRow.entries, null);
  assert.equal(missRow.scope, undefined);

  installFakeCostToktop(t, FAKE_COST_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-cost.json");
  t.env.FAKE_TOKTOP_COST_CFG = cfgPath;
  const wFail = makeGone("w-fail", "6b1f0a00-0000000000000104");
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-fail": wFail } }));
  fs.writeFileSync(cfgPath, JSON.stringify({ range: false, failCost: true }));
  assert.equal(t.run("cleanup", "--kill").code, 0);
  assert.deepEqual(facts(t).find((row) => row.type === "cost" && row.run_id === wFail.runId).missing, ["cost"]);

  const wBadJson = makeGone("w-bad", "6b1f0a00-0000000000000105");
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-bad": wBadJson } }));
  fs.writeFileSync(cfgPath, JSON.stringify({ range: false, rawStdout: "not json" }));
  assert.equal(t.run("cleanup", "--kill").code, 0);
  assert.deepEqual(facts(t).find((row) => row.type === "cost" && row.run_id === wBadJson.runId).missing, ["cost"]);

  const wRefresh = makeGone("w-ref", "6b1f0a00-0000000000000106");
  fs.appendFileSync(factsFile(t), [
    JSON.stringify({ schema_version: 1, run_id: wRefresh.runId, at: "2026-01-15T10:00:00Z", type: "start", repo, branch: wRefresh.branch, worktree_path: wRefresh.path, harness: "copilot", model: "auto" }),
    JSON.stringify({ schema_version: 1, run_id: wRefresh.runId, at: "2026-01-15T10:30:00Z", type: "outcome", stop_reason: "unknown", pr: 30, pr_state: "open", ended_at: "2026-01-15T10:30:00Z" }),
    JSON.stringify({ schema_version: 1, run_id: wRefresh.runId, at: "2026-01-15T10:30:00Z", type: "cost", scope: "worktree", entries: [{ harness: "copilot", model: "auto", subagent: null, input: 10, output: 20, cache_read: 0, cache_write: 0, cost_usd: 0.01, sessions: 1 }] }),
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [{
      number: 30, state: "MERGED", headRefName: wRefresh.branch, headRefOid: "r30",
      createdAt: "2026-01-15T10:05:00Z", mergedAt: "2026-01-15T11:00:00Z", closedAt: "2026-01-15T11:00:00Z",
      reviewDecision: null, mergeCommit: { oid: "m30" }, statusCheckRollup: [], commits: [], files: [],
    }],
  }));
  t.env.FLEET_ROUTE_TOKTOP = "off";
  assert.equal(t.run("cleanup", "--kill").code, 0);
  const refreshCosts = facts(t).filter((row) => row.type === "cost" && row.run_id === wRefresh.runId);
  assert.equal(refreshCosts.length, 1, "refresh must not append missing cost over existing entries");
  assert.equal(refreshCosts[0].entries.length, 1);
});

test("cleanup truncates oversized cost rows keeping highest cost_usd first and null last within 4096 bytes", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  installFakeCostToktop(t, FAKE_COST_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-cost.json");
  t.env.FAKE_TOKTOP_COST_CFG = cfgPath;
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const wBig = worker("w-big-cost", "claude-code", "sonnet", {
    repo, path: path.join(t.dir, "missing-big"), branch: "feat/18-big",
    runId: "6b1f0a00-0000000000000107", spawnedAt: "2026-01-15T10:00:00Z",
  });
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-big-cost": wBig } }));
  const entries = [
    { harness: "claude-code", model: "null-cost", subagent: null, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: null, sessions: 1 },
    ...Array.from({ length: 40 }, (_, i) => ({
      harness: "claude-code", model: `model-${String(i).padStart(2, "0")}-${"x".repeat(20)}`, subagent: null,
      input: i, output: i * 2, cache_read: 0, cache_write: 0, cost_usd: i * 0.01, sessions: 1,
    })),
  ];
  fs.writeFileSync(cfgPath, JSON.stringify({ range: false, entries }));

  assert.equal(t.run("cleanup", "--kill").code, 0);
  const line = fs.readFileSync(factsFile(t), "utf8").split("\n").find((l) => l.includes('"type":"cost"'));
  assert.ok(Buffer.byteLength(`${line}\n`) <= 4096);
  const costRow = JSON.parse(line);
  assert.equal(costRow.truncated, true);
  assert.equal(costRow.entries[0].cost_usd, 0.39);
  assert.ok(costRow.entries.every((e) => e.cost_usd !== null));
});

test("send appends an intervention row with byte size and never the text or token", () => {
  const runId = "6b1f0a00-0000000000000031";
  const workers = { "proj:s1": { ...worker("s1", "claude-code", "sonnet"), runId } };
  const t = setup({ agents: [agent("s1", "claude-code", "done")] }, { workers });
  const text = `Use token ${SECRET} — café`;
  const r = t.run("send", "s1", text);
  assert.equal(r.code, 0, r.err + r.out);
  const rows = facts(t);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].schema_version, 1);
  assert.equal(rows[0].run_id, runId);
  assert.equal(rows[0].type, "intervention");
  assert.equal(rows[0].kind, "send");
  assert.equal(rows[0].actor, "orchestrator");
  assert.equal(rows[0].text_bytes, Buffer.byteLength(text, "utf8"));
  assert.equal(rows[0].gate, undefined);
  assert.ok(!fs.readFileSync(factsFile(t), "utf8").includes(SECRET));
  assert.ok(!fs.readFileSync(factsFile(t), "utf8").includes("café"));
});

test("send with --file records file byte size and no file content", () => {
  const runId = "6b1f0a00-0000000000000032";
  const workers = { "proj:s2": { ...worker("s2", "claude-code", "sonnet"), runId } };
  const t = setup({ agents: [agent("s2", "claude-code", "done")] }, { workers });
  const file = path.join(t.dir, "msg.txt");
  const content = `Bearer ${SECRET}\n`;
  fs.writeFileSync(file, content);
  const r = t.run("send", "s2", "--file", file);
  assert.equal(r.code, 0, r.err + r.out);
  const rows = facts(t);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "send");
  assert.equal(rows[0].actor, "orchestrator");
  assert.equal(rows[0].text_bytes, Buffer.byteLength(content, "utf8"));
  assert.ok(!fs.readFileSync(factsFile(t), "utf8").includes(SECRET));
});

test("send still succeeds when the facts file cannot be written", () => {
  const runId = "6b1f0a00-0000000000000033";
  const workers = { "proj:s3": { ...worker("s3", "claude-code", "sonnet"), runId } };
  const t = setup({ agents: [agent("s3", "claude-code", "done")] }, { workers });
  fs.mkdirSync(factsFile(t), { recursive: true });
  const r = t.run("send", "s3", "continue please");
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.err, /run facts not written/);
});

test("send without a runId writes no intervention row", () => {
  const workers = { "proj:s4": worker("s4", "claude-code", "sonnet") };
  const t = setup({ agents: [agent("s4", "claude-code", "done")] }, { workers });
  const r = t.run("send", "s4", "hello");
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(fs.existsSync(factsFile(t)), false);
});

test("wait automatic continue appends an intervention row with kind continue and actor auto", () => {
  const runId = "6b1f0a00-0000000000000034";
  const workers = { "proj:r1": { ...worker("r1", "claude-code", "sonnet"), runId } };
  const t = setup({
    agents: [agent("r1", "claude-code", "done")],
    captures: { "proj:r1": "HTTP 429 Too Many Requests" },
  }, { workers });
  const r = t.run("wait", "r1", "--any", "--retry-rate-limit", "--max-retries", "1", "--backoff", "0s", "--timeout", "1s", "--interval", "1s");
  assert.equal(r.code, 5, r.err + r.out);
  const rows = facts(t);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].run_id, runId);
  assert.equal(rows[0].type, "intervention");
  assert.equal(rows[0].kind, "continue");
  assert.equal(rows[0].actor, "auto");
  assert.equal(rows[0].text_bytes, undefined);
  assert.equal(rows[0].gate, undefined);
});

test("wait records a gate intervention once per gate and clears on send", () => {
  const cases = [
    {
      name: "permission",
      harness: "copilot",
      status: "waiting",
      capture: [
        "Copilot needs information.",
        "Do you want to allow this?",
        "> Allow once",
        "  Deny",
        "enter to select",
      ].join("\n"),
    },
    {
      name: "plan",
      harness: "claude-code",
      status: "waiting",
      capture: "Should I proceed with this plan?",
    },
    {
      name: "approval",
      harness: "claude-code",
      status: "waiting",
      capture: "Do you approve the push gate?",
    },
    {
      name: "question",
      harness: "claude-code",
      status: "waiting",
      capture: "Would you like option A or option B?",
    },
  ];
  for (const c of cases) {
    const runId = `6b1f0a00-000000000000004${cases.indexOf(c)}`;
    const workers = { "proj:g1": { ...worker("g1", c.harness, "auto"), runId } };
    const t = setup({ agents: [agent("g1", c.harness, c.status)], captures: { "proj:g1": c.capture } }, { workers });
    const first = t.run("wait", "g1", "--any", "--timeout", "1s", "--interval", "1s");
    assert.equal(first.code, 2, `${c.name}: ${first.out}`);
    const second = t.run("wait", "g1", "--any", "--timeout", "1s", "--interval", "1s");
    assert.equal(second.code, 2, `${c.name}: ${second.out}`);
    const rows = facts(t);
    assert.equal(rows.length, 1, `${c.name}: expected one gate row, got ${rows.length}`);
    assert.equal(rows[0].kind, "gate");
    assert.equal(rows[0].gate, c.name);
    assert.equal(rows[0].actor, undefined);
    assert.equal(rows[0].text_bytes, undefined);
  }
});

test("wait without a runId writes no gate intervention row", () => {
  const workers = { "proj:g2": worker("g2", "claude-code", "sonnet") };
  const t = setup({
    agents: [agent("g2", "claude-code", "waiting")],
    captures: { "proj:g2": "Should I proceed with this plan?" },
  }, { workers });
  const r = t.run("wait", "g2", "--any", "--timeout", "1s", "--interval", "1s");
  assert.equal(r.code, 2, r.out);
  assert.equal(fs.existsSync(factsFile(t)), false);
});

test("send clears lastGateKey so a repeated gate after send is recorded again", () => {
  const runId = "6b1f0a00-0000000000000050";
  const workers = { "proj:g3": { ...worker("g3", "claude-code", "sonnet"), runId } };
  const t = setup({
    agents: [agent("g3", "claude-code", "waiting")],
    captures: { "proj:g3": "Should I proceed with this plan?" },
  }, { workers });
  assert.equal(t.run("wait", "g3", "--any", "--timeout", "1s", "--interval", "1s").code, 2);
  assert.equal(t.run("send", "g3", "yes", "--force").code, 2);
  assert.equal(t.run("wait", "g3", "--any", "--timeout", "1s", "--interval", "1s").code, 2);
  const gateRows = facts(t).filter((row) => row.kind === "gate");
  assert.equal(gateRows.length, 2);
  assert.deepEqual(gateRows.map((row) => row.gate), ["plan", "plan"]);
});

function writeRunData(t, { headers = [], events = [], facts = [] }) {
  const wmDir = path.join(t.dir, "state", "workmux");
  const daDir = path.join(t.dir, "state", "dotagents");
  fs.mkdirSync(wmDir, { recursive: true });
  fs.mkdirSync(daDir, { recursive: true });
  const toLines = (items) => items.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n") + (items.length ? "\n" : "");
  const files = {
    runs: path.join(wmDir, "runs.jsonl"),
    events: path.join(wmDir, "run-events.jsonl"),
    facts: path.join(daDir, "run-facts.jsonl"),
  };
  fs.writeFileSync(files.runs, toLines(headers));
  fs.writeFileSync(files.events, toLines(events));
  fs.writeFileSync(files.facts, toLines(facts));
  return files;
}

function snapshotFiles(files) {
  return Object.fromEntries(Object.entries(files).map(([key, file]) => [
    key,
    fs.existsSync(file) ? { exists: true, content: fs.readFileSync(file, "utf8") } : { exists: false },
  ]));
}

test("fleet-route runs joins all three run-data files, shows hand-spawned and missing parts, and skips bad lines", () => {
  const t = setup();
  const rootId = "6b1f0a00-0000000000000201";
  const handId = "6b1f0a00-0000000000000202";
  const sparseId = "6b1f0a00-0000000000000203";
  const files = writeRunData(t, {
    headers: [
      "not valid json",
      { id: rootId, project: "demo", repo: "/home/dev/demo", worktree_path: "/w/root", branch: "feat/1", harness: "claude-code", model: "sonnet", effort: "medium", agent: "developer", started_at: Date.parse("2026-01-15T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-15T10:30:00Z") / 1000 },
      { id: handId, project: "demo", repo: "/home/dev/demo", worktree_path: "/w/hand", branch: "feat/2", harness: "agy", model: "gemini", started_at: Date.parse("2026-01-16T09:00:00Z") / 1000, ended_at: Date.parse("2026-01-16T09:20:00Z") / 1000 },
      { id: sparseId, project: "demo", repo: "/home/dev/demo", worktree_path: "/w/sparse", branch: "feat/3", harness: "copilot", model: "auto", started_at: Date.parse("2026-01-17T08:00:00Z") / 1000 },
    ],
    events: [
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:00:00Z", type: "status", from: null, to: "working" },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:10:00Z", type: "status", from: "working", to: "waiting" },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:15:00Z", type: "status", from: "waiting", to: "check" },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:16:00Z", type: "status", from: "check", to: "done" },
      { schema_version: 1, run_id: handId, at: "2026-01-16T09:00:00Z", type: "status", from: null, to: "working" },
      { schema_version: 1, run_id: handId, at: "2026-01-16T09:15:00Z", type: "status", from: "working", to: "done" },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:05:00Z", type: "mystery_event" },
    ],
    facts: [
      "{bad json",
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:00:00Z", type: "start", agent: "developer", harness: "claude-code", model: "sonnet", effort: "medium", kind: "feature", repo: "/home/dev/demo", config: { commit: "0bb21b7123456", dirty: false, models_sha256: "abc", workmux_version: "1.0" } },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:05:00Z", type: "intervention", kind: "send", actor: "orchestrator", text_bytes: 12 },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:08:00Z", type: "intervention", kind: "continue", actor: "auto" },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:20:00Z", type: "outcome", stop_reason: "unknown", pr: 12, pr_state: "open", ended_at: "2026-01-15T10:20:00Z" },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:30:00Z", type: "outcome", stop_reason: "merged", pr: 12, pr_state: "merged", ci: "pass", spawn_to_merge_seconds: 1800, ended_at: "2026-01-15T10:30:00Z" },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:30:00Z", type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 1000, output: 200, cache_read: 500, cache_write: 100, cost_usd: 0.42, sessions: 1 }] },
      { schema_version: 1, run_id: rootId, at: "2026-01-15T10:31:00Z", type: "future_fact", foo: "bar" },
    ],
  });

  const before = snapshotFiles(files);
  const textRes = t.run("runs");
  assert.equal(textRes.code, 0, textRes.err);
  assert.match(textRes.out, /RUN ID.*ORIGIN.*START.*AGENT.*HARNESS.*MODEL.*EFFORT.*KIND.*CONFIG.*REPO.*PR.*STOP.*SUCCESS.*CYCLE.*WORKING.*WAITING.*BLOCKED.*CHECK.*INT.*HO.*TOKENS.*COST/);
  assert.match(textRes.out, new RegExp(`${rootId}.*fleet.*developer.*claude-code.*sonnet.*medium.*feature.*0bb21b7.*demo.*#12.*merged.*yes.*30m.*10m.*5m.*0s.*1m.*2.*0.*1800.*\\$0\\.42`));
  assert.match(textRes.out, new RegExp(`${handId}.*hand-spawned.*agy.*gemini.*demo.*-.*-.*20m.*15m`));
  assert.match(textRes.out, new RegExp(`${sparseId}.*hand-spawned.*copilot.*auto.*demo.*-.*-.*-.*-.*-.*-.*-.*0.*0.*-.*-`));
  assert.match(textRes.out, /Skipped 4 line\(s\) \(2 invalid JSON, 2 unknown type\)\./);

  const jsonRes = t.run("runs", "--json");
  assert.equal(jsonRes.code, 0, jsonRes.err);
  const data = JSON.parse(jsonRes.out);
  assert.equal(data.schema_version, 1);
  assert.deepEqual(data.skipped, { invalid: 2, unknown: 2, total: 4 });
  assert.equal(data.runs.length, 3);
  assert.equal(data.runs[0].run_id, rootId);
  assert.equal(data.runs[0].config, "0bb21b7");
  assert.equal(data.runs[0].pr, 12);
  assert.equal(data.runs[0].stop_reason, "merged");
  assert.equal(data.runs[0].success, true);
  assert.equal(data.runs[0].spawn_to_merge_seconds, 1800);
  assert.equal(data.runs[0].working, 600);
  assert.equal(data.runs[0].waiting, 300);
  assert.equal(data.runs[0].blocked, 0);
  assert.equal(data.runs[0].check, 60);
  assert.equal(data.runs[0].interventions, 2);
  assert.equal(data.runs[0].tokens, 1800);
  assert.equal(data.runs[0].cost_usd, 0.42);
  assert.equal(data.runs[1].origin, "hand-spawned");
  assert.equal(data.runs[1].stop_reason, null);
  assert.equal(data.runs[2].cost_usd, null);
  assert.equal(data.runs[2].working, null);
  assert.deepEqual(snapshotFiles(files), before, "fleet-route runs must never modify run-data files");
});

test("fleet-route runs supports --chains, --run <id>, and --since/--until without modifying files", () => {
  const t = setup();
  const rootId = "6b1f0a00-0000000000000301";
  const childId = "6b1f0a00-0000000000000302";
  const otherId = "6b1f0a00-0000000000000303";
  const files = writeRunData(t, {
    headers: [
      { id: rootId, repo: "/home/dev/demo", harness: "claude-code", model: "sonnet", agent: "developer", started_at: Date.parse("2026-01-10T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-10T10:20:00Z") / 1000 },
      { id: childId, parent_run_id: rootId, repo: "/home/dev/demo", harness: "copilot", model: "auto", agent: "developer", started_at: Date.parse("2026-01-10T10:20:00Z") / 1000, ended_at: Date.parse("2026-01-10T11:00:00Z") / 1000 },
      { id: otherId, repo: "/home/dev/other", harness: "agy", model: "gemini", agent: "developer", started_at: Date.parse("2026-01-20T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-20T10:15:00Z") / 1000 },
    ],
    events: [
      { schema_version: 1, run_id: rootId, at: "2026-01-10T10:00:00Z", type: "status", from: null, to: "working" },
      { schema_version: 1, run_id: rootId, at: "2026-01-10T10:15:00Z", type: "status", from: "working", to: "done" },
      { schema_version: 1, run_id: childId, at: "2026-01-10T10:20:00Z", type: "status", from: null, to: "working" },
      { schema_version: 1, run_id: childId, at: "2026-01-10T10:50:00Z", type: "status", from: "working", to: "done" },
    ],
    facts: [
      { schema_version: 1, run_id: rootId, at: "2026-01-10T10:00:00Z", type: "start", agent: "developer", harness: "claude-code", model: "sonnet", repo: "/home/dev/demo", config: { commit: "1111111aaaa" } },
      { schema_version: 1, run_id: rootId, at: "2026-01-10T10:19:00Z", type: "handoff", from_harness: "claude-code", from_model: "sonnet", to_harness: "copilot", to_model: "auto", why: "quota", patch_path: null, files_carried: 2 },
      { schema_version: 1, run_id: rootId, at: "2026-01-10T10:20:00Z", type: "outcome", stop_reason: "handoff", pr: null, pr_state: null, ended_at: "2026-01-10T10:20:00Z" },
      { schema_version: 1, run_id: rootId, at: "2026-01-10T10:20:00Z", type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 100, output: 50, cache_read: 0, cache_write: 0, cost_usd: 0.25, sessions: 1 }] },
      { schema_version: 1, run_id: childId, at: "2026-01-10T10:20:00Z", type: "start", agent: "developer", harness: "copilot", model: "auto", repo: "/home/dev/demo", parent_run_id: rootId, root_run_id: rootId, config: { commit: "1111111aaaa" } },
      { schema_version: 1, run_id: childId, at: "2026-01-10T10:25:00Z", type: "intervention", kind: "send", actor: "orchestrator", text_bytes: 20 },
      { schema_version: 1, run_id: childId, at: "2026-01-10T11:00:00Z", type: "outcome", stop_reason: "merged", pr: 77, pr_state: "merged", ci: "fail", spawn_to_merge_seconds: 2400, ended_at: "2026-01-10T11:00:00Z" },
      { schema_version: 1, run_id: childId, at: "2026-01-10T11:00:00Z", type: "cost", scope: "run", entries: [{ harness: "copilot", model: "auto", subagent: null, input: 200, output: 100, cache_read: 0, cache_write: 0, cost_usd: 0.15, sessions: 1 }] },
      { schema_version: 1, run_id: otherId, at: "2026-01-20T10:00:00Z", type: "start", agent: "developer", harness: "agy", model: "gemini", repo: "/home/dev/other", config: { commit: "2222222bbbb" } },
    ],
  });

  const before = snapshotFiles(files);

  const chainRes = t.run("runs", "--chains", "--json");
  assert.equal(chainRes.code, 0, chainRes.err);
  const chains = JSON.parse(chainRes.out);
  assert.equal(chains.runs.length, 2);
  const chain = chains.runs[0];
  assert.equal(chain.run_id, rootId);
  assert.deepEqual(chain.chain_run_ids, [rootId, childId]);
  assert.equal(chain.pr, 77);
  assert.equal(chain.stop_reason, "merged");
  assert.equal(chain.success, false, "merged with ci: fail is not a success");
  assert.equal(chain.tokens, 450);
  assert.equal(chain.cost_usd, 0.4);
  assert.equal(chain.handoffs, 1);
  assert.equal(chain.interventions, 1);
  assert.equal(chain.working, 2700);
  assert.equal(chain.spawn_to_merge_seconds, 3600);

  const timelineRes = t.run("runs", "--run", rootId, "--json");
  assert.equal(timelineRes.code, 0, timelineRes.err);
  const timeline = JSON.parse(timelineRes.out);
  assert.equal(timeline.schema_version, 1);
  assert.equal(timeline.run_id, rootId);
  const times = timeline.events.map((e) => Date.parse(e.time));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.ok(timeline.events.some((e) => e.source === "runs"));
  assert.ok(timeline.events.some((e) => e.source === "run-events"));
  assert.ok(timeline.events.some((e) => e.source === "run-facts"));

  const timelineText = t.run("runs", "--run", rootId);
  assert.equal(timelineText.code, 0, timelineText.err);
  assert.match(timelineText.out, /runs\s+header/);
  assert.match(timelineText.out, /run-events\s+status/);
  assert.match(timelineText.out, /run-facts\s+handoff/);

  const rangeRes = t.run("runs", "--since", "2026-01-11", "--until", "2026-01-20", "--json");
  assert.equal(rangeRes.code, 0, rangeRes.err);
  assert.deepEqual(JSON.parse(rangeRes.out).runs.map((r) => r.run_id), [otherId]);

  assert.deepEqual(snapshotFiles(files), before, "all fleet-route runs modes must be read-only");
});

test("fleet-route runs succeeds when no run-data files exist and creates none", () => {
  const t = setup();
  const res = t.run("runs", "--json");
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  assert.equal(data.schema_version, 1);
  assert.deepEqual(data.runs, []);
  assert.deepEqual(data.skipped, { invalid: 0, unknown: 0, total: 0 });
  assert.equal(fs.existsSync(path.join(t.dir, "state", "workmux", "runs.jsonl")), false);
  assert.equal(fs.existsSync(path.join(t.dir, "state", "workmux", "run-events.jsonl")), false);
  assert.equal(fs.existsSync(path.join(t.dir, "state", "dotagents", "run-facts.jsonl")), false);
});

test("fleet-route runs --by computes group metrics, exclusions, chains, and --min-n", () => {
  const t = setup();
  const baseMs = Date.parse("2026-01-10T10:00:00Z");
  const at = (offsetHours) => new Date(baseMs + offsetHours * 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  const unix = (offsetHours) => Math.floor((baseMs + offsetHours * 3600_000) / 1000);

  const ids = {
    s1: "6b1f0a00-0000000000000401",
    s2Root: "6b1f0a00-0000000000000402",
    s2Child: "6b1f0a00-0000000000000403",
    s3Fail: "6b1f0a00-0000000000000404",
    s4Report: "6b1f0a00-0000000000000405",
    s5Hand: "6b1f0a00-0000000000000406",
    s6Dead: "6b1f0a00-0000000000000407",
    s7NoOutcome: "6b1f0a00-0000000000000408",
    openRun: "6b1f0a00-0000000000000409",
    agy1: "6b1f0a00-0000000000000410",
    agy2: "6b1f0a00-0000000000000411",
  };

  const files = writeRunData(t, {
    headers: [
      { id: ids.s1, harness: "claude-code", model: "sonnet", agent: "developer", started_at: unix(0), ended_at: unix(1) },
      { id: ids.s2Root, harness: "claude-code", model: "sonnet", agent: "developer", started_at: unix(2), ended_at: unix(3) },
      { id: ids.s2Child, parent_run_id: ids.s2Root, harness: "copilot", model: "auto", agent: "developer", started_at: unix(3), ended_at: unix(5) },
      { id: ids.s3Fail, harness: "claude-code", model: "sonnet", agent: "developer", started_at: unix(6), ended_at: unix(8) },
      { id: ids.s4Report, harness: "claude-code", model: "sonnet", agent: "reviewer", started_at: unix(9), ended_at: unix(10) },
      { id: ids.s5Hand, harness: "claude-code", model: "sonnet", agent: "developer", started_at: unix(11), ended_at: unix(12) },
      { id: ids.s6Dead, harness: "claude-code", model: "sonnet", agent: "developer", started_at: unix(13), ended_at: unix(14) },
      { id: ids.s7NoOutcome, harness: "claude-code", model: "sonnet", agent: "developer", started_at: unix(15), ended_at: unix(16) },
      { id: ids.openRun, harness: "claude-code", model: "sonnet", agent: "developer", started_at: unix(17) },
      { id: ids.agy1, harness: "agy", model: "gemini", agent: "developer", started_at: unix(18), ended_at: unix(19) },
      { id: ids.agy2, harness: "agy", model: "gemini", agent: "developer", started_at: unix(20), ended_at: unix(21) },
    ],
    events: [
      { schema_version: 1, run_id: ids.s1, at: at(0), type: "status", from: null, to: "working" },
      { schema_version: 1, run_id: ids.s1, at: at(0.5), type: "status", from: "working", to: "waiting" },
      { schema_version: 1, run_id: ids.s1, at: at(1), type: "status", from: "waiting", to: "done" },
      { schema_version: 1, run_id: ids.s3Fail, at: at(6), type: "status", from: null, to: "working" },
      { schema_version: 1, run_id: ids.s3Fail, at: at(8), type: "status", from: "working", to: "done" },
    ],
    facts: [
      { schema_version: 1, run_id: ids.s1, at: at(0), type: "start", agent: "developer", harness: "claude-code", model: "sonnet", kind: "feature" },
      { schema_version: 1, run_id: ids.s1, at: at(0.5), type: "intervention", kind: "send", actor: "orchestrator", text_bytes: 10 },
      { schema_version: 1, run_id: ids.s1, at: at(1), type: "outcome", stop_reason: "merged", pr: 1, pr_state: "merged", ci: "pass", spawn_to_merge_seconds: 100, ended_at: at(1) },
      { schema_version: 1, run_id: ids.s1, at: at(1), type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 100, output: 0, cache_read: 0, cache_write: 0, cost_usd: 1.0, sessions: 1 }] },

      { schema_version: 1, run_id: ids.s2Root, at: at(2), type: "start", agent: "developer", harness: "claude-code", model: "sonnet", kind: "feature" },
      { schema_version: 1, run_id: ids.s2Root, at: at(3), type: "handoff", from_harness: "claude-code", from_model: "sonnet", to_harness: "copilot", to_model: "auto", why: "quota", patch_path: null, files_carried: 1 },
      { schema_version: 1, run_id: ids.s2Root, at: at(3), type: "outcome", stop_reason: "handoff", pr: null, pr_state: null, ended_at: at(3) },
      { schema_version: 1, run_id: ids.s2Root, at: at(3), type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 200, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0.5, sessions: 1 }] },

      { schema_version: 1, run_id: ids.s2Child, at: at(3), type: "start", agent: "developer", harness: "copilot", model: "auto", parent_run_id: ids.s2Root, root_run_id: ids.s2Root },
      { schema_version: 1, run_id: ids.s2Child, at: at(4), type: "intervention", kind: "continue", actor: "auto" },
      { schema_version: 1, run_id: ids.s2Child, at: at(5), type: "outcome", stop_reason: "merged", pr: 2, pr_state: "merged", ci: "pass", spawn_to_merge_seconds: 200, ended_at: at(5) },
      { schema_version: 1, run_id: ids.s2Child, at: at(5), type: "cost", scope: "run", entries: [{ harness: "copilot", model: "auto", subagent: null, input: 300, output: 0, cache_read: 0, cache_write: 0, cost_usd: 1.5, sessions: 1 }] },

      { schema_version: 1, run_id: ids.s3Fail, at: at(6), type: "start", agent: "developer", harness: "claude-code", model: "sonnet", kind: "feature" },
      { schema_version: 1, run_id: ids.s3Fail, at: at(8), type: "outcome", stop_reason: "closed", pr: 3, pr_state: "closed", ci: "fail", spawn_to_merge_seconds: 300, ended_at: at(8) },
      { schema_version: 1, run_id: ids.s3Fail, at: at(8), type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 400, output: 0, cache_read: 0, cache_write: 0, cost_usd: 2.0, sessions: 1 }] },

      { schema_version: 1, run_id: ids.s4Report, at: at(9), type: "start", agent: "reviewer", harness: "claude-code", model: "sonnet", kind: "report" },
      { schema_version: 1, run_id: ids.s4Report, at: at(10), type: "outcome", stop_reason: "report-saved", pr: null, pr_state: null, spawn_to_merge_seconds: 400, ended_at: at(10) },
      { schema_version: 1, run_id: ids.s4Report, at: at(10), type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 600, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0.5, sessions: 1 }] },

      { schema_version: 1, run_id: ids.s5Hand, at: at(12), type: "outcome", stop_reason: "merged", pr: 5, pr_state: "merged", ci: "pass", spawn_to_merge_seconds: 500, ended_at: at(12) },
      { schema_version: 1, run_id: ids.s5Hand, at: at(12), type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 700, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0.5, sessions: 1 }] },

      { schema_version: 1, run_id: ids.s6Dead, at: at(13), type: "start", agent: "developer", harness: "claude-code", model: "sonnet", kind: "feature" },
      { schema_version: 1, run_id: ids.s6Dead, at: at(14), type: "outcome", stop_reason: "dead-spawn", pr: null, pr_state: null, spawn_to_merge_seconds: 600, ended_at: at(14) },

      { schema_version: 1, run_id: ids.s7NoOutcome, at: at(15), type: "start", agent: "developer", harness: "claude-code", model: "sonnet", kind: "feature" },

      { schema_version: 1, run_id: ids.agy1, at: at(18), type: "start", agent: "developer", harness: "agy", model: "gemini" },
      { schema_version: 1, run_id: ids.agy1, at: at(19), type: "outcome", stop_reason: "merged", pr: 10, pr_state: "merged", ci: "pass", ended_at: at(19) },
      { schema_version: 1, run_id: ids.agy2, at: at(20), type: "start", agent: "developer", harness: "agy", model: "gemini" },
      { schema_version: 1, run_id: ids.agy2, at: at(21), type: "outcome", stop_reason: "abandoned", pr: null, pr_state: null, ended_at: at(21) },
    ],
  });

  const before = snapshotFiles(files);
  const res = t.run("runs", "--by", "harness,model", "--json");
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  assert.equal(data.schema_version, 1);
  assert.deepEqual(data.by, ["harness", "model"]);
  assert.equal(data.min_n, 5);
  assert.deepEqual(data.summary, {
    from: at(0),
    to: at(20),
    total_runs: 9,
    missing_outcome: 1,
    missing_cost: 4,
  });

  assert.equal(data.groups.length, 2);
  const sonnet = data.groups[0];
  assert.equal(sonnet.group, "claude-code / sonnet");
  assert.equal(sonnet.runs, 7);
  assert.equal(sonnet.too_few_runs, false);
  assert.deepEqual(sonnet.excluded, { report: 1, hand_spawned: 1, dead_spawn: 1 });
  assert.equal(sonnet.eligible_for_success, 3);
  assert.equal(sonnet.successes, 2);
  assert.equal(sonnet.success_rate, 0.6667);
  assert.equal(sonnet.merged_prs, 3);
  assert.equal(sonnet.cycle_median_seconds, 500);
  assert.equal(sonnet.cycle_p90_seconds, 3800);
  assert.equal(sonnet.cost_median_usd, 1);
  assert.equal(sonnet.cost_per_merged_pr_usd, 2);
  assert.equal(sonnet.tokens_median, 500);
  assert.equal(sonnet.interventions_per_run, 0.2857);
  assert.equal(sonnet.handoffs_per_run, 0.1429);
  assert.equal(sonnet.waiting_share, 0.1667);

  const agy = data.groups[1];
  assert.equal(agy.group, "agy / gemini");
  assert.equal(agy.runs, 2);
  assert.equal(agy.too_few_runs, true);
  assert.equal(agy.success_rate, null);
  assert.equal(agy.cycle_median_seconds, null);
  assert.equal(agy.cost_median_usd, null);

  const textRes = t.run("runs", "--by", "harness,model");
  assert.equal(textRes.code, 0, textRes.err);
  assert.match(textRes.out, /Summary: 2026-01-10T10:00Z to 2026-01-11T06:00Z \| total runs: 9 \| missing outcome: 1 \| missing cost: 4/);
  assert.match(textRes.out, /GROUP\s+RUNS\s+REPORT\s+HAND\s+DEAD\s+SUCCESS\s+CYCLE MED\s+CYCLE P90\s+COST MED\s+\$\/MERGED\s+TOK MED\s+INT\/RUN\s+HO\/RUN\s+WAIT%/);
  assert.match(textRes.out, /claude-code \/ sonnet\s+7\s+1\s+1\s+1\s+67%\s+8m20s\s+1h3m\s+\$1\.00\s+\$2\.00\s+500\s+0\.29\s+0\.14\s+17%/);
  assert.match(textRes.out, /agy \/ gemini\s+2\s+0\s+0\s+0\s+too few runs/);

  const min2 = JSON.parse(t.run("runs", "--by", "harness,model", "--min-n", "2", "--json").out);
  assert.equal(min2.min_n, 2);
  assert.equal(min2.groups[1].too_few_runs, false);
  assert.equal(min2.groups[1].success_rate, 0.5);

  const badBy = t.run("runs", "--by", "bogus");
  assert.notEqual(badBy.code, 0);
  const missingBy = t.run("runs", "--by");
  assert.notEqual(missingBy.code, 0);
  const badMin = t.run("runs", "--by", "harness", "--min-n", "0");
  assert.notEqual(badMin.code, 0);

  assert.deepEqual(snapshotFiles(files), before, "fleet-route runs --by must be read-only");
});

test("fleet-route runs --by config groups by commit and workmux version in time order", () => {
  const t = setup();
  const c1 = "6b1f0a00-0000000000000501";
  const c2 = "6b1f0a00-0000000000000502";
  const c3 = "6b1f0a00-0000000000000503";
  const c4 = "6b1f0a00-0000000000000504";

  writeRunData(t, {
    headers: [
      { id: c1, workmux_version: "0.1.100", started_at: Date.parse("2026-01-01T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-01T11:00:00Z") / 1000 },
      { id: c2, workmux_version: "0.1.100", started_at: Date.parse("2026-01-05T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-05T11:00:00Z") / 1000 },
      { id: c3, workmux_version: "0.1.200", started_at: Date.parse("2026-01-06T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-06T11:00:00Z") / 1000 },
      { id: c4, workmux_version: "0.1.200", started_at: Date.parse("2026-01-07T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-07T11:00:00Z") / 1000 },
    ],
    facts: [
      { schema_version: 1, run_id: c1, at: "2026-01-01T10:00:00Z", type: "start", harness: "claude-code", model: "sonnet", config: { commit: "aaaaaaa111", workmux_version: "workmux 0.1.100" } },
      { schema_version: 1, run_id: c2, at: "2026-01-05T10:00:00Z", type: "start", harness: "claude-code", model: "sonnet", config: { commit: "bbbbbbb222", workmux_version: "workmux 0.1.100" } },
      { schema_version: 1, run_id: c3, at: "2026-01-06T10:00:00Z", type: "start", harness: "claude-code", model: "sonnet", config: { commit: "bbbbbbb222", workmux_version: "workmux 0.1.200" } },
      { schema_version: 1, run_id: c4, at: "2026-01-07T10:00:00Z", type: "start", harness: "claude-code", model: "sonnet", config: { commit: "bbbbbbb222", workmux_version: "0.1.200" } },
    ],
  });

  const res = t.run("runs", "--by", "config", "--json");
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  assert.deepEqual(data.groups.map((g) => [g.group, g.runs]), [
    ["aaaaaaa (0.1.100)", 1],
    ["bbbbbbb (0.1.100)", 1],
    ["bbbbbbb (0.1.200)", 2],
  ]);
});

const FAKE_SESSIONS_SCRIPT = `
const fs = require("fs");
const args = process.argv.slice(2);
if (process.env.FAKE_TOKTOP_LOG) fs.appendFileSync(process.env.FAKE_TOKTOP_LOG, JSON.stringify(args) + "\\n");
const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_TOKTOP_SESSIONS_CFG, "utf8"));
if (args[0] === "cost" && args[1] === "--help") {
  process.stdout.write("Usage: toktop cost --window <w>\\n");
  process.exit(0);
}
if (args[0] === "cost") {
  process.stdout.write(JSON.stringify({ schema_version: 1, entries: [] }));
  process.exit(0);
}
if (args[0] === "sessions" && args[1] === "--help") {
  if (cfg.failHelp) process.exit(1);
  process.stdout.write(cfg.cwd ? "Usage: toktop sessions --cwd <PATH> --json\\n" : "Usage: toktop sessions --project <PROJECT>\\n");
  process.exit(0);
}
if (args[0] === "sessions") {
  if (cfg.failSessions) process.exit(2);
  if (cfg.rawStdout !== undefined) {
    process.stdout.write(cfg.rawStdout);
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ schema_version: 1, entries: cfg.entries || [] }));
  process.exit(0);
}
process.exit(1);
`;

test("cleanup records sessions row with missing when toktop lacks --cwd or fails, without blocking cleanup", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  installFakeCostToktop(t, FAKE_SESSIONS_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-sessions.json");
  t.env.FAKE_TOKTOP_SESSIONS_CFG = cfgPath;
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));

  const wNoCwd = worker("w-sess-nocwd", "claude-code", "sonnet", {
    repo, path: path.join(t.dir, "missing-nocwd"), branch: "feat/24-nocwd",
    runId: "6b1f0a00-0000000000000201", spawnedAt: "2026-01-15T10:00:00Z",
  });
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-sess-nocwd": wNoCwd } }));
  fs.writeFileSync(cfgPath, JSON.stringify({ cwd: false, entries: [] }));
  assert.equal(t.run("cleanup", "--kill").code, 0);
  const noCwdRow = facts(t).find((row) => row.type === "sessions" && row.run_id === wNoCwd.runId);
  assert.equal(noCwdRow.entries, null);
  assert.deepEqual(noCwdRow.missing, ["sessions"]);

  const wFail = worker("w-sess-fail", "claude-code", "sonnet", {
    repo, path: path.join(t.dir, "missing-fail"), branch: "feat/24-fail",
    runId: "6b1f0a00-0000000000000202", spawnedAt: "2026-01-15T10:00:00Z",
  });
  const binFail = path.join(t.dir, "toktop-fail-bin", "toktop");
  fs.mkdirSync(path.dirname(binFail), { recursive: true });
  fs.writeFileSync(binFail, `#!/usr/bin/env node\n${FAKE_SESSIONS_SCRIPT}\n`, { mode: 0o755 });
  t.env.FLEET_ROUTE_TOKTOP = binFail;
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-sess-fail": wFail } }));
  fs.writeFileSync(cfgPath, JSON.stringify({ cwd: true, failSessions: true }));
  assert.equal(t.run("cleanup", "--kill").code, 0);
  const failRow = facts(t).find((row) => row.type === "sessions" && row.run_id === wFail.runId);
  assert.equal(failRow.entries, null);
  assert.deepEqual(failRow.missing, ["sessions"]);

  const wBadJson = worker("w-sess-bad", "claude-code", "sonnet", {
    repo, path: path.join(t.dir, "missing-bad"), branch: "feat/24-bad",
    runId: "6b1f0a00-0000000000000203", spawnedAt: "2026-01-15T10:00:00Z",
  });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-sess-bad": wBadJson } }));
  fs.writeFileSync(cfgPath, JSON.stringify({ cwd: true, rawStdout: "not-json" }));
  assert.equal(t.run("cleanup", "--kill").code, 0);
  const badRow = facts(t).find((row) => row.type === "sessions" && row.run_id === wBadJson.runId);
  assert.equal(badRow.entries, null);
  assert.deepEqual(badRow.missing, ["sessions"]);
});

test("cleanup filters sessions by harness and time range and strips extra fields", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  installFakeCostToktop(t, FAKE_SESSIONS_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-sessions.json");
  t.env.FAKE_TOKTOP_SESSIONS_CFG = cfgPath;
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const wt = path.join(t.dir, "missing-handoff");

  const parent = worker("w-sess-p", "claude-code", "sonnet", {
    repo, path: wt, branch: "feat/24-chain",
    runId: "6b1f0a00-0000000000000210", spawnedAt: "2026-01-15T10:00:00Z",
  });
  const child = worker("w-sess-c", "agy", "gemini-helium-high", {
    repo, path: wt, branch: "feat/24-chain",
    runId: "6b1f0a00-0000000000000211", spawnedAt: "2026-01-15T10:30:00Z",
  });

  const sessions = [
    {
      harness: "claude-code",
      session_id: "sess-parent",
      transcript_path: "/tmp/claude-parent.jsonl",
      first_at: "2026-01-15T10:05:00Z",
      last_at: "2026-01-15T10:25:00Z",
      prompt_text: `LEAK ${SECRET}`,
      content: "must not be recorded",
    },
    {
      harness: "claude-code",
      session_id: "sess-before",
      transcript_path: "/tmp/claude-before.jsonl",
      first_at: "2026-01-15T08:00:00Z",
      last_at: "2026-01-15T09:00:00Z",
    },
    {
      harness: "agy",
      session_id: "sess-child",
      transcript_path: "/tmp/agy-child",
      first_at: "2026-01-15T10:31:00Z",
      last_at: "2026-01-15T10:50:00Z",
    },
    {
      harness: "opencode",
      session_id: "sess-other",
      transcript_path: null,
      first_at: "2026-01-15T10:35:00Z",
      last_at: "2026-01-15T10:40:00Z",
    },
  ];
  fs.writeFileSync(cfgPath, JSON.stringify({ cwd: true, entries: sessions }));
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-sess-p": parent, "proj:w-sess-c": child } }));

  assert.equal(t.run("cleanup", "--kill").code, 0);
  const raw = fs.readFileSync(factsFile(t), "utf8");
  assert.ok(!raw.includes(SECRET));
  assert.ok(!raw.includes("must not be recorded"));
  assert.ok(!raw.includes("prompt_text"));

  const rows = facts(t).filter((r) => r.type === "sessions");
  const parentRow = rows.find((r) => r.run_id === parent.runId);
  const childRow = rows.find((r) => r.run_id === child.runId);
  assert.deepEqual(parentRow.entries.map((e) => e.session_id), ["sess-parent"]);
  assert.deepEqual(childRow.entries.map((e) => e.session_id), ["sess-child"]);
  assert.deepEqual(Object.keys(parentRow.entries[0]).sort(), ["first_at", "harness", "last_at", "session_id", "transcript_path"]);
});

test("cleanup truncates oversized sessions rows keeping latest last_at first within 4096 bytes", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  installFakeCostToktop(t, FAKE_SESSIONS_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-sessions.json");
  t.env.FAKE_TOKTOP_SESSIONS_CFG = cfgPath;
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const wBig = worker("w-big-sess", "claude-code", "sonnet", {
    repo, path: path.join(t.dir, "missing-big-sess"), branch: "feat/24-big",
    runId: "6b1f0a00-0000000000000220", spawnedAt: "2026-01-15T10:00:00Z",
  });
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, workers: { "proj:w-big-sess": wBig } }));
  const entries = Array.from({ length: 40 }, (_, i) => ({
    harness: "claude-code",
    session_id: `sess-${String(i).padStart(2, "0")}`,
    transcript_path: `/tmp/${"a".repeat(60)}/sess-${String(i).padStart(2, "0")}.jsonl`,
    first_at: "2026-01-15T10:00:00Z",
    last_at: `2026-01-15T10:${String(i).padStart(2, "0")}:00Z`,
  }));
  fs.writeFileSync(cfgPath, JSON.stringify({ cwd: true, entries }));

  assert.equal(t.run("cleanup", "--kill").code, 0);
  const line = fs.readFileSync(factsFile(t), "utf8").split("\n").find((l) => l.includes('"type":"sessions"'));
  assert.ok(Buffer.byteLength(`${line}\n`) <= 4096);
  const sessRow = JSON.parse(line);
  assert.equal(sessRow.truncated, true);
  assert.equal(sessRow.entries[0].session_id, "sess-39");
});

test("refresh does not overwrite existing sessions entries with missing", () => {
  const t = setup({ agents: [], list: [] }, { gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  const wRefresh = worker("w-sess-refresh", "claude-code", "sonnet", {
    repo, path: path.join(t.dir, "missing-sess-refresh"), branch: "feat/24-refresh",
    runId: "6b1f0a00-0000000000000230", spawnedAt: "2026-01-15T10:00:00Z",
  });
  fs.mkdirSync(path.dirname(factsFile(t)), { recursive: true });
  fs.writeFileSync(factsFile(t), [
    JSON.stringify({
      schema_version: 1, run_id: wRefresh.runId, at: "2026-01-15T10:00:00Z", type: "start",
      repo, branch: wRefresh.branch, harness: "claude-code", worktree_path: wRefresh.path,
    }),
    JSON.stringify({
      schema_version: 1, run_id: wRefresh.runId, at: "2026-01-15T10:30:00Z", type: "sessions",
      entries: [{
        harness: "claude-code", session_id: "sess-keep", transcript_path: "/tmp/keep.jsonl",
        first_at: "2026-01-15T10:05:00Z", last_at: "2026-01-15T10:25:00Z",
      }],
    }),
    JSON.stringify({
      schema_version: 1, run_id: wRefresh.runId, at: "2026-01-15T10:30:00Z", type: "outcome",
      stop_reason: "unknown", pr: 31, pr_state: "open", ended_at: "2026-01-15T10:30:00Z",
    }),
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(t.dir, "gh.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [{
      number: 31, state: "MERGED", headRefName: wRefresh.branch, headRefOid: "r31",
      createdAt: "2026-01-15T10:05:00Z", mergedAt: "2026-01-15T11:00:00Z", closedAt: "2026-01-15T11:00:00Z",
      reviewDecision: null, mergeCommit: { oid: "m31" }, statusCheckRollup: [], commits: [], files: [],
    }],
  }));
  t.env.FLEET_ROUTE_TOKTOP = "off";
  assert.equal(t.run("cleanup", "--kill").code, 0);
  const refreshSessions = facts(t).filter((row) => row.type === "sessions" && row.run_id === wRefresh.runId);
  assert.equal(refreshSessions.length, 1, "refresh must not append missing sessions over existing entries");
  assert.equal(refreshSessions[0].entries[0].session_id, "sess-keep");
});

test("fleet-route runs --run <id> prints transcript paths and marks deleted files", () => {
  const t = setup();
  const runId = "6b1f0a00-0000000000000240";
  const presentPath = path.join(t.dir, "present.jsonl");
  const deletedPath = path.join(t.dir, "deleted.jsonl");
  fs.writeFileSync(presentPath, "{}\n");
  fs.mkdirSync(path.dirname(factsFile(t)), { recursive: true });
  fs.writeFileSync(factsFile(t), [
    JSON.stringify({
      schema_version: 1, run_id: runId, at: "2026-01-15T11:00:00Z", type: "sessions",
      entries: [
        {
          harness: "claude-code", session_id: "sess-live", transcript_path: presentPath,
          first_at: "2026-01-15T10:00:00Z", last_at: "2026-01-15T10:30:00Z",
        },
        {
          harness: "claude-code", session_id: "sess-gone", transcript_path: deletedPath,
          first_at: "2026-01-15T10:31:00Z", last_at: "2026-01-15T10:59:00Z",
        },
        {
          harness: "opencode", session_id: "sess-null", transcript_path: null,
          first_at: "2026-01-15T10:40:00Z", last_at: "2026-01-15T10:45:00Z",
        },
      ],
    }),
  ].join("\n") + "\n");

  const r = t.run("runs", "--run", runId);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /Transcripts:/);
  assert.ok(r.out.includes(presentPath));
  assert.ok(!r.out.includes(`${presentPath} (missing)`));
  assert.ok(r.out.includes(`${deletedPath} (missing)`));
  assert.match(r.out, /sess-null\s+\(none\)/);

  const missingRun = t.run("runs", "--run", "6b1f0a00-0000000000000999");
  assert.equal(missingRun.code, 0);
  assert.match(missingRun.out, /No rows found for run 6b1f0a00-0000000000000999/);
});

const FAKE_OVERHEAD_TOKTOP_SCRIPT = `
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TOKTOP_LOG, JSON.stringify(args) + "\\n");
const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_TOKTOP_COST_CFG, "utf8"));
if (args[0] === "cost" && args[1] === "--help") {
  if (cfg.failHelp) process.exit(1);
  process.stdout.write(cfg.range ? "Usage: toktop cost --since <ts> --until <ts> --window <w>\\n" : "Usage: toktop cost --window <w>\\n");
  process.exit(0);
}
if (args[0] === "cost") {
  if (cfg.failCost) process.exit(2);
  const cwdIdx = args.indexOf("--cwd");
  const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : null;
  const entries = (cfg.byCwd && cfg.byCwd[cwd]) || [];
  process.stdout.write(JSON.stringify({ schema_version: 1, entries }));
  process.exit(0);
}
process.exit(1);
`;

test("fleet-route runs --by shows orchestrator overhead line and separate JSON object", () => {
  const t = setup();
  installFakeCostToktop(t, FAKE_OVERHEAD_TOKTOP_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-overhead.json");
  const logPath = path.join(t.dir, "toktop-overhead.log");
  t.env.FAKE_TOKTOP_COST_CFG = cfgPath;
  t.env.FAKE_TOKTOP_LOG = logPath;

  const orchA = path.join(t.dir, "orch-a");
  const orchB = path.join(t.dir, "orch-b");
  const wt1 = path.join(t.dir, "wt-1");
  const wt2 = path.join(t.dir, "wt-2");
  const r1 = "6b1f0a00-0000000000000601";
  const r2 = "6b1f0a00-0000000000000602";
  const r2Child = "6b1f0a00-0000000000000603";

  const files = writeRunData(t, {
    headers: [
      { id: r1, worktree_path: wt1, started_at: Date.parse("2026-01-10T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-10T11:00:00Z") / 1000 },
      { id: r2, worktree_path: wt2, started_at: Date.parse("2026-01-10T12:00:00Z") / 1000, ended_at: Date.parse("2026-01-10T13:00:00Z") / 1000 },
      { id: r2Child, parent_run_id: r2, worktree_path: wt2, started_at: Date.parse("2026-01-10T13:00:00Z") / 1000, ended_at: Date.parse("2026-01-10T14:00:00Z") / 1000 },
    ],
    facts: [
      { schema_version: 1, run_id: r1, at: "2026-01-10T10:00:00Z", type: "start", harness: "claude-code", model: "sonnet", worktree_path: wt1, spawn_cwd: orchA },
      { schema_version: 1, run_id: r1, at: "2026-01-10T11:00:00Z", type: "outcome", stop_reason: "merged", pr: 1, pr_state: "merged", ci: "pass", ended_at: "2026-01-10T11:00:00Z" },
      { schema_version: 1, run_id: r1, at: "2026-01-10T11:00:00Z", type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 1000, output: 0, cache_read: 0, cache_write: 0, cost_usd: 2.0, sessions: 1 }] },

      { schema_version: 1, run_id: r2, at: "2026-01-10T12:00:00Z", type: "start", harness: "claude-code", model: "sonnet", worktree_path: wt2, spawn_cwd: orchA },
      { schema_version: 1, run_id: r2, at: "2026-01-10T13:00:00Z", type: "outcome", stop_reason: "handoff", pr: null, pr_state: null, ended_at: "2026-01-10T13:00:00Z" },
      { schema_version: 1, run_id: r2, at: "2026-01-10T13:00:00Z", type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 500, output: 0, cache_read: 0, cache_write: 0, cost_usd: 1.0, sessions: 1 }] },

      { schema_version: 1, run_id: r2Child, at: "2026-01-10T13:00:00Z", type: "start", harness: "claude-code", model: "sonnet", worktree_path: wt2, spawn_cwd: orchB, parent_run_id: r2, root_run_id: r2 },
      { schema_version: 1, run_id: r2Child, at: "2026-01-10T14:00:00Z", type: "outcome", stop_reason: "merged", pr: 2, pr_state: "merged", ci: "pass", ended_at: "2026-01-10T14:00:00Z" },
      { schema_version: 1, run_id: r2Child, at: "2026-01-10T14:00:00Z", type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 500, output: 0, cache_read: 0, cache_write: 0, cost_usd: 1.0, sessions: 1 }] },
    ],
  });

  fs.writeFileSync(cfgPath, JSON.stringify({
    range: true,
    byCwd: {
      [orchA]: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 300, output: 100, cache_read: 50, cache_write: 50, cost_usd: 0.75, sessions: 1 }],
      [orchB]: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 200, output: 50, cache_read: 0, cache_write: 0, cost_usd: 0.25, sessions: 1 }],
    },
  }));
  fs.writeFileSync(logPath, "");

  const before = snapshotFiles(files);
  const res = t.run("runs", "--by", "harness", "--json");
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);

  assert.deepEqual(data.orchestrator_overhead, {
    available: true,
    cwds: [orchA, orchB],
    excluded_cwds: [],
    scope: "run",
    tokens: 750,
    cost_usd: 1,
    worker_cost_usd: 4,
    pct_of_worker_cost: 25,
  });
  assert.equal(data.summary.total_runs, 2);
  assert.equal(data.groups.length, 1);
  assert.equal(data.groups[0].runs, 2);
  assert.equal("orchestrator_overhead" in data.summary, false);
  assert.equal("orchestrator_overhead" in data.groups[0], false);

  const calls = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const costCalls = calls.filter((a) => a[0] === "cost" && a[1] === "--cwd");
  assert.equal(costCalls.length, 2);
  assert.deepEqual(costCalls[0], ["cost", "--cwd", orchA, "--json", "--offline", "--since", "2026-01-10T10:00:00Z", "--until", "2026-01-10T14:00:00Z"]);
  assert.deepEqual(costCalls[1], ["cost", "--cwd", orchB, "--json", "--offline", "--since", "2026-01-10T10:00:00Z", "--until", "2026-01-10T14:00:00Z"]);

  const textRes = t.run("runs", "--by", "harness");
  assert.equal(textRes.code, 0, textRes.err);
  assert.match(textRes.out, /^orchestrator overhead: 750 tokens, \$1\.00 \(25% of worker cost\)$/m);
  assert.deepEqual(snapshotFiles(files), before, "fleet-route runs --by must be read-only");
});

test("fleet-route runs --by excludes orchestrator cwd that is also a worker worktree", () => {
  const t = setup();
  installFakeCostToktop(t, FAKE_OVERHEAD_TOKTOP_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-overhead-dedup.json");
  const logPath = path.join(t.dir, "toktop-overhead-dedup.log");
  t.env.FAKE_TOKTOP_COST_CFG = cfgPath;
  t.env.FAKE_TOKTOP_LOG = logPath;

  const orchReal = path.join(t.dir, "orch-real");
  const wt1 = path.join(t.dir, "wt-1");
  const wt2 = path.join(t.dir, "wt-2");
  const r1 = "6b1f0a00-0000000000000701";
  const r2 = "6b1f0a00-0000000000000702";

  writeRunData(t, {
    headers: [
      { id: r1, worktree_path: wt1, started_at: Date.parse("2026-01-10T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-10T11:00:00Z") / 1000 },
      { id: r2, worktree_path: wt2, started_at: Date.parse("2026-01-10T12:00:00Z") / 1000, ended_at: Date.parse("2026-01-10T13:00:00Z") / 1000 },
    ],
    facts: [
      { schema_version: 1, run_id: r1, at: "2026-01-10T10:00:00Z", type: "start", harness: "claude-code", model: "sonnet", worktree_path: wt1, spawn_cwd: wt2 },
      { schema_version: 1, run_id: r1, at: "2026-01-10T11:00:00Z", type: "outcome", stop_reason: "merged", pr: 1, pr_state: "merged", ci: "pass", ended_at: "2026-01-10T11:00:00Z" },
      { schema_version: 1, run_id: r1, at: "2026-01-10T11:00:00Z", type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 100, output: 0, cache_read: 0, cache_write: 0, cost_usd: 2.0, sessions: 1 }] },

      { schema_version: 1, run_id: r2, at: "2026-01-10T12:00:00Z", type: "start", harness: "claude-code", model: "sonnet", worktree_path: wt2, spawn_cwd: orchReal },
      { schema_version: 1, run_id: r2, at: "2026-01-10T13:00:00Z", type: "outcome", stop_reason: "merged", pr: 2, pr_state: "merged", ci: "pass", ended_at: "2026-01-10T13:00:00Z" },
      { schema_version: 1, run_id: r2, at: "2026-01-10T13:00:00Z", type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 100, output: 0, cache_read: 0, cache_write: 0, cost_usd: 2.0, sessions: 1 }] },
    ],
  });

  fs.writeFileSync(cfgPath, JSON.stringify({
    range: false,
    byCwd: {
      [wt2]: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 9999, output: 0, cache_read: 0, cache_write: 0, cost_usd: 99.0, sessions: 1 }],
      [orchReal]: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 400, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0.4, sessions: 1 }],
    },
  }));
  fs.writeFileSync(logPath, "");

  const res = t.run("runs", "--by", "harness", "--json");
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  assert.deepEqual(data.orchestrator_overhead, {
    available: true,
    cwds: [orchReal],
    excluded_cwds: [wt2],
    scope: "worktree",
    tokens: 400,
    cost_usd: 0.4,
    worker_cost_usd: 4,
    pct_of_worker_cost: 10,
  });

  const calls = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const costCalls = calls.filter((a) => a[0] === "cost" && a[1] === "--cwd");
  assert.deepEqual(costCalls, [["cost", "--cwd", orchReal, "--json", "--offline", "--window", "all"]]);
});

test("fleet-route runs --by prints 'not available' when toktop is missing or fails", () => {
  const t = setup();
  const orch = path.join(t.dir, "orch-miss");
  const wt = path.join(t.dir, "wt-miss");
  const r1 = "6b1f0a00-0000000000000801";

  writeRunData(t, {
    headers: [
      { id: r1, worktree_path: wt, started_at: Date.parse("2026-01-10T10:00:00Z") / 1000, ended_at: Date.parse("2026-01-10T11:00:00Z") / 1000 },
    ],
    facts: [
      { schema_version: 1, run_id: r1, at: "2026-01-10T10:00:00Z", type: "start", harness: "claude-code", model: "sonnet", worktree_path: wt, spawn_cwd: orch },
      { schema_version: 1, run_id: r1, at: "2026-01-10T11:00:00Z", type: "outcome", stop_reason: "merged", pr: 1, pr_state: "merged", ci: "pass", ended_at: "2026-01-10T11:00:00Z" },
      { schema_version: 1, run_id: r1, at: "2026-01-10T11:00:00Z", type: "cost", scope: "run", entries: [{ harness: "claude-code", model: "sonnet", subagent: null, input: 100, output: 0, cache_read: 0, cache_write: 0, cost_usd: 1.0, sessions: 1 }] },
    ],
  });

  t.env.FLEET_ROUTE_TOKTOP = path.join(t.dir, "missing", "toktop");
  const missingText = t.run("runs", "--by", "harness");
  assert.equal(missingText.code, 0, missingText.err);
  assert.match(missingText.out, /Summary: 2026-01-10T10:00Z to 2026-01-10T10:00Z \| total runs: 1/);
  assert.match(missingText.out, /^orchestrator overhead: not available$/m);

  const missingJson = JSON.parse(t.run("runs", "--by", "harness", "--json").out);
  assert.deepEqual(missingJson.orchestrator_overhead, {
    available: false,
    cwds: [orch],
    excluded_cwds: [],
    scope: null,
    tokens: null,
    cost_usd: null,
    worker_cost_usd: 1,
    pct_of_worker_cost: null,
  });

  installFakeCostToktop(t, FAKE_OVERHEAD_TOKTOP_SCRIPT);
  const cfgPath = path.join(t.dir, "toktop-fail.json");
  t.env.FAKE_TOKTOP_COST_CFG = cfgPath;
  t.env.FAKE_TOKTOP_LOG = path.join(t.dir, "toktop-fail.log");
  fs.writeFileSync(cfgPath, JSON.stringify({ range: true, failCost: true }));

  const failText = t.run("runs", "--by", "harness");
  assert.equal(failText.code, 0, failText.err);
  assert.match(failText.out, /^orchestrator overhead: not available$/m);
  assert.equal(JSON.parse(t.run("runs", "--by", "harness", "--json").out).orchestrator_overhead.available, false);
});

const ROUTING = { hard_label: "hard", escalate_after_failed_reviews: 2 };

test("resolveImplRole picks hard for the label or enough failed reviews and leaves other roles alone", () => {
  const cases = [
    ["developer", [], 0, "implement", "standard", false, "default"],
    ["implement", ["story"], 1, "implement", "standard", false, "default"],
    ["developer", ["hard"], 0, "hard", "hard", false, "label"],
    ["developer", [], 2, "hard", "hard", true, "review-failures"],
    ["hard", [], 0, "hard", "hard", false, "role"],
    ["light", ["hard"], 5, "light", "light", false, "role"],
    ["review", ["hard"], 5, "review", null, false, "role"],
  ];
  for (const [requestedRole, labels, priorFailedReviews, role, difficulty, escalated, reason] of cases) {
    assert.deepEqual(resolveImplRole({ requestedRole, labels, priorFailedReviews, routing: ROUTING }),
      { role, difficulty, escalated, reason }, `${requestedRole} ${labels} ${priorFailedReviews}`);
  }
});

const reviewedRun = (id, repo, { model = "sonnet", branch = "feat/3-story", rounds = ["blockers", "blockers"], commit = "abc" } = {}) => [
  { run_id: id, type: "start", repo, branch, model },
  ...rounds.map((verdict, i) => ({ run_id: id, type: "review", round: i + 1, verdict, commit: `${commit}${i}` })),
];

test("foreman-cycle spawns hard for the label or after 2 failed reviews without Opus on the same issue", () => {
  const dispatched = (labels, rows) => foreman("dispatch", { items: [story(3, { labels })],
    input: { orchestrators: [], in_flight: [] }, facts: (repo) => rows(fs.realpathSync(repo)) }).answer.prompt;
  const hard = /fleet-worker spawn hard <type>\/3-/;
  assert.match(dispatched(["hard"], () => []), hard);
  assert.match(dispatched(["hard"], () => []), /label: hard/);
  assert.match(dispatched([], (repo) => reviewedRun("r1", repo)), hard);
  assert.match(dispatched([], (repo) => reviewedRun("r1", repo)), /2 failed reviews/);
  assert.match(dispatched([], (repo) => ["a", "b"].flatMap((c) => reviewedRun(c, repo, { rounds: ["blockers"], commit: c }))), hard);
  const standard = {
    "one failed review": (repo) => reviewedRun("r1", repo, { rounds: ["blockers", "ready"] }),
    "the same round recorded again": (repo) => ["r1", "r1", "r2"].flatMap((id) => reviewedRun(id, repo, { rounds: ["blockers"] })),
    "another repo": () => reviewedRun("r1", "/elsewhere"),
    "another issue": (repo) => reviewedRun("r1", repo, { branch: "feat/33-story" }),
    "Claude Code Opus": (repo) => reviewedRun("r1", repo, { model: "opus" }),
    "agy Opus": (repo) => reviewedRun("r1", repo, { model: "claude-opus-5-5-medium" }),
  };
  for (const [name, rows] of Object.entries(standard)) {
    assert.match(dispatched([], rows), /fleet-worker spawn developer <type>\/3-/, name);
  }
});

const issueCalls = (t) => t.ghCalls().filter(({ args }) => args[0] === "api" && args[1].includes("/issues/"));

function spawnOn(gh, args, { facts: rows = () => [] } = {}) {
  const t = setup({}, { gh: { tokens: { KKogaa: SECRET }, ...gh } });
  const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
  fs.mkdirSync(path.dirname(factsFile(t)), { recursive: true });
  fs.writeFileSync(factsFile(t), rows(repo).map((r) => `${JSON.stringify(r)}\n`).join(""));
  const r = t.runIn(repo, "spawn", ...args, "--prompt", "x", "--no-sync", "--json");
  return { t, r, repo, worker: r.code === 0 ? JSON.parse(r.out) : null };
}

test("spawn developer reads the issue's labels once and runs a hard story on Opus as the developer agent", () => {
  const { t, r, worker: w } = spawnOn({ issueLabels: ["story", "hard"] }, ["developer", "feat/3-story"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([w.role, w.agent, w.harness, w.model, w.effort], ["hard", "developer", "claude-code", "opus", "high"]);
  assert.match(r.err, /using hard for #3 \(label: hard\)/);
  assert.deepEqual(issueCalls(t).map(({ args }) => args[1]), ["repos/KKogaa/proj/issues/3"]);
});

test("spawn developer escalates after 2 failed reviews and fails open when GitHub does not answer", () => {
  const failed = spawnOn({}, ["developer", "fix/3-again"], { facts: (repo) => reviewedRun("r1", repo) });
  assert.equal(failed.worker.role, "hard");
  assert.match(failed.r.err, /2 failed reviews/);
  const open = spawnOn({}, ["developer", "feat/3-story"]);
  assert.equal(open.r.code, 0, open.r.err);
  assert.equal(open.worker.role, "implement");
});

test("spawn skips the label lookup with --difficulty, another role, --pr or a branch without an issue", () => {
  const gh = { issueLabels: ["hard"], prs: [{ number: 3, headRefName: "feat/x" }] };
  const cases = [
    [["developer", "feat/3-story", "--difficulty", "standard"], "implement"],
    [["developer", "feat/3-story", "--difficulty", "light"], "light"],
    [["developer", "feat/story", "--difficulty", "hard"], "hard"],
    [["light", "feat/3-story"], "light"],
    [["developer", "--pr", "3"], "implement"],
    [["developer", "feat/story"], "implement"],
  ];
  for (const [args, role] of cases) {
    const { t, r, worker: w } = spawnOn(gh, args);
    assert.equal(r.code, 0, r.err);
    assert.equal(w.role, role, args.join(" "));
    assert.deepEqual(issueCalls(t), [], args.join(" "));
  }
  assert.match(spawnOn(gh, ["developer", "feat/3-story", "--difficulty", "huge"]).r.err, /invalid --difficulty huge/);
  assert.match(spawnOn(gh, ["light", "feat/3-story", "--difficulty", "hard"]).r.err, /only applies to developer/);
});

test("handoff keeps a hard worker on hard", () => {
  const { t, worker: w } = spawnOn({}, ["hard", "feat/story"]);
  const plan = JSON.parse(t.run("handoff", w.name, "--json", "--no-sync").out);
  assert.match(plan.spawn, /spawn hard feat\/story-handoff-/);
  assert.equal(plan.to.model, "claude-opus-5-5-high");
});

test("failed reviews on a PR that is still open send the handoff and the next spawn to hard", () => {
  const body = "## Verdict\n**Ready once the blockers are fixed**\n\n<sub>reviewed by the dotagents reviewer</sub>";
  const reviews = ["a", "b"].map((c, i) => ({ state: "COMMENTED", body, submittedAt: iso(i * 1000), commit: { oid: c.repeat(40) } }));
  const prs = [{ number: 7, state: "OPEN", headRefName: "feat/3-story", reviews }];
  const { t, repo, worker: w } = spawnOn({ issueLabels: ["story"], prs }, ["developer", "feat/3-story"]);
  assert.equal(w.role, "implement");
  assert.doesNotMatch(fs.readFileSync(factsFile(t), "utf8"), /"type":"review"/);
  assert.match(JSON.parse(t.run("handoff", w.name, "--json", "--no-sync").out).spawn, /spawn hard /);
  const next = t.runIn(repo, "spawn", "developer", "fix/3-again", "--prompt", "x", "--no-sync", "--json");
  assert.equal(JSON.parse(next.out).role, "hard");
  assert.match(next.err, /2 failed reviews/);
});

const workersConfig = (t, workers) => fs.writeFileSync(path.join(t.env.XDG_CONFIG_HOME, "dotagents", "fleet-models.local.json"),
  JSON.stringify({ roles: PINNED_ROLES, workers: { min_free_gb: 0, ...workers } }));
const addCalls = (t) => t.wmCalls().filter((c) => c.args[0] === "add" && !c.args.includes("--dry-run") && !c.args.includes("--help"));
const agentCmdOf = (call) => call.args[call.args.indexOf("-a") + 1];
const HUGE_GB = 1e9;

test("with workers.tmp_dir set, every harness starts with TMPDIR in its own folder there", () => {
  const t = setup({}, { copilotUsers: [{ host: "h", login: "l" }] });
  const root = path.join(t.dir, "wtmp");
  workersConfig(t, { tmp_dir: root });
  const repo = repoAt(path.join(t.dir, "proj"));
  const skips = ["claude-code", "agy", "agy,claude-code", "agy,claude-code,copilot"];
  const seen = skips.map((skip, i) => {
    const r = t.runIn(repo, "spawn", "developer", `feat/${i}`, "--prompt", "x", "--no-sync", "--skip", skip, "--json");
    assert.equal(r.code, 0, r.err);
    const w = JSON.parse(r.out);
    assert.equal(path.dirname(w.tmpDir), root);
    assert.ok(fs.statSync(w.tmpDir).isDirectory());
    assert.ok(w.tmpDir.length - root.length <= 9, w.tmpDir);
    assert.match(agentCmdOf(addCalls(t)[i]), /^env /);
    assert.ok(agentCmdOf(addCalls(t)[i]).includes(`TMPDIR=${w.tmpDir}`), agentCmdOf(addCalls(t)[i]));
    return w;
  });
  assert.equal(new Set(seen.map((w) => w.harness)).size, 4);
  assert.equal(new Set(seen.map((w) => w.tmpDir)).size, 4);
});

test("without workers.tmp_dir the worker command and record are unchanged", () => {
  const t = setup();
  const repo = repoAt(path.join(t.dir, "proj"));
  const r = t.runIn(repo, "spawn", "developer", "feat/plain", "--prompt", "x", "--no-sync", "--json");
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).tmpDir, undefined);
  assert.equal(agentCmdOf(addCalls(t)[0]), "agy --dangerously-skip-permissions --model gemini-helium-medium");
});

test("a failed workmux add leaves no worker temp folder", () => {
  const t = setup({ addFails: true });
  const root = path.join(t.dir, "wtmp");
  workersConfig(t, { tmp_dir: root });
  const repo = repoAt(path.join(t.dir, "proj"));
  assert.equal(t.runIn(repo, "spawn", "developer", "feat/8", "--prompt", "x", "--no-sync").code, 1);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("handoff gives the new worker its own temp folder", () => {
  const t = setup({ agents: [agent("c1", "claude", "done")] }, { copilotUsers: [{ host: "h", login: "l" }] });
  const root = path.join(t.dir, "wtmp");
  workersConfig(t, { tmp_dir: root });
  const wt = fs.realpathSync(repoAt(path.join(t.dir, "proj"), { branch: "feat/c1" }));
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
    marks: {}, workers: { "proj:c1": worker("c1", "claude-code", "sonnet", { repo: wt, path: wt, branch: "feat/c1" }) },
  }));
  const r = t.run("handoff", "c1", "--json", "--spawn");
  assert.equal(r.code, 0, r.err);
  const [folder] = fs.readdirSync(root);
  assert.ok(agentCmdOf(addCalls(t)[0]).includes(`TMPDIR=${path.join(root, folder)}`));
});

test("low disk space stops spawn and handoff, naming the disk and the free space, and touches nothing", () => {
  const t = setup({ agents: [agent("c1", "claude", "done")] });
  const root = path.join(t.dir, "wtmp");
  workersConfig(t, { tmp_dir: root, min_free_gb: HUGE_GB });
  const wt = fs.realpathSync(repoAt(path.join(t.dir, "proj"), { branch: "feat/c1" }));
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  const stateFile = path.join(t.dir, "state", "dotagents", "fleet-route.json");
  fs.writeFileSync(stateFile, JSON.stringify({
    marks: {}, workers: { "proj:c1": worker("c1", "claude-code", "sonnet", { repo: wt, path: wt, branch: "feat/c1" }) },
  }));
  const before = fs.readFileSync(stateFile, "utf8");
  for (const r of [t.runIn(wt, "spawn", "developer", "feat/9", "--prompt", "x", "--no-sync"), t.run("handoff", "c1", "--spawn")]) {
    assert.equal(r.code, 3, r.err);
    assert.match(r.err, /low disk space: \/tmp has [\d.]+ GB free \(minimum 1000000000 GB\)/);
    assert.ok(r.err.includes(`low disk space: ${root} has`), r.err);
  }
  assert.deepEqual(addCalls(t), []);
  assert.equal(fs.readFileSync(stateFile, "utf8"), before);
  assert.equal(fs.existsSync(root), false);
  assert.equal(fs.existsSync(path.join(t.dir, "state", "dotagents", "handoffs")), false);
});

test("the shipped minimum is 10 GB and worker temp folders are off", () => {
  const shipped = JSON.parse(fs.readFileSync(new URL("../fleet-models.json", import.meta.url), "utf8"));
  assert.deepEqual(shipped.workers, { tmp_dir: null, min_free_gb: 10 });
});

test("diskShortage checks /tmp and the temp folder's disk, and only warns when it cannot read them", (context) => {
  const gb = (free) => () => ({ bavail: free, bsize: 1e9 });
  assert.equal(diskShortage({ minGb: 10, statfs: gb(10) }), null);
  assert.equal(diskShortage({ minGb: 10, statfs: gb(3) }), "low disk space: /tmp has 3.0 GB free (minimum 10 GB)");
  assert.equal(diskShortage({ minGb: 0, statfs: gb(0) }), null);
  const asked = [];
  const statfs = (dir) => (asked.push(dir), { bavail: 1, bsize: 1e9 });
  const missing = path.join(os.tmpdir(), "fleet-absent", "deeper");
  assert.match(diskShortage({ minGb: 10, tmpDir: missing, statfs }), new RegExp(`${missing} has 1.0 GB free`));
  assert.deepEqual(asked, ["/tmp", os.tmpdir()]);
  const warned = context.mock.method(console, "error", () => {});
  assert.equal(diskShortage({ minGb: 10, statfs: () => { throw Object.assign(new Error("no"), { code: "EIO" }); } }), null);
  assert.match(warned.mock.calls[0].arguments[0], /cannot read the free space of \/tmp \(EIO\); continuing/);
});

test("foreman-cycle is idle with the disk as its reason, records no attempt, and dispatches once space is back", () => {
  const items = [story(1)];
  const low = foreman("dispatch", { items, config: (m) => { m.workers.min_free_gb = HUGE_GB; } });
  assert.equal(low.code, 0, low.err);
  assert.equal(low.answer.action, "idle");
  assert.match(low.answer.reason, /low disk space: \/tmp has [\d.]+ GB free/);
  assert.equal(low.answer.item, undefined);
  assert.deepEqual(low.answer.policy_state.started, {});
  assert.deepEqual(low.answer.policy_state.attempt_log, {});
  assert.equal(foreman("dispatch", { items }).answer.action, "dispatch");
});

const removedTmp = (name, extra = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "w-"));
  tempDirs.push(dir);
  return { dir, record: worker(name, "agy", "gemini-helium-medium", { tmpDir: dir, ...extra }) };
};

test("cleanup drops the temp folder of a worker whose worktree is gone, but not while it is alive", () => {
  const gone = removedTmp("gone");
  const alive = removedTmp("alive");
  const open = removedTmp("open", { repo: os.tmpdir() });
  const t = setup({ agents: [agent("alive", "agy", "waiting")], list: [{ handle: "open", is_open: true }] },
    { workers: { "proj:gone": gone.record, "proj:alive": alive.record, "proj:open": open.record } });
  const r = t.run("cleanup", "--kill", "--json");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([gone, alive, open].map((w) => fs.existsSync(w.dir)), [false, true, true]);
  assert.deepEqual(Object.keys(t.state().workers).sort(), ["proj:alive", "proj:open"]);
  assert.ok(JSON.parse(r.out).skipped.some((s) => s.worker === "proj:open"), r.out);
});

test("cleanup --kill removes the temp folder with the worker, and --self only after workmux removed it", () => {
  const dirs = ["kill", "self"].map(() => fs.mkdtempSync(path.join(os.tmpdir(), "w-")));
  tempDirs.push(...dirs);
  const [killDir, selfDir] = dirs;
  const killed = pruneSetup({ agents: [], list: [] }, { nopr: { commits: 0 } });
  const withTmp = (t, dir) => {
    const stateFile = path.join(t.dir, "state", "dotagents", "fleet-route.json");
    const state = t.state();
    state.workers["proj:nopr"].tmpDir = dir;
    fs.writeFileSync(stateFile, JSON.stringify(state));
  };
  withTmp(killed.t, killDir);
  assert.equal(killed.t.run("cleanup", "--kill").code, 0);
  assert.equal(fs.existsSync(killDir), false);

  const self = pruneSetup({ agents: [], list: [] }, { nopr: { commits: 0 } });
  withTmp(self.t, selfDir);
  const r = self.t.runIn(self.repos.nopr.w.path, "cleanup", "--self", "--json");
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(fs.existsSync(selfDir), "the worker is still running");
  const script = self.t.tmuxCalls().at(-1)[2].replace("sleep 60; ", "").replaceAll("##", "#");
  assert.equal(spawnSync("sh", ["-c", script], { env: self.t.env }).status, 0);
  assert.equal(fs.existsSync(selfDir), false);
});

test("a respawn over a gone worker's name removes its temp folder, unless the add fails or the record is another repo's", () => {
  const cases = [
    { fixtures: {}, sameRepo: true, kept: false },
    { fixtures: { addFails: true }, sameRepo: true, kept: true },
    { fixtures: {}, sameRepo: false, kept: true },
  ];
  for (const { fixtures, sameRepo, kept } of cases) {
    const old = removedTmp("feat-8");
    const t = setup(fixtures);
    const repo = fs.realpathSync(repoAt(path.join(t.dir, "proj")));
    const oldRepo = sameRepo ? repo : fs.realpathSync(repoAt(path.join(t.dir, "other", "proj")));
    fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
    fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"), JSON.stringify({
      marks: {}, workers: { "proj:feat-8": { ...old.record, repo: oldRepo } },
    }));
    const r = t.runIn(repo, "spawn", "developer", "feat/8", "--prompt", "x", "--no-sync");
    assert.equal(r.code, fixtures.addFails ? 1 : 0, r.err);
    assert.equal(fs.existsSync(old.dir), kept, JSON.stringify({ fixtures, sameRepo }));
  }
});
