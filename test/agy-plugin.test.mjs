import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SUBAGENT_MODEL, VALID_MODEL_TIERS, validateAgentModels } from "../bin/agy-plugin";

test("SUBAGENT_MODEL routes light subagents to flash_lite", () => {
  for (const agent of ["comment-sicko", "e2e", "review-verifier", "product-explorer"]) {
    assert.equal(SUBAGENT_MODEL[agent], "flash_lite");
  }
});

test("validateAgentModels accepts all valid agy model tiers", () => {
  const res = validateAgentModels({
    developer: "inherit",
    "comment-sicko": "flash_lite",
    probe: "flash",
    heavy: "pro",
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.invalid, []);
  assert.deepEqual([...VALID_MODEL_TIERS].sort(), ["flash", "flash_lite", "inherit", "pro"]);
});

test("validateAgentModels rejects concrete model IDs and unknown tiers", () => {
  const res = validateAgentModels({
    developer: "inherit",
    "review-verifier": "gemini-4-neon-low",
    e2e: "fast",
  });
  assert.equal(res.ok, false);
  assert.deepEqual(res.invalid, [
    { agent: "review-verifier", model: "gemini-4-neon-low" },
    { agent: "e2e", model: "fast" },
  ]);
  assert.match(res.error, /review-verifier \(gemini-4-neon-low\)/);
  assert.match(res.error, /e2e \(fast\)/);
  assert.match(res.error, /inherit, flash_lite, flash, pro/);
});
