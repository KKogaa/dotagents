import fs from "node:fs";
import path from "node:path";
import { die } from "./cli.mjs";
import { STATE } from "./state.mjs";

const SCHEMA_VERSION = 1;
const FACT_TYPES = new Set([
  "start",
  "handoff",
  "intervention",
  "outcome",
  "cost",
  "sessions",
  "review",
  "rework",
  "proposal",
]);
const EVENT_TYPES = new Set(["status"]);
const STATUS_KEYS = ["working", "waiting", "blocked", "check"];

function runDataPaths() {
  const dotagentsDir = path.dirname(STATE);
  const stateHome = path.dirname(dotagentsDir);
  const workmuxDir = path.join(stateHome, "workmux");
  return {
    runs: path.join(workmuxDir, "runs.jsonl"),
    events: path.join(workmuxDir, "run-events.jsonl"),
    facts: path.join(dotagentsDir, "run-facts.jsonl"),
  };
}

function readJsonLines(filePath, skipped, classify) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const rows = [];
  const lines = text.split("\n");
  for (let order = 0; order < lines.length; order++) {
    const line = lines[order].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped.invalid += 1;
      continue;
    }
    const verdict = classify(parsed);
    if (verdict === "ok") rows.push({ row: parsed, order });
    else if (verdict === "unknown") skipped.unknown += 1;
    else skipped.invalid += 1;
  }
  return rows;
}

function classifyHeader(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "invalid";
  return typeof row.id === "string" && row.id ? "ok" : "invalid";
}

function classifyTyped(knownTypes) {
  return (row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return "invalid";
    if (typeof row.run_id !== "string" || !row.run_id) return "invalid";
    if (typeof row.type !== "string" || !knownTypes.has(row.type)) return "unknown";
    return "ok";
  };
}

function readAllRunData() {
  const paths = runDataPaths();
  const skipped = { invalid: 0, unknown: 0, total: 0 };
  const headers = readJsonLines(paths.runs, skipped, classifyHeader);
  const events = readJsonLines(paths.events, skipped, classifyTyped(EVENT_TYPES));
  const facts = readJsonLines(paths.facts, skipped, classifyTyped(FACT_TYPES));
  skipped.total = skipped.invalid + skipped.unknown;
  return { headers, events, facts, skipped };
}

function parseIsoMs(value) {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toIsoFromUnix(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");
}

function parseDateBound(raw, flag, isEnd) {
  if (raw === undefined) return null;
  const text = String(raw);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const suffix = isEnd ? "T23:59:59.999Z" : "T00:00:00.000Z";
    const ms = Date.parse(`${text}${suffix}`);
    if (Number.isFinite(ms)) return ms;
  } else if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const ms = Date.parse(text);
    if (Number.isFinite(ms)) return ms;
  }
  die(`bad ${flag} "${text}" (use YYYY-MM-DD or an ISO timestamp)`);
}

function emptyRunBucket(runId) {
  return {
    runId,
    header: null,
    start: null,
    handoff: null,
    outcome: null,
    cost: null,
    sessions: null,
    rework: null,
    reviews: new Map(),
    proposals: new Map(),
    interventions: [],
    statusEvents: [],
  };
}

function getBucket(buckets, runId) {
  if (!buckets.has(runId)) buckets.set(runId, emptyRunBucket(runId));
  return buckets.get(runId);
}

function applyFact(bucket, row) {
  switch (row.type) {
    case "start":
      bucket.start = row;
      return;
    case "handoff":
      bucket.handoff = row;
      return;
    case "outcome":
      bucket.outcome = row;
      return;
    case "cost":
      bucket.cost = row;
      return;
    case "sessions":
      bucket.sessions = row;
      return;
    case "rework":
      bucket.rework = row;
      return;
    case "intervention":
      bucket.interventions.push(row);
      return;
    case "review":
      bucket.reviews.set(row.round, row);
      return;
    case "proposal":
      bucket.proposals.set(row.pr, row);
      return;
    default:
      return;
  }
}

function buildBuckets(data) {
  const buckets = new Map();
  for (const { row } of data.headers) {
    getBucket(buckets, row.id).header = row;
  }
  for (const { row, order } of data.events) {
    if (row.type === "status") {
      getBucket(buckets, row.run_id).statusEvents.push({ row, order });
    }
  }
  for (const { row } of data.facts) {
    applyFact(getBucket(buckets, row.run_id), row);
  }
  return buckets;
}

function computeStatusSeconds(statusEvents, endMs) {
  if (!statusEvents.length) {
    return { working: null, waiting: null, blocked: null, check: null };
  }
  const sorted = [...statusEvents].sort((a, b) => {
    const am = parseIsoMs(a.row.at);
    const bm = parseIsoMs(b.row.at);
    if (am === null && bm === null) return a.order - b.order;
    if (am === null) return 1;
    if (bm === null) return -1;
    return am - bm || a.order - b.order;
  });
  const totals = { working: 0, waiting: 0, blocked: 0, check: 0 };
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i].row;
    const startMs = parseIsoMs(cur.at);
    if (startMs === null || !(cur.to in totals)) continue;
    const nextMs = i + 1 < sorted.length ? parseIsoMs(sorted[i + 1].row.at) : endMs;
    if (nextMs === null) continue;
    totals[cur.to] += Math.max(0, Math.round((nextMs - startMs) / 1000));
  }
  return totals;
}

function computeCostTotals(costRow) {
  if (!costRow || !Array.isArray(costRow.entries)) {
    return { tokens: null, cost_usd: null };
  }
  let tokens = 0;
  let costSum = 0;
  let hasCost = false;
  for (const entry of costRow.entries) {
    tokens += (Number(entry.input) || 0) + (Number(entry.output) || 0)
      + (Number(entry.cache_read) || 0) + (Number(entry.cache_write) || 0);
    if (typeof entry.cost_usd === "number" && Number.isFinite(entry.cost_usd)) {
      costSum += entry.cost_usd;
      hasCost = true;
    }
  }
  return {
    tokens,
    cost_usd: hasCost ? Number(costSum.toFixed(6)) : null,
  };
}

function computeSuccess(outcome) {
  if (!outcome || outcome.pr_state === "open") return null;
  return outcome.pr_state === "merged" && outcome.ci === "pass";
}

function shortCommit(commit) {
  if (typeof commit !== "string" || !commit) return null;
  return commit.slice(0, 7);
}

function summarizeRun(bucket) {
  const { header, start, handoff, outcome, cost, interventions, statusEvents } = bucket;
  const startedAt = start?.at || toIsoFromUnix(header?.started_at) || null;
  const startedMs = parseIsoMs(startedAt);
  const endedAt = outcome?.ended_at || toIsoFromUnix(header?.ended_at) || outcome?.merged_at || null;
  const endedMs = parseIsoMs(endedAt);
  const spawnToMerge = typeof outcome?.spawn_to_merge_seconds === "number"
    ? outcome.spawn_to_merge_seconds
    : (startedMs !== null && endedMs !== null ? Math.max(0, Math.round((endedMs - startedMs) / 1000)) : null);
  const origin = start ? "fleet" : (header ? "hand-spawned" : "unknown");
  const statusSeconds = computeStatusSeconds(statusEvents, endedMs);
  const { tokens, cost_usd } = computeCostTotals(cost);

  return {
    run_id: bucket.runId,
    origin,
    started_at: startedAt,
    agent: start?.agent ?? header?.agent ?? null,
    harness: start?.harness ?? header?.harness ?? null,
    model: start?.model ?? header?.model ?? null,
    effort: start?.effort ?? header?.effort ?? null,
    kind: start?.kind ?? null,
    config: shortCommit(start?.config?.commit),
    repo: start?.repo ?? header?.repo ?? null,
    pr: outcome?.pr ?? null,
    stop_reason: outcome?.stop_reason ?? null,
    success: computeSuccess(outcome),
    spawn_to_merge_seconds: spawnToMerge,
    working: statusSeconds.working,
    waiting: statusSeconds.waiting,
    blocked: statusSeconds.blocked,
    check: statusSeconds.check,
    interventions: interventions.length,
    handoffs: handoff ? 1 : 0,
    tokens,
    cost_usd,
    _startedMs: startedMs,
    _parentRunId: start?.parent_run_id ?? header?.parent_run_id ?? null,
    _rootRunId: start?.root_run_id ?? null,
  };
}

function compareByStart(a, b) {
  const am = a._startedMs;
  const bm = b._startedMs;
  if (am === null && bm === null) return a.run_id.localeCompare(b.run_id);
  if (am === null) return 1;
  if (bm === null) return -1;
  return am - bm || a.run_id.localeCompare(b.run_id);
}

function findRootId(run, byId) {
  if (run._rootRunId && byId.has(run._rootRunId)) return run._rootRunId;
  let current = run.run_id;
  const visited = new Set([current]);
  for (let i = 0; i < byId.size; i++) {
    const parent = byId.get(current)?._parentRunId;
    if (!parent || !byId.has(parent) || visited.has(parent)) break;
    visited.add(parent);
    current = parent;
  }
  return current;
}

function sumNullable(values, roundFloat = false) {
  let sum = 0;
  let found = false;
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      sum += v;
      found = true;
    }
  }
  if (!found) return null;
  return roundFloat ? Number(sum.toFixed(6)) : sum;
}

function collapseChains(runs) {
  const byId = new Map(runs.map((r) => [r.run_id, r]));
  const groups = new Map();
  for (const run of runs) {
    const rootId = findRootId(run, byId);
    if (!groups.has(rootId)) groups.set(rootId, []);
    groups.get(rootId).push(run);
  }
  const chained = [];
  for (const members of groups.values()) {
    members.sort(compareByStart);
    const root = members[0];
    const last = members[members.length - 1];
    chained.push({
      run_id: root.run_id,
      origin: root.origin,
      started_at: root.started_at,
      agent: root.agent,
      harness: root.harness,
      model: root.model,
      effort: root.effort,
      kind: root.kind,
      config: root.config,
      repo: root.repo,
      pr: last.pr,
      stop_reason: last.stop_reason,
      success: last.success,
      spawn_to_merge_seconds: sumNullable(members.map((m) => m.spawn_to_merge_seconds)),
      working: sumNullable(members.map((m) => m.working)),
      waiting: sumNullable(members.map((m) => m.waiting)),
      blocked: sumNullable(members.map((m) => m.blocked)),
      check: sumNullable(members.map((m) => m.check)),
      interventions: members.reduce((sum, m) => sum + m.interventions, 0),
      handoffs: members.reduce((sum, m) => sum + m.handoffs, 0),
      tokens: sumNullable(members.map((m) => m.tokens)),
      cost_usd: sumNullable(members.map((m) => m.cost_usd), true),
      chain_run_ids: members.map((m) => m.run_id),
      _startedMs: root._startedMs,
    });
  }
  chained.sort(compareByStart);
  return chained;
}

function stripInternal(run) {
  const { _startedMs, _parentRunId, _rootRunId, ...publicRow } = run;
  return publicRow;
}

function collectRunTimeline(data, runId) {
  const entries = [];
  for (const { row, order } of data.headers) {
    if (row.id !== runId) continue;
    const ms = typeof row.started_at === "number" ? row.started_at * 1000 : null;
    entries.push({
      source: "runs",
      time: ms !== null ? toIsoFromUnix(row.started_at) : null,
      row,
      _ms: ms,
      _order: order,
      _sourceRank: 0,
    });
  }
  for (const { row, order } of data.events) {
    if (row.run_id !== runId) continue;
    entries.push({
      source: "run-events",
      time: typeof row.at === "string" ? row.at : null,
      row,
      _ms: parseIsoMs(row.at),
      _order: order,
      _sourceRank: 1,
    });
  }
  for (const { row, order } of data.facts) {
    if (row.run_id !== runId) continue;
    entries.push({
      source: "run-facts",
      time: typeof row.at === "string" ? row.at : null,
      row,
      _ms: parseIsoMs(row.at),
      _order: order,
      _sourceRank: 2,
    });
  }
  entries.sort((a, b) => {
    if (a._ms === null && b._ms === null) return a._sourceRank - b._sourceRank || a._order - b._order;
    if (a._ms === null) return 1;
    if (b._ms === null) return -1;
    return a._ms - b._ms || a._sourceRank - b._sourceRank || a._order - b._order;
  });
  return entries.map(({ source, time, row }) => ({ source, time, row }));
}

function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "-";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSec = seconds % 60;
  if (minutes < 60) return remSec ? `${minutes}m${remSec}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin ? `${hours}h${remMin}m` : `${hours}h`;
}

function formatStart(iso) {
  if (!iso) return "-";
  return iso.replace(/:\d{2}(\.\d+)?Z$/, "Z");
}

function formatRow(r) {
  return [
    r.run_id,
    r.origin,
    formatStart(r.started_at),
    r.agent ?? "-",
    r.harness ?? "-",
    r.model ?? "-",
    r.effort ?? "-",
    r.kind ?? "-",
    r.config ?? "-",
    r.repo ? path.basename(r.repo) : "-",
    r.pr !== null ? `#${r.pr}` : "-",
    r.stop_reason ?? "-",
    r.success === null ? "-" : (r.success ? "yes" : "no"),
    formatDuration(r.spawn_to_merge_seconds),
    ...STATUS_KEYS.map((k) => formatDuration(r[k])),
    String(r.interventions),
    String(r.handoffs),
    r.tokens !== null ? String(r.tokens) : "-",
    r.cost_usd !== null ? `$${r.cost_usd.toFixed(2)}` : "-",
  ];
}

function printTable(runs) {
  const headers = [
    "RUN ID", "ORIGIN", "START", "AGENT", "HARNESS", "MODEL", "EFFORT", "KIND", "CONFIG",
    "REPO", "PR", "STOP", "SUCCESS", "CYCLE", "WORKING", "WAITING", "BLOCKED", "CHECK",
    "INT", "HO", "TOKENS", "COST",
  ];
  const rows = [headers, ...runs.map(formatRow)];
  const widths = headers.map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  for (const row of rows) {
    console.log(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join("  "));
  }
}

function printSkipped(skipped) {
  if (skipped.total > 0) {
    console.log(`Skipped ${skipped.total} line(s) (${skipped.invalid} invalid JSON, ${skipped.unknown} unknown type).`);
  }
}

function printTimeline(runId, events, skipped, asJson) {
  if (asJson) {
    console.log(JSON.stringify({ schema_version: SCHEMA_VERSION, run_id: runId, events, skipped }, null, 2));
    return;
  }
  if (!events.length) {
    console.log(`No rows found for run ${runId}.`);
    printSkipped(skipped);
    return;
  }
  for (const entry of events) {
    const kind = entry.row.type || "header";
    console.log(`${entry.time ?? "-"}  ${entry.source.padEnd(10)}  ${kind.padEnd(12)}  ${JSON.stringify(entry.row)}`);
  }
  printSkipped(skipped);
}

export function runsReport(opts = {}) {
  const data = readAllRunData();
  if (opts.run) {
    const events = collectRunTimeline(data, opts.run);
    printTimeline(opts.run, events, data.skipped, !!opts.json);
    return;
  }
  const sinceMs = parseDateBound(opts.since, "--since", false);
  const untilMs = parseDateBound(opts.until, "--until", true);

  let runs = [...buildBuckets(data).values()].map(summarizeRun);
  runs = opts.chains ? collapseChains(runs) : runs.sort(compareByStart);
  if (sinceMs !== null || untilMs !== null) {
    runs = runs.filter((r) => {
      if (r._startedMs === null) return false;
      if (sinceMs !== null && r._startedMs < sinceMs) return false;
      if (untilMs !== null && r._startedMs > untilMs) return false;
      return true;
    });
  }
  const outputRuns = runs.map(stripInternal);

  if (opts.json) {
    console.log(JSON.stringify({ schema_version: SCHEMA_VERSION, runs: outputRuns, skipped: data.skipped }, null, 2));
    return;
  }
  printTable(outputRuns);
  printSkipped(data.skipped);
}
