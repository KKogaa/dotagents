import { folder } from "./fakes.mjs";
import { transcript, assistant, user } from "./transcripts.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { lastAssistantMessage } from "../bin/lib/claude-transcript.mjs";

const read = (t, rows) => {
  const cwd = folder(t);
  transcript(cwd, "s1", rows);
  return lastAssistantMessage(cwd, "s1");
};

test("the text blocks of the last message are joined, and rows that are not turns are skipped", (t) => {
  assert.equal(read(t, [user("go"), assistant("m1", { type: "thinking", thinking: "hm" }), assistant("m1", "Final report:"),
    assistant("m1", "done"), { type: "system", subtype: "turn_duration" },
    { ...assistant("m2", "subagent noise"), isSidechain: true }]), "Final report:\ndone");
});

for (const [what, later] of [["a user prompt", user("one more thing")], ["a tool result", user([{ type: "tool_result" }])]]) {
  test(`a session that goes on with ${what} has no last message`, (t) => {
    assert.equal(read(t, [assistant("m1", "Final report: done"), later]), null);
  });
}

test("a later message replaces an earlier one", (t) => {
  assert.equal(read(t, [assistant("m1", "Final report: done"), user("again"), assistant("m2", "On it.")]), "On it.");
});

test("only the tail of a large transcript is read", (t) => {
  assert.equal(read(t, ["x".repeat(2 * 1024 * 1024), assistant("m1", "Final report: done")]), "Final report: done");
});

test("a malformed, missing or unnamed transcript gives null", (t) => {
  assert.equal(read(t, [assistant("m1", "Final report: done"), "{not json"]), null);
  assert.equal(lastAssistantMessage(folder(t), "s1"), null);
  assert.equal(lastAssistantMessage(folder(t), null), null);
  assert.equal(lastAssistantMessage(folder(t), "../s1"), null);
});
