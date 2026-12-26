import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyWorker } from "../bin/lib/router.mjs";

const RULE = "─".repeat(60);
const CLAUDE_BOX = [RULE, "❯ push it", RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"];
const CLAUDE_END = ["", "✻ Crunched for 14s · done 10:49 PM", "", ...CLAUDE_BOX];
const OPENCODE_BOX = ["", "  ┃", "  ┃", "  ┃  Build  GLM-5 Demo Plan", "  ╹▀▀▀▀▀▀▀▀", "       tab agents  ctrl+p commands"];
const AGY_BOX = ["", RULE, ">", RULE, "? for shortcuts            auto · Gemini · high"];

const kindOf = (t, harness, lines, agent = {}) => {
  const f = fake(t);
  const worker = { name: "w", project: "demo", harness, model: null };
  return classifyWorker(worker, { status: "done", atMs: f.now(), ...agent }, lines.join("\n"), { logFindings: [], quotaRows: [] })?.kind;
};

const DIFF = [
  "● Update(test/orders.test.mjs)",
  "  ⎿  Added 3 lines",
  "      40 +test(\"retries\", () => {",
  "      41 +  for (const text of [\"HTTP 429 from the demo API\", \"Error: too many requests, slow down\",",
  "         +\"Usage limit reached for 5 hour\"]) {",
  "      42 +  }",
];

const QUOTED = [
  ["a diff", "claude-code", [...DIFF, "", "  Ran 1 shell command", "", "● Committed. Tell me: push it.", ...CLAUDE_END]],
  ["a diff that is the last thing on the screen", "claude-code", [...DIFF, ...CLAUDE_END]],
  ["tool output that is the last thing on the screen", "claude-code",
    ["● Bash(cat fixture.txt)", "  ⎿  You've hit your weekly limit · resets 3pm", ...CLAUDE_END]],
  ["a file read", "claude-code", ["● Read(fixture.txt)", "  ⎿  Error: Rate limit reached for requests", "", "● Read it.", ...CLAUDE_END]],
  ["the agent's own message", "claude-code", ["● HTTP 429 from the demo API is now retried.", ...CLAUDE_END]],
  ["the agent's own message opening like an API error", "claude-code", ["● API Error: 429 too many requests is now retried.", ...CLAUDE_END]],
  ["the last paragraph of the agent's own message", "claude-code",
    ["● Done.", "", "  You've hit your weekly limit is the text it looks for.", ...CLAUDE_END]],
  ["the agent's own message", "agy", ["● Ran (npm test) (ctrl+o to expand)", "", "  Error: too many requests is now retried.", ...AGY_BOX]],
  ["the agent's own message", "copilot", ["● Rate limit reached for requests is now retried."]],
  ["the agent's own message", "opencode", ["     Rate limit reached for requests is now retried.", "", "     ▣  Build · GLM-5 · 3.1s", ...OPENCODE_BOX]],
  ["tool output before a normal end", "opencode",
    ["  ┃  $ cat fixture.txt", "  ┃", "  ┃  Error: Usage limit reached for 5 hour", "", "     All set.", "", "     ▣  Build · GLM-5 · 3.1s", ...OPENCODE_BOX]],
];

for (const [where, harness, screen] of QUOTED) {
  test(`${harness}: limit wording in ${where} is not a limit`, (t) => assert.equal(kindOf(t, harness, screen), "ok"));
}

const STOPPED = [
  ["claude-code", "suspected", ["● Bash(npm test)", "  ⎿  ok", "  ⎿  You've hit your 5-hour limit · resets 6:10pm (Etc/UTC)", "     /upgrade to keep going", ...CLAUDE_END]],
  ["claude-code", "quota", ["● I will run the tests.", "", "● You've hit your weekly limit · resets in 2h", ...CLAUDE_END]],
  ["claude-code", "rate-limit", [...DIFF, "", "  ⎿  API Error: 429 too many requests", ...CLAUDE_END]],
  ["claude-code", "rate-limit", ["● API Error: Request rejected (429) · too many requests", ...CLAUDE_END]],
  ["claude-code", "rate-limit", ['● API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}', ...CLAUDE_END]],
  ["agy", "quota", ["● Ran (npm test) (ctrl+o to expand)", "", "RESOURCE_EXHAUSTED (code 429): Individual quota reached.", "Resets in 2h10m5s.", ...AGY_BOX]],
  ["copilot", "rate-limit", ["● Running the tests.", "", "✗ Execution failed: Error: HTTP 429 too many requests"]],
  ["opencode", "rate-limit", ["     Running the tests.", "", "  ┃", "  ┃  Rate limit reached for requests", "  ┃", "", "     ▣  Build · GLM-5 · 3.1s", ...OPENCODE_BOX]],
  ["opencode", "quota", ["Error: Usage limit reached for 5 hour. Your limit resets soon."]],
];

for (const [harness, kind, screen] of STOPPED) {
  test(`${harness}: a turn stopped by the harness's own limit line is ${kind}: ${screen[0]}`, (t) => {
    assert.equal(kindOf(t, harness, screen), kind);
  });
}

test("every configured limit pattern counts at the start of an error row", (t) => {
  assert.equal(kindOf(t, "copilot", ["● Working.", "", "✗ Too many concurrent sessions"]), "rate-limit");
  assert.equal(kindOf(t, "copilot", ["● Working.", "", "✗ Weekly limit exceeded"]), "suspected");
  assert.equal(kindOf(t, "copilot", ["● Working.", "", "✗ Monthly usage limit reached"]), "suspected");
  assert.equal(kindOf(t, "copilot", ["● Working.", "", "✗ HTTP/1.1 429 Too Many Requests"]), "rate-limit");
});

const REPORT = ["● Final report: the PR merged.", "", "  It now ignores quota and usage limit wording in a final message.", ...CLAUDE_END];
const QUOTING_DETAIL = "It now ignores quota and usage limit wording in a final message.";

test("a check status with the harness's detail and screen quoting limit words is an ended turn", (t) => {
  assert.equal(kindOf(t, "claude-code", REPORT, { status: "check", detail: QUOTING_DETAIL }), "ok");
});

test("a check status alone is not a limit", (t) => {
  assert.equal(kindOf(t, "claude-code", ["● Stopped.", ...CLAUDE_END], { status: "check" }), "ok");
  assert.equal(kindOf(t, "copilot", ["● Rate limit reached for requests", "", "● Stopped."], { status: "check" }), "ok");
});

test("a check status still finds the harness's own limit line", (t) => {
  const screen = ["● You've hit your weekly limit · resets in 2h", ...CLAUDE_END];
  assert.equal(kindOf(t, "claude-code", screen, { status: "check", detail: "You've hit your weekly limit · resets in 2h" }), "quota");
});
