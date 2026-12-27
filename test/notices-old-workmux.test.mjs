import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG } from "../bin/lib/config.mjs";
import { addNotice, noticesIn } from "../bin/lib/notices.mjs";
import { deliverNotices, noticesCmd } from "../bin/lib/notices-deliver.mjs";

test("a workmux without send --if-idle types nothing, keeps notices pending and says wait", (t) => {
  const saved = { ...CONFIG.finish };
  Object.assign(CONFIG.finish, { notify: "on", mode: "on" });
  process.env.TMUX_PANE = "%1";
  t.after(() => {
    Object.assign(CONFIG.finish, saved);
    delete process.env.TMUX_PANE;
  });
  const f = fake(t, (name, args) => {
    if (name === "tmux" && args[0] === "list-panes") return "%1 orch-1\n";
    if (name === "tmux") return args.at(-1) === "@workmux_orchestrator" ? "orch-1" : "1";
    if (args[0] === "status") return JSON.stringify({ agents: [{ pane_id: "%1", agent_kind: "claude" }] });
    return args.join(" ") === "send --help" ? "  --wait  Wait for the agent" : undefined;
  });
  addNotice({ name: "w", project: "proj", repo: "/src/proj", parent: { pane: "%1", orchestrator: "orch-1" } }, { kind: "limit", key: "a" });
  assert.deepEqual(deliverNotices().map((r) => [r.result, r.why]), [["pending", "workmux send has no --if-idle"]]);
  assert.deepEqual(f.ran(/^workmux send (?!--help)/), []);
  assert.equal(noticesIn("pending").length, 1);
  noticesCmd({ status: true });
  assert.equal(f.text(), "wait: workmux send has no --if-idle");
});
