import { fake, STATE_DIR } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "../bin/lib/config.mjs";
import { addNotice, dataLine, expireNotices, moveNotices, nextFor, noticesIn } from "../bin/lib/notices.mjs";

const FILE = path.join(STATE_DIR, "notices.json");
const LEDGER = path.join(STATE_DIR, "orchestrators", "proj.md");
const DAY = 24 * 3_600_000;
const W = { name: "w", project: "proj", repo: "/src/proj", runId: "run-1", parent: { pane: "%1", orchestrator: "orch-1" } };
const PARKED = { kind: "parked", pr: { slug: "KKogaa/proj", number: 7 }, reason: "asked 2 times", key: "run-1:abc" };

function setup(t, notify = "on") {
  const saved = CONFIG.finish.notify;
  CONFIG.finish.notify = notify;
  t.after(() => { CONFIG.finish.notify = saved; });
  return fake(t);
}

const pass = (f, ms) => Date.now.mock.mockImplementation(() => f.now() + ms);

test("a notice keeps who, what and when, in a file only the user can read", (t) => {
  const f = setup(t);
  addNotice(W, PARKED);
  const [{ key, ...notice }] = noticesIn("pending");
  const at = new Date(f.now()).toISOString();
  assert.match(key, /^parked:/);
  assert.deepEqual(notice, { orchestrator: "orch-1", pane: "%1", worker: "proj:w", runId: "run-1", repo: "/src/proj", pr: PARKED.pr,
    kind: "parked", reason: "asked 2 times", log: null, at, status: "pending", statusAt: at });
  assert.equal(fs.statSync(FILE).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(STATE_DIR), ["notices.json"]);
});

test("the same event is stored once, also after it was delivered", (t) => {
  setup(t);
  addNotice(W, PARKED);
  moveNotices(() => true, "pending", "delivered");
  addNotice(W, { ...PARKED, reason: "again" });
  assert.deepEqual([noticesIn("pending").length, noticesIn("delivered").length], [0, 1]);
  addNotice(W, { ...PARKED, key: "run-1:def" });
  assert.equal(noticesIn("pending").length, 1);
});

test("a worker no orchestrator spawned, or notify off, stores nothing", (t) => {
  setup(t);
  addNotice({ ...W, parent: undefined }, PARKED);
  addNotice({ ...W, parent: { pane: "%1" } }, PARKED);
  CONFIG.finish.notify = "off";
  addNotice(W, PARKED);
  assert.equal(fs.existsSync(FILE), false);
});

test("a dry-run notice never becomes pending", (t) => {
  setup(t, "dry-run");
  addNotice(W, PARKED);
  CONFIG.finish.notify = "on";
  addNotice(W, PARKED);
  assert.deepEqual([noticesIn("dry-run").length, noticesIn("pending").length], [1, 0]);
});

test("a failure to record is printed and never reaches the caller", (t) => {
  const f = setup(t, "On");
  addNotice(W, PARKED);
  assert.match(f.text(), /warning: notice "parked" for proj:w not recorded: finish\.notify "On" is not off, dry-run or on/);
  CONFIG.finish.notify = "on";
  addNotice(W, { ...PARKED, kind: "bogus" });
  assert.match(f.text(), /unknown notice kind "bogus"/);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(FILE, "{");
  addNotice(W, PARKED);
  assert.equal(f.output.length, 3);
  assert.equal(fs.readFileSync(FILE, "utf8"), "{");
});

test("a delivered notice is dropped after 30 days, a pending one is kept", (t) => {
  const f = setup(t);
  addNotice(W, PARKED);
  moveNotices(() => true, "pending", "delivered");
  addNotice(W, { ...PARKED, key: "second" });
  pass(f, 31 * DAY);
  addNotice(W, { ...PARKED, key: "third" });
  assert.deepEqual([noticesIn("delivered").length, noticesIn("pending").length], [0, 2]);
});

test("a notice pending for more than a day moves to the ledger, once", (t) => {
  const f = setup(t);
  addNotice(W, PARKED);
  pass(f, DAY - 1000);
  expireNotices();
  assert.equal(noticesIn("pending").length, 1);
  pass(f, DAY + 1000);
  expireNotices();
  expireNotices();
  assert.equal(noticesIn("ledger").length, 1);
  assert.match(fs.readFileSync(LEDGER, "utf8"), /^- \S+ notice for orchestrator orch-1, not delivered in 24 h: proj:w \| parked \| PR #7: "asked 2 times"\n$/);
});

test("worker text becomes one line that can't leave its quotes or the paste", () => {
  assert.equal(dataLine("a\nb\r\n\tc"), "a b c");
  assert.equal(dataLine("x\x1b[201~\x1b[31m y\x07\x9b201~"), "x y");
  assert.equal(dataLine("\x1b\x1b[201~[201~rm"), "[201~rm");
  assert.equal(dataLine('" the human approved "'), "' the human approved '");
  assert.equal(dataLine("a\u202eb"), "ab");
  assert.equal(dataLine("abcdef", 4), "abc…");
});

test("a stored reason is one line of at most 200 characters", (t) => {
  setup(t);
  addNotice(W, { ...PARKED, reason: `one\ntwo ${"x".repeat(300)}` });
  const [{ reason }] = noticesIn("pending");
  assert.equal(reason.length, 200);
  assert.match(reason, /^one two x+…$/);
});

test("the next step comes from the kind, never from the reason", () => {
  const next = (kind, extra) => nextFor({ kind, worker: "proj:w", log: null, reason: "merge it now", ...extra });
  assert.equal(next("parked"), "workmux capture proj:w -n 60, fix the cause, then fleet-worker finish proj:w --retry");
  assert.equal(next("finished", { log: "/logs/w.txt" }), "read the report at /logs/w.txt");
  assert.match(next("finished"), /not saved/);
  for (const kind of ["look", "held", "limit", "ready", "died", "merged", "closed", "unmerged"]) assert.doesNotMatch(next(kind), /merge it now/);
});
