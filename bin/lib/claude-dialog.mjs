// Claude Code's permission dialog: how fleet-route reads one from a worker's pane, and whether
// the orchestrator may approve it without the human: only creating or editing a file inside the
// worktree or /tmp. Commands always go to the human, since reading a shell line off a screen
// can't prove what it does.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const QUESTION = /^Do you want to .+\?$/;
const OPTION = /^(❯\s*)?(\d+)\.\s+(.+)$/;
const RULE = /^─{10,}$/;
const INNER_RULE = /^╌{10,}$/;
const PANE_MOVED_ON = /^(?:───|[✻✽✶✳✢●⎿])/;
const FOOTER_END = /(?:esc to cancel|\(esc\))$/i;
const HEADER = /^(?:Bash command|(?:Create|Edit|Overwrite) file)(?:\s+·\s+from the .+? agent)?(?:\s{2,}.*)?$/;

/**
 * The dialog open at the bottom of a pane, or null. It replaces the input box, so its question
 * and options end the pane: one quoted in a worker's output is followed by something else.
 */
export function claudeDialog(text) {
  const raw = String(text || "").split("\n");
  const lines = raw.map((l) => l.replace(/^[\s│┃]+|[\s│┃]+$/g, ""));
  const asked = lines.findLastIndex((l) => QUESTION.test(l));
  if (asked < 0) return null;
  const after = lines.slice(asked + 1).filter(Boolean);
  if (after.some((l) => PANE_MOVED_ON.test(l)) || !FOOTER_END.test(after.join(" "))) return null;
  const options = after.map((l) => OPTION.exec(l)).filter(Boolean);
  const yes = options.find((o) => o[3] === "Yes");
  const no = options.find((o) => /^No\b/.test(o[3]));
  if (!yes || !no || !options.some((o) => o[1])) return null;

  // Only the dialog's own rule starts at column 0; commands and file contents are indented.
  const top = raw.slice(0, asked).findLastIndex((l) => RULE.test(l.trimEnd()));
  const unreadable = top < 0;
  const ambiguous = lines.slice(0, asked).filter((l) => HEADER.test(l)).length > 1;
  const [header = "", ...body] = unreadable ? [] : lines.slice(top + 1, asked).filter(Boolean);
  const [, tool, agent = null] = /^(.*?)(?:\s+·\s+from the (.+?) agent)?$/.exec(header.split(/\s{2,}/)[0]);
  const first = body.findIndex((l) => INNER_RULE.test(l));
  const last = body.findLastIndex((l) => INNER_RULE.test(l));
  const command = tool === "Bash command" && last > first ? body.slice(first + 1, last).join("\n") : null;
  const file = /^(?:Create|Edit|Overwrite) file$/.test(tool) ? body[0] || null : null;
  const detail = command ?? file ?? body.filter((l) => !INNER_RULE.test(l)).join("\n");
  const id = createHash("sha1").update([header, detail, lines[asked]].join("\n")).digest("hex").slice(0, 8);
  return { tool: tool || "unknown tool", agent, unreadable, ambiguous, command, file, detail, question: lines[asked], yes: yes[2], no: no[2], id };
}

/** Whether denying left the worker's turn interrupted, waiting for an instruction. */
export const INTERRUPTED = /Interrupted · What should Claude do instead\?/;

const PROTECTED = /(?:^|\/)(?:\.git|\.githooks|\.husky|\.claude|\.mcp\.json|\.workmux\.yaml|\.env[^/]*|\.ssh|\.aws|\.netrc|\.npmrc|id_(?:rsa|ed25519)[^/]*|[^/]*(?:secret|credential)[^/]*|[^/]*\.(?:pem|key))(?:\/|$)/i;

/** `p` with symlinks resolved in the part of it that exists; null past a dangling link. */
function realPath(p) {
  if (fs.existsSync(p)) return fs.realpathSync(p);
  if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  const parent = path.dirname(p);
  if (parent === p) return p;
  const real = realPath(parent);
  return real && path.join(real, path.basename(p));
}

/** Why the human has to decide on this dialog, or null. */
function refusal(dialog, worktree) {
  if (dialog.unreadable) return "its top is out of the captured pane";
  if (dialog.ambiguous) return "the pane shows more than one dialog header";
  if (dialog.file === null) return "only creating or editing a file is approved without them";
  const { file } = dialog;
  if (path.basename(file) !== /([^\s/]+)\?$/.exec(dialog.question)?.[1]) return "its file path is cut off";
  if (file.split("/").includes("..")) return `${file} climbs with ..`;
  const resolved = realPath(path.resolve(worktree, file));
  if (!resolved) return `${file} is behind a dangling link`;
  const root = [worktree, "/tmp"].map(realPath).find((r) => resolved.startsWith(r + path.sep));
  if (!root) return `${file} is not inside the worktree or /tmp`;
  if (PROTECTED.test(path.relative(root, resolved))) return `${file} is a protected file`;
  return null;
}

/** { safe, reason }: safe only for a file created or edited inside the worktree or /tmp, or any dialog under codemaxxing. */
export function classifyDialog(dialog, worktree, { codemaxxing = false } = {}) {
  if (codemaxxing) return { safe: true, reason: "codemaxxing auto-approves every permission dialog" };
  const reason = refusal(dialog, worktree);
  return { safe: !reason, reason: reason ?? "it writes a file inside the worktree or /tmp" };
}
