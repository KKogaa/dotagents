// Claude Code permission dialogs: detection, the approval classifier and approve/deny. The
// dialogs are panes captured from Claude Code 2.1.348.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyDialog, claudeDialog } from "../bin/lib/claude-dialog.mjs";

const rule = "─".repeat(100);
const inner = "╌".repeat(100);

const bashPane = (command, { header = " Bash command · from the general-purpose agent            ctrl+x r to report unwanted prompt", reason = [] } = {}) => [
  "✻ Waiting for 1 background agent to finish",
  rule,
  header,
  " Remove nothing.txt if present (forced, no error)",
  inner,
  ...command.split("\n").map((l) => ` ${l}`),
  inner,
  ...reason,
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don’t ask again for: sh -c \"rm -f ./nothing.txt\"",
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No",
  " tab to amend · ctrl+f twice to stop background agents · esc to cancel",
].join("\n");

const SUBAGENT_DIALOG = bashPane('sh -c "rm -f ./nothing.txt"', { reason: [" This shell -c script runs rm and could not be checked"] });

const createPane = (file) => [
  rule,
  " Create file",
  ` ${file}`,
  inner,
  "  1 hi",
  inner,
  ` Do you want to create ${path.basename(file)}?`,
  " ❯ 1. Yes",
  "   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session; Yes, and always allow access to",
  "      /tmp/claude-1000/scratchpad/other for this session (shift+tab)",
  "   3. No",
  " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
].join("\n");

const dirs = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function worktree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-dialog-"));
  dirs.push(dir);
  fs.symlinkSync("/etc", path.join(dir, "etc-link"));
  return dir;
}

test("reads a subagent's dialog: tool, agent, command and the Yes and No keys", () => {
  const d = claudeDialog(SUBAGENT_DIALOG);
  assert.equal(d.tool, "Bash command");
  assert.equal(d.agent, "general-purpose");
  assert.equal(d.command, 'sh -c "rm -f ./nothing.txt"');
  assert.deepEqual([d.yes, d.no], ["1", "4"]);
  assert.notEqual(claudeDialog(bashPane("rm -f ./other")).id, d.id);
});

test("a dialog quoted in output is not an open one", () => {
  const box = `\n${rule}\n❯ \n${rule}\n  ⏵⏵ auto mode on · esc to interrupt`;
  assert.equal(claudeDialog(SUBAGENT_DIALOG + box), null);
  assert.equal(claudeDialog(`${SUBAGENT_DIALOG}\n● That is what the worker saw.`), null);
  assert.equal(claudeDialog("Do you want to proceed?"), null);
});

const SAFE = [
  'sh -c "rm -f ./nothing.txt"',
  "rm -rf build dist",
  "mkdir -p /tmp/scratch/a && cp src/a.js /tmp/scratch/a/",
  "cd sub && ls -la | head -5",
  "grep -rn 'foo' src 2>/dev/null",
  "git status",
  "find . -name '*.log'",
];

const UNSAFE = [
  "rm -rf /home/someone/project",
  "rm -rf ../sibling",
  "rm -rf .",
  "rm -rf /tmp",
  "rm -rf /tmp/*",
  "rm -rf $DIR",
  "rm -rf ~/x",
  "rm -rf \"$(pwd)\"",
  "rm -f etc-link/hosts",
  "cat .env",
  "rm -rf .git",
  "cp a /etc/a",
  "cp -t/etc a",
  "echo x > /etc/hosts",
  "git push origin main",
  "git -C /etc status",
  "sudo rm -f a",
  "curl https://example.invalid",
  "node deploy.js",
  "/bin/rm a",
  "FOO=1 rm a",
  "find . -exec rm {} ;",
  "rg --pre ./x foo",
  "cd /etc && rm passwd",
  "sh -c 'sh -c \"rm a\"'",
  "sh -c 'rm -rf /'",
  "rm -f a\n/etc/passwd",
  "rm -rf a…",
];

test("the classifier passes only commands that stay inside the worktree or /tmp", () => {
  const dir = worktree();
  const verdict = (command) => classifyDialog(claudeDialog(bashPane(command)), dir);
  for (const command of SAFE) assert.equal(verdict(command).safe, true, `${command}: ${verdict(command).reason}`);
  for (const command of UNSAFE) assert.equal(verdict(command).safe, false, command);
});

test("the classifier checks a file dialog's path and rejects dialogs it can't read", () => {
  const dir = worktree();
  const safe = (pane) => classifyDialog(claudeDialog(pane), dir).safe;
  assert.equal(safe(createPane("src/new.txt")), true);
  assert.equal(safe(createPane("/tmp/scratch/new.txt")), true);
  assert.equal(safe(createPane("../other/new.txt")), false);
  assert.equal(safe(createPane("/etc/new.txt")), false);
  assert.equal(safe(createPane(".claude/settings.local.json")), false);
  assert.equal(safe(createPane("src/new.txt").replace("create new.txt?", "create new.txt.bak?")), false);
  assert.equal(safe(SUBAGENT_DIALOG.replaceAll(inner, "")), false);
  assert.equal(safe(SUBAGENT_DIALOG.split("\n").slice(3).join("\n")), false);
});
