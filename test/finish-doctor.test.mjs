import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { finishChecks, readFinishFacts } from "../bin/lib/finish-doctor.mjs";
import { loadFleetConfig } from "../bin/lib/config-loader.mjs";

const HOOK = "~/.aiglobal/bin/fleet-worker finish --hook";
const READY = { installed: "/opt/dotagents", dotagents: true, workmux: { version: "1.0.0", turnEnd: { command: HOOK, enabled: true }, denyCheck: true } };
const ON = { mode: "on", rotate: "on" };
const checks = (facts = {}, finish = ON) => finishChecks({ ...READY, ...facts }, finish, "/cfg/local.json");
const notOk = (results) => results.filter((r) => r.level !== "ok");
const withWorkmux = (change, finish) => notOk(checks({ workmux: { ...READY.workmux, ...change } }, finish));
const only = (results, level, message) => {
  assert.deepEqual(results.map((r) => r.level), [level], JSON.stringify(results));
  assert.match(results[0].message, message);
};

test("a machine that is set up reports only ok", () => assert.deepEqual(notOk(checks()), []));

test("each missing piece has its own message naming what fixes it", () => {
  only(notOk(checks({ dotagents: false })), "warn", /git -C \/opt\/dotagents pull/);
  only(notOk(checks({ workmux: null })), "warn", /not installed: cargo install --git/);
  only(withWorkmux({ turnEnd: null }), "warn", /did not answer `turn-end`.*cargo install/);
  only(withWorkmux({ denyCheck: false }), "warn", /did not answer `codemaxxing check`.*cargo install/);
  only(withWorkmux({ turnEnd: { command: null, enabled: false } }), "warn", /config\.yaml:\non_turn_end:\n {2}command: ".*finish --hook"/);
  only(withWorkmux({ turnEnd: { command: "notify-send done", enabled: true } }), "warn", /another command \(notify-send done\)/);
  only(withWorkmux({ turnEnd: { command: HOOK, enabled: false } }), "warn", /on_turn_end\.enabled: true/);
});

test("off and dry-run are not failures, and name the override that turns finishing on", () => {
  for (const value of ["off", "dry-run"]) {
    const results = notOk(checks({}, { mode: value, rotate: value }));
    assert.deepEqual(results.map((r) => r.level), ["skip", "skip"]);
    assert.match(results[0].message, /\{"finish": \{"mode": "on"\}\} to \/cfg\/local\.json/);
    assert.match(results[1].message, /"rotate": "on"/);
  }
  const bare = notOk(checks({ workmux: null }, { mode: "off", rotate: "off" }));
  assert.deepEqual(bare.map((r) => r.level), ["skip", "skip", "skip"]);
});

test("rotate on without mode on is not reported as rotating", () => {
  for (const mode of ["off", "dry-run"]) {
    const results = notOk(checks({}, { mode, rotate: "on" }));
    assert.deepEqual(results.map((r) => r.level), ["skip", "warn"]);
    assert.match(results[1].message, /nothing is rotated: set finish\.mode to "on" in \/cfg\/local\.json/);
  }
});

test("a mode that is none of the three fails", () => only(notOk(checks({}, { mode: "On", rotate: "on" })), "fail", /finish\.mode "On"/));

test("finishing is off on a new machine until its override turns it on", () => {
  const overlayPath = path.join(process.env.HOME, "local.json");
  const finish = () => loadFleetConfig({ overlayPath }).config.finish;
  assert.deepEqual([finish().mode, finish().rotate], ["dry-run", "dry-run"]);
  for (const mode of ["on", "off"]) {
    fs.writeFileSync(overlayPath, JSON.stringify({ finish: { mode } }));
    assert.deepEqual([finish().mode, finish().rotate], [mode, "dry-run"]);
  }
});

test("facts come from the installed copy and workmux, and nothing is written", (t) => {
  const w = fake(t, (name, args) => (args[0] === "turn-end" ? JSON.stringify({ command: null, enabled: false }) : ""));
  const facts = readFinishFacts({ installed: process.env.HOME, workmuxVersion: "1.0.0" });
  assert.deepEqual(facts.workmux, { version: "1.0.0", turnEnd: { command: null, enabled: false }, denyCheck: true });
  assert.equal(facts.dotagents, false);
  assert.deepEqual(w.calls.map((c) => c.line), ["workmux turn-end status --json", "workmux codemaxxing check --help"]);
});

test("an older workmux is read as facts, not a crash, and an absent one is not asked", (t) => {
  const w = fake(t, () => ({ status: 2, stderr: "error: unrecognized subcommand" }));
  const old = readFinishFacts({ installed: process.env.HOME, workmuxVersion: "0.1.0" });
  assert.deepEqual([old.workmux.turnEnd, old.workmux.denyCheck], [null, false]);
  w.calls.length = 0;
  assert.equal(readFinishFacts({ installed: process.env.HOME, workmuxVersion: null }).workmux, null);
  assert.deepEqual(w.calls, []);
});
