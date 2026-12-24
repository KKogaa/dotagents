// The quota limit holds before a spawn. A file of its own: the quota is read once per process.
import { fleet } from "./fake-fleet.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const toktop = (now) => JSON.stringify({ quotas: [{ harness: "claude-code", group: "all", window: "weekly", used_pct: 100,
  fetched_at: new Date(now).toISOString(), resets_at: new Date(now + 86400e3).toISOString() }] });

test("a used-up quota refuses the spawn", (t) => {
  const f = fleet(t, { toktop });
  assert.equal(f.spawn(), 3, f.text());
  assert.match(f.text(), /weekly quota 100% used/);
  assert.deepEqual(f.added(), []);
});
