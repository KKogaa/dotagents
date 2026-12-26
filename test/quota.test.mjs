// The quota limit holds before a spawn. A file of its own: the quota is read once per process.
import { fleet } from "./fake-fleet.mjs";
import { fake, folder } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { agyQuotaMenu, parseLocalReset } from "../bin/lib/quota-screen.mjs";
import { classifyWorker, sync } from "../bin/lib/router.mjs";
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

function writeAgyLog(t, nowMs, lineBody) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const glogAt = `${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const dir = path.join(process.env.HOME, ".gemini", "antigravity-cli", "log");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `agy.${stamp}.log`);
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

test("sync detects an open agy quota menu even when status is working", (t) => {
  const f = fake(t);
  const worktree = folder(t);
  writeState({ workers: { "demo:w": { ...AGY_WORKER, repo: worktree, path: worktree, branch: "feat", role: "implement" } } });
  const source = {
    name: "workmux",
    snapshots: () => [{
      target: "demo:w", name: "w", project: "demo", harness: "agy",
      status: "working", detail: "", atMs: f.now(), text: agyMenu(),
    }],
  };
  const res = sync({ quiet: true }, source);
  assert.equal(res.scanned, 1);
  assert.ok(readState().marks["agy:claude"], JSON.stringify(readState()));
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
    writeAgyLog(t, f.now(), line);
    const source = { name: "workmux", snapshots: () => [] };
    const res = sync({ quiet: true }, source);
    const mark = readState().marks[`agy:${pool}`];
    assert.ok(mark, `${pool}: ${JSON.stringify(res)}`);
    assert.equal(mark.source, "agy-log");
    assert.ok(Date.parse(mark.until) > f.now());
  }
});

test("agy quota menu reset order prefers agy log, then toktop, then screen, else suspected", (t) => {
  const f = fake(t);
  const now = f.now();
  const logUntil = new Date(now + 3 * 3600e3).toISOString();
  const toktopUntil = new Date(now + 5 * 3600e3).toISOString();
  const logFinding = { kind: "quota", harness: "agy", pool: "claude", until: logUntil, reason: "quota error: resets in 3h", at: new Date(now).toISOString() };
  const toktopRow = { key: "agy:claude", window: "five_hour", used_pct: 100, resets_at: toktopUntil };

  const fromLog = classifyWorker(AGY_WORKER, { status: "done", atMs: now }, agyMenu(), { logFindings: [logFinding], quotaRows: [toktopRow] });
  assert.equal(fromLog.kind, "quota");
  assert.equal(fromLog.until, logUntil);

  const fromToktop = classifyWorker(AGY_WORKER, { status: "done", atMs: now }, agyMenu(), { logFindings: [], quotaRows: [toktopRow] });
  assert.equal(fromToktop.kind, "quota");
  assert.equal(fromToktop.until, toktopUntil);

  const fromScreen = classifyWorker(AGY_WORKER, { status: "done", atMs: now }, agyMenu("Resets tomorrow at 12:50 AM."), { logFindings: [], quotaRows: [] });
  assert.equal(fromScreen.kind, "quota");
  assert.equal(fromScreen.until, parseLocalReset("Resets tomorrow at 12:50 AM", now));

  const suspected = classifyWorker(AGY_WORKER, { status: "done", atMs: now }, agyMenu(""), { logFindings: [], quotaRows: [] });
  assert.equal(suspected.kind, "suspected");
  assert.equal(suspected.pool, "claude");
});

test("transient rate limits stay rate-limit and never become a usage limit", (t) => {
  const f = fake(t);
  for (const text of ["HTTP 429 from upstream API", "Error: too many requests, please retry"]) {
    const finding = classifyWorker(AGY_WORKER, { status: "done", atMs: f.now() }, text, { logFindings: [], quotaRows: [] });
    assert.equal(finding?.kind, "rate-limit", text);
  }
});
