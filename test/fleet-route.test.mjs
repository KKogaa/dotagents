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
else if (a[0] === "session" && a[1] === "ls") out({ data: fx.sessions.filter((s) => s.role !== "orchestrator").map(({ turns, ...s }) => s) });
else if (a[0] === "orchestrator" && a[1] === "ls") out({ data: fx.sessions.filter((s) => s.role === "orchestrator").map(({ turns, kind, ...s }) => s) });
else if (a[0] === "session" && a[1] === "get") {
  const s = fx.sessions.find((x) => x.id === a[2]);
  if (!s) process.exit(1);
  const { turns, prs, ...session } = s;
  out({ session, transcript: { turns: turns || [] } });
} else if (a[0] === "project" && a[1] === "get") out({ project: (fx.projects && fx.projects[a[2]]) || { id: a[2], config: fx.projectConfig } });
else if (a[0] === "session" && a[1] === "kill") out("killed\\n");
else if (a[0] === "spawn") out("spawned\\n");
else if (a[0] === "project" && a[1] === "set-config") out("ok\\n");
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

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FIXTURE, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args: a, hasToken: !!process.env.GH_TOKEN }) + "\\n");
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
if (a[0] === "auth" && a[1] === "token") {
  const u = a[a.indexOf("-u") + 1];
  if (fx.tokens && fx.tokens[u]) out(fx.tokens[u] + "\\n");
  else process.exit(1);
} else if (a[0] === "pr" && a[1] === "view") {
  const num = Number(a[2]);
  const pr = (fx.prs || []).find((p) => p.number === num);
  if (!pr) process.exit(1);
  out(pr);
} else if (a[0] === "pr" && a[1] === "list") {
  const head = a.includes("--head") ? a[a.indexOf("--head") + 1] : null;
  const list = (fx.prs || []).filter((p) => !head || p.headRefName === head);
  out(list);
} else if (a[0] === "api" && a[1] === "user") {
  out((fx.user || "KKogaa") + "\\n");
} else if (a[0] === "api" && a[1] === "graphql") {
  const q = a.find((x) => x.startsWith("query=")) || "";
  if (q.includes("projectsV2")) {
    out({ data: { repository: { projectsV2: { nodes: fx.boardProjects || [] } } } });
  } else {
    out({ data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: fx.boardItems || [] } } } });
  }
} else if (a[0] === "project" && a[1] === "view") {
  out({ id: "PVT_1", url: "https://github.com/users/KKogaa/projects/1", title: "Board" });
} else if (a[0] === "project" && a[1] === "field-list") {
  out({ fields: [{ id: "FLD_S", name: "Status", options: [{ id: "OPT_TODO", name: "Todo" }, { id: "OPT_IP", name: "In Progress" }, { id: "OPT_DONE", name: "Done" }] }] });
} else if (a[0] === "project" && a[1] === "item-edit") {
  out("ok\\n");
} else if (a[0] === "issue" && a[1] === "edit") {
  out("ok\\n");
} else process.exit(1);
`;

const FAKE_TOKTOP = `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(process.env.FAKE_TOKTOP_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(fs.readFileSync(process.env.FAKE_TOKTOP_FIXTURE, "utf8"));
`;

function setup(sessions, { copilotUsers = [], projectConfig = {}, projects = {}, gh = null, toktop = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-route-test-"));
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, ".copilot"), { recursive: true });
  fs.writeFileSync(path.join(bin, "ao"), FAKE_AO, { mode: 0o755 });
  if (gh) fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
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
  const write = (s) => fs.writeFileSync(fixture, JSON.stringify({ agents: AGENTS, sessions: s, projectConfig, projects }));
  write(sessions);
  if (gh) fs.writeFileSync(ghFixture, JSON.stringify(gh));
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_STATE_HOME: path.join(dir, "state"),
    FAKE_AO_FIXTURE: fixture, FAKE_AO_LOG: path.join(dir, "ao.log"),
    FAKE_GH_FIXTURE: ghFixture, FAKE_GH_LOG: path.join(dir, "gh.log"),
    FLEET_ROUTE_TOKTOP: toktop ? toktopBin : "off",
    FAKE_TOKTOP_FIXTURE: path.join(dir, "toktop.json"), FAKE_TOKTOP_LOG: path.join(dir, "toktop.log"),
  };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state", "dotagents", "fleet-route.json"), "utf8"));
  const aoCalls = () => fs.existsSync(env.FAKE_AO_LOG) ? fs.readFileSync(env.FAKE_AO_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const ghCalls = () => fs.existsSync(env.FAKE_GH_LOG) ? fs.readFileSync(env.FAKE_GH_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { dir, home, run, state, write, aoCalls, ghCalls };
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

const failed = (msg, at = iso(-5e3)) => ({ id: "f", state: "failed", completedAt: at, errorMessage: msg });

test("sync marks opencode from a z.ai window error until the window's end, without printing the error", () => {
  const msg = `ACP session/prompt: Internal error: Usage limit reached for 5 hour. Your limit will reset at 2026-12-01 15:00:39 ${SECRET}`;
  const at = iso(-60e3);
  const t = setup([session("o1", "opencode", [failed(msg, at)], { model: "zai-coding-plan/glm-5.3" })]);
  const r = t.run("sync");
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes(SECRET) && !r.out.includes("15:00:39"));
  const m = t.state().marks.opencode;
  assert.equal(m.source, "ao-error");
  assert.equal(m.until, new Date(Date.parse(at) + 5 * 3600e3).toISOString());
  const pick = JSON.parse(t.run("pick", "implement", "--json", "--no-sync", "--skip", "agy,claude-code,copilot").out);
  assert.equal(pick.available, false);
});

test("sync marks only the agy pool a 'resets in' error names, from the turn time", () => {
  const at = iso(-60e3);
  const t = setup([session("a1", "agy", [failed("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h10m5s.", at)])]);
  t.run("sync");
  const marks = t.state().marks;
  assert.equal(marks["agy:gemini"].until, new Date(Date.parse(at) + (2 * 3600 + 10 * 60 + 5) * 1e3).toISOString());
  assert.ok(!marks.agy && !marks["agy:claude"]);
});

test("sync reads agy quota errors from agy's own logs, since agy stalls instead of failing the turn", () => {
  const t = setup([]);
  const dir = path.join(t.home, ".gemini", "antigravity-acp", "log");
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 3600e3);
  at.setMilliseconds(0);
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = `${at.getFullYear()}${p2(at.getMonth() + 1)}${p2(at.getDate())}_000000`;
  const glog = `E${p2(at.getMonth() + 1)}${p2(at.getDate())} ${p2(at.getHours())}:${p2(at.getMinutes())}:${p2(at.getSeconds())}.702009     755 errorreport.go:282]`;
  fs.writeFileSync(path.join(dir, `acp-server-${stamp}-1.log`), [
    "I0101 00:00:00.000000 1 serve.go:30] Starting ACP server",
    `${glog} agent executor error: transport error (ResourceExhausted, HTTP 429): Third-party quota reached. Please switch to Gemini models. Resets in 10h0m0s.: RESOURCE_EXHAUSTED`,
  ].join("\n"));
  const r = t.run("sync");
  assert.match(r.out, /agy:claude: exhausted until/);
  const m = t.state().marks["agy:claude"];
  assert.equal(m.source, "agy-log");
  assert.equal(m.until, new Date(at.getTime() + 10 * 3600e3).toISOString());
  assert.ok(!t.state().marks["agy:gemini"]);
});

test("quota errors with no reset from two sessions trip the breaker, and a later completed turn clears it", () => {
  const t = setup([
    session("p1", "copilot", [failed("429 rate limit exceeded")]),
    session("p2", "copilot", [failed("429 rate limit exceeded")]),
  ], { copilotUsers: [{ host: "h", login: "l" }] });
  t.run("sync");
  const m = t.state().marks.copilot;
  assert.deepEqual([m.source, m.until], ["breaker", null]);
  t.write([session("p1", "copilot", [failed("429 rate limit exceeded", iso(-60e3)), okTurn(iso(-1e3))])]);
  t.run("sync");
  assert.ok(!t.state().marks.copilot);
});

const orchSession = (id, harness, turns, extra = {}) =>
  session(id, harness, turns, { kind: "orchestrator", role: "orchestrator", branch: `ao/${id}-orchestrator`, ...extra });

test("an orchestrator hands off to a new orchestrator that lists the workers and reads the ledger", () => {
  const t = setup([
    orchSession("o1", "agy", [failed("provider stopped responding")]),
    session("w1", "copilot", [okTurn()], { prs: [{ number: 12 }] }),
  ], { copilotUsers: [{ host: "h", login: "l" }] });
  t.run("mark", "agy", "exhausted", "--for", "1d");
  const r = t.run("handoff", "o1", "--json", "--spawn");
  assert.equal(r.code, 0, r.err);
  const plan = JSON.parse(r.out.slice(r.out.indexOf("{")));
  assert.equal(plan.kind, "orchestrator");
  assert.deepEqual([plan.to.harness, plan.to.model], ["claude-code", "sonnet"]);
  const prompt = fs.readFileSync(plan.promptFile, "utf8");
  assert.match(prompt, /orchestrators\/proj\.md/);
  assert.match(prompt, /w1: copilot, idle, branch ao\/w1\/root, PR #12/);
  assert.match(prompt, /ask the human again/);
  const calls = t.aoCalls();
  const spawn = calls.find((a) => a[0] === "spawn");
  assert.equal(spawn[spawn.indexOf("--kind") + 1], "orchestrator");
  assert.ok(!spawn.includes("--base"));
  assert.deepEqual(calls.find((a) => a[1] === "set-config"), ["project", "set-config", "proj", "--orchestrator-agent", "claude-code"]);
});

test("failover replaces only orchestrators that can't continue, and only once", () => {
  const t = setup([
    orchSession("o1", "agy", [okTurn()]),
    orchSession("o2", "claude-code", [okTurn()], { projectId: "other" }),
    session("w1", "agy", [okTurn()]),
  ]);
  t.run("mark", "agy", "exhausted", "--for", "1d");
  const first = JSON.parse(t.run("failover", "--json", "--no-sync").out);
  assert.deepEqual(first.map((o) => [o.session, o.action]), [["o1", "planned"], ["o2", "ok"]]);
  const spawned = JSON.parse(t.run("failover", "--spawn", "--json", "--no-sync").out.replace(/^[^[]*/, ""));
  assert.equal(spawned.find((o) => o.session === "o1").action, "spawned");
  const again = JSON.parse(t.run("failover", "--json", "--no-sync").out);
  assert.equal(again.find((o) => o.session === "o1").action, "skipped");

  const stuck = setup([orchSession("o1", "agy", [okTurn()])]);
  for (const h of ["agy", "claude-code", "copilot", "opencode"]) stuck.run("mark", h, "exhausted", "--for", "1d");
  const r = stuck.run("failover", "--json", "--no-sync");
  assert.equal(r.code, 3);
  assert.equal(JSON.parse(r.out)[0].action, "stuck");
});

test("wait --first-turn checks that a freshly spawned worker took a turn and marks quota errors", () => {
  const ok = setup([session("w1", "agy", [okTurn()])]);
  assert.equal(ok.run("wait", "w1", "--first-turn").code, 0);

  const dead = setup([session("w2", "opencode", [], { status: "exited" })]);
  assert.equal(dead.run("wait", "w2", "--first-turn").code, 6);

  const neverStarted = setup([session("w3", "opencode", [], { status: "idle" })]);
  assert.equal(neverStarted.run("wait", "w3", "--first-turn", "--timeout", "2s").code, 5);

  const at = iso(-10e3);
  const msg = `Usage limit reached for 5 hour. Your limit will reset at 2026-12-01 15:00:39 ${SECRET}`;
  const quota = setup([session("w4", "opencode", [failed(msg, at)], { model: "zai-coding-plan/glm-5.3" })]);
  const qr = quota.run("wait", "w4", "--first-turn");
  assert.equal(qr.code, 4);
  assert.ok(!qr.out.includes(SECRET) && !qr.err.includes(SECRET));
  assert.equal(quota.state().marks.opencode.source, "ao-error");
});

function worktreeWithCommit(t, projectId, id, branch, { extraCommits = 1, dirtyTracked = false } = {}) {
  const wt = path.join(t.home, ".ao", "data", "worktrees", projectId, id);
  fs.mkdirSync(wt, { recursive: true });
  const g = (...a) => {
    const r = spawnSync("git", ["-C", wt, ...a], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  g("init", "-q", "-b", "main");
  g("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  if (branch !== "main") g("checkout", "-q", "-b", branch);
  for (let i = 0; i < extraCommits; i++) {
    fs.writeFileSync(path.join(wt, `f${i}.txt`), `v${i}\n`);
    g("add", `f${i}.txt`);
    g("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", `c${i}`);
  }
  const headOid = g("rev-parse", "HEAD");
  if (dirtyTracked) fs.writeFileSync(path.join(wt, "f0.txt"), "dirty\n");
  return { wt, headOid };
}

test("cleanup resolves personal PRs via KKogaa token, dry-runs by default, and --kill enforces safety checks and releases dead-spawn claims", () => {
  const projects = {
    toktop: { id: "toktop", repo: "https://github.com/KKogaa/toktop.git", defaultBranch: "main" },
  };
  const boardItems = [{
    id: "ITEM_19",
    fieldValues: { nodes: [{ name: "In Progress", field: { name: "Status" } }] },
    content: {
      number: 19, title: "Dead spawn story", url: "https://github.com/KKogaa/toktop/issues/19",
      state: "OPEN", body: "", repository: { nameWithOwner: "KKogaa/toktop" },
      assignees: { nodes: [{ login: "KKogaa" }] }, labels: { nodes: [] },
    },
  }];

  const t = setup([], {
    projects,
    gh: {
      tokens: { KKogaa: SECRET },
      prs: [],
      boardProjects: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }],
      boardItems,
    },
  });

  const cleanMerged = worktreeWithCommit(t, "toktop", "w-merged", "feat/1-done");
  const dirtyMerged = worktreeWithCommit(t, "toktop", "w-dirty", "feat/2-dirty", { dirtyTracked: true });
  const divergedMerged = worktreeWithCommit(t, "toktop", "w-diverged", "feat/3-div", { extraCommits: 2 });
  worktreeWithCommit(t, "toktop", "w-dead", "ao/w-dead/root", { extraCommits: 0 });
  worktreeWithCommit(t, "toktop", "w-open", "feat/4-open", { extraCommits: 1 });
  worktreeWithCommit(t, "toktop", "r-idle", "ao/r-idle/root", { extraCommits: 0 });
  worktreeWithCommit(t, "toktop", "r-fresh", "ao/r-fresh/root", { extraCommits: 0 });

  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    boardProjects: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }],
    boardItems,
    prs: [
      { number: 101, state: "MERGED", headRefName: "feat/1-done", headRefOid: cleanMerged.headOid, url: "https://github.com/KKogaa/toktop/pull/101" },
      { number: 102, state: "MERGED", headRefName: "feat/2-dirty", headRefOid: dirtyMerged.headOid, url: "https://github.com/KKogaa/toktop/pull/102" },
      { number: 103, state: "MERGED", headRefName: "feat/3-div", headRefOid: "0000000000000000000000000000000000000000", url: "https://github.com/KKogaa/toktop/pull/103" },
      { number: 104, state: "OPEN", headRefName: "feat/4-open", headRefOid: "1111111111111111111111111111111111111111", url: "https://github.com/KKogaa/toktop/pull/104" },
    ],
  }));

  t.write([
    session("w-merged", "agy", [okTurn()], { projectId: "toktop", branch: "feat/1-done", prs: [] }),
    session("w-dirty", "agy", [okTurn()], { projectId: "toktop", branch: "feat/2-dirty", prs: [] }),
    session("w-diverged", "agy", [okTurn()], { projectId: "toktop", branch: "feat/3-div", prs: [] }),
    session("w-dead", "opencode", [], { projectId: "toktop", branch: "ao/w-dead/root", displayName: "toktop: #19 dead", status: "exited", branchState: { commits: 0, unpushed: 0 } }),
    session("w-open", "agy", [okTurn()], { projectId: "toktop", branch: "feat/4-open", prs: [] }),
    session("r-idle", "agy", [okTurn(iso(-26 * 3600e3))], {
      projectId: "toktop", branch: "ao/r-idle/root", displayName: "toktop: review #104",
      activity: { state: "idle", lastActivityAt: iso(-25 * 3600e3) }, lastActivityAt: iso(-25 * 3600e3),
      branchState: { commits: 0, unpushed: 0 },
    }),
    session("r-fresh", "agy", [okTurn(iso(-10e3))], {
      projectId: "toktop", branch: "ao/r-fresh/root", displayName: "toktop: review #104",
      activity: { state: "idle", lastActivityAt: iso(-10e3) }, lastActivityAt: iso(-10e3),
      branchState: { commits: 0, unpushed: 0 },
    }),
  ]);

  const dry = t.run("cleanup", "--project", "toktop", "--json");
  assert.equal(dry.code, 0, dry.err);
  assert.ok(!dry.out.includes(SECRET) && !dry.err.includes(SECRET));
  const dryRes = JSON.parse(dry.out);
  assert.equal(dryRes.dryRun, true);
  assert.deepEqual(dryRes.candidates.map((c) => c.session).sort(), ["r-idle", "w-dead", "w-dirty", "w-diverged", "w-merged"]);
  assert.equal(dryRes.killed.length, 0);
  assert.ok(!t.aoCalls().some((a) => a[0] === "session" && a[1] === "kill"));
  assert.ok(t.ghCalls().some((c) => c.args[0] === "pr" && c.hasToken === true), "personal repo must use KKogaa GH_TOKEN");

  const runKill = t.run("cleanup", "--project", "toktop", "--kill", "--json");
  assert.equal(runKill.code, 0, runKill.err);
  assert.ok(!runKill.out.includes(SECRET) && !runKill.err.includes(SECRET));
  const killRes = JSON.parse(runKill.out);
  assert.deepEqual(killRes.killed.sort(), ["r-idle", "w-dead", "w-merged"]);
  assert.deepEqual(killRes.skipped.map((s) => s.session).sort(), ["w-dirty", "w-diverged"]);
  assert.match(killRes.skipped.find((s) => s.session === "w-dirty").reasons[0], /uncommitted tracked changes/);
  assert.match(killRes.skipped.find((s) => s.session === "w-diverged").reasons[0], /headRefOid/);
  assert.deepEqual(killRes.released, [{ repo: "KKogaa/toktop", issue: 19, session: "w-dead" }]);
});

test("cleanup uses active gh account for non-personal repos and cleans up reviewer sessions whose PR merged", () => {
  const projects = {
    cwap: { id: "cwap", repo: "https://github.com/CIX-SOFTWARE-LABS/cwap-svc.git", defaultBranch: "develop" },
  };
  const t = setup([], {
    projects,
    gh: {
      tokens: { KKogaa: SECRET },
      prs: [
        { number: 42, state: "MERGED", headRefName: "feature/42-x", headRefOid: "abc", url: "https://github.com/CIX-SOFTWARE-LABS/cwap-svc/pull/42" },
      ],
    },
  });
  worktreeWithCommit(t, "cwap", "r-merged", "ao/r-merged/root", { extraCommits: 0 });
  t.write([
    session("r-merged", "agy", [okTurn(iso(-60e3))], {
      projectId: "cwap", branch: "ao/r-merged/root", displayName: "cwap: review #42",
      activity: { state: "idle", lastActivityAt: iso(-60e3) }, lastActivityAt: iso(-60e3),
      branchState: { commits: 0, unpushed: 0 },
    }),
  ]);
  const r = t.run("cleanup", "--project", "cwap", "--kill", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.killed, ["r-merged"]);
  assert.equal(res.candidates[0].reason, "reviewer-pr-merged");
  assert.ok(!t.ghCalls().some((c) => c.args[0] === "auth" && c.args[1] === "token"), "non-personal repo must not request KKogaa token");
  assert.ok(t.ghCalls().every((c) => !c.hasToken));
});

test("cleanup skips releasing board claims for handed-off or sibling-owned issues, and refuses to kill when commitsAhead is unknown", () => {
  const projects = {
    toktop: { id: "toktop", repo: "https://github.com/KKogaa/toktop.git", defaultBranch: "main" },
  };
  const boardItems = [19, 20].map((num) => ({
    id: `ITEM_${num}`,
    fieldValues: { nodes: [{ name: "In Progress", field: { name: "Status" } }] },
    content: {
      number: num, title: `Story ${num}`, url: `https://github.com/KKogaa/toktop/issues/${num}`,
      state: "OPEN", body: "", repository: { nameWithOwner: "KKogaa/toktop" },
      assignees: { nodes: [{ login: "KKogaa" }] }, labels: { nodes: [] },
    },
  }));
  const t = setup([], {
    projects,
    gh: {
      tokens: { KKogaa: SECRET },
      boardProjects: [{ number: 1, title: "Board", closed: false, owner: { login: "KKogaa" } }],
      boardItems,
      prs: [
        { number: 201, state: "CLOSED", headRefName: "feat/30-unknown", headRefOid: "deadbeef", url: "https://github.com/KKogaa/toktop/pull/201" },
      ],
    },
  });
  worktreeWithCommit(t, "toktop", "w-handed", "ao/w-handed/root", { extraCommits: 0 });
  worktreeWithCommit(t, "toktop", "w-dead-sib", "ao/w-dead-sib/root", { extraCommits: 0 });
  const wtUnknown = path.join(t.home, ".ao", "data", "worktrees", "toktop", "w-unknown");
  fs.mkdirSync(wtUnknown, { recursive: true });
  const g = (...a) => assert.equal(spawnSync("git", ["-C", wtUnknown, ...a], { encoding: "utf8" }).status, 0);
  g("init", "-q", "-b", "develop");
  g("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  g("checkout", "-q", "-b", "feat/30-unknown");
  fs.writeFileSync(path.join(wtUnknown, "x.txt"), "x\n");
  g("add", "x.txt");
  g("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "work");

  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: {}, handoffs: { "w-handed": { to: "claude-code", at: iso(-60e3) } } }));

  t.write([
    session("w-handed", "opencode", [], { projectId: "toktop", branch: "ao/w-handed/root", displayName: "toktop: #19 old", status: "exited", branchState: { commits: 0, unpushed: 0 } }),
    session("w-dead-sib", "opencode", [], { projectId: "toktop", branch: "ao/w-dead-sib/root", displayName: "toktop: #20 dead", status: "exited", branchState: { commits: 0, unpushed: 0 } }),
    session("w-live-sib", "agy", [okTurn()], { projectId: "toktop", branch: "feat/20-live", displayName: "toktop: #20 live", status: "working", activity: { state: "active" } }),
    session("w-unknown", "agy", [okTurn()], { projectId: "toktop", branch: "feat/30-unknown", branchState: undefined }),
  ]);

  const r = t.run("cleanup", "--project", "toktop", "--kill", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.killed.sort(), ["w-dead-sib", "w-handed"]);
  assert.deepEqual(res.released, [], "must not release handed-off or sibling-owned claims");
  assert.deepEqual(res.skipped.map((s) => s.session), ["w-unknown"]);
  assert.match(res.skipped[0].reasons[0], /cannot verify commits ahead/);
});

test("wait --first-turn does not mistake a cleared harness mark for a usage limit", () => {
  const t = setup([
    session("c-dead", "claude-code", [], { status: "exited" }),
    session("c-ok", "claude-code", [okTurn(iso(-1e3))]),
  ]);
  fs.mkdirSync(path.join(t.dir, "state", "dotagents"), { recursive: true });
  fs.writeFileSync(path.join(t.dir, "state", "dotagents", "fleet-route.json"),
    JSON.stringify({ marks: { "claude-code": { until: null, at: iso(-60e3), source: "ao", session: "old" } } }));
  const r = t.run("wait", "c-dead", "--first-turn");
  assert.equal(r.code, 6, "cleared mark must not turn a dead spawn into exit 4");
});


// ---------- toktop quota ----------

const quota = (harness, group, window, used, extra = {}) => ({
  harness, group, window, used_pct: used, left_pct: used == null ? null : 100 - used,
  resets_at: iso(86400e3), fetched_at: iso(-60e3), disabled: false, stale: false, error: null, source: "fake", ...extra,
});

test("toktop quota at 100% skips that pool until it resets, and the other pool stays routable", () => {
  const t = setup([], { toktop: [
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
  const t = setup([], { toktop: [quota("claude-code", "all", "five_hour", 100)] });
  const r = JSON.parse(t.run("pick", "orchestrate", "--json", "--no-sync").out);
  assert.equal(r.harness, "agy");
  assert.match(r.skipped[0].skipped, /toktop: 5h quota 100% used/);
});

test("toktop quota past the threshold is picked but flagged", () => {
  const t = setup([], { toktop: [quota("agy", "Gemini Models", "weekly", 75)] });
  const r = JSON.parse(t.run("pick", "developer", "--json", "--no-sync").out);
  assert.equal(r.model, "gemini-4-neon-medium");
  assert.deepEqual(r.warnings.map((w) => w.split(",")[0]), ["toktop: weekly quota 75% used"]);
  assert.match(t.run("pick", "developer", "--no-sync").out, /note: toktop: weekly quota 75% used/);
});

test("stale, failed, old or already-reset toktop readings are ignored", () => {
  const t = setup([], { toktop: [
    quota("agy", "Gemini Models", "weekly", 100, { stale: true }),
    quota("agy", "Gemini Models", "five_hour", 100, { error: "timed out" }),
    quota("agy", "Gemini Models", "weekly", 100, { fetched_at: iso(-3 * 3600e3) }),
    quota("agy", "Gemini Models", "five_hour", 100, { resets_at: iso(-60e3) }),
  ] });
  assert.equal(JSON.parse(t.run("pick", "plan", "--json", "--no-sync").out).model, "gemini-4-neon-high");
});

test("without toktop, routing falls back to marks and usage says why", () => {
  const t = setup([]);
  assert.equal(JSON.parse(t.run("pick", "plan", "--json", "--no-sync").out).model, "gemini-4-neon-high");
  assert.match(t.run("usage").out, /quota left: not read \(off\)/);
});

test("handoff from agy moves to agy Claude when toktop says only the Gemini pool is used up", () => {
  const t = setup([session("a1", "agy", [])], { toktop: [
    quota("agy", "Gemini Models", "weekly", 100),
    quota("claude-code", "all", "weekly", 100),
  ] });
  gitRepo(t, "a1");
  const plan = JSON.parse(t.run("handoff", "a1", "--json", "--no-sync").out);
  assert.deepEqual([plan.to.harness, plan.to.model.startsWith("claude-")], ["agy", true]);
});

// ---------- idle & extended cleanup rules ----------

function initGitRemoteWorktree(t, projectId, sessionId, branch, setupFn) {
  const bare = path.join(t.dir, "remotes", `${projectId}-${sessionId}.git`);
  const wt = path.join(t.home, ".ao", "data", "worktrees", projectId, sessionId);
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(wt, { recursive: true });
  const gitIn = (cwd, ...args) => {
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  gitIn(bare, "init", "--bare", "-q", "-b", "main");
  gitIn(wt, "init", "-q", "-b", "main");
  gitIn(wt, "remote", "add", "origin", bare);
  fs.writeFileSync(path.join(wt, "base.txt"), "base\n");
  gitIn(wt, "add", "base.txt");
  gitIn(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "base");
  gitIn(wt, "push", "-q", "-u", "origin", "main");
  gitIn(wt, "checkout", "-q", "-b", branch);
  setupFn({ wt, bare, gitIn });
  return { wt, headOid: gitIn(wt, "rev-parse", "HEAD") };
}

test("cleanup kills squash-merged identical content and closed PRs whose commits live on another remote branch", () => {
  const projects = {
    app: { id: "app", repo: "https://github.com/KKogaa/app.git", defaultBranch: "main" },
  };
  const t = setup([], {
    projects,
    gh: {
      tokens: { KKogaa: SECRET },
      prs: [
        { number: 62, state: "MERGED", headRefName: "feat/62-squash", headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", url: "https://github.com/KKogaa/app/pull/62" },
        { number: 61, state: "CLOSED", headRefName: "feat/61-old", headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", url: "https://github.com/KKogaa/app/pull/61" },
      ],
    },
  });

  // Squash-merged: local branch has 1 commit adding feature.txt; origin/main has a different
  // squash commit with identical feature.txt plus a later unrelated commit on other.txt.
  initGitRemoteWorktree(t, "app", "w-squash", "feat/62-squash", ({ wt, gitIn }) => {
    fs.writeFileSync(path.join(wt, "feature.txt"), "hello squash\n");
    gitIn(wt, "add", "feature.txt");
    gitIn(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "feat: squash work");
    gitIn(wt, "checkout", "-q", "main");
    fs.writeFileSync(path.join(wt, "feature.txt"), "hello squash\n");
    gitIn(wt, "add", "feature.txt");
    gitIn(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "feat: squash (#62)");
    fs.writeFileSync(path.join(wt, "other.txt"), "later\n");
    gitIn(wt, "add", "other.txt");
    gitIn(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "chore: later");
    gitIn(wt, "push", "-q", "origin", "main");
    gitIn(wt, "checkout", "-q", "feat/62-squash");
  });

  // Closed PR whose commit was cherry-picked onto another remote branch origin/feat/64-new.
  initGitRemoteWorktree(t, "app", "w-closed-cherry", "feat/61-old", ({ wt, gitIn }) => {
    fs.writeFileSync(path.join(wt, "cherry.txt"), "carried over\n");
    gitIn(wt, "add", "cherry.txt");
    gitIn(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "feat: part 1");
    const c1 = gitIn(wt, "rev-parse", "HEAD");
    gitIn(wt, "checkout", "-q", "-b", "feat/64-new", "main");
    gitIn(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "cherry-pick", c1);
    gitIn(wt, "push", "-q", "origin", "feat/64-new");
    gitIn(wt, "checkout", "-q", "feat/61-old");
  });

  t.write([
    session("w-squash", "agy", [okTurn()], { projectId: "app", branch: "feat/62-squash", prs: [] }),
    session("w-closed-cherry", "agy", [okTurn()], { projectId: "app", branch: "feat/61-old", prs: [] }),
  ]);

  const r = t.run("cleanup", "--project", "app", "--kill", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.killed.sort(), ["w-closed-cherry", "w-squash"]);
  assert.deepEqual(res.skipped, []);
});

test("cleanup handles idle finished/pushed/unpushed, dirty patch preservation, standalone, active, and human-gate sessions", () => {
  const projects = {
    app: { id: "app", repo: "https://github.com/KKogaa/app.git", defaultBranch: "main" },
  };
  const t = setup([], {
    projects,
    gh: { tokens: { KKogaa: SECRET }, prs: [] },
  });

  // Idle > 24h, 0 commits, completed turn (Q&A / research) -> kill.
  initGitRemoteWorktree(t, "app", "w-qa-idle", "ao/w-qa-idle/root", () => {});
  // Idle > 24h, commit already pushed to origin/pushed-branch -> kill.
  initGitRemoteWorktree(t, "app", "w-pushed-idle", "feat/pushed", ({ wt, gitIn }) => {
    fs.writeFileSync(path.join(wt, "p.txt"), "pushed\n");
    gitIn(wt, "add", "p.txt");
    gitIn(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "pushed");
    gitIn(wt, "push", "-q", "origin", "feat/pushed");
  });
  // Idle > 24h, unpushed commit -> skip.
  initGitRemoteWorktree(t, "app", "w-unpushed", "feat/unpushed", ({ wt, gitIn }) => {
    fs.writeFileSync(path.join(wt, "u.txt"), "local only\n");
    gitIn(wt, "add", "u.txt");
    gitIn(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "unpushed");
  });
  // Idle > 24h, dirty tracked file -> save patch and skip unless --kill-dirty.
  initGitRemoteWorktree(t, "app", "w-dirty-idle", "ao/w-dirty-idle/root", ({ wt }) => {
    fs.writeFileSync(path.join(wt, "base.txt"), "modified tracked\n");
  });
  // Active session -> never kill.
  initGitRemoteWorktree(t, "app", "w-active", "ao/w-active/root", () => {});
  // Waiting on human gate, idle < 24h -> never kill.
  initGitRemoteWorktree(t, "app", "w-gate", "ao/w-gate/root", () => {});

  // Standalone workspaces.
  const stOldDir = path.join(t.home, ".ao", "data", "worktrees", "standalone", "sessions", "st-old");
  const stFreshDir = path.join(t.home, ".ao", "data", "worktrees", "standalone", "sessions", "st-fresh");
  fs.mkdirSync(stOldDir, { recursive: true });
  fs.mkdirSync(stFreshDir, { recursive: true });

  const oldTs = iso(-30 * 3600e3);
  const freshTs = iso(-2 * 3600e3);
  t.write([
    session("w-qa-idle", "agy", [okTurn(oldTs)], { projectId: "app", branch: "ao/w-qa-idle/root", activity: { state: "idle", lastActivityAt: oldTs }, lastActivityAt: oldTs, prs: [] }),
    session("w-pushed-idle", "agy", [okTurn(oldTs)], { projectId: "app", branch: "feat/pushed", activity: { state: "idle", lastActivityAt: oldTs }, lastActivityAt: oldTs, prs: [] }),
    session("w-unpushed", "agy", [okTurn(oldTs)], { projectId: "app", branch: "feat/unpushed", activity: { state: "idle", lastActivityAt: oldTs }, lastActivityAt: oldTs, prs: [] }),
    session("w-dirty-idle", "agy", [okTurn(oldTs)], { projectId: "app", branch: "ao/w-dirty-idle/root", activity: { state: "idle", lastActivityAt: oldTs }, lastActivityAt: oldTs, prs: [] }),
    session("w-active", "agy", [okTurn(oldTs)], { projectId: "app", branch: "ao/w-active/root", status: "working", activity: "active", lastActivityAt: oldTs, prs: [] }),
    session("w-gate", "agy", [okTurn(freshTs)], { projectId: "app", branch: "ao/w-gate/root", status: "needs_input", activity: "waiting_input", lastActivityAt: freshTs, prs: [] }),
    session("st-old", "agy", [okTurn(oldTs)], { projectId: "", branch: null, activity: { state: "idle", lastActivityAt: oldTs }, lastActivityAt: oldTs, prs: [] }),
    session("st-fresh", "agy", [okTurn(freshTs)], { projectId: "", branch: null, activity: { state: "idle", lastActivityAt: freshTs }, lastActivityAt: freshTs, prs: [] }),
  ]);

  const r = t.run("cleanup", "--kill", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.killed.sort(), ["st-old", "w-pushed-idle", "w-qa-idle"]);
  assert.deepEqual(res.skipped.map((s) => s.session).sort(), ["w-dirty-idle", "w-unpushed"]);
  assert.ok(!res.candidates.some((c) => ["w-active", "w-gate", "st-fresh"].includes(c.session)));

  const dirtyEntry = res.skipped.find((s) => s.session === "w-dirty-idle");
  assert.ok(dirtyEntry.patchFile && fs.existsSync(dirtyEntry.patchFile), "dirty session patch must be saved");
  assert.match(fs.readFileSync(dirtyEntry.patchFile, "utf8"), /modified tracked/);

  // Passing --kill-dirty kills the dirty session after saving the patch, still skipping unpushed.
  const rDirty = t.run("cleanup", "--kill", "--kill-dirty", "--json");
  assert.equal(rDirty.code, 0, rDirty.err);
  const resDirty = JSON.parse(rDirty.out);
  assert.ok(resDirty.killed.includes("w-dirty-idle"));
  assert.ok(!resDirty.killed.includes("w-unpushed"));
});

test("cleanup immediately closes non-personal open PRs once reviewer passed + CI green + clean, with resume hint", () => {
  const projects = {
    svc: { id: "svc", repo: "https://github.com/acme-org/svc.git", defaultBranch: "develop" },
    personal: { id: "personal", repo: "https://github.com/KKogaa/personal.git", defaultBranch: "main" },
  };
  const t = setup([], {
    projects,
    gh: { tokens: { KKogaa: SECRET }, prs: [] },
  });

  const makeBranch = (proj, id, branch) => {
    const bare = path.join(t.dir, "remotes", `${proj}-${id}.git`);
    const wt = path.join(t.home, ".ao", "data", "worktrees", proj, id);
    const base = proj === "svc" ? "develop" : "main";
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    const g = (cwd, ...args) => {
      const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    g(bare, "init", "--bare", "-q", "-b", base);
    g(wt, "init", "-q", "-b", base);
    g(wt, "remote", "add", "origin", bare);
    fs.writeFileSync(path.join(wt, "a.txt"), "init\n");
    g(wt, "add", "a.txt");
    g(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "base");
    g(wt, "push", "-q", "-u", "origin", base);
    g(wt, "checkout", "-q", "-b", branch);
    fs.writeFileSync(path.join(wt, "b.txt"), `${id}\n`);
    g(wt, "add", "b.txt");
    g(wt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "work");
    g(wt, "push", "-q", "origin", branch);
    return g(wt, "rev-parse", "HEAD");
  };

  const readyOid = makeBranch("svc", "w-ready", "feature/65-ready");
  const redCiOid = makeBranch("svc", "w-red-ci", "feature/66-red");
  const reqChangesOid = makeBranch("svc", "w-req-chg", "feature/67-changes");
  const blockersAfterPassOid = makeBranch("svc", "w-blockers", "feature/68-blockers");
  const personalOpenOid = makeBranch("personal", "w-pers-open", "feat/10-open");

  fs.writeFileSync(path.join(t.dir, "gh-fixture.json"), JSON.stringify({
    tokens: { KKogaa: SECRET },
    prs: [
      {
        number: 65, state: "OPEN", headRefName: "feature/65-ready", headRefOid: readyOid,
        url: "https://github.com/acme-org/svc/pull/65", reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [{ state: "COMMENTED", body: "Veredicto: **Listo para fusionar**", submittedAt: iso(-60e3) }],
        comments: [],
      },
      {
        number: 66, state: "OPEN", headRefName: "feature/66-red", headRefOid: redCiOid,
        url: "https://github.com/acme-org/svc/pull/66", reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null }],
        reviews: [{ state: "COMMENTED", body: "Ready to merge", submittedAt: iso(-60e3) }],
        comments: [],
      },
      {
        number: 67, state: "OPEN", headRefName: "feature/67-changes", headRefOid: reqChangesOid,
        url: "https://github.com/acme-org/svc/pull/67", reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [{ state: "COMMENTED", body: "Veredicto: Requiere cambios", submittedAt: iso(-60e3) }],
        comments: [],
      },
      {
        number: 68, state: "OPEN", headRefName: "feature/68-blockers", headRefOid: blockersAfterPassOid,
        url: "https://github.com/acme-org/svc/pull/68", reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [
          { state: "COMMENTED", body: "Ready to merge", submittedAt: iso(-120e3) },
          { state: "COMMENTED", body: "Ready once the blockers are fixed", submittedAt: iso(-60e3) },
        ],
        comments: [],
      },
      {
        number: 10, state: "OPEN", headRefName: "feat/10-open", headRefOid: personalOpenOid,
        url: "https://github.com/KKogaa/personal/pull/10", reviewDecision: "APPROVED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [{ state: "APPROVED", body: "Ready to merge", submittedAt: iso(-60e3) }],
        comments: [],
      },
    ],
  }));

  const justNow = iso(-60e3);
  t.write([
    session("w-ready", "agy", [okTurn(justNow)], { projectId: "svc", branch: "feature/65-ready", activity: { state: "idle", lastActivityAt: justNow }, lastActivityAt: justNow, prs: [] }),
    session("w-red-ci", "agy", [okTurn(justNow)], { projectId: "svc", branch: "feature/66-red", activity: { state: "idle", lastActivityAt: justNow }, lastActivityAt: justNow, prs: [] }),
    session("w-req-chg", "agy", [okTurn(justNow)], { projectId: "svc", branch: "feature/67-changes", activity: { state: "idle", lastActivityAt: justNow }, lastActivityAt: justNow, prs: [] }),
    session("w-blockers", "agy", [okTurn(justNow)], { projectId: "svc", branch: "feature/68-blockers", activity: { state: "idle", lastActivityAt: justNow }, lastActivityAt: justNow, prs: [] }),
    session("w-pers-open", "agy", [okTurn(justNow)], { projectId: "personal", branch: "feat/10-open", activity: { state: "idle", lastActivityAt: justNow }, lastActivityAt: justNow, prs: [] }),
  ]);

  const dryText = t.run("cleanup");
  assert.equal(dryText.code, 0, dryText.err);
  assert.match(dryText.out, /ao spawn --claim-pr 65/);

  const kill = t.run("cleanup", "--kill", "--json");
  assert.equal(kill.code, 0, kill.err);
  const res = JSON.parse(kill.out);
  assert.deepEqual(res.killed, ["w-ready"]);
  assert.equal(res.candidates[0].reason, "pr-ready-for-merge");
  assert.equal(res.candidates[0].resumeCommand, "ao spawn --claim-pr 65");
});

test("cleanup survives a dirty worktree whose git patch export fails and continues killing safe sessions", () => {
  const t = setup([], { projects: {}, gh: { tokens: { KKogaa: SECRET }, prs: [] } });
  const unbornWt = path.join(t.home, ".ao", "data", "worktrees", "standalone", "sessions", "st-unborn");
  const cleanWt = path.join(t.home, ".ao", "data", "worktrees", "standalone", "sessions", "st-clean");
  fs.mkdirSync(unbornWt, { recursive: true });
  fs.mkdirSync(cleanWt, { recursive: true });
  assert.equal(spawnSync("git", ["-C", unbornWt, "init", "-q", "-b", "main"], { encoding: "utf8" }).status, 0);
  fs.writeFileSync(path.join(unbornWt, "staged.txt"), "unborn\n");
  assert.equal(spawnSync("git", ["-C", unbornWt, "add", "staged.txt"], { encoding: "utf8" }).status, 0);

  const oldTs = iso(-30 * 3600e3);
  t.write([
    session("st-unborn", "agy", [okTurn(oldTs)], { projectId: "", branch: null, activity: { state: "idle", lastActivityAt: oldTs }, lastActivityAt: oldTs, prs: [] }),
    session("st-clean", "agy", [okTurn(oldTs)], { projectId: "", branch: null, activity: { state: "idle", lastActivityAt: oldTs }, lastActivityAt: oldTs, prs: [] }),
  ]);

  const r = t.run("cleanup", "--kill", "--kill-dirty", "--json");
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.deepEqual(res.killed, ["st-clean"]);
  assert.equal(res.skipped.length, 1);
  assert.equal(res.skipped[0].session, "st-unborn");
  assert.match(res.skipped[0].reasons[0], /failed to save uncommitted tracked changes patch/);
});
