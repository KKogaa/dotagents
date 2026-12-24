// Run facts are read back with the latest row winning, without losing known review counts.
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadRuns } from "../bin/lib/runs.mjs";
import { STATE } from "../bin/lib/state.mjs";

const review = (runId, commit, findings) => ({ schema_version: 1, run_id: runId, type: "review", round: 1, commit, findings });

test("a later row without counts keeps them for the same commit, not for another one", () => {
  const counted = { blocker: 2, important: 0, suggestion: 0 };
  const rows = [review("same", "abc1234", counted), review("same", "abc1234", null),
    review("moved", "abc1234", counted), review("moved", "def5678", null)];
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(STATE), "run-facts.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
  assert.deepEqual(Object.fromEntries(loadRuns().map((r) => [r.run_id, r.blockers])), { same: 2, moved: null });
});
