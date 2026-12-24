// Processes a finished worker left running inside its worktree (dev servers, test runners).
// List before the removal, stop after it:
//   node worktree-procs.mjs list <worktree> <main checkout> <spared process name>...
//   node worktree-procs.mjs stop <pid:starttime>...
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GRACE_MS = 2000;
const POLL_MS = 50;

// /proc/<pid>/stat fields after the "(comm)", which may itself hold spaces
function stat(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    return { state: f[0], ppid: Number(f[1]), tty: Number(f[4]), start: f[19] };
  } catch {
    return null;
  }
}

function cwdOf(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, "");
  } catch {
    return null;
  }
}

function commOf(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return "";
  }
}

const within = (dir, root) => dir === root || dir.startsWith(root + path.sep);

function ancestors(pid) {
  const seen = new Set();
  for (let p = pid; p > 1 && !seen.has(p); p = stat(p)?.ppid) seen.add(p);
  return seen;
}

/**
 * `pid:starttime` of every process whose cwd is inside the worktree, except the caller's chain and
 * the `spared` names: a shared server started from a worktree keeps it as its cwd.
 */
export function listProcesses(worktree, mainCheckout, spared = []) {
  if (!worktree || !fs.existsSync(worktree) || !fs.existsSync("/proc")) return [];
  const root = fs.realpathSync(worktree);
  // a worktree holding the main checkout (or being it) is never swept
  if (mainCheckout && fs.existsSync(mainCheckout) && within(fs.realpathSync(mainCheckout), root)) return [];
  const caller = ancestors(process.pid);
  return fs.readdirSync("/proc")
    .filter((n) => /^\d+$/.test(n) && !caller.has(Number(n)))
    .filter((n) => within(cwdOf(n) ?? "", root))
    .filter((n) => !spared.some((name) => commOf(n).startsWith(name)))
    .map((n) => `${n}:${stat(n)?.start}`);
}

// same start time: the pid was not reused. No terminal: a shell or editor in someone's pane is left alone
function survivor(id) {
  const [pid, start] = id.split(":");
  const s = stat(pid);
  return s && s.start === start && s.state !== "Z" && s.tty === 0 ? Number(pid) : null;
}

function send(pid, name) {
  try {
    process.kill(pid, name);
  } catch (e) {
    if (e.code !== "ESRCH") console.error(`could not send ${name} to ${pid}: ${e.message}`);
  }
}

const signal = (ids, name) => ids.map(survivor).filter(Boolean).forEach((pid) => send(pid, name));

export function stopProcesses(ids) {
  if (!ids.some(survivor)) return;
  signal(ids, "SIGTERM");
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let left = GRACE_MS; left > 0 && ids.some(survivor); left -= POLL_MS) Atomics.wait(pause, 0, 0, POLL_MS);
  signal(ids, "SIGKILL");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "list") console.log(listProcesses(args[0], args[1], args.slice(2)).join(" "));
  else if (cmd === "stop") stopProcesses(args);
}
