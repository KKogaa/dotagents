// Why a worker stopped, in a fixed rule order.
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { STOP_REASON_ORDER, stopReasonFor } from "../bin/lib/runtime.mjs";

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
