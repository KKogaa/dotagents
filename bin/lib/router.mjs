import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  UI_LINE, aboveInputBox,
} from "./panes.mjs";
import { closingError } from "./limit-line.mjs";
import { agyQuotaMenu, parseLocalReset } from "./quota-screen.mjs";
import { die, parseDuration, parseUntil, shq } from "./cli.mjs";
import { CONFIG, OVERLAY, TERMINAL } from "./config.mjs";
import { targetOf, readSpawnReservations, readState, writeState, readWorkers } from "./state.mjs";

const PROJECTS = path.join(os.homedir(), ".claude", "projects");

const AGY_BRAIN_DIRS = [
  path.join(os.homedir(), ".gemini", "antigravity-acp", "brain"),
  path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
  path.join(os.homedir(), ".gemini", "antigravity", "brain"),
];

const WINDOWS = { "5h": 5 * 3600e3, "7d": 7 * 86400e3 };

export const WINDOW_SECONDS = CONFIG.quota?.window_seconds || {};

const numOr = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

const RAW_QUOTA = CONFIG.quota || {};

const QUOTA_DEFAULTS = RAW_QUOTA.defaults || {};

const RAW_BALANCE = RAW_QUOTA.balance && typeof RAW_QUOTA.balance === "object" && !Array.isArray(RAW_QUOTA.balance)
  ? RAW_QUOTA.balance : null;

export const QUOTA = {
  source: "toktop",
  block_at_used_pct: 100,
  max_age_minutes: 30,
  ...RAW_QUOTA,
  reserve_pct_per_worker: Math.max(0, numOr(RAW_QUOTA.reserve_pct_per_worker, QUOTA_DEFAULTS.reserve_pct_per_worker)),
  elapsed_floor: typeof RAW_QUOTA.elapsed_floor === "number" && Number.isFinite(RAW_QUOTA.elapsed_floor) &&
    RAW_QUOTA.elapsed_floor > 0 && RAW_QUOTA.elapsed_floor <= 1
    ? RAW_QUOTA.elapsed_floor : QUOTA_DEFAULTS.elapsed_floor,
  ramp: RAW_QUOTA.ramp && typeof RAW_QUOTA.ramp === "object" && !Array.isArray(RAW_QUOTA.ramp) ? {
    ramp_start: numOr(RAW_QUOTA.ramp.ramp_start, QUOTA_DEFAULTS.ramp.ramp_start),
    reserve_pct: Math.max(0, numOr(RAW_QUOTA.ramp.reserve_pct, QUOTA_DEFAULTS.ramp.reserve_pct)),
    full_within: { ...QUOTA_DEFAULTS.ramp.full_within, ...RAW_QUOTA.ramp.full_within },
  } : null,
  balance: RAW_BALANCE ? {
    soft_projected_pct: numOr(RAW_BALANCE.soft_projected_pct, QUOTA_DEFAULTS.balance.soft_projected_pct),
    min_advantage_pct: numOr(RAW_BALANCE.min_advantage_pct, QUOTA_DEFAULTS.balance.min_advantage_pct),
    tie_within_pct: Math.max(0, numOr(RAW_BALANCE.tie_within_pct, QUOTA_DEFAULTS.balance.tie_within_pct)),
  } : null,
};

export const globMatch = (pattern, s) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(s);

/**
 * The quota pool a model belongs to on a harness (agy's Gemini and Claude models have
 * separate quotas), or null when the harness has a single quota.
 */
export function poolOf(harness, model) {
  const pools = CONFIG.harnesses[harness]?.pools || {};
  return Object.entries(pools).find(([, pats]) => pats.some((p) => globMatch(p, String(model))))?.[0] ?? null;
}

/** Mark keys that block a candidate: the whole harness, and its pool when it has one. */
export function markKeys(harness, model) {
  const pool = poolOf(harness, model);
  return pool ? [harness, `${harness}:${pool}`] : [harness];
}

/** Validates "harness" or "harness:pool" against fleet-models.json. */
function parseMarkTarget(target) {
  const [harness, pool, extra] = String(target || "").split(":");
  if (!CONFIG.harnesses[harness] || extra !== undefined) {
    die(`unknown harness "${target}" (${Object.keys(CONFIG.harnesses).join(", ")}; or harness:pool)`);
  }
  const pools = Object.keys(CONFIG.harnesses[harness].pools || {});
  if (pool !== undefined && !pools.includes(pool)) {
    die(`unknown pool "${pool}" for ${harness} (${pools.length ? pools.join(", ") : "it has no pools"})`);
  }
  return { harness, pool: pool ?? null, key: pool ? `${harness}:${pool}` : harness };
}

/** A mark blocks while its reset is unknown (until null) or still in the future. */
export function markActive(mark, now = Date.now()) {
  return !!mark && (mark.until === null || Date.parse(mark.until) > now);
}

function describeMark(mark) {
  const when = mark.until === null
    ? `reset time unknown, marked ${mark.at}; clear with \`fleet-route mark <harness> ok\` once it works`
    : `until ${mark.until}`;
  const from = mark.source === "capture" ? `, from worker ${mark.session}` : "";
  return `marked exhausted (${when}${from})${mark.reason ? ` (${mark.reason})` : ""}`;
}

/**
 * Copilot keeps its sign-in in ~/.copilot/config.json. Only the number of signed-in
 * users is read; token fields are never looked at or printed.
 */
function copilotSignedIn() {
  const dir = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
  try {
    const text = fs.readFileSync(path.join(dir, "config.json"), "utf8").replace(/^\s*\/\/.*$/gm, "");
    const users = JSON.parse(text).loggedInUsers;
    return Array.isArray(users) && users.length > 0;
  } catch {
    return false;
  }
}

/**
 * installed/authorized per harness: its CLI (`command` in fleet-models.json) is on PATH.
 * Only Copilot's sign-in can be read without starting the CLI.
 */
function harnessReadiness() {
  const ready = {};
  for (const [h, cfg] of Object.entries(CONFIG.harnesses)) {
    const found = spawnSync("sh", ["-c", 'command -v "$1"', "sh", cfg.command]).status === 0;
    ready[h] = { installed: found, authorized: found };
  }
  if (ready.copilot?.installed) {
    if (copilotSignedIn()) Object.assign(ready.copilot, { authSource: "copilot sign-in" });
    else if (process.env.COPILOT_GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN) {
      Object.assign(ready.copilot, { authSource: "token env var (not verified for Copilot)" });
    } else ready.copilot.authorized = false;
  }
  return ready;
}

function* jsonlFiles(dir, since) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* jsonlFiles(p, since);
    else if (e.name.endsWith(".jsonl")) {
      try {
        if (fs.statSync(p).mtimeMs >= since) yield p;
      } catch {
        /* vanished */
      }
    }
  }
}

/** Claude Code token totals per window and model, deduplicated by message id. */
function claudeUsage(now = Date.now()) {
  const since = now - WINDOWS["7d"];
  const seen = new Set();
  const totals = {};
  for (const w of Object.keys(WINDOWS)) totals[w] = { output_tokens: 0, input_tokens: 0, cache_read_tokens: 0, by_model: {} };
  for (const file of jsonlFiles(PROJECTS, since)) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.includes('"usage"')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = entry.message;
      const usage = msg?.usage;
      const ts = Date.parse(entry.timestamp);
      if (!usage || !ts || ts < since) continue;
      const key = msg.id || entry.uuid;
      if (seen.has(key)) continue;
      seen.add(key);
      const model = msg.model || "unknown";
      if (model === "<synthetic>") continue;
      const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
      for (const [w, span] of Object.entries(WINDOWS)) {
        if (ts < now - span) continue;
        const t = totals[w];
        t.output_tokens += usage.output_tokens || 0;
        t.input_tokens += input;
        t.cache_read_tokens += usage.cache_read_input_tokens || 0;
        const m = (t.by_model[model] ||= { output_tokens: 0, input_tokens: 0 });
        m.output_tokens += usage.output_tokens || 0;
        m.input_tokens += input;
      }
    }
  }
  return totals;
}

/** Antigravity token totals per window and model from ACP/CLI brain transcripts. */
function agyUsage(now = Date.now()) {
  const since = now - WINDOWS["7d"];
  const totals = {};
  for (const w of Object.keys(WINDOWS)) totals[w] = { output_tokens: 0, input_tokens: 0, cache_read_tokens: 0, by_model: {}, by_pool: {} };
  for (const root of AGY_BRAIN_DIRS) {
    let dirs;
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const file = path.join(root, d.name, ".system_generated", "logs", "transcript.jsonl");
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (st.mtimeMs < since) continue;
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.includes('"PLANNER_RESPONSE"') || !line.includes('"output_tokens"')) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry.type !== "PLANNER_RESPONSE") continue;
        const ts = Date.parse(entry.created_at);
        if (!ts || ts < since) continue;
        const model = entry.model || "unknown";
        const out = entry.output_tokens || 0;
        const inp = entry.input_tokens || 0;
        const cache = entry.cache_read_tokens || 0;
        for (const [w, span] of Object.entries(WINDOWS)) {
          if (ts < now - span) continue;
          const t = totals[w];
          t.output_tokens += out;
          t.input_tokens += inp;
          t.cache_read_tokens += cache;
          const m = (t.by_model[model] ||= { output_tokens: 0, input_tokens: 0 });
          m.output_tokens += out;
          m.input_tokens += inp;
          const p = (t.by_pool[poolOf("agy", model) || "other"] ||= { output_tokens: 0, input_tokens: 0 });
          p.output_tokens += out;
          p.input_tokens += inp;
        }
      }
    }
  }
  return totals;
}

/** The fleet key a toktop quota row belongs to: the harness, or harness:pool when the
 * harness has pools and the row's group names one ("Claude and GPT models" -> agy:claude). */
function quotaKey(row) {
  const cfg = CONFIG.harnesses[row.harness];
  if (!cfg) return null;
  const group = String(row.group || "").toLowerCase();
  const pool = Object.keys(cfg.pools || {}).find((p) => group.includes(p.toLowerCase()));
  return pool ? `${row.harness}:${pool}` : row.harness;
}

function parseQuotaRow(q, now, maxAge) {
  const key = quotaKey(q);
  const fetched = Date.parse(q.fetched_at);
  const rawResets = q.resets_at ? Date.parse(q.resets_at) : null;
  const resets = Number.isFinite(rawResets) ? rawResets : null;
  const hasUsed = typeof q.used_pct === "number" && Number.isFinite(q.used_pct);
  const isUnknown = q.used_pct === null;
  if (!key || q.disabled || q.stale || q.error || (!hasUsed && !isUnknown)) return [];
  if (!fetched || now - fetched > maxAge || (resets !== null && resets <= now)) return [];
  const window_seconds = typeof q.window_seconds === "number" && Number.isFinite(q.window_seconds) && q.window_seconds > 0
    ? q.window_seconds
    : (WINDOW_SECONDS[q.window] ?? null);
  const rawElapsed = typeof q.elapsed_pct === "number" && Number.isFinite(q.elapsed_pct)
    ? q.elapsed_pct
    : (window_seconds && resets !== null ? 100 * (1 - (resets - now) / (window_seconds * 1000)) : null);
  const elapsed_pct = rawElapsed === null ? null : Math.min(100, Math.max(0, rawElapsed));
  const pace = typeof q.pace === "number" && Number.isFinite(q.pace)
    ? q.pace
    : (hasUsed && elapsed_pct !== null && elapsed_pct >= 1 ? q.used_pct / elapsed_pct : null);
  return [{
    key,
    group: q.group,
    window: q.window,
    window_seconds,
    used_pct: hasUsed ? q.used_pct : null,
    left_pct: hasUsed ? (typeof q.left_pct === "number" ? q.left_pct : 100 - q.used_pct) : null,
    elapsed_pct,
    pace,
    resets_at: q.resets_at ?? null,
    fetched_at: q.fetched_at,
  }];
}

let quotaCache;

export function toktopQuota(now = Date.now()) {
  if (quotaCache) return quotaCache;
  const setting = process.env.FLEET_ROUTE_TOKTOP || "";
  if (QUOTA.source !== "toktop" || setting === "off") return (quotaCache = { ok: false, why: "off", rows: [], disabled: new Set() });
  const bin = setting && setting !== "offline" ? setting : "toktop";
  const args = ["quota", "--json", ...(setting === "offline" ? ["--offline"] : [])];
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 60e3, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error?.code === "ENOENT") return (quotaCache = { ok: false, why: "toktop not installed", rows: [], disabled: new Set() });
  if (r.error || r.status !== 0) return (quotaCache = { ok: false, why: "toktop quota failed", rows: [], disabled: new Set() });
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    return (quotaCache = { ok: false, why: "toktop quota printed no JSON", rows: [], disabled: new Set() });
  }
  const maxAge = QUOTA.max_age_minutes * 60e3;
  const disabled = new Set();
  for (const q of report.quotas || []) {
    if (!q?.disabled) continue;
    const key = quotaKey(q);
    if (key && q.window) disabled.add(`${key}:${q.window}`);
  }
  const rows = (report.quotas || []).flatMap((q) => parseQuotaRow(q, now, maxAge));
  return (quotaCache = { ok: true, why: null, rows, disabled });
}

const COST_TIMEOUT_MS = 10e3;
const costRangeCache = new Map();
const sessionsCwdCache = new Map();

function toktopBin() {
  const setting = process.env.FLEET_ROUTE_TOKTOP || "";
  if (setting === "off") return null;
  return setting && setting !== "offline" ? setting : "toktop";
}

function toktopSupportsRange(bin, deadline) {
  if (costRangeCache.has(bin)) return costRangeCache.get(bin);
  const timeout = deadline - Date.now();
  if (timeout <= 0) return null;
  const r = spawnSync(bin, ["cost", "--help"], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error || r.status !== 0) return null;
  const help = `${r.stdout || ""}${r.stderr || ""}`;
  const supported = /--since\b/.test(help) && /--until\b/.test(help);
  costRangeCache.set(bin, supported);
  return supported;
}

function toktopSupportsSessionsCwd(bin, deadline) {
  if (sessionsCwdCache.has(bin)) return sessionsCwdCache.get(bin);
  const timeout = deadline - Date.now();
  if (timeout <= 0) return null;
  const r = spawnSync(bin, ["sessions", "--help"], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error || r.status !== 0) return null;
  const help = `${r.stdout || ""}${r.stderr || ""}`;
  const supported = /--cwd\b/.test(help);
  sessionsCwdCache.set(bin, supported);
  return supported;
}

function normalizeSessionEntry(e) {
  if (!e || typeof e !== "object") return null;
  if (typeof e.harness !== "string" || typeof e.session_id !== "string") return null;
  if (typeof e.first_at !== "string" || typeof e.last_at !== "string") return null;
  return {
    harness: e.harness,
    session_id: e.session_id,
    transcript_path: typeof e.transcript_path === "string" ? e.transcript_path : null,
    first_at: e.first_at,
    last_at: e.last_at,
  };
}

function sessionInRun(entry, { harness, since, until }) {
  if (harness && entry.harness !== harness) return false;
  const sinceMs = since ? Date.parse(since) : NaN;
  const untilMs = until ? Date.parse(until) : NaN;
  const firstMs = Date.parse(entry.first_at);
  const lastMs = Date.parse(entry.last_at);
  if (Number.isFinite(sinceMs) && Number.isFinite(lastMs) && lastMs < sinceMs) return false;
  if (Number.isFinite(untilMs) && Number.isFinite(firstMs) && firstMs > untilMs) return false;
  return true;
}

export function toktopSessions(worktree, { harness = null, since = null, until = null } = {}) {
  const missing = { entries: null, missing: ["sessions"] };
  const bin = toktopBin();
  if (!bin || !worktree) return missing;
  const deadline = Date.now() + COST_TIMEOUT_MS;
  if (!toktopSupportsSessionsCwd(bin, deadline)) return missing;
  const timeout = deadline - Date.now();
  if (timeout <= 0) return missing;
  const r = spawnSync(bin, ["sessions", "--cwd", worktree, "--json"], {
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error || r.status !== 0) return missing;
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    return missing;
  }
  if (!Array.isArray(report?.entries)) return missing;
  const entries = report.entries
    .map(normalizeSessionEntry)
    .filter((e) => e && sessionInRun(e, { harness, since, until }));
  return { entries };
}

function normalizeCostEntry(e) {
  return {
    harness: String(e?.harness ?? ""),
    model: String(e?.model ?? ""),
    subagent: e?.subagent === null || e?.subagent === undefined ? null : String(e.subagent),
    input: Number.isFinite(e?.input) ? Math.trunc(e.input) : 0,
    output: Number.isFinite(e?.output) ? Math.trunc(e.output) : 0,
    cache_read: Number.isFinite(e?.cache_read) ? Math.trunc(e.cache_read) : 0,
    cache_write: Number.isFinite(e?.cache_write) ? Math.trunc(e.cache_write) : 0,
    cost_usd: typeof e?.cost_usd === "number" && Number.isFinite(e.cost_usd) ? e.cost_usd : null,
    sessions: Number.isFinite(e?.sessions) ? Math.trunc(e.sessions) : 0,
  };
}

export function toktopCost(worktree, { since = null, until = null } = {}) {
  const missing = { entries: null, missing: ["cost"] };
  const bin = toktopBin();
  if (!bin || !worktree) return missing;
  const deadline = Date.now() + COST_TIMEOUT_MS;
  const supportsRange = toktopSupportsRange(bin, deadline);
  if (supportsRange === null) return missing;
  const timeout = deadline - Date.now();
  if (timeout <= 0) return missing;
  const useRange = supportsRange && Boolean(since && until);
  const args = [
    "cost", "--cwd", worktree, "--json", "--offline",
    ...(useRange ? ["--since", since, "--until", until] : ["--window", "all"]),
  ];
  const r = spawnSync(bin, args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error || r.status !== 0) return missing;
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    return missing;
  }
  if (!Array.isArray(report?.entries)) return missing;
  return {
    scope: useRange ? "run" : "worktree",
    entries: report.entries.map(normalizeCostEntry),
  };
}

export const windowName = (w) => ({ five_hour: "5h", weekly: "weekly" })[w] || w;

const quotaText = (q) => `toktop: ${windowName(q.window)} quota ${Math.round(q.used_pct)}% used${q.resets_at ? `, resets ${q.resets_at}` : ""}${q.cap_note ? ` (${q.cap_note})` : ""}`;

const unknownQuotaText = (q) => `toktop: ${windowName(q.window)} quota unknown`;

function projectWindow(used, reserved, elapsedPct, elapsedFloor = QUOTA.elapsed_floor) {
  if (typeof used !== "number" || !Number.isFinite(used)) return null;
  const effective = used + reserved;
  if (elapsedPct === null) return effective;
  const e = Math.min(1, Math.max(0, elapsedPct / 100));
  return effective + (effective / Math.max(e, elapsedFloor)) * (1 - e);
}

const reserveFor = (key) =>
  Math.max(0, numOr(CONFIG.harnesses[String(key).split(":")[0]]?.reserve_pct, QUOTA.ramp.reserve_pct));

const resetsInText = (seconds) => (seconds >= 3600 ? `${Math.round(seconds / 3600)}h` : `${Math.max(1, Math.round(seconds / 60))}m`);

/**
 * The cap a window is checked against: the configured `cap` until the window is `ramp_start`% gone,
 * then rising linearly to `100 - reserve_pct` once the reset is `full_within` away. A row without
 * `resets_at`, a known length or an elapsed share keeps the configured cap.
 */
export function effectiveCap(key, row, cap) {
  if (!QUOTA.ramp) return { cap, configured: cap, ramped: false, full: false, note: "" };
  const max = 100 - reserveFor(key);
  const fullWithin = QUOTA.ramp.full_within[row.window];
  const known = row.resets_at && row.elapsed_pct !== null && row.window_seconds && typeof fullWithin === "number";
  const base = Math.min(cap, max);
  if (!known) return { cap: base, configured: cap, ramped: false, full: false, note: "" };
  const start = QUOTA.ramp.ramp_start;
  const full = 100 * (1 - fullWithin / row.window_seconds);
  const t = full <= start ? (row.elapsed_pct >= full ? 1 : 0) : Math.min(1, Math.max(0, (row.elapsed_pct - start) / (full - start)));
  const eff = base + (max - base) * t;
  const ramped = eff - base >= 0.5;
  const resetsIn = row.window_seconds * (1 - row.elapsed_pct / 100);
  return { cap: eff, configured: cap, ramped, full: ramped && eff >= max, note: ramped ? `cap ${cap}, ramped: resets in ${resetsInText(resetsIn)}` : "" };
}

function addWorkerKeys(counts, w) {
  for (const k of markKeys(w.harness, w.model)) counts[k] = (counts[k] || 0) + 1;
}

export function liveWorkerCounts(state, source) {
  const workers = Object.values(state.workers || {});
  const agents = source.snapshots();
  const counts = {};
  if (agents) {
    for (const w of workers) {
      if (!w.harness || !CONFIG.harnesses[w.harness]) continue;
      const a = agents.find((s) => s.target === targetOf(w));
      if (!a || (a.status !== "working" && a.status !== "waiting")) continue;
      addWorkerKeys(counts, w);
    }
  }
  for (const reservation of readSpawnReservations(state, agents, Date.now())) addWorkerKeys(counts, reservation);
  return counts;
}

export function blockAtFor(key) {
  return numOr(CONFIG.harnesses[String(key).split(":")[0]]?.block_at_used_pct, QUOTA.block_at_used_pct);
}

function capFields(key, q, blockAt) {
  const e = effectiveCap(key, q, blockAt);
  return { block_at_used_pct: blockAt, effective_cap_pct: e.cap, ...(e.ramped ? { cap_note: e.note } : {}) };
}

export function quotaFor(key, threshold, liveCounts = {}) {
  const blockAt = blockAtFor(key);
  const live_workers = liveCounts[key] || 0;
  const reserved_pct = live_workers * QUOTA.reserve_pct_per_worker;
  const rows = toktopQuota().rows
    .filter((q) => q.key === key)
    .map((q) => ({
      ...q,
      ...capFields(key, q, blockAt),
      live_workers,
      reserved_pct,
      projected_pct: projectWindow(q.used_pct, reserved_pct, q.elapsed_pct),
    }));
  const known = rows.filter((q) => typeof q.used_pct === "number");
  const unknown = rows.filter((q) => q.used_pct === null);
  return {
    rows,
    live_workers,
    reserved_pct,
    partial: unknown.length > 0,
    unknown_windows: unknown.map((q) => q.window),
    blocks: known.filter((q) => q.used_pct >= q.effective_cap_pct).map(quotaText),
    warnings: [
      ...known.filter((q) => q.used_pct < q.effective_cap_pct && q.used_pct >= threshold * 100).map(quotaText),
      ...unknown.map(unknownQuotaText),
    ],
  };
}

const usedPct = (rows) => {
  const known = rows.filter((q) => typeof q.used_pct === "number");
  return known.length ? Math.max(...known.map((q) => q.used_pct)) : null;
};

const projectedPct = (rows) => {
  const known = rows.filter((q) => typeof q.projected_pct === "number");
  return known.length ? Math.max(...known.map((q) => q.projected_pct)) : null;
};

function poolStatus(h, p, hq, state, threshold, liveCounts, now) {
  const pm = state.marks?.[`${h}:${p}`];
  const pq = quotaFor(`${h}:${p}`, threshold, liveCounts);
  const reasons = [...(markActive(pm, now) ? [describeMark(pm)] : []), ...pq.blocks];
  const combined = [...hq.rows, ...pq.rows];
  const unknown_windows = combined.filter((q) => q.used_pct === null).map((q) => q.window);
  return {
    available: !reasons.length,
    reasons,
    quota: pq.rows,
    used_pct: usedPct(combined),
    projected_pct: projectedPct(combined),
    live_workers: pq.live_workers,
    reserved_pct: pq.reserved_pct,
    partial: unknown_windows.length > 0,
    unknown_windows,
    warnings: pq.warnings,
  };
}

function poolStatuses(h, cfg, hq, state, threshold, liveCounts, now) {
  const pools = Object.keys(cfg.pools || {});
  return Object.fromEntries(pools.map((p) => [p, poolStatus(h, p, hq, state, threshold, liveCounts, now)]));
}

function harnessStatus(source, { withUsage = true } = {}) {
  const now = Date.now();
  const ready = harnessReadiness();
  const state = readState();
  const liveCounts = liveWorkerCounts(state, source);
  const usage = withUsage ? { "claude-code": claudeUsage(now), agy: agyUsage(now) } : {};
  const status = {};
  for (const [h, cfg] of Object.entries(CONFIG.harnesses)) {
    const s = { harness: h, ...(ready[h] || { installed: false, authorized: false }), available: true, reasons: [] };
    if (!s.installed) (s.available = false, s.reasons.push("not installed"));
    else if (!s.authorized) (s.available = false, s.reasons.push("not signed in"));
    const mark = state.marks?.[h];
    if (markActive(mark, now)) {
      s.available = false;
      s.reasons.push(describeMark(mark));
    }
    const threshold = cfg.threshold ?? 0.8;
    const hq = quotaFor(h, threshold, liveCounts);
    if (hq.blocks.length) (s.available = false, s.reasons.push(...hq.blocks));
    const cap = typeof cfg.max_concurrent === "number" && Number.isFinite(cfg.max_concurrent) && cfg.max_concurrent > 0
      ? cfg.max_concurrent : null;
    s.max_concurrent = cap;
    if (cap !== null && hq.live_workers >= cap) {
      s.available = false;
      s.reasons.push(`at concurrency cap (${hq.live_workers}/${cap})`);
    }
    s.quota = hq.rows;
    s.used_pct = usedPct(hq.rows);
    s.projected_pct = projectedPct(hq.rows);
    s.live_workers = hq.live_workers;
    s.reserved_pct = hq.reserved_pct;
    s.partial = hq.partial;
    s.unknown_windows = hq.unknown_windows;
    s.warnings = hq.warnings;
    if (Object.keys(cfg.pools || {}).length) s.pools = poolStatuses(h, cfg, hq, state, threshold, liveCounts, now);
    if (usage[h]) {
      s.usage = {};
      for (const [w, lim] of Object.entries(cfg.limits || {})) {
        const used = usage[h][w]?.output_tokens ?? 0;
        const limit = lim?.output_tokens ?? null;
        const ratio = limit ? used / limit : null;
        s.usage[w] = { output_tokens: used, limit, ratio };
        if (ratio !== null && ratio >= (cfg.threshold ?? 0.8)) {
          s.available = false;
          s.reasons.push(`${w} output at ${Math.round(ratio * 100)}% of its limit`);
        }
      }
      s.windows = usage[h];
      s.calibrated = Object.values(cfg.limits || {}).some((l) => l?.output_tokens);
    }
    status[h] = s;
  }
  return status;
}

/** Candidates outside `allowed` in fleet-models.json, as "role: harness model". */
function disallowed() {
  const allowed = CONFIG.allowed || {};
  const matches = (h, m) => (allowed[h] || []).some((p) => globMatch(p, m));
  return Object.entries(CONFIG.roles).flatMap(([role, r]) =>
    r.candidates.filter((c) => !matches(c.harness, c.model)).map((c) => `${role}: ${c.harness} ${c.model}`));
}

const DIFFICULTY_ROLES = { hard: "hard", standard: "implement", light: "light" };

export const isImplementation = (target) => target === "developer" || target === "implement";

export function roleForDifficulty(requestedRole, difficulty) {
  if (!isImplementation(requestedRole)) die(`--difficulty only applies to developer, not ${requestedRole}`);
  if (!Object.hasOwn(DIFFICULTY_ROLES, difficulty)) {
    die(`invalid --difficulty ${difficulty}; allowed: ${Object.keys(DIFFICULTY_ROLES).join(", ")}`);
  }
  return DIFFICULTY_ROLES[difficulty];
}

export function resolveImplRole({ requestedRole, labels, priorFailedReviews, routing }) {
  if (!isImplementation(requestedRole)) {
    const difficulty = Object.keys(DIFFICULTY_ROLES).find((d) => d === requestedRole) ?? null;
    return { role: requestedRole, difficulty, escalated: false, reason: "role" };
  }
  if (labels.includes(routing.hard_label)) return { role: "hard", difficulty: "hard", escalated: false, reason: "label" };
  if (priorFailedReviews >= routing.escalate_after_failed_reviews) {
    return { role: "hard", difficulty: "hard", escalated: true, reason: "review-failures" };
  }
  return { role: "implement", difficulty: "standard", escalated: false, reason: "default" };
}

function roleFor(nameOrAgent) {
  if (CONFIG.roles[nameOrAgent]) return [nameOrAgent, CONFIG.roles[nameOrAgent]];
  const hit = Object.entries(CONFIG.roles).find(([, r]) => (r.agents || []).includes(nameOrAgent));
  if (!hit) die(`unknown role or agent "${nameOrAgent}" (roles: ${Object.keys(CONFIG.roles).join(", ")})`);
  return hit;
}

/**
 * The worker-only command that starts a candidate, shell-quoted.
 */
export function agentCommand(c, extraEnv = {}) {
  const h = CONFIG.harnesses[c.harness];
  const env = Object.entries({ ...h.env, ...extraEnv }).map(([key, value]) => `${key}=${value}`);
  const extraArgs = h.extra_args || [];
  const effort = c.effort && h.effort_flag ? [h.effort_flag, c.effort] : [];
  return [...(env.length ? ["env", ...env] : []), h.command, ...extraArgs, h.model_flag, c.model, ...effort]
    .map(shq).join(" ");
}

/** Why a candidate can't be picked now, or null when it can. */
function skipReason(c, status, skip, refuse) {
  if (markKeys(c.harness, c.model).some((k) => skip.has(k))) return "skipped";
  const s = status[c.harness];
  if (!s?.available) return s ? s.reasons.join("; ") : "unknown harness";
  const pool = poolOf(c.harness, c.model);
  if (pool && s.pools?.[pool] && !s.pools[pool].available) return `${pool} pool ${s.pools[pool].reasons.join("; ")}`;
  return refuse?.(c.harness) ?? null;
}

/** When a skipped candidate can be tried again: Infinity when nothing says so, 0 when only its worker cap is in the way. */
function freeAtMs(c, status, marks, refuse) {
  const s = status[c.harness];
  if (!s?.installed || !s.authorized || refuse?.(c.harness)) return Infinity;
  const rows = [...s.quota, ...(s.pools?.[poolOf(c.harness, c.model)]?.quota ?? [])];
  const resets = [
    ...markKeys(c.harness, c.model).map((key) => marks[key]).filter((mark) => markActive(mark)).map((mark) => mark.until),
    ...rows.filter((q) => typeof q.used_pct === "number" && q.used_pct >= q.effective_cap_pct).map((q) => q.resets_at),
  ].map((time) => Date.parse(time) || Infinity);
  if (resets.length) return Math.max(...resets);
  return s.max_concurrent !== null && s.live_workers >= s.max_concurrent ? 0 : Infinity;
}

export function soonestReset(candidates, status, refuse) {
  const marks = readState().marks ?? {};
  const soonest = Math.min(...candidates.map((c) => freeAtMs(c, status, marks, refuse)));
  return soonest > 0 && Number.isFinite(soonest) ? new Date(soonest).toISOString() : null;
}

function resetTimeMs(q) {
  if (!q?.resets_at) return null;
  const ms = Date.parse(q.resets_at);
  return Number.isFinite(ms) ? ms : null;
}

function drivingWindow(rows) {
  const known = rows.filter((q) => typeof q.projected_pct === "number");
  if (!known.length) return null;
  return known.reduce((best, q) => {
    if (q.projected_pct !== best.projected_pct) return q.projected_pct > best.projected_pct ? q : best;
    const qReset = resetTimeMs(q) ?? Infinity;
    const bReset = resetTimeMs(best) ?? Infinity;
    return qReset < bReset ? q : best;
  });
}

function candidateQuota(c, status) {
  const s = status[c.harness];
  const pool = poolOf(c.harness, c.model);
  const rows = pool ? [...(s.quota || []), ...(s.pools?.[pool]?.quota || [])] : [...(s.quota || [])];
  const driving = drivingWindow(rows);
  const unknown_windows = rows.filter((q) => q.used_pct === null).map((q) => q.window);
  const knownResets = rows.filter((q) => typeof q.used_pct === "number").map(resetTimeMs).filter((t) => t !== null);
  const resetsAtMs = resetTimeMs(driving) ?? (knownResets.length ? Math.min(...knownResets) : null);
  const live_workers = driving ? driving.live_workers : (pool ? s.pools[pool].live_workers : s.live_workers);
  const reserved_pct = driving ? driving.reserved_pct : (pool ? s.pools[pool].reserved_pct : s.reserved_pct);
  return {
    pressure: driving ? driving.projected_pct : null,
    driving,
    resetsAtMs,
    partial: unknown_windows.length > 0,
    unknown_windows,
    live_workers: live_workers || 0,
    reserved_pct: reserved_pct || 0,
  };
}

function formatWindowMetrics(q) {
  if (q.used_pct === null) return "unknown";
  const parts = [`${Math.round(q.used_pct)}% used`];
  if (q.reserved_pct > 0) parts.push(`+${Math.round(q.reserved_pct)}% rsv (${q.live_workers}w)`);
  if (q.elapsed_pct !== null) parts.push(`${Math.round(q.elapsed_pct)}% gone`);
  if (q.pace !== null) parts.push(`${q.pace.toFixed(2)}x pace`);
  if (q.projected_pct !== null) parts.push(`proj ${Math.round(q.projected_pct)}%`);
  return parts.join(", ");
}

function summarizeSide(cand, info) {
  const q = info.driving;
  return {
    harness: cand.harness,
    model: cand.model,
    window: q.window,
    used_pct: q.used_pct,
    elapsed_pct: q.elapsed_pct,
    pace: q.pace,
    live_workers: q.live_workers,
    reserved_pct: q.reserved_pct,
    projected_pct: q.projected_pct,
    resets_at: q.resets_at,
    ...(info.partial ? { partial: true, unknown_windows: info.unknown_windows } : {}),
  };
}

function compareContenders(a, b) {
  const ar = a.info.resetsAtMs ?? Infinity;
  const br = b.info.resetsAtMs ?? Infinity;
  if (ar !== br) return ar - br;
  if (a.info.pressure !== b.info.pressure) return a.info.pressure - b.info.pressure;
  return a.index - b.index;
}

function balance(allowed, status) {
  const [preferred, ...later] = allowed;
  const cfg = QUOTA.balance;
  if (!cfg) return { pick: preferred };
  const prefInfo = candidateQuota(preferred, status);
  const soft = numOr(CONFIG.harnesses[preferred.harness]?.soft_projected_pct, cfg.soft_projected_pct);
  if (prefInfo.pressure === null || prefInfo.pressure < soft) return { pick: preferred };
  const eligible = later
    .map((c, index) => ({ c, index, info: c.balance === false ? null : candidateQuota(c, status) }))
    .filter(({ info }) => {
      if (!info || info.pressure === null) return false;
      const needed = info.partial ? 2 * cfg.min_advantage_pct : cfg.min_advantage_pct;
      return prefInfo.pressure - info.pressure >= needed;
    });
  if (!eligible.length) return { pick: preferred };
  const minPressure = Math.min(...eligible.map((x) => x.info.pressure));
  const contenders = eligible.filter((x) => x.info.pressure - minPressure <= cfg.tie_within_pct);
  const winner = [...contenders].sort(compareContenders)[0];
  const byPressure = [...contenders].sort((a, b) => (a.info.pressure - b.info.pressure) || (a.index - b.index))[0];
  const tieBroken = contenders.length > 1 && winner.index !== byPressure.index;
  const fromText = `${preferred.harness} ${preferred.model} (${windowName(prefInfo.driving.window)} ${formatWindowMetrics(prefInfo.driving)}; soft ${soft}%)`;
  const toText = `${winner.c.harness} ${winner.c.model} (${windowName(winner.info.driving.window)} ${formatWindowMetrics(winner.info.driving)}${tieBroken ? ", resets sooner" : ""})`;
  const balanced = {
    from: summarizeSide(preferred, prefInfo),
    to: summarizeSide(winner.c, winner.info),
    reason: `${fromText} -> ${toText}`,
  };
  return { pick: winner.c, balanced };
}

export function choose(target, skip, source, { withUsage = true, refuse } = {}) {
  const bad = disallowed();
  if (bad.length) die(`fleet-models.json uses models outside "allowed": ${bad.join(", ")}`);
  const [role, def] = roleFor(target);
  const status = harnessStatus(source, { withUsage });
  const checked = def.candidates.map((c) => ({ c, skipped: skipReason(c, status, skip, refuse) }));
  const allowed = checked.filter((x) => !x.skipped).map((x) => x.c);
  const { pick: c, balanced } = allowed.length ? balance(allowed, status) : {};
  const ahead = c ? checked.slice(0, def.candidates.indexOf(c)) : checked;
  const tried = ahead.filter((x) => x.skipped).map((x) => ({ ...x.c, skipped: x.skipped }));
  if (!c) return { role, choice: null, tried, status, resetsAt: soonestReset(def.candidates, status, refuse) };
  const pool = poolOf(c.harness, c.model);
  const s = status[c.harness];
  const pickInfo = candidateQuota(c, status);
  const warnings = [...(s.warnings || []), ...(pool ? s.pools?.[pool]?.warnings || [] : [])];
  const choice = {
    ...c,
    agentCmd: agentCommand(c),
    ...(pickInfo.reserved_pct ? { live_workers: pickInfo.live_workers, reserved_pct: pickInfo.reserved_pct } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(balanced ? { balanced } : {}),
  };
  return { role, choice, tried, status };
}

export const splitList = (s) => String(s || "").split(",").filter(Boolean);

export function printBalanced(balanced) {
  if (balanced) console.log(`  balanced: ${balanced.reason}`);
}

export function pick(target, opts, source) {
  if (!opts["no-sync"]) sync({ quiet: true }, source);
  const { role, choice, tried } = choose(target, new Set(splitList(opts.skip)), source);
  if (choice) {
    if (opts["agent-cmd"]) console.log(choice.agentCmd);
    else if (opts.json) {
      console.log(JSON.stringify({
        role,
        ...choice,
        skipped: tried,
        ...(OVERLAY.applied ? { overlay: OVERLAY } : {}),
      }, null, 2));
    }
    else {
      console.log(`${role}: ${choice.harness} ${choice.model}${choice.effort ? ` (effort ${choice.effort})` : ""}`);
      printBalanced(choice.balanced);
      if (!choice.balanced && choice.reserved_pct) {
        console.log(`  reservation: +${Math.round(choice.reserved_pct)}% (${choice.live_workers} live worker${choice.live_workers === 1 ? "" : "s"})`);
      }
      for (const w of choice.warnings || []) console.log(`  note: ${w}`);
      for (const t of tried) console.log(`  skipped ${t.harness} ${t.model}: ${t.skipped}`);
    }
    return;
  }
  if (opts.json) {
    console.log(JSON.stringify({
      role,
      available: false,
      skipped: tried,
      ...(OVERLAY.applied ? { overlay: OVERLAY } : {}),
    }, null, 2));
  }
  else for (const t of tried) console.error(`  ${t.harness} ${t.model}: ${t.skipped}`);
  die(`no harness available for ${role}`, 3);
}

// The harness a worker's agent kind belongs to: its CLI command in fleet-models.json, or the
// harness name, which is reported when the command is a wrapper (copilot-fleet).
export const KIND_HARNESS = Object.fromEntries(Object.entries(CONFIG.harnesses).flatMap(([h, c]) => [[h, h], [c.command, h]]));

const QUOTA_HINT = /quota|usage limit|hit your (usage |weekly |5[- ]?hour )?limit|(weekly|daily|monthly|plan) limit|out of credits|resource.?exhausted/i;

// Marks that sync wrote itself: a later one replaces them and a later finished turn clears them.
// Manual marks are never touched by sync.
const AUTO_SOURCES = new Set(["capture", "agy-log", "breaker"]);

// Suspected quota errors from this many workers on one harness within BREAKER_WINDOW mark it.
const BREAKER_SESSIONS = 2;

const BREAKER_WINDOW = 3600e3;

const AGY_LOG_DIRS = [
  path.join(os.homedir(), ".gemini", "antigravity-acp", "log"),
  path.join(os.homedir(), ".gemini", "antigravity-cli", "log"),
];

function textDuration(s) {
  let ms = 0;
  for (const m of String(s).matchAll(/(\d+)\s*([dhms])/g)) ms += Number(m[1]) * { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2]];
  return ms || null;
}

const STATED_RESET_RE = new RegExp(TERMINAL.stated_reset_pattern, "i");

function isStatedResetPast(text, now = Date.now()) {
  const m = String(text || "").match(STATED_RESET_RE);
  if (!m) return false;
  const raw = m[1];
  if (/[Zz]|[+-]\d{2}:?\d{2}$/.test(raw)) {
    const normalized = raw.replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) && ms <= now;
  }
  const asUtc = Date.parse(`${raw.replace(" ", "T")}Z`);
  if (!Number.isFinite(asUtc)) return false;
  const maxEastHours = Math.max(8, -new Date(now).getTimezoneOffset() / 60);
  return asUtc - maxEastHours * 3600e3 <= now;
}

function quotaFromText(harness, text, atMs, model = null, now = Date.now()) {
  const t = String(text || "");
  if (!QUOTA_HINT.test(t)) return null;
  if (isStatedResetPast(t, now)) return null;
  let pool = null;
  if (harness === "agy") {
    if (/Individual (?:quota|usage limit) reached/i.test(t)) pool = "gemini";
    else if (/Third-party (?:quota|usage limit) reached/i.test(t)) pool = "claude";
  }
  if (!pool && model) pool = poolOf(harness, model);
  const rel = t.match(/resets? in\s*((?:\d+\s*[dhms]\s*)+)/i);
  const relMs = rel && textDuration(rel[1]);
  if (relMs) {
    if (atMs + relMs <= now) return null;
    return { pool, until: new Date(atMs + relMs).toISOString(), reason: `quota error: resets in ${rel[1].trim()}` };
  }
  const win = t.match(/usage limit reached for (\d+)\s*hours?/i);
  if (win) {
    const endMs = atMs + Number(win[1]) * 3600e3;
    if (endMs <= now) return null;
    return { pool, until: new Date(endMs).toISOString(),
      reason: `${win[1]}h usage window full; its reset time names no zone, so marked until the window's latest end` };
  }
  return { pool, until: null, reason: "quota-like error with no reset time" };
}

/**
 * Quota errors in agy's own logs. agy can stall on a quota error instead of ending its turn,
 * so the real error may only reach its glog files. Their lines carry local time and month/day; the year comes from the file name.
 * Returns the newest finding per pool.
 */
const AGY_LOG_QUOTA = /(?:quota|(?:third-party|individual) usage limit) reached/i;

function agyLogFindings(now = Date.now()) {
  const since = now - WINDOWS["7d"];
  const latest = {};
  for (const dir of AGY_LOG_DIRS) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const fm = name.match(/(\d{4})(\d{2})(\d{2})_\d{6}/);
      if (!fm || !name.endsWith(".log")) continue;
      const file = path.join(dir, name);
      let text;
      try {
        if (fs.statSync(file).mtimeMs < since) continue;
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (!AGY_LOG_QUOTA.test(text)) continue;
      for (const line of text.split("\n")) {
        const m = line.match(/^[EW](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
        if (!m || !AGY_LOG_QUOTA.test(line)) continue;
        let year = Number(fm[1]);
        if (Number(m[1]) < Number(fm[2])) year += 1;
        const at = new Date(year, Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
        if (!at || at < since || at > now + 60e3) continue;
        const q = quotaFromText("agy", line, at);
        if (!q?.until) continue;
        const key = q.pool || "agy";
        if (!latest[key] || latest[key].atMs < at) latest[key] = { ...q, atMs: at };
      }
    }
  }
  return Object.values(latest).map(({ atMs, ...q }) => ({
    kind: "quota", harness: "agy", ...q, at: new Date(atMs).toISOString(), source: "agy-log", session: "agy log",
  }));
}

const markKey = (f) => (f.pool ? `${f.harness}:${f.pool}` : f.harness);

/** Apply one finding to the marks. Returns a short description of the change, or null. */
function applyFinding(state, f, now = Date.now()) {
  const key = markKey(f);
  const mark = state.marks[key];
  if (f.kind === "quota") {
    const until = f.until;
    if (until && Date.parse(until) <= now) return null;
    if (Date.parse(state.cleared?.[key]) >= Date.parse(f.at)) return null;
    if (mark && !AUTO_SOURCES.has(mark.source) && markActive(mark, now)) return null;
    if (mark && AUTO_SOURCES.has(mark.source) && Date.parse(mark.at) >= Date.parse(f.at)) return null;
    state.marks[key] = { until, reason: f.reason, at: f.at, source: f.source, session: f.session };
    return `${key}: exhausted ${until ? `until ${until}` : "(reset time unknown)"} from ${f.session}`;
  }
  if (f.kind === "ok") {
    // A finished turn clears what sync marked before it: the harness-wide mark, and the
    // pool mark only when the turn's model shows it ran on that pool.
    const keys = f.pool ? [f.harness, key] : [f.harness];
    const cleared = keys.filter((k) => {
      const m = state.marks[k];
      return m && AUTO_SOURCES.has(m.source) && Date.parse(f.at) > Date.parse(m.at);
    });
    for (const k of cleared) delete state.marks[k];
    if (cleared.length) return `${cleared.join(", ")}: cleared (worker ${f.session} finished a turn after the limit)`;
  }
  return null;
}

/**
 * Several workers on one harness failing with quota-like errors and no reset time is a
 * pattern, not a one-off: mark the harness (reset unknown) so `pick` stops sending new
 * workers to it. A later finished turn there, or `mark <harness> ok`, clears it.
 */
function breakerFindings(suspected, now = Date.now()) {
  const byKey = {};
  for (const s of suspected) {
    if (Date.parse(s.at) < now - BREAKER_WINDOW) continue;
    (byKey[markKey(s)] ||= []).push(s);
  }
  return Object.values(byKey)
    .filter((list) => new Set(list.map((s) => s.session)).size >= BREAKER_SESSIONS)
    .map((list) => {
      const last = list.reduce((a, b) => (Date.parse(a.at) >= Date.parse(b.at) ? a : b));
      return {
        kind: "quota", harness: last.harness, pool: last.pool, at: last.at, until: null, source: "breaker",
        session: list.map((s) => s.session).join(", "),
        reason: `${list.length} workers showed quota-like errors and no reset time within ${BREAKER_WINDOW / 60e3}m`,
      };
    });
}

const QUOTA_LINE = (TERMINAL.quota_patterns || []).map((p) => new RegExp(p, "i"));

const STRONG_QUOTA_LINE = (TERMINAL.quota_patterns || []).filter((p) => p !== "resource.?exhausted").map((p) => new RegExp(p, "i"));

const RATE_LIMIT_LINE = (TERMINAL.rate_limit_patterns || []).map((p) => new RegExp(p, "i"));

export const RETRY_PROMPT = TERMINAL.rate_limit_retry.prompt;

const TURN_PROMPT = new RegExp(TERMINAL.turn_prompt_pattern);

function turnLines(text) {
  const above = aboveInputBox(String(text || "").split("\n"));
  const idx = above.findLastIndex((l) => l.includes(RETRY_PROMPT) || TURN_PROMPT.test(l));
  return idx >= 0 ? above.slice(idx + 1) : above;
}

function recentLines(text) {
  return turnLines(text).map((l) => l.trim()).filter((l) => l && !UI_LINE.some((re) => re.test(l))).slice(-TERMINAL.quota_lines);
}

function matchErrorLines(text, patterns) {
  return recentLines(text).filter((l) => patterns.some((re) => re.test(l))).join("\n");
}

function classifyText(harness, text, atMs, model = null) {
  const quotaErrors = matchErrorLines(text, QUOTA_LINE);
  if (quotaErrors) {
    const strongQuota = STRONG_QUOTA_LINE.some((re) => re.test(quotaErrors));
    const rateErrors = !strongQuota ? matchErrorLines(quotaErrors, RATE_LIMIT_LINE) : "";
    if (rateErrors) return { kind: "rate-limit" };
    const q = quotaFromText(harness, quotaErrors, atMs, model);
    if (q?.until) return { kind: "quota", pool: q.pool, until: q.until, reason: q.reason, source: "capture" };
    if (q) return { kind: "suspected", pool: q.pool };
    return null;
  }
  if (matchErrorLines(text, RATE_LIMIT_LINE)) return { kind: "rate-limit" };
  return null;
}

function pickExhaustedRow(rows, key, now) {
  const cap = blockAtFor(key);
  const blocked = rows.filter((r) => r.key === key && r.resets_at && Date.parse(r.resets_at) > now &&
    typeof r.used_pct === "number" && r.used_pct >= cap);
  return blocked.sort((a, b) => Date.parse(b.resets_at) - Date.parse(a.resets_at))[0] ?? null;
}

function menuQuotaFinding(w, menu, atMs, now, { logFindings, quotaRows } = {}) {
  const at = new Date(atMs).toISOString();
  const pool = (w.model ? poolOf(w.harness, w.model) : null) || menu.pool || null;
  const logs = pool ? (logFindings ?? agyLogFindings(now)) : [];
  const logMatch = pool
    ? logs.filter((f) => f.until && Date.parse(f.until) > now && f.pool === pool)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
    : null;
  if (logMatch) {
    return {
      kind: "quota",
      pool,
      until: logMatch.until,
      reason: `${logMatch.reason} (from agy log)`,
      source: logMatch.source || "agy-log",
      at: logMatch.at,
    };
  }
  const key = pool ? `${w.harness}:${pool}` : w.harness;
  const rows = quotaRows ?? toktopQuota(now).rows;
  const toktopRow = pickExhaustedRow(rows, key, now);
  if (toktopRow) {
    return { kind: "quota", pool, until: toktopRow.resets_at, reason: `quota menu: resets ${toktopRow.resets_at} (from toktop)`, source: "capture", at };
  }
  const screenUntil = parseLocalReset(menu.resetText, now);
  if (screenUntil) {
    return { kind: "quota", pool, until: screenUntil, reason: `quota menu: ${menu.resetText}`, source: "capture", at };
  }
  return { kind: "suspected", pool, at };
}

export function classifyWorker(w, agent, text, opts = {}) {
  const now = Date.now();
  const atMs = agent?.atMs || now;
  const at = new Date(atMs).toISOString();
  if (w.harness === "agy" && text) {
    const menu = agyQuotaMenu(text, now);
    if (menu) return menuQuotaFinding(w, menu, atMs, now, opts);
  }
  const detail = agent?.detail ? String(agent.detail) : "";
  const fromDetail = detail ? classifyText(w.harness, detail, atMs, w.model) : null;
  if (fromDetail?.kind === "rate-limit" || fromDetail?.kind === "quota") return { ...fromDetail, at };
  const screen = agent?.status === "check" ? text : closingError(turnLines(text), w.harness);
  const fromCapture = screen ? classifyText(w.harness, screen, atMs, w.model) : null;
  if (fromCapture?.kind === "quota") return { ...fromCapture, at };
  if (fromDetail?.kind === "suspected") return { ...fromDetail, at };
  if (fromCapture) return { ...fromCapture, at };
  if (agent?.status === "check") return { kind: "suspected", at, pool: w.model ? poolOf(w.harness, w.model) : null };
  if (agent?.status === "done") return { kind: "ok", at, pool: w.model ? poolOf(w.harness, w.model) : null };
  return null;
}

export function recordFinding(w, f) {
  const state = readState();
  state.marks ||= {};
  if (applyFinding(state, { ...f, harness: w.harness, session: targetOf(w) })) writeState(state);
}

export function sync({ dryRun = false, quiet = false, json = false }, source) {
  const agents = source.snapshots();
  const result = { ok: !!agents, changes: [], suspected: [], scanned: 0 };
  if (!agents && !quiet) console.error(`fleet-route: could not read ${source.name} status; using agy logs only`);
  const known = readWorkers();
  const findings = [];
  const suspected = [];
  const logFindings = CONFIG.harnesses.agy ? agyLogFindings() : [];
  for (const a of agents || []) {
    if (!a.harness) continue;
    const isWorkingAgy = a.status === "working" && a.harness === "agy";
    if (a.status === "working" && !isWorkingAgy) continue;
    const w = known[a.target] || { name: a.name, project: a.project, harness: a.harness, model: null };
    const text = a.text;
    if (isWorkingAgy && !agyQuotaMenu(text)) continue;
    result.scanned++;
    const f = classifyWorker(w, a, text, { logFindings });
    if (!f || f.kind === "rate-limit") continue;
    (f.kind === "suspected" ? suspected : findings).push({ ...f, harness: w.harness, session: targetOf(w) });
  }
  findings.push(...logFindings);
  findings.push(...breakerFindings(suspected));
  const state = readState();
  state.marks ||= {};
  findings.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const f of findings) {
    const change = applyFinding(state, f);
    if (change) result.changes.push(change);
  }
  for (const s of suspected) {
    if (!markActive(state.marks[markKey(s)])) result.suspected.push({ harness: markKey(s), session: s.session, at: s.at });
  }
  if (result.changes.length && !dryRun) writeState(state);
  if (json) console.log(JSON.stringify({ ...result, dryRun }, null, 2));
  else if (!quiet) {
    console.log(`scanned ${result.scanned} workers${dryRun ? " (dry run)" : ""}`);
    for (const c of result.changes) console.log(`  ${c}`);
    for (const s of result.suspected) {
      console.log(`  ${s.harness}: possible quota error in worker ${s.session} (not marked: one worker, and the ` +
        `error gives no reset; check it, then \`fleet-route mark ${s.harness} exhausted\` with the reset it states, if any)`);
    }
    if (!result.changes.length && !result.suspected.length) console.log("  no changes");
  }
  return result;
}

function fmt(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
}

function printQuotaLines(rows, indent) {
  for (const q of rows) {
    const win = windowName(q.window).padEnd(6);
    if (q.used_pct === null) {
      console.log(`${indent}quota ${win} unknown`);
      continue;
    }
    const reset = q.resets_at ? `, resets ${q.resets_at}` : "";
    const capText = typeof q.effective_cap_pct === "number" && q.used_pct !== null ? `, cap ${Math.round(q.effective_cap_pct)}%${q.cap_note ? ` (${q.cap_note})` : ""}` : "";
    console.log(`${indent}quota ${win} ${formatWindowMetrics(q)}${capText}${reset}`);
  }
}

function quotaSummaryTag(s, showReserve = true) {
  const parts = [];
  if (s.used_pct !== null) parts.push(`${Math.round(s.used_pct)}% used`);
  if (s.projected_pct !== null) parts.push(`proj ${Math.round(s.projected_pct)}%`);
  if (showReserve && s.reserved_pct > 0) parts.push(`+${Math.round(s.reserved_pct)}% rsv (${s.live_workers}w)`);
  if (s.partial) parts.push(`partial: ${s.unknown_windows.map(windowName).join(", ")} unknown`);
  return parts.length ? `, ${parts.join(", ")}` : "";
}

export function usageReport(json, source) {
  const status = harnessStatus(source);
  if (json) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  if (OVERLAY.applied) console.log(`overlay: ${OVERLAY.path} (keys: ${OVERLAY.keys.join(", ")})`);
  const tq = toktopQuota();
  if (!tq.ok) console.log(`quota left: not read (${tq.why}); routing uses marks only. Install toktop to see it.`);
  for (const s of Object.values(status)) {
    const showHarnessReserve = !s.pools || (s.quota || []).length > 0;
    const workersTag = s.max_concurrent !== null
      ? `, ${s.live_workers}/${s.max_concurrent} workers`
      : (s.live_workers > 0 ? `, ${s.live_workers} workers` : "");
    console.log(`${s.harness}: ${s.available ? "available" : "unavailable"}${workersTag}${quotaSummaryTag(s, showHarnessReserve)}${s.reasons.length ? ` (${s.reasons.join("; ")})` : ""}`);
    printQuotaLines(s.quota || [], "  ");
    for (const [p, ps] of Object.entries(s.pools || {})) {
      console.log(`  pool ${p}: ${ps.available ? "available" : "unavailable"}${quotaSummaryTag(ps)}${ps.reasons.length ? ` (${ps.reasons.join("; ")})` : ""}`);
      printQuotaLines(ps.quota || [], "    ");
    }
    if (!s.windows) {
      if (s.harness === "agy") console.log("  no usage CLI; tracked with `fleet-route mark agy exhausted` when it reports a quota error");
      continue;
    }
    for (const [w, t] of Object.entries(s.windows)) {
      const lim = s.usage?.[w];
      const pct = lim?.ratio != null ? ` = ${Math.round(lim.ratio * 100)}% of ${fmt(lim.limit)}` : "";
      console.log(`  last ${w}: ${fmt(t.output_tokens)} output${pct}, ${fmt(t.input_tokens)} input, ${fmt(t.cache_read_tokens)} cache reads`);
      for (const [p, u] of Object.entries(t.by_pool || {}).sort((a, b) => b[1].output_tokens - a[1].output_tokens)) {
        console.log(`    pool ${p.padEnd(23)} ${fmt(u.output_tokens).padStart(7)} output  ${fmt(u.input_tokens).padStart(7)} input`);
      }
      for (const [m, u] of Object.entries(t.by_model).sort((a, b) => b[1].output_tokens - a[1].output_tokens)) {
        console.log(`    ${m.padEnd(28)} ${fmt(u.output_tokens).padStart(7)} output  ${fmt(u.input_tokens).padStart(7)} input`);
      }
    }
    if (!s.calibrated) {
      if (s.harness === "claude-code" && !tq.ok) {
        console.log("  limits not calibrated: compare with /usage in Claude Code and set harnesses.claude-code.limits in fleet-models.json");
      } else if (s.harness === "agy" && !tq.ok) {
        console.log("  quota limits not set (when agy reports a quota error, mark the pool of the model that hit it: `fleet-route mark agy:gemini exhausted` or `agy:claude`)");
      }
    }
  }
}

export function mark(target, what, opts) {
  const { key: harness } = parseMarkTarget(target);
  const state = readState();
  state.marks ||= {};
  const now = new Date().toISOString();
  if (what === "ok") {
    delete state.marks[harness];
    (state.cleared ||= {})[harness] = now;
  } else if (what === "exhausted") {
    if (opts.until && opts.for) die("pass --until or --for, not both");
    const until = opts.until ? parseUntil(opts.until)
      : opts.for ? new Date(Date.now() + parseDuration(opts.for)).toISOString()
        : null;
    state.marks[harness] = { until, reason: opts.reason || null, at: now, source: "manual" };
  } else die(`mark takes "exhausted" or "ok"`);
  writeState(state);
  if (what === "ok") console.log(`${harness}: cleared`);
  else if (state.marks[harness].until) console.log(`${harness}: exhausted until ${state.marks[harness].until}`);
  else console.log(`${harness}: exhausted, reset time unknown; stays unavailable until \`fleet-route mark ${harness} ok\``);
}

// ---------- spawn ----------
