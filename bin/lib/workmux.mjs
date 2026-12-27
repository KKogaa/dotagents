import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { shq } from "./cli.mjs";
import { loadFleetConfig } from "./config-loader.mjs";

let config;
const seconds = (key) => (config ??= loadFleetConfig().config.workmux || {})[key];

export { shq };

export function run(args, { cwd, input, timeoutMs = seconds("command_timeout_seconds") * 1000 } = {}) {
  const r = spawnSync("workmux", args, { cwd, input, encoding: "utf8", timeout: timeoutMs, maxBuffer: Infinity,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  return { code: r.error ? null : r.status, out: r.stdout || "", err: r.stderr || "", error: r.error };
}

function json(r) {
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.out);
  } catch {
    return null;
  }
}

let muxInstance = null;

const readStatus = () => json(run(["status", "--json", "--all"]));

export function status(read = readStatus) {
  const out = read();
  muxInstance = out?.context?.instance ?? muxInstance;
  return out && (out.agents || []);
}

export const instance = () => muxInstance;

export function capture(target, n) {
  const r = run(["capture", target, "-n", String(n)]);
  return r.code === 0 ? r.out : null;
}

export function add(args, { cwd, dryRun = false } = {}) {
  const timeoutMs = seconds(dryRun ? "dry_run_timeout_seconds" : "add_timeout_seconds") * 1000;
  return run(["add", ...args, ...(dryRun ? ["--dry-run"] : [])], { cwd, timeoutMs });
}

const helps = new Map();
function help(command) {
  if (!helps.has(command)) helps.set(command, run([command, "--help"]).out);
  return helps.get(command);
}

export const addSupports = (flag) => new RegExp(`${flag}\\b`).test(help("add"));

export function addSupportsMeta(key) {
  const meta = help("add").split(/\n\s*(?=-)/).find((option) => option.startsWith("--meta"));
  return new RegExp(`\\b${key}\\b`).test(meta || "");
}

export const sendSupports = (word) => new RegExp(`\\b${word}\\b`).test(help("send"));

export function send(target, text, { wait = false, until, timeoutSeconds, file, ifIdle = false } = {}) {
  const waiting = wait ? ["--wait", "--until", until, "--timeout", String(timeoutSeconds)] : [];
  return run(["send", target, ...waiting, ...(ifIdle ? ["--if-idle"] : []), ...(file ? ["--file", file] : ["--", text])],
    wait ? { timeoutMs: (timeoutSeconds + 60) * 1000 } : {});
}

const removeSeconds = () => seconds("remove_timeout_seconds");

export const remove = (name, { cwd } = {}) =>
  run(["remove", name, "--force", "--keep-branch"], { cwd, timeoutMs: removeSeconds() * 1000 });

const REASON_CHARS = 200;

/** Why a `remove` failed, for the log: how it ended and the last line of its stderr, unless that looks secret. */
export function removeFailure({ code, err, error }, looksSecret) {
  const ended = error?.code === "ETIMEDOUT" ? `timed out after ${removeSeconds()}s`
    : error ? error.code || "could not run"
      : code === null ? "killed by a signal" : `exit ${code}`;
  const line = stripVTControlCharacters(err).split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
  if (!line) return ended;
  return `${ended}: ${looksSecret(line) ? "(stderr withheld: looks like a secret)" : line.slice(0, REASON_CHARS)}`;
}

function worktreePath(name, { cwd } = {}) {
  return run(["path", name], { cwd }).out.trim() || null;
}
export { worktreePath as path };

export function list({ cwd, all = false, name, timeoutMs } = {}) {
  return json(run(["list", ...(all ? ["--all"] : []), "--json", ...(name ? [name] : [])], { cwd, timeoutMs }));
}

export function refusal(cwd, command) {
  const r = run(["codemaxxing", "check", "--cwd", cwd, "--", ...command]);
  if (r.code === 0) return null;
  return r.code === 2 ? `refused by ${r.err.trim().split("\n")[0] || "a deny rule"}` : "workmux could not check it against the deny rules";
}

const stateDir = () => path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "workmux");

/** The harness session in a pane, which `workmux status` leaves out: read from workmux's own state files. */
export function sessionId(paneId, workdir) {
  const dir = path.join(stateDir(), "agents");
  try {
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const state = parseLine(fs.readFileSync(path.join(dir, name), "utf8"));
      if (state?.pane_key?.instance === muxInstance && state.pane_key.pane_id === paneId &&
        state.workdir === workdir) return state.agent_session_id ?? null;
    }
  } catch (e) {
    if (!e.code) throw e;
  }
  return null;
}

export const turnEndStatus = () => json(run(["turn-end", "status", "--json"]));

export const supportsDenyCheck = () => run(["codemaxxing", "check", "--help"]).code === 0;

const BOARD_SCHEMA = 1;

export const supportsBoard = () => json(run(["board", "schema"]))?.v === BOARD_SCHEMA;

function board(action, slug, input) {
  const r = run(["board", action, "--repo", slug], { input });
  const out = json(r);
  if (!out) throw new Error(`workmux board ${action} failed: ${(r.err || r.error?.message || "no JSON answer").trim()}`);
  return out;
}

export const boardShow = (slug) => board("show", slug);
export const boardRebuild = (slug) => board("rebuild", slug);
export const boardApply = (slug, ops) => board("apply", slug, JSON.stringify({ v: BOARD_SCHEMA, ops })).results;

export function foremanInFlight() {
  const root = path.join(stateDir(), "foreman");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).map((dir) => path.join(root, dir, "record.json")).filter((f) => fs.existsSync(f))
    .flatMap((f) => JSON.parse(fs.readFileSync(f, "utf8")).in_flight || []);
}

export function latestRunIdSince(worktreePath, sinceSeconds) {
  let text;
  try {
    text = fs.readFileSync(path.join(stateDir(), "runs.jsonl"), "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") console.error(`warning: can't read workmux runs: ${e.message}`);
    return null;
  }
  const rows = text.split("\n").map(parseLine);
  return rows.findLast((row) => row?.worktree_path === worktreePath && row.started_at >= sinceSeconds)?.id ?? null;
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export const version = () => spawnSync("workmux", ["--version"], { encoding: "utf8" });

export const watchdog = (...args) => spawnSync("workmux", ["foreman", "watchdog", ...args], { encoding: "utf8" });

export function supportsWatchdog() {
  const r = watchdog("--help");
  return !r.error && r.status === 0;
}

const bin = () => spawnSync("sh", ["-c", "command -v workmux"], { encoding: "utf8" }).stdout.trim() || "workmux";

export const captureShell = (target, n) => `${shq(bin())} capture ${shq(target)} -n ${n}`;
export const removeShell = (name) => `${shq(bin())} remove --force --keep-branch ${shq(name)}`;

// Without the hooks `workmux setup --hooks` writes, workmux reports no status for that harness's workers.
export function hooksInstalled() {
  const home = os.homedir();
  const cfg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const mentions = (file, text) => {
    try {
      return fs.readFileSync(file, "utf8").includes(text);
    } catch {
      return false;
    }
  };
  return {
    claude: mentions(path.join(home, ".claude", "settings.json"), "workmux")
      || mentions(path.join(home, ".claude", "plugins", "installed_plugins.json"), "workmux-status"),
    agy: mentions(path.join(home, ".gemini", "config", "hooks.json"), "workmux"),
    copilot: fs.existsSync(path.join(process.env.COPILOT_HOME || path.join(home, ".copilot"), "hooks", "workmux-status.json")),
    opencode: ["plugins/workmux-status.ts", "plugins/workmux-status", "plugin/workmux-status.ts"]
      .some((p) => fs.existsSync(path.join(cfg, "opencode", p))),
  };
}

function windowOption(pane, name) {
  if (!pane) return "";
  const r = spawnSync("tmux", ["show-options", "-wqv", "-t", pane, name],
    { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : "";
}

export function sessionOf(pane) {
  if (!pane) return null;
  const r = spawnSync("tmux", ["display-message", "-p", "-t", pane, "#{session_name}"],
    { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
  return (r.status === 0 && r.stdout.trim()) || null;
}

export const orchestratorId = (pane) => windowOption(pane, "@workmux_orchestrator") || null;

export function orchestratorPanes() {
  const r = spawnSync("tmux", ["list-panes", "-a", "-F", "#{pane_id} #{@workmux_orchestrator}"],
    { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
  if (r.status !== 0) return null;
  return r.stdout.split("\n").map((line) => line.trim().split(" ")).filter(([, id]) => id).map(([pane, orchestrator]) => ({ pane, orchestrator }));
}

/** Outside a repo `workmux codemaxxing status` prints the global line and then exits non-zero, so ignore its exit code. */
function folderCodemaxxing(dir) {
  const { out } = run(["codemaxxing", "status"], { cwd: dir, timeoutMs: 5000 });
  const on = /Codemaxxing is ON (globally|for this project)/.exec(out);
  if (!on) return null;
  return on[1] === "globally" ? "global" : "project";
}

const REASONS = {
  window: "orchestrator switch is on",
  project: "project setting is on",
  global: "global setting is on",
  none: "orchestrator switch, project setting and global setting are off",
};

/** An orchestrator's own switch reads off while a project or global setting keeps its run unattended. */
function switchOffWarning(pane, source) {
  if (source !== "project" && source !== "global") return null;
  if (!windowOption(pane, "@workmux_orchestrator")) return null;
  return `this orchestrator's own switch is off, but the run is codemaxxing because the ${REASONS[source]}: ` +
    "no gate asks the human";
}

/** workmux has no per-window off: turning a window off only unsets its option. */
export function autonomy(pane, dir = process.cwd()) {
  const source = windowOption(pane, "@workmux_orchestrator_codemaxxing") === "1" ? "window" : folderCodemaxxing(dir);
  return {
    autonomy: source ? "codemaxxing" : "attended",
    source,
    reason: REASONS[source ?? "none"],
    warning: switchOffWarning(pane, source),
  };
}
