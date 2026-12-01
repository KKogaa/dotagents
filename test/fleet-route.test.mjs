// Regression tests for bin/fleet-route. They run the real script against a fake `ao`
// on PATH and a throwaway HOME and XDG_STATE_HOME, so no real session or state is used.
//   node --test test/fleet-route.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "fleet-route");
const SECRET = "ghp_FAKEsecretVALUEthatMustNeverPrint";
const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();

const FAKE_AO = `#!/usr/bin/env node
const fs = require("fs");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_AO_FIXTURE, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_AO_LOG, JSON.stringify(a) + "\\n");
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
if (a[0] === "agent" && a[1] === "ls") out(fx.agents);
else if (a[0] === "session" && a[1] === "ls") out({ data: fx.sessions.map(({ turns, ...s }) => s) });
else if (a[0] === "session" && a[1] === "get") {
  const s = fx.sessions.find((x) => x.id === a[2]);
  if (!s) process.exit(1);
  const { turns, prs, ...session } = s;
  out({ session, transcript: { turns: turns || [] } });
} else if (a[0] === "project" && a[1] === "get") out({ project: { config: fx.projectConfig } });
else if (a[0] === "spawn") out("spawned\\n");
else process.exit(1);
`;

const AGENTS = [
  "ID                LABEL           INSTALL        AUTH",
  "agy               Agy             installed      authorized",
  "claude-code       Claude Code     installed      authorized",
  "copilot           GitHub Copilot  installed      auth unknown",
  "opencode          opencode        installed      authorized",
].join("\n");

function session(id, harness, turns, extra = {}) {
  return {
    id, harness, projectId: "proj", branch: `ao/${id}/root`, status: "idle", displayName: `task ${id}`,
    activity: { state: "idle", lastActivityAt: iso(-60e3) }, lastActivityAt: iso(-60e3),
    branchState: { commits: 1, unpushed: 1 }, isTerminated: false, turns, ...extra,
  };
}

function setup(sessions, { copilotUsers = [], projectConfig = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-route-test-"));
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, ".copilot"), { recursive: true });
  fs.writeFileSync(path.join(bin, "ao"), FAKE_AO, { mode: 0o755 });
  fs.writeFileSync(path.join(home, ".copilot", "config.json"),
    JSON.stringify({ loggedInUsers: copilotUsers, authTokens: { "github.com:x": SECRET } }));
  const fixture = path.join(dir, "fixture.json");
  const write = (s) => fs.writeFileSync(fixture, JSON.stringify({ agents: AGENTS, sessions: s, projectConfig }));
  write(sessions);
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_STATE_HOME: path.join(dir, "state"),
    FAKE_AO_FIXTURE: fixture, FAKE_AO_LOG: path.join(dir, "ao.log"),
  };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state", "dotagents", "fleet-route.json"), "utf8"));
  const aoCalls = () => fs.readFileSync(env.FAKE_AO_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { dir, home, run, state, write, aoCalls };
}

const limitTurn = (resetsAt, at = iso(-30e3)) =>
  ({ id: "t1", state: "failed", completedAt: at, errorMessage: "You've hit your limit", usageLimit: { autoResume: false, resetsAt } });
const okTurn = (at = iso(-10e3)) => ({ id: "t2", state: "completed", completedAt: at });

test("mark without a reset keeps the harness unavailable and never invents a reset time", () => {
  const t = setup([]);
  assert.match(t.run("mark", "agy", "exhausted", "--reason", "quota").out, /reset time unknown/);
  assert.equal(t.state().marks.agy.until, null);
  const pick = JSON.parse(t.run("pick", "developer", "--json", "--no-sync").out);
  assert.notEqual(pick.harness, "agy");
  assert.match(pick.skipped.find((s) => s.harness === "agy").skipped, /reset time unknown/);
  t.run("mark", "agy", "ok");
  assert.equal(t.state().marks.agy, undefined);
});

test("--until needs an explicit zone and is stored in UTC", () => {
  const t = setup([]);
  const bad = t.run("mark", "agy", "exhausted", "--until", "2099-12-01 10:00:14");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /needs an ISO time with a zone/);
  t.run("mark", "agy", "exhausted", "--until", "2099-12-01T10:00:00-05:00");
  assert.equal(t.state().marks.agy.until, "2099-12-01T15:00:00.000Z");
  assert.equal(t.run("mark", "agy", "exhausted", "--until", "2099-12-01T10:00:00Z", "--for", "1h").code, 1);
});

test("sync marks a harness from the usage limit ao recorded, with ao's reset time", () => {
  const reset = iso(3 * 3600e3);
  const t = setup([session("c1", "claude-code", [okTurn(iso(-120e3)), limitTurn(reset)])]);
  const r = t.run("sync");
  assert.match(r.out, /claude-code: exhausted until/);
  assert.deepEqual(
    { until: t.state().marks["claude-code"].until, source: t.state().marks["claude-code"].source },
    { until: new Date(reset).toISOString(), source: "ao" });
  assert.notEqual(JSON.parse(t.run("pick", "developer", "--json").out).harness, "claude-code");
});

test("sync ignores a limit whose reset already passed", () => {
  const t = setup([session("c1", "claude-code", [limitTurn(iso(-60e3))])]);
  assert.match(t.run("sync").out, /no changes/);
});

test("a limit without a reset time stays until a later completed turn, and a cleared one doesn't come back", () => {
  const t = setup([session("c1", "claude-code", [limitTurn(null)])]);
  t.run("sync");
  assert.equal(t.state().marks["claude-code"].until, null);
  t.run("mark", "claude-code", "ok");
  t.run("sync");
  assert.equal(t.state().marks["claude-code"], undefined, "a stale finding re-marked after mark ok");

  const t2 = setup([session("c1", "claude-code", [limitTurn(null, iso(-60e3))])]);
  t2.run("sync");
  t2.write([session("c1", "claude-code", [limitTurn(null, iso(-60e3))]), session("c2", "claude-code", [okTurn(iso(-5e3))])]);
  assert.match(t2.run("sync").out, /claude-code: cleared/);
  assert.equal(t2.state().marks["claude-code"], undefined);
});

test("sync never overrides a manual mark", () => {
  const t = setup([session("c1", "claude-code", [limitTurn(iso(3600e3))])]);
  t.run("mark", "claude-code", "exhausted", "--for", "2d");
  const before = t.state().marks["claude-code"];
  t.run("sync");
  assert.deepEqual(t.state().marks["claude-code"], before);
});

test("quota-looking errors on harnesses without an ao signal are suspected only, and their text isn't printed", () => {
  const t = setup([session("a1", "agy", [{ id: "x", state: "failed", completedAt: iso(-5e3), errorMessage: `RESOURCE_EXHAUSTED quota ${SECRET}` }])]);
  const r = t.run("sync", "--json");
  const res = JSON.parse(r.out);
  assert.deepEqual(res.suspected.map((s) => s.session), ["a1"]);
  assert.equal(res.changes.length, 0);
  assert.ok(!r.out.includes(SECRET) && !r.out.includes("RESOURCE_EXHAUSTED"));
  assert.ok(!fs.existsSync(path.join(t.dir, "state", "dotagents", "fleet-route.json")));
});

test("copilot counts as signed in from its config, without printing its tokens", () => {
  const t = setup([], { copilotUsers: [{ host: "https://github.com", login: "someone" }] });
  const r = t.run("usage", "--json");
  const s = JSON.parse(r.out).copilot;
  assert.equal(s.available, true);
  assert.equal(s.authSource, "copilot sign-in");
  assert.ok(!r.out.includes(SECRET));
  const signedOut = setup([]);
  assert.equal(JSON.parse(signedOut.run("usage", "--json").out).copilot.available, false);
});

test("permissions shows modes and counts only", () => {
  const t = setup([], { projectConfig: { agentConfig: { permissions: "auto" }, env: { API_TOKEN: SECRET } } });
  const r = t.run("permissions", "--project", "proj", "--json");
  const p = JSON.parse(r.out);
  assert.equal(p.ao.mode, "auto");
  assert.ok(!r.out.includes(SECRET));
});

function gitRepo(t, id) {
  const wt = path.join(t.home, ".ao", "data", "worktrees", "proj", id);
  fs.mkdirSync(wt, { recursive: true });
  const g = (...a) => {
    const r = spawnSync("git", ["-C", wt, ...a], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  g("init", "-q", "-b", `ao/${id}/root`);
  g("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  fs.writeFileSync(path.join(wt, "a.txt"), "one\n");
  g("add", "a.txt");
  g("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "a");
  fs.writeFileSync(path.join(wt, "a.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(wt, "new.txt"), "untracked\n");
  fs.writeFileSync(path.join(wt, ".gitignore"), "ignored.txt\n");
  fs.writeFileSync(path.join(wt, "ignored.txt"), "local only\n");
  return { wt, g };
}

test("handoff saves uncommitted work as a patch, leaves the old worktree alone, and spawns on another harness", () => {
  const t = setup([session("c1", "claude-code", [limitTurn(iso(3600e3))], { prs: [{ number: 7 }] })],
    { copilotUsers: [{ host: "h", login: "l" }] });
  const { wt, g } = gitRepo(t, "c1");
  const statusBefore = g("status", "--porcelain");
  const r = t.run("handoff", "c1", "--json", "--spawn");
  assert.equal(r.code, 0, r.err);
  const plan = JSON.parse(r.out.slice(r.out.indexOf("{")));
  assert.equal(plan.from, "claude-code");
  assert.notEqual(plan.to.harness, "claude-code");
  assert.equal(plan.files, 3);
  assert.deepEqual(plan.prs, [7]);
  assert.equal(g("status", "--porcelain"), statusBefore, "old worktree or index changed");
  assert.equal(fs.statSync(plan.patch).mode & 0o777, 0o600);
  const prompt = fs.readFileSync(plan.promptFile, "utf8");
  assert.match(prompt, new RegExp(`runs on ${plan.to.harness} ${plan.to.model}`));
  assert.match(prompt, /not a model switch/);
  assert.match(prompt, /ao session claim-pr/);

  const copy = path.join(t.dir, "copy");
  assert.equal(spawnSync("git", ["clone", "-q", wt, copy]).status, 0);
  assert.equal(spawnSync("git", ["-C", copy, "apply", "--index", plan.patch]).status, 0);
  assert.equal(fs.readFileSync(path.join(copy, "a.txt"), "utf8"), "one\ntwo\n");
  assert.ok(fs.existsSync(path.join(copy, "new.txt")) && !fs.existsSync(path.join(copy, "ignored.txt")));

  const spawn = t.aoCalls().find((a) => a[0] === "spawn");
  assert.equal(spawn[spawn.indexOf("--base") + 1], "ao/c1/root");
  assert.equal(spawn[spawn.indexOf("--harness") + 1], plan.to.harness);
  assert.equal(t.state().marks["claude-code"].source, "ao");
});

test("handoff refuses a session that is still working", () => {
  const t = setup([session("c1", "claude-code", [], { status: "working", activity: { state: "active" } })]);
  const r = t.run("handoff", "c1");
  assert.equal(r.code, 1);
  assert.match(r.err, /still working/);
});

test("wait is bounded and reports a usage limit with its own exit code", () => {
  const limited = setup([session("c1", "claude-code", [limitTurn(iso(3600e3), iso(-1e3))])]);
  const r = limited.run("wait", "c1");
  assert.equal(r.code, 4);
  assert.match(r.out, /usage limit/);

  const idle = setup([session("c1", "claude-code", [okTurn()])]);
  assert.equal(idle.run("wait", "c1", "--any").code, 0);

  const busy = setup([session("c1", "claude-code", [], { status: "working", activity: { state: "active" } })]);
  const started = Date.now();
  assert.equal(busy.run("wait", "c1", "--timeout", "2s").code, 5);
  assert.ok(Date.now() - started < 10e3);
});

test("an agy pool mark blocks only that model family, and pools are validated", () => {
  const t = setup([]);
  assert.equal(t.run("mark", "agy:nope", "exhausted").code, 1);
  t.run("mark", "agy:gemini", "exhausted", "--for", "2h");
  assert.ok(t.state().marks["agy:gemini"]);
  const pick = JSON.parse(t.run("pick", "plan", "--json", "--no-sync", "--skip", "claude-code").out);
  assert.equal(pick.harness, "agy");
  assert.match(pick.model, /^claude-/);
  assert.match(pick.skipped.find((s) => s.model.startsWith("gemini-")).skipped, /gemini pool/);
  t.run("mark", "agy:gemini", "ok");
  assert.equal(JSON.parse(t.run("pick", "plan", "--json", "--no-sync").out).model, "gemini-4-neon-high");
});

test("handoff from agy moves to agy Claude when only the Gemini pool is out", () => {
  const t = setup([session("a1", "agy", [{ id: "x", state: "failed", completedAt: iso(-5e3), errorMessage: "quota" }])]);
  gitRepo(t, "a1");
  t.run("mark", "agy:gemini", "exhausted", "--for", "1d");
  t.run("mark", "claude-code", "exhausted", "--for", "1d");
  const plan = JSON.parse(t.run("handoff", "a1", "--json", "--no-sync").out);
  assert.deepEqual([plan.to.harness, plan.to.model.startsWith("claude-")], ["agy", true]);

  const t2 = setup([session("a1", "agy", [])]);
  gitRepo(t2, "a1");
  const whole = JSON.parse(t2.run("handoff", "a1", "--json").out);
  assert.notEqual(whole.to.harness, "agy", "unknown pool must skip the whole harness");
  const fromModel = JSON.parse(t2.run("handoff", "a1", "--json", "--from-model", "gemini-4-neon-medium").out);
  assert.deepEqual([fromModel.to.harness, fromModel.to.model.startsWith("claude-")], ["claude-code", false]);
});

test("agy usage counts Claude models and groups them by pool", () => {
  const t = setup([]);
  const logs = path.join(t.home, ".gemini", "antigravity-cli", "brain", "c1", ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  const line = (model, out) => JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(-60e3), model, input_tokens: 10, output_tokens: out });
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), [line("claude-opus-5-5-medium", 100), line("gemini-4-neon-high", 40)].join("\n"));
  const w = JSON.parse(t.run("usage", "--json").out).agy.windows["5h"];
  assert.equal(w.output_tokens, 140);
  assert.equal(w.by_model["claude-opus-5-5-medium"].output_tokens, 100);
  assert.deepEqual([w.by_pool.claude.output_tokens, w.by_pool.gemini.output_tokens], [100, 40]);
});
