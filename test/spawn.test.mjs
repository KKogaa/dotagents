// The disk, worker and exhausted-harness limits hold before a spawn.
import { fleet } from "./fake-fleet.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeState } from "../bin/lib/state.mjs";

process.env.FLEET_ROUTE_TOKTOP = "off";

const workers = (names) => Object.fromEntries(names.map((name) =>
  [`proj:${name}`, { name, project: "proj", harness: "claude-code", model: "opus" }]));

test("a spawn with room goes ahead", (t) => {
  const f = fleet(t);
  assert.equal(f.spawn(), 0, f.text());
  assert.equal(f.added().length, 1);
});

test("a project with codemaxxing on still gets an attended worker", (t) => {
  const f = fleet(t, { codemaxxing: "⚡ Codemaxxing is ON for this project (/repo/.workmux.yaml)\n" });
  assert.equal(f.spawn(), 0, f.text());
  assert.ok(!f.added()[0].args.includes("--codemaxxing"), f.added()[0].line);
});

test("an orchestrator whose switch is on gets an unattended worker", (t) => {
  const f = fleet(t, { orchestratorOn: true });
  assert.equal(f.spawn(), 0, f.text());
  assert.ok(f.added()[0].args.includes("--codemaxxing"), f.added()[0].line);
});

test("low disk space refuses before anything is created", (t) => {
  const f = fleet(t, { freeGb: 2 });
  assert.equal(f.spawn(), 3, f.text());
  assert.match(f.text(), /low disk space/);
  assert.deepEqual(f.calls, []);
});

test("the worker cap refuses a fifth Claude Code worker", (t) => {
  const f = fleet(t, { live: 4 });
  writeState({ workers: workers(f.names) });
  assert.equal(f.spawn(), 3, f.text());
  assert.match(f.text(), /concurrency cap \(4\/4\)/);
  assert.deepEqual(f.added(), []);
});

test("a harness marked exhausted gets no worker", (t) => {
  const f = fleet(t);
  writeState({ marks: { "claude-code": { until: null, at: new Date(f.now()).toISOString(), source: "manual" } } });
  assert.equal(f.spawn(), 3, f.text());
  assert.match(f.text(), /marked exhausted/);
  assert.deepEqual(f.added(), []);
});
