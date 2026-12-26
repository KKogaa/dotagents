// A screen that shows a command still running counts as working, whatever workmux says; a dialog does not.
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { isRunningFooter } from "../bin/lib/panes.mjs";

const RULE = "─".repeat(80);
const MODE = "? for shortcuts            auto · Gemini Helium · medium";
const DIALOG = [RULE, " Bash command", " Remove the build folder", "╌".repeat(80), "   rm -rf /home/someone/build", "╌".repeat(80),
  " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " esc to cancel"].join("\n");

for (const [what, text, running] of [
  ["agy's running command", `● Running command...\n\n${RULE}\n> \n${RULE}\n${MODE}`, true],
  ["agy's cancel hint", `● Edited src/a.js\n${RULE}\n> \n${RULE}\nesc to cancel            auto · Gemini Helium · medium`, true],
  ["Claude Code's working line", "✻ Working (12s · esc to interrupt)", true],
  ["a finished agy turn", `● Ran 2 commands\n\n  All done.\n${RULE}\n> \n${RULE}\n${MODE}`, false],
  ["an open permission dialog", DIALOG, false],
  ["a subagent's row", `  ● Agent(reviewer: PR Reviewer) · Gemini Helium  Running command · 6s\n${MODE}`, false],
  ["text about a command", "I was running command line checks and they passed.", false],
]) {
  test(`${what} ${running ? "counts" : "does not count"} as running`, () => assert.equal(isRunningFooter(text), running));
}
