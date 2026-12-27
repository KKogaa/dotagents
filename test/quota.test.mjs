// The quota limit holds before a spawn. A file of its own: the quota is read once per process.
import { fleet } from "./fake-fleet.mjs";
import { fake, folder } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { agyQuotaMenu, parseLocalReset } from "../bin/lib/quota-screen.mjs";
import { classifyWorker, liveWorkerCounts, soonestReset, sync } from "../bin/lib/router.mjs";
import { SOURCE } from "../bin/lib/runtime.mjs";
import { readState, writeState } from "../bin/lib/state.mjs";

const toktop = (now) => JSON.stringify({ quotas: [{ harness: "claude-code", group: "all", window: "weekly", used_pct: 100,
  fetched_at: new Date(now).toISOString(), resets_at: new Date(now + 86400e3).toISOString() }] });

test("a used-up quota refuses the spawn", (t) => {
  const f = fleet(t, { toktop });
  assert.equal(f.spawn(), 3, f.text());
  assert.match(f.text(), /weekly quota 100% used/);
  assert.deepEqual(f.added(), []);
});

const RULE = "─".repeat(60);
const agyMenu = (resetLine = "Resets tomorrow at 12:50 AM.") => [
  "● Working on demo-task",
  RULE,
  "Quota limit reached",
  "Your 5-hour third-party quota limit has been reached.",
  ...(resetLine ? [resetLine] : []),
  "",
  "> Upgrade to Acme Pro",
  "  Not now",
  "",
  "Keyboard: ↑/↓ Navigate · Enter Select · Esc Cancel",
  RULE,
  "? for shortcuts            auto · Claude Opus 5.5 · high",
].join("\n");

function writeAgyLog(t, nowMs, lineBody, tag = "0") {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const glogAt = `${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const dir = path.join(process.env.HOME, ".gemini", "antigravity-cli", "log");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `agy.${stamp}-${tag}.log`);
  fs.writeFileSync(file, `E${glogAt}.123456 99999 client.go:1] ${lineBody}\n`);
  t.after(() => fs.rmSync(file, { force: true }));
}

const AGY_WORKER = { name: "w", project: "demo", harness: "agy", model: "claude-opus-5-5-high" };

for (const status of ["done", "check", "working"]) {
  test(`agy quota menu is a usage limit on agy:claude when status is ${status}`, (t) => {
    const f = fake(t);
    const finding = classifyWorker(AGY_WORKER, { status, atMs: f.now() }, agyMenu(), { logFindings: [], quotaRows: [] });
    assert.equal(finding?.kind, "quota");
    assert.equal(finding.pool, "claude");
    assert.ok(Date.parse(finding.until) > f.now());
  });
}

test("sync detects an open agy quota menu even when status is working and reads text once", (t) => {
  const f = fake(t);
  const worktree = folder(t);
  writeState({ workers: { "demo:w": { ...AGY_WORKER, repo: worktree, path: worktree, branch: "feat", role: "implement" } } });
  let reads = 0;
  const source = {
    name: "workmux",
    snapshots: () => [{
      target: "demo:w", name: "w", project: "demo", harness: "agy",
      status: "working", detail: "", atMs: f.now(),
      get text() {
        reads++;
        return agyMenu();
      },
    }],
  };
  const res = sync({ quiet: true }, source);
  assert.equal(res.scanned, 1);
  assert.equal(reads, 1);
  assert.ok(readState().marks["agy:claude"], JSON.stringify(readState()));
});

function sharedWorktree(t, agents) {
  const worktree = folder(t);
  const f = fake(t, (name, args) => {
    if (name !== "workmux") return { status: 1 };
    if (args[0] === "status") {
      return JSON.stringify({ agents: agents.map((a) => ({ worktree: "w", project: "demo", agent_kind: "agy", status: "check",
        updated_ts: Math.ceil(f.now() / 1000), ...a })) });
    }
    if (args[0] === "capture") return args[1] === (agents[1].name ?? agents[1].pane_id) ? agyMenu() : "All set.";
  });
  writeState({ workers: { "demo:w": { ...AGY_WORKER, repo: worktree, path: worktree, branch: "feat", role: "implement" } } });
  return f;
}

test("sync reads two agents in one worktree by name and records the limit on the one that shows it", (t) => {
  const f = sharedWorktree(t, [{ name: "demo:w", pane_id: "%1" }, { name: "demo:lead", pane_id: "%2" }]);
  assert.equal(sync({ quiet: true }, SOURCE).scanned, 2);
  assert.deepEqual(f.ran(/^workmux capture/).map((c) => c.args[1]), ["demo:w", "demo:lead"]);
  assert.equal(readState().marks["agy:claude"]?.session, "demo:lead", JSON.stringify(readState().marks));
});

test("sync reads agents by pane ID when workmux gives no names", (t) => {
  const f = sharedWorktree(t, [{ pane_id: "%1" }, { pane_id: "%2" }]);
  assert.equal(sync({ quiet: true }, SOURCE).scanned, 2);
  assert.deepEqual(f.ran(/^workmux capture/).map((c) => c.args[1]), ["%1", "%2"]);
  assert.equal(readState().marks["agy:claude"]?.session, "%2", JSON.stringify(readState().marks));
});

test("a live worker counts by its own status, not another agent's in its worktree", (t) => {
  sharedWorktree(t, [{ name: "demo:lead", pane_id: "%2", status: "done" }, { name: "demo:w", pane_id: "%1", status: "working" }]);
  assert.equal(liveWorkerCounts(readState(), SOURCE)["agy:claude"], 1);
});

test("agy quota menu quoted higher up on the screen is not a usage limit", (t) => {
  const f = fake(t);
  const quoted = [
    "● I saw this screen earlier:",
    "  Quota limit reached",
    "  Your quota limit has been reached.",
    "  > Upgrade to Acme Pro",
    "    Not now",
    "  Keyboard: ↑/↓ Navigate · Enter Select · Esc Cancel",
    "",
    "  That was just an example.",
    RULE,
    "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
    RULE,
    "? for shortcuts            auto · Claude Opus 5.5 · high",
  ].join("\n");
  assert.equal(agyQuotaMenu(quoted), null);
  const finding = classifyWorker(AGY_WORKER, { status: "done", atMs: f.now() }, quoted, { logFindings: [], quotaRows: [] });
  assert.equal(finding?.kind, "ok");
});

test("newer agy log lines give pool and reset time for both pools", (t) => {
  const f = fake(t);
  const cases = [
    ["claude", "HTTP 429: 5-hour third-party usage limit reached. Resets in 4h49m44s"],
    ["gemini", "HTTP 429: 5-hour individual usage limit reached. Resets in 2h10m0s"],
  ];
  for (const [pool, line] of cases) {
    writeAgyLog(t, f.now(), line, pool);
    const source = { name: "workmux", snapshots: () => [] };
    const res = sync({ quiet: true }, source);
    const mark = readState().marks[`agy:${pool}`];
    assert.ok(mark, `${pool}: ${JSON.stringify(res)}`);
    assert.equal(mark.source, "agy-log");
    assert.ok(Date.parse(mark.until) > f.now());
  }
});

test("agy quota menu reset order prefers agy log, then exhausted toktop, then screen, else suspected", (t) => {
  const f = fake(t);
  const now = f.now();
  const logAt = new Date(now - 60e3).toISOString();
  const logUntil = new Date(now + 3 * 3600e3).toISOString();
  const toktopUntil = new Date(now + 5 * 3600e3).toISOString();
  const staleWeeklyUntil = new Date(now + 6 * 86400e3).toISOString();
  const logFinding = { kind: "quota", harness: "agy", pool: "claude", until: logUntil, reason: "quota error: resets in 3h", source: "agy-log", at: logAt };
  const toktopRow = { key: "agy:claude", window: "five_hour", used_pct: 100, resets_at: toktopUntil };
  const nonExhaustedRow = { key: "agy:claude", window: "weekly", used_pct: 40, resets_at: staleWeeklyUntil };
  const nullUsageRow = { key: "agy:claude", window: "weekly", used_pct: null, resets_at: staleWeeklyUntil };

  const fromLog = classifyWorker(AGY_WORKER, { status: "done", atMs: now }, agyMenu(), { logFindings: [logFinding], quotaRows: [toktopRow] });
  assert.equal(fromLog.kind, "quota");
  assert.equal(fromLog.until, logUntil);
  assert.equal(fromLog.source, "agy-log");
  assert.equal(fromLog.at, logAt);

  const fromToktop = classifyWorker(AGY_WORKER, { status: "done", atMs: now }, agyMenu(), { logFindings: [], quotaRows: [toktopRow, nonExhaustedRow] });
  assert.equal(fromToktop.kind, "quota");
  assert.equal(fromToktop.until, toktopUntil);

  const fromScreen = classifyWorker(AGY_WORKER, { status: "done", atMs: now }, agyMenu("Resets tomorrow at 12:50 AM."), { logFindings: [], quotaRows: [nonExhaustedRow, nullUsageRow] });
  assert.equal(fromScreen.kind, "quota");
  assert.equal(fromScreen.until, parseLocalReset("Resets tomorrow at 12:50 AM", now));

  const suspected = classifyWorker(AGY_WORKER, { status: "done", atMs: now }, agyMenu(""), { logFindings: [], quotaRows: [nonExhaustedRow] });
  assert.equal(suspected.kind, "suspected");
  assert.equal(suspected.pool, "claude");
});

test("agy quota menu with unknown model derives pool from menu text and ignores unrelated logs", (t) => {
  const f = fake(t);
  const now = f.now();
  const geminiLog = { kind: "quota", harness: "agy", pool: "gemini", until: new Date(now + 2 * 3600e3).toISOString(), reason: "gemini", source: "agy-log", at: new Date(now).toISOString() };
  const noModel = { name: "w", project: "demo", harness: "agy", model: null };
  const genericMenu = agyMenu("Resets tomorrow at 12:50 AM.").replace("third-party", "usage");

  const fromGeneric = classifyWorker(noModel, { status: "done", atMs: now }, genericMenu, { logFindings: [geminiLog], quotaRows: [] });
  assert.equal(fromGeneric.kind, "quota");
  assert.equal(fromGeneric.pool, null);
  assert.equal(fromGeneric.until, parseLocalReset("Resets tomorrow at 12:50 AM", now));

  const fromMenuPool = classifyWorker(noModel, { status: "done", atMs: now }, agyMenu("Resets tomorrow at 12:50 AM."), { logFindings: [geminiLog], quotaRows: [] });
  assert.equal(fromMenuPool.pool, "claude");
  assert.equal(fromMenuPool.until, parseLocalReset("Resets tomorrow at 12:50 AM", now));
});

test("agyQuotaMenu picks the parseable reset line and parseLocalReset handles uppercase durations", (t) => {
  const f = fake(t);
  const now = f.now();
  const screen = [
    RULE,
    "Quota limit reached",
    "Upgrade to reset your limits immediately.",
    "Resets tomorrow at 12:50 AM.",
    "> Upgrade to Acme Pro",
    "  Not now",
    "Keyboard: ↑/↓ Navigate · Enter Select · Esc Cancel",
    RULE,
    "? for shortcuts            auto · Claude Opus 5.5 · high",
  ].join("\n");
  assert.equal(agyQuotaMenu(screen, now)?.resetText, "Resets tomorrow at 12:50 AM");
  const expected = new Date(now + (4 * 3600 + 30 * 60 + 10) * 1000).toISOString();
  assert.equal(parseLocalReset("Resets in 4H30M10S", now), expected);
});

test("an unrelated button label does not set the agy quota menu pool", () => {
  for (const label of ["Upgrade to Acme Individual", "Add third-party credits"]) {
    const screen = agyMenu().replace("third-party quota", "quota").replace("Upgrade to Acme Pro", label);
    assert.equal(agyQuotaMenu(screen)?.pool, null, label);
  }
});

test("transient rate limits stay rate-limit and never become a usage limit", (t) => {
  const f = fake(t);
  for (const text of ["HTTP 429 from upstream API", "Error: too many requests, please retry"]) {
    const finding = classifyWorker(AGY_WORKER, { status: "done", atMs: f.now() }, text, { logFindings: [], quotaRows: [] });
    assert.equal(finding?.kind, "rate-limit", text);
  }
});

const AT = (hour) => `2030-01-01T0${hour}:00:00.000Z`;
const used = (hour, pct = 100) => ({ used_pct: pct, effective_cap_pct: 90, resets_at: hour === null ? null : AT(hour) });
const harness = (quota, more = {}) => ({ installed: true, authorized: true, max_concurrent: 4, live_workers: 0, quota, pools: {}, ...more });
const claude = { harness: "claude-code", model: "opus" };
const copilot = { harness: "copilot", model: "auto" };

for (const [what, status, candidates, expected] of [
  ["the candidate that frees up first", { "claude-code": harness([used(5)]), copilot: harness([used(3)]) }, [claude, copilot], AT(3)],
  ["the last of one candidate's full windows", { "claude-code": harness([used(5), used(7), used(9, 10)]) }, [claude], AT(7)],
  ["only what is installed and signed in", { "claude-code": harness([used(5)]), copilot: harness([used(3)], { authorized: false }) }, [claude, copilot], AT(5)],
  ["unknown when a full window names no reset", { "claude-code": harness([used(5), used(null)]) }, [claude], null],
  ["unknown when a candidate only waits for a free worker slot", { "claude-code": harness([used(5)]), copilot: harness([], { live_workers: 4 }) }, [claude, copilot], null],
]) {
  test(`the soonest reset is ${what}`, (t) => {
    fake(t);
    assert.equal(soonestReset(candidates, status), expected);
  });
}

test("a mark counts for the soonest reset until it expires", (t) => {
  const f = fake(t);
  const status = { "claude-code": harness([used(5)]) };
  writeState({ marks: { "claude-code": { until: AT(8), at: new Date(f.now()).toISOString(), source: "manual" } } });
  assert.equal(soonestReset([claude], status), AT(8));
  writeState({ marks: { "claude-code": { until: "2020-01-01T00:00:00.000Z", at: "2020-01-01T00:00:00.000Z", source: "manual" } } });
  assert.equal(soonestReset([claude], status), AT(5));
});
