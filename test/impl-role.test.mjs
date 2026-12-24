// Which implementation role a story gets.
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveImplRole } from "../bin/lib/router.mjs";

const ROUTING = { hard_label: "hard", escalate_after_failed_reviews: 2 };

test("resolveImplRole picks hard for the label or enough failed reviews and leaves other roles alone", () => {
  const cases = [
    ["developer", [], 0, "implement", "standard", false, "default"],
    ["implement", ["story"], 1, "implement", "standard", false, "default"],
    ["developer", ["hard"], 0, "hard", "hard", false, "label"],
    ["developer", [], 2, "hard", "hard", true, "review-failures"],
    ["hard", [], 0, "hard", "hard", false, "role"],
    ["light", ["hard"], 5, "light", "light", false, "role"],
    ["review", ["hard"], 5, "review", null, false, "role"],
  ];
  for (const [requestedRole, labels, priorFailedReviews, role, difficulty, escalated, reason] of cases) {
    assert.deepEqual(resolveImplRole({ requestedRole, labels, priorFailedReviews, routing: ROUTING }),
      { role, difficulty, escalated, reason }, `${requestedRole} ${labels} ${priorFailedReviews}`);
  }
});
