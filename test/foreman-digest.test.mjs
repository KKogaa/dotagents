// Tests for `fleet-route foreman-digest`: the weekly ntfy push built from foreman's decision log.
// A throwaway XDG_STATE_HOME holds the log and a local HTTP server stands in for ntfy: no real network.
//   node --test test/foreman-digest.test.mjs
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "fleet-route");
const NOW = Date.parse("2026-12-22T08:00:00Z");
const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const at = (daysAgo) => new Date(NOW - daysAgo * 86400e3).toISOString().replace(/\.\d+Z$/, "Z");
const cycle = (daysAgo, fields) => ({ schema_version: 1, at: at(daysAgo), type: "cycle", repo: "KKogaa/proj", action: "idle",
  outcomes: [], parked: 0, quota: {}, ...fields });

function fakeNtfy(status = 200) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, title: req.headers.title, auth: req.headers.authorization, body });
      res.writeHead(status).end("{}");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    received, url: `http://127.0.0.1:${server.address().port}/weekly`, close: () => server.close(),
  })));
}

async function digest(rows, { ntfy, args = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-digest-test-"));
  tempDirs.push(dir);
  const state = path.join(dir, "state");
  if (rows) {
    fs.mkdirSync(path.join(state, "dotagents"), { recursive: true });
    fs.writeFileSync(path.join(state, "dotagents", "foreman-decisions.jsonl"), rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n");
  }
  const env = { PATH: process.env.PATH, HOME: path.join(dir, "home"), XDG_STATE_HOME: state, XDG_CONFIG_HOME: path.join(dir, "config"),
    ...(ntfy ? { NTFY_URL: ntfy.url, NTFY_TOKEN: "tk_FAKEtokenThatMustNeverPrint" } : {}) };
  const child = spawn(process.execPath, [SCRIPT, "foreman-digest", "--until", at(0), ...args], { env });
  let out = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { out += c; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.ok(!out.includes("FAKEtoken"));
  return { code, out };
}

test("a week of decisions: one push grouped by source with parked counts and quota used", async () => {
  const ntfy = await fakeNtfy();
  const rows = [
    cycle(6, { action: "dispatch", item: "KKogaa/proj#1", source: "board", quota: { "claude-code:five_hour": 10, "claude-code:weekly": 20 } }),
    cycle(5, { outcomes: [{ item: "KKogaa/proj#1", result: "merged", source: "board", pr: 11 }], parked: 1, quota: { "claude-code:weekly": 35 } }),
    cycle(4, { action: "dispatch", item: "ci:build", source: "ci" }),
    cycle(3, { outcomes: [{ item: "ci:build", result: "merged", source: "ci", pr: 12 }, { item: "alert:4", result: "merged", source: "alerts", pr: 13 }] }),
    cycle(2, { outcomes: [{ item: "KKogaa/dotagents#9", result: "merged", source: "proposals", pr: 14 }, { item: "KKogaa/proj#2", result: "failed", source: "board" }], parked: 2, quota: { "claude-code:weekly": 30 } }),
    cycle(9, { outcomes: [{ item: "KKogaa/proj#0", result: "merged", source: "board", pr: 1 }] }),
    "not json",
    cycle(1, { outcomes: [{ item: "KKogaa/proj#1", result: "merged", source: "board", pr: 11 }], parked: 1 }),
  ];
  const r = await digest(rows, { ntfy });
  ntfy.close();
  assert.equal(r.code, 0, r.out);
  assert.equal(ntfy.received.length, 1);
  const [push] = ntfy.received;
  assert.equal(push.method, "POST");
  assert.equal(push.auth, "Bearer tk_FAKEtokenThatMustNeverPrint");
  assert.equal(push.title, "Foreman weekly digest: 4 merged");
  assert.match(push.body, /Merged 4: board 1, ci 1, alerts 1, proposals 1/);
  assert.match(push.body, /board: KKogaa\/proj#1 \(PR #11\)/);
  assert.match(push.body, /proposals: KKogaa\/dotagents#9 \(PR #14\)/);
  assert.match(push.body, /Dispatched 2, failed 1, gated 0/);
  assert.match(push.body, /Parked: 1 now, peak 2/);
  assert.match(push.body, /Quota used \(peak\): claude-code:five_hour 10%, claude-code:weekly 35%/);
  assert.ok(!push.body.includes("proj#0"), "rows older than the window are left out");
});

test("an empty week says nothing ran and why: no cycles logged", async () => {
  const ntfy = await fakeNtfy();
  const r = await digest([cycle(20, { action: "dispatch", item: "KKogaa/proj#1" })], { ntfy });
  ntfy.close();
  assert.equal(r.code, 0, r.out);
  assert.equal(ntfy.received.length, 1);
  assert.equal(ntfy.received[0].title, "Foreman weekly digest: nothing ran");
  assert.match(ntfy.received[0].body, /Nothing ran: foreman logged no cycles/);
});

test("an empty week with cycles gives the idle and pause reasons", async () => {
  const ntfy = await fakeNtfy();
  const rows = [
    cycle(5, { reason: "backlog empty" }), cycle(4, { reason: "backlog empty" }),
    cycle(3, { action: "pause_until", reason: "quota slice reached (weekly: +31/30)" }),
  ];
  const r = await digest(rows, { ntfy });
  ntfy.close();
  assert.equal(r.code, 0, r.out);
  assert.match(ntfy.received[0].body, /Nothing ran: 3 cycles ran but dispatched nothing: 2 idle \(last: backlog empty\), 1 pause_until \(last: quota slice reached/);
});

test("the digest says when the proposer hit its weekly limit and how many proposals wait", async () => {
  const limited = cycle(2, { reason: "backlog empty; proposer: weekly limit reached", proposer_limited: true });
  const quiet = await digest([limited, limited], { args: ["--dry-run"] });
  assert.match(quiet.out, /weekly limit reached, foreman idled with an empty backlog \(2 cycles\)/);
  const busy = await digest([cycle(3, { action: "dispatch", item: "ci:build" }), cycle(3, { proposals_filed: 3 }), limited], { args: ["--dry-run"] });
  assert.match(busy.out, /Proposals filed, waiting for your yes: 3/);
  assert.match(busy.out, /weekly limit reached, foreman idled with an empty backlog \(1 cycle\)/);
});

test("a missing log file is an empty week", async () => {
  const r = await digest(null, { args: ["--dry-run"] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /nothing ran/);
});

test("--dry-run sends nothing; no NTFY_URL or an ntfy error fails", async () => {
  const ntfy = await fakeNtfy();
  const dry = await digest([cycle(1)], { ntfy, args: ["--dry-run"] });
  assert.equal(dry.code, 0, dry.out);
  assert.equal(ntfy.received.length, 0);
  const noUrl = await digest([cycle(1)]);
  assert.notEqual(noUrl.code, 0);
  assert.match(noUrl.out, /NTFY_URL/);
  ntfy.close();
  const bad = await fakeNtfy(500);
  const failed = await digest([cycle(1)], { ntfy: bad });
  bad.close();
  assert.notEqual(failed.code, 0);
  assert.match(failed.out, /HTTP 500/);
});
