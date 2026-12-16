// Claude Code's permission dialog: how fleet-route reads one from a worker's pane, and the
// conservative test for whether the orchestrator may approve it without the human. Anything
// this can't prove stays inside the worktree or /tmp goes to the human.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const QUESTION = /^Do you want to .+\?$/;
const OPTION = /^(❯\s*)?(\d+)\.\s+(.+)$/;
const RULE = /^─{10,}$/;
const INNER_RULE = /^╌{10,}$/;
const PANE_MOVED_ON = /^(?:───|[✻✽✶✳✢●⎿])/;
const FOOTER_END = /(?:esc to cancel|\(esc\))$/i;

/**
 * The dialog open at the bottom of a pane, or null. It replaces the input box, so its question
 * and options end the pane: one quoted in a worker's output is followed by something else.
 */
export function claudeDialog(text) {
  const lines = String(text || "").split("\n").map((l) => l.replace(/^[\s│┃]+|[\s│┃]+$/g, ""));
  const asked = lines.findLastIndex((l) => QUESTION.test(l));
  if (asked < 0) return null;
  const after = lines.slice(asked + 1).filter(Boolean);
  if (after.some((l) => PANE_MOVED_ON.test(l)) || !FOOTER_END.test(after.join(" "))) return null;
  const options = after.map((l) => OPTION.exec(l)).filter(Boolean);
  const yes = options.find((o) => o[3] === "Yes");
  const no = options.find((o) => /^No\b/.test(o[3]));
  if (!yes || !no || !options.some((o) => o[1])) return null;

  const top = lines.slice(0, asked).findLastIndex((l) => RULE.test(l));
  const [header = "", ...body] = top < 0 ? [] : lines.slice(top + 1, asked).filter(Boolean);
  const [, tool, agent = null] = /^(.*?)(?:\s+·\s+from the (.+?) agent)?$/.exec(header.split(/\s{2,}/)[0]);
  const first = body.findIndex((l) => INNER_RULE.test(l));
  const last = body.findLastIndex((l) => INNER_RULE.test(l));
  const command = tool === "Bash command" && last > first ? body.slice(first + 1, last).join("\n") : null;
  const file = /^(?:Create|Edit|Overwrite) file$/.test(tool) ? body[0] || null : null;
  const detail = command ?? file ?? body.filter((l) => !INNER_RULE.test(l)).join("\n");
  const id = createHash("sha1").update([header, detail, lines[asked]].join("\n")).digest("hex").slice(0, 8);
  return { tool: tool || "unknown tool", agent, command, file, detail, question: lines[asked], yes: yes[2], no: no[2], id };
}

/** Whether denying left the worker's turn interrupted, waiting for an instruction. */
export const INTERRUPTED = /Interrupted · What should Claude do instead\?/;

const READ = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "diff", "sort", "echo", "pwd", "true", "cd"]);
const WRITE = new Set(["rm", "rmdir", "cp", "mv", "mkdir", "touch"]);
const GIT_READ = new Set(["status", "diff", "log", "show"]);
const SHELLS = new Set(["sh", "bash", "zsh"]);
const RUNS_OR_ESCAPES = /^(?:-exec|-execdir|-ok|-okdir|-fprint.*|-fls|-follow|-L|--pre(?:=.*)?|--compress-program.*|--output.*|--ext-diff)$/;
const SECRET = /(?:^|\/)(?:\.git|\.env[^/]*|\.ssh|\.aws|\.netrc|\.npmrc|id_(?:rsa|ed25519)[^/]*|[^/]*(?:secret|credential)[^/]*|[^/]*\.(?:pem|key))(?:\/|$)|\.claude(?:\/settings[^/]*)?$/i;
const HARMLESS_REDIRECT = /(?<=\s)(?:[12&]?>\s*\/dev\/null|2>&1)(?=\s|;|$)/g;
const LEXEME = /[ \t]+|&&|\|\||[;|\n]|'([^']*)'|"([^"$`\\]*)"|([^ \t\n;|&'"$`\\<>(){}~#…]+)|(.)/g;

class Unsafe extends Error {}

/** Splits a command line into simple commands (arrays of words). */
function simpleCommands(script) {
  const commands = [[]];
  let word = null;
  const end = () => {
    if (word !== null) commands.at(-1).push(word);
    word = null;
  };
  for (const [lexeme, single, double, bare, other] of script.replace(HARMLESS_REDIRECT, "").matchAll(LEXEME)) {
    if (other !== undefined) throw new Unsafe(`it uses \`${other}\``);
    const part = single ?? double ?? bare;
    if (part !== undefined) word = (word ?? "") + part;
    else {
      end();
      if (lexeme.trim() || lexeme === "\n") commands.push([]);
    }
  }
  end();
  return commands.filter((c) => c.length);
}

/** `p` with symlinks resolved in the part of it that exists. */
function realPath(p) {
  if (fs.existsSync(p)) return fs.realpathSync(p);
  const parent = path.dirname(p);
  return parent === p ? p : path.join(realPath(parent), path.basename(p));
}

function checkPath(arg, { cwd, roots }, writes) {
  if (arg.split("/").includes("..")) throw new Unsafe(`${arg} climbs with ..`);
  if (writes && /[*?[]/.test(arg)) throw new Unsafe(`${arg} is a glob in a command that writes`);
  const resolved = realPath(path.resolve(cwd, arg));
  if (SECRET.test(resolved)) throw new Unsafe(`${arg} is a protected file`);
  if (writes && (roots[0] + path.sep).startsWith(resolved + path.sep)) throw new Unsafe(`${arg} holds the worktree`);
  const inside = roots.some((r) => resolved.startsWith(r + path.sep) || (!writes && resolved === r));
  if (!inside) throw new Unsafe(`${arg} is not inside the worktree or /tmp`);
  return resolved;
}

function checkCommand([program, ...args], scope, depth) {
  if (SHELLS.has(program) && args[0] === "-c" && args.length === 2 && depth === 0) {
    checkScript(args[1], { ...scope }, depth + 1);
    return;
  }
  if (program === "git") {
    if (!GIT_READ.has(args[0])) throw new Unsafe(`git ${args[0] ?? ""} is not a read-only git command`);
  } else if (!READ.has(program) && !WRITE.has(program)) {
    throw new Unsafe(`${program} is not an allowed command`);
  }
  const operands = program === "git" ? args.slice(1) : args;
  const flags = operands.filter((a) => a.startsWith("-"));
  const risky = flags.find((a) => a.includes("/") || RUNS_OR_ESCAPES.test(a));
  if (risky) throw new Unsafe(`${program} ${risky} can run commands or reach other paths`);
  const paths = operands.filter((a) => !a.startsWith("-"));
  const writes = WRITE.has(program) || (program === "find" && flags.includes("-delete"));
  if ((writes || program === "cd") && !paths.length) throw new Unsafe(`${program} names no path`);
  const resolved = paths.map((p) => checkPath(p, scope, writes));
  if (program === "cd") scope.cwd = resolved[0];
}

function checkScript(script, scope, depth) {
  const commands = simpleCommands(script);
  if (!commands.length) throw new Unsafe("there is no command to read");
  for (const command of commands) checkCommand(command, scope, depth);
}

function checkDialog(dialog, scope) {
  if (dialog.command !== null) return checkScript(dialog.command, scope, 0);
  if (dialog.file === null) throw new Unsafe(`${dialog.tool} has no command or file path to check`);
  if (path.basename(dialog.file) !== /([^\s/]+)\?$/.exec(dialog.question)?.[1]) throw new Unsafe("its file path is cut off");
  return checkPath(dialog.file, scope, true);
}

/** { safe, reason }: safe only when every path stays inside the worktree or /tmp. */
export function classifyDialog(dialog, worktree) {
  const scope = { cwd: worktree, roots: [worktree, "/tmp"].map(realPath) };
  try {
    checkDialog(dialog, scope);
  } catch (e) {
    if (e instanceof Unsafe) return { safe: false, reason: e.message };
    throw e;
  }
  return { safe: true, reason: "it stays inside the worktree or /tmp" };
}
