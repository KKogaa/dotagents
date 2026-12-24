import fs from "node:fs";
import path from "node:path";
import { die } from "./cli.mjs";
import { toktopCost } from "./router.mjs";
import { refreshRework } from "./runs-rework.mjs";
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
const GROUP_FIELDS = new Set(["agent", "harness", "model", "effort", "kind", "config"]);
const DEFAULT_MIN_N = 5;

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

const PARSE_ERROR = Symbol("parse-error");

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return PARSE_ERROR;
  }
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
    const parsed = parseJsonLine(line);
    if (parsed === PARSE_ERROR) {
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
    if (Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === text) return ms;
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
    rework: null,
    interventions: [],
    reviews: new Map(),
    statusEvents: [],
  };
}

function getBucket(buckets, runId) {
  if (!buckets.has(runId)) buckets.set(runId, emptyRunBucket(runId));
  return buckets.get(runId);
}

/** A later row that could not count the same commit's findings keeps the earlier counts. */
function keepFindings(earlier, row) {
  return !row.findings && earlier?.commit === row.commit ? { ...row, findings: earlier.findings } : row;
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
    case "rework":
      bucket.rework = row;
      return;
    case "intervention":
      bucket.interventions.push(row);
      return;
    case "review":
      bucket.reviews.set(row.round, keepFindings(bucket.reviews.get(row.round), row));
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
    if (startMs === null || !Object.hasOwn(totals, cur.to)) continue;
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

function normalizeWorkmuxVersion(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw.trim().replace(/^workmux\s+/, "");
}

function reviewTotals(reviews) {
  return {
    review_rounds: reviews.size || null,
    blockers: sumNullable([...reviews.values()].map((r) => r.findings?.blocker)),
  };
}

function summarizeRun(bucket) {
  const { header, start, handoff, outcome, cost, rework, interventions, reviews, statusEvents } = bucket;
  const startedAt = start?.at || toIsoFromUnix(header?.started_at) || null;
  const startedMs = parseIsoMs(startedAt);
  const endedAt = outcome?.ended_at || toIsoFromUnix(header?.ended_at) || outcome?.merged_at || null;
  const endedMs = parseIsoMs(endedAt);
  const spawnToMerge = typeof outcome?.spawn_to_merge_seconds === "number"
    ? outcome.spawn_to_merge_seconds
    : (startedMs !== null && endedMs !== null ? Math.max(0, Math.round((endedMs - startedMs) / 1000)) : null);
  const agent = start?.agent ?? header?.agent ?? null;
  const ownReviews = agent === "reviewer" ? new Map() : reviews;
  const origin = start ? "fleet" : (header ? "hand-spawned" : "unknown");
  const statusSeconds = computeStatusSeconds(statusEvents, endedMs);
  const { tokens, cost_usd } = computeCostTotals(cost);

  return {
    run_id: bucket.runId,
    origin,
    started_at: startedAt,
    agent,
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
    ...reviewTotals(ownReviews),
    _reviews: ownReviews,
    _role: start?.role ?? null,
    _startedMs: startedMs,
    _endedMs: endedMs,
    _hasOutcome: outcome !== null,
    _rework: rework,
    _workmuxVersion: start && start.config === null ? null : normalizeWorkmuxVersion(start?.config?.workmux_version ?? header?.workmux_version ?? null),
    _configCommit: shortCommit(start?.config?.commit),
    _parentRunId: start?.parent_run_id ?? header?.parent_run_id ?? null,
    _rootRunId: start?.root_run_id ?? null,
    _spawnCwds: typeof start?.spawn_cwd === "string" && start.spawn_cwd.trim() ? [start.spawn_cwd.trim()] : [],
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
      ...reviewTotals(new Map(members.flatMap((m) => [...m._reviews]))),
      chain_run_ids: members.map((m) => m.run_id),
      _startedMs: root._startedMs,
      _endedMs: last._endedMs,
      _hasOutcome: last._hasOutcome,
      _rework: last._rework,
      _workmuxVersion: root._workmuxVersion,
      _configCommit: root._configCommit,
      _spawnCwds: members.flatMap((m) => m._spawnCwds || []),
    });
  }
  chained.sort(compareByStart);
  return chained;
}

function stripInternal(run) {
  const {
    _startedMs,
    _endedMs,
    _hasOutcome,
    _rework,
    _workmuxVersion,
    _configCommit,
    _parentRunId,
    _rootRunId,
    _spawnCwds,
    _reviews,
    _role,
    ...publicRow
  } = run;
  return publicRow;
}

function parseByFlag(raw) {
  if (raw === undefined || raw === null) {
    die(`bad --by "" (comma-separated list of: ${[...GROUP_FIELDS].join(", ")})`);
  }
  const fields = String(raw).split(",").map((s) => s.trim());
  if (!fields.length || fields.some((f) => !f)) {
    die(`bad --by "${raw}" (comma-separated list of: ${[...GROUP_FIELDS].join(", ")})`);
  }
  const unique = [];
  for (const field of fields) {
    if (!GROUP_FIELDS.has(field)) {
      die(`unknown --by field "${field}" (use: ${[...GROUP_FIELDS].join(", ")})`);
    }
    if (!unique.includes(field)) unique.push(field);
  }
  return unique;
}

function parseMinN(raw) {
  if (raw === undefined) return DEFAULT_MIN_N;
  const text = String(raw);
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    die(`bad --min-n "${text}" (use a positive integer)`);
  }
  return Number(text);
}

function roundTo(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function finiteNumbers(values) {
  return values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
}

function median(sortedValues) {
  const n = sortedValues.length;
  if (!n) return null;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sortedValues[mid] : (sortedValues[mid - 1] + sortedValues[mid]) / 2;
}

function percentile90(sortedValues) {
  const n = sortedValues.length;
  if (!n) return null;
  return sortedValues[Math.ceil(0.9 * n) - 1];
}

function groupKeyValue(run, field) {
  if (field === "config") {
    const commit = run._configCommit;
    const wm = run._workmuxVersion;
    if (!commit && !wm) return "unknown config";
    if (commit && wm) return `${commit} (${wm})`;
    return commit || wm;
  }
  return run[field] ?? null;
}

function isExcludedFromSuccess(run) {
  return run.kind === "report" || run.origin === "hand-spawned" || run.stop_reason === "dead-spawn";
}

function isEndedRun(run) {
  return run._endedMs !== null || (run._hasOutcome && run.stop_reason !== null);
}

function computeWaitingShare(runs) {
  let waiting = 0;
  let total = 0;
  for (const r of runs) {
    if (r.waiting === null || r.working === null) continue;
    const rowTotal = (r.working || 0) + (r.waiting || 0) + (r.blocked || 0) + (r.check || 0);
    if (rowTotal <= 0) continue;
    waiting += r.waiting;
    total += rowTotal;
  }
  return total > 0 ? roundTo(waiting / total, 4) : null;
}

function mean(values) {
  return values.length ? roundTo(values.reduce((sum, v) => sum + v, 0) / values.length, 4) : null;
}

function summarizeGroup(entry, minN) {
  const { label, keys, runs } = entry;
  const totalRuns = runs.length;
  const reportCount = runs.filter((r) => r.kind === "report").length;
  const handSpawnedCount = runs.filter((r) => r.origin === "hand-spawned").length;
  const deadSpawnCount = runs.filter((r) => r.stop_reason === "dead-spawn").length;
  const eligible = runs.filter((r) => !isExcludedFromSuccess(r) && r.success !== null);
  const successes = eligible.filter((r) => r.success === true).length;
  const mergedPrs = runs.filter((r) => r.stop_reason === "merged").length;
  const reworkChecked = runs.filter((r) => !isExcludedFromSuccess(r) && r._rework?.complete === true);
  const reworked = reworkChecked.filter((r) => r._rework.reverted || r._rework.fix_prs.length > 0).length;
  const tooFew = totalRuns < minN;

  const timedRuns = runs.filter((r) => r._startedMs !== null).sort(compareByStart);
  const firstRun = timedRuns[0] ?? null;
  const lastRun = timedRuns[timedRuns.length - 1] ?? null;

  const base = {
    group: label,
    keys,
    runs: totalRuns,
    too_few_runs: tooFew,
    eligible_for_success: eligible.length,
    successes,
    merged_prs: mergedPrs,
    rework_checked: reworkChecked.length,
    reworked,
    excluded: {
      report: reportCount,
      hand_spawned: handSpawnedCount,
      dead_spawn: deadSpawnCount,
    },
    first_started_at: firstRun?.started_at ?? null,
    last_started_at: lastRun?.started_at ?? null,
    _firstStartedMs: firstRun?._startedMs ?? null,
  };

  if (tooFew) {
    return {
      ...base,
      success_rate: null,
      rework_rate: null,
      cycle_median_seconds: null,
      cycle_p90_seconds: null,
      cost_median_usd: null,
      cost_per_merged_pr_usd: null,
      tokens_median: null,
      interventions_per_run: null,
      handoffs_per_run: null,
      waiting_share: null,
      review_rounds_per_run: null,
      blockers_per_run: null,
    };
  }

  const cycles = finiteNumbers(runs.map((r) => r.spawn_to_merge_seconds));
  const costs = finiteNumbers(runs.map((r) => r.cost_usd));
  const tokens = finiteNumbers(runs.map((r) => r.tokens));
  const totalCost = costs.reduce((sum, v) => sum + v, 0);
  const cycleMed = median(cycles);
  const cycleP90 = percentile90(cycles);
  const costMed = median(costs);
  const tokMed = median(tokens);
  const totalInterventions = runs.reduce((sum, r) => sum + r.interventions, 0);
  const totalHandoffs = runs.reduce((sum, r) => sum + r.handoffs, 0);
  const rounds = finiteNumbers(runs.map((r) => r.review_rounds));
  const blockers = finiteNumbers(runs.map((r) => r.blockers));

  return {
    ...base,
    success_rate: eligible.length > 0 ? roundTo(successes / eligible.length, 4) : null,
    rework_rate: reworkChecked.length > 0 ? roundTo(reworked / reworkChecked.length, 4) : null,
    cycle_median_seconds: cycleMed !== null ? Math.round(cycleMed) : null,
    cycle_p90_seconds: cycleP90 !== null ? Math.round(cycleP90) : null,
    cost_median_usd: costMed !== null ? roundTo(costMed, 6) : null,
    cost_per_merged_pr_usd: mergedPrs > 0 && costs.length > 0 ? roundTo(totalCost / mergedPrs, 6) : null,
    tokens_median: tokMed !== null ? Math.round(tokMed) : null,
    interventions_per_run: roundTo(totalInterventions / totalRuns, 4),
    handoffs_per_run: roundTo(totalHandoffs / totalRuns, 4),
    waiting_share: computeWaitingShare(runs),
    review_rounds_per_run: mean(rounds),
    blockers_per_run: mean(blockers),
  };
}

function compareByTime(a, b) {
  const am = a._firstStartedMs;
  const bm = b._firstStartedMs;
  if (am === null && bm === null) return a.group.localeCompare(b.group);
  if (am === null) return 1;
  if (bm === null) return -1;
  return am - bm || a.group.localeCompare(b.group);
}

function buildGroupKey(run, byFields) {
  const keys = {};
  const parts = [];
  for (const field of byFields) {
    const value = groupKeyValue(run, field);
    keys[field] = value;
    parts.push(value ?? "-");
  }
  return { keys, label: parts.join(" / ") };
}

function buildGroupSummary(runs, byFields, minN) {
  const grouped = new Map();
  for (const run of runs) {
    const { keys, label } = buildGroupKey(run, byFields);
    if (!grouped.has(label)) grouped.set(label, { label, keys, runs: [] });
    grouped.get(label).runs.push(run);
  }

  const groups = [...grouped.values()].map((entry) => summarizeGroup(entry, minN));
  if (byFields.includes("config")) groups.sort(compareByTime);
  else groups.sort((a, b) => b.runs - a.runs || a.group.localeCompare(b.group));

  const timedRuns = runs.filter((r) => r._startedMs !== null).sort(compareByStart);
  const summary = {
    from: timedRuns[0]?.started_at ?? null,
    to: timedRuns[timedRuns.length - 1]?.started_at ?? null,
    total_runs: runs.length,
    missing_outcome: runs.filter((r) => !r._hasOutcome).length,
    missing_cost: runs.filter((r) => r.cost_usd === null).length,
  };

  return {
    summary,
    groups: groups.map(({ _firstStartedMs, ...rest }) => rest),
  };
}

function formatPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return `${Math.round(value * 100)}%`;
}

function formatUsd(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return `$${value.toFixed(2)}`;
}

function formatRate(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return value.toFixed(2);
}

function printSummaryHeader(summary) {
  const range = summary.from && summary.to
    ? `${formatStart(summary.from)} to ${formatStart(summary.to)}`
    : "none";
  console.log(
    `Summary: ${range} | total runs: ${summary.total_runs} | missing outcome: ${summary.missing_outcome} | missing cost: ${summary.missing_cost}`,
  );
}

function printGroupedTable(summary, groups) {
  printSummaryHeader(summary);
  if (!groups.length) return;
  const headers = [
    "GROUP", "RUNS", "REPORT", "HAND", "DEAD",
    "SUCCESS", "CYCLE MED", "CYCLE P90", "COST MED", "$/MERGED",
    "TOK MED", "INT/RUN", "HO/RUN", "WAIT%", "REWORK",
    "ROUNDS/RUN", "BLOCKERS/RUN",
  ];
  const fullRows = groups.map((g) => {
    const counts = [
      g.group,
      String(g.runs),
      String(g.excluded.report),
      String(g.excluded.hand_spawned),
      String(g.excluded.dead_spawn),
    ];
    if (g.too_few_runs) return { counts, rates: null };
    return {
      counts,
      rates: [
        formatPct(g.success_rate),
        formatDuration(g.cycle_median_seconds),
        formatDuration(g.cycle_p90_seconds),
        formatUsd(g.cost_median_usd),
        formatUsd(g.cost_per_merged_pr_usd),
        g.tokens_median !== null ? String(g.tokens_median) : "-",
        formatRate(g.interventions_per_run),
        formatRate(g.handoffs_per_run),
        formatPct(g.waiting_share),
        formatPct(g.rework_rate),
        formatRate(g.review_rounds_per_run),
        formatRate(g.blockers_per_run),
      ],
    };
  });
  const countWidths = headers.slice(0, 5).map((h, i) => Math.max(h.length, ...fullRows.map((r) => r.counts[i].length)));
  const rateWidths = headers.slice(5).map((h, i) => Math.max(
    h.length,
    ...fullRows.map((r) => (r.rates ? r.rates[i].length : 0)),
  ));
  console.log([
    ...headers.slice(0, 5).map((h, i) => h.padEnd(countWidths[i])),
    ...headers.slice(5).map((h, i) => (i === rateWidths.length - 1 ? h : h.padEnd(rateWidths[i]))),
  ].join("  "));
  for (const row of fullRows) {
    const left = row.counts.map((c, i) => c.padEnd(countWidths[i])).join("  ");
    if (!row.rates) {
      console.log(`${left}  too few runs`);
      continue;
    }
    const right = row.rates.map((c, i) => (i === rateWidths.length - 1 ? c : c.padEnd(rateWidths[i]))).join("  ");
    console.log(`${left}  ${right}`);
  }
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
    r.review_rounds === null ? "-" : String(r.review_rounds),
    r.blockers === null ? "-" : String(r.blockers),
  ];
}

function printTable(runs) {
  const headers = [
    "RUN ID", "ORIGIN", "START", "AGENT", "HARNESS", "MODEL", "EFFORT", "KIND", "CONFIG",
    "REPO", "PR", "STOP", "SUCCESS", "CYCLE", "WORKING", "WAITING", "BLOCKED", "CHECK",
    "INT", "HO", "TOKENS", "COST",
    "ROUNDS", "BLOCKERS",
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

function printSessionTranscripts(events) {
  const sessionRow = events.filter((e) => e.row.type === "sessions").at(-1)?.row;
  if (!sessionRow) return;
  if ((Array.isArray(sessionRow.missing) && sessionRow.missing.includes("sessions")) || !Array.isArray(sessionRow.entries)) {
    console.log("Transcripts: missing");
    return;
  }
  if (!sessionRow.entries.length) {
    console.log("Transcripts: none");
    return;
  }
  const suffix = sessionRow.truncated ? " (truncated)" : "";
  console.log(`Transcripts${suffix}:`);
  for (const e of sessionRow.entries) {
    const p = e.transcript_path;
    const missingMark = p && !fs.existsSync(p) ? " (missing)" : "";
    console.log(`  ${e.harness}  ${e.session_id}  ${p ?? "(none)"}${missingMark}  ${e.first_at}..${e.last_at}`);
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
  printSessionTranscripts(events);
  printSkipped(skipped);
}

function normalizeCwd(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? path.resolve(trimmed) : null;
}

function collectWorkerWorktrees(buckets) {
  const worktrees = new Set();
  for (const bucket of buckets.values()) {
    const fromHeader = normalizeCwd(bucket.header?.worktree_path);
    const fromStart = normalizeCwd(bucket.start?.worktree_path);
    if (fromHeader) worktrees.add(fromHeader);
    if (fromStart) worktrees.add(fromStart);
  }
  return worktrees;
}

function overheadTimeRange(endedRuns, summary) {
  const since = summary.from ?? null;
  const endCandidates = endedRuns
    .map((r) => (typeof r._endedMs === "number" && Number.isFinite(r._endedMs) ? r._endedMs : r._startedMs))
    .filter((ms) => typeof ms === "number" && Number.isFinite(ms));
  const until = endCandidates.length
    ? new Date(Math.max(...endCandidates)).toISOString().replace(/\.\d+Z$/, "Z")
    : (summary.to ?? null);
  return { since, until };
}

function computeOrchestratorOverhead(endedRuns, buckets, summary) {
  const workerCostRaw = sumNullable(endedRuns.map((r) => r.cost_usd), true);
  const workerWorktrees = collectWorkerWorktrees(buckets);
  const seen = new Set();
  const cwds = [];
  const excluded = [];
  for (const raw of endedRuns.flatMap((r) => r._spawnCwds || [])) {
    const cwd = normalizeCwd(raw);
    if (!cwd || seen.has(cwd)) continue;
    seen.add(cwd);
    if (workerWorktrees.has(cwd)) excluded.push(cwd);
    else cwds.push(cwd);
  }
  const unavailable = {
    available: false,
    cwds,
    excluded_cwds: excluded,
    scope: null,
    tokens: null,
    cost_usd: null,
    worker_cost_usd: workerCostRaw,
    pct_of_worker_cost: null,
  };
  if (!cwds.length && !excluded.length) return unavailable;
  if (!cwds.length) {
    return {
      available: true,
      cwds: [],
      excluded_cwds: excluded,
      scope: null,
      tokens: 0,
      cost_usd: 0,
      worker_cost_usd: workerCostRaw,
      pct_of_worker_cost: workerCostRaw && workerCostRaw > 0 ? 0 : null,
    };
  }
  const range = overheadTimeRange(endedRuns, summary);
  const entries = [];
  const scopes = new Set();
  for (const cwd of cwds) {
    const cost = toktopCost(cwd, range);
    if (!Array.isArray(cost?.entries)) return unavailable;
    if (cost.scope) scopes.add(cost.scope);
    entries.push(...cost.entries);
  }
  const { tokens, cost_usd } = computeCostTotals({ entries });
  const pct = cost_usd !== null && workerCostRaw !== null && workerCostRaw > 0
    ? roundTo((cost_usd / workerCostRaw) * 100, 1)
    : null;
  const scope = scopes.has("worktree") ? "worktree" : (scopes.has("run") ? "run" : null);
  return {
    available: true,
    cwds,
    excluded_cwds: excluded,
    scope,
    tokens,
    cost_usd,
    worker_cost_usd: workerCostRaw,
    pct_of_worker_cost: pct,
  };
}

function printOrchestratorOverhead(overhead) {
  if (!overhead.available) {
    console.log("orchestrator overhead: not available");
    return;
  }
  const tokensText = overhead.tokens !== null ? `${overhead.tokens} tokens` : "- tokens";
  const costText = overhead.cost_usd !== null ? `$${overhead.cost_usd.toFixed(2)}` : "-";
  const pctText = overhead.pct_of_worker_cost !== null
    ? ` (${overhead.pct_of_worker_cost}% of worker cost)`
    : "";
  console.log(`orchestrator overhead: ${tokensText}, ${costText}${pctText}`);
}

export function loadRuns() {
  return [...buildBuckets(readAllRunData()).values()].map(summarizeRun)
    .map((r) => (isExcludedFromSuccess(r) ? { ...r, success: null } : r));
}

export function runsReport(opts = {}) {
  if (opts.refresh) refreshRework();
  const data = readAllRunData();
  if (opts.run) {
    const events = collectRunTimeline(data, opts.run);
    printTimeline(opts.run, events, data.skipped, !!opts.json);
    return;
  }
  const sinceMs = parseDateBound(opts.since, "--since", false);
  const untilMs = parseDateBound(opts.until, "--until", true);

  const buckets = buildBuckets(data);
  let runs = [...buckets.values()].map(summarizeRun);
  const hasBy = Object.hasOwn(opts, "by");
  const useChains = Boolean(opts.chains || hasBy);
  runs = useChains ? collapseChains(runs) : runs.sort(compareByStart);
  if (sinceMs !== null || untilMs !== null) {
    runs = runs.filter((r) => {
      if (r._startedMs === null) return false;
      if (sinceMs !== null && r._startedMs < sinceMs) return false;
      if (untilMs !== null && r._startedMs > untilMs) return false;
      return true;
    });
  }
  if (hasBy) {
    const byFields = parseByFlag(opts.by);
    const minN = parseMinN(opts["min-n"]);
    const endedRuns = runs.filter(isEndedRun);
    const { summary, groups } = buildGroupSummary(endedRuns, byFields, minN);
    const overhead = computeOrchestratorOverhead(endedRuns, buckets, summary);
    if (opts.json) {
      console.log(JSON.stringify({
        schema_version: SCHEMA_VERSION,
        by: byFields,
        min_n: minN,
        summary,
        groups,
        orchestrator_overhead: overhead,
        skipped: data.skipped,
      }, null, 2));
      return;
    }
    printGroupedTable(summary, groups);
    printOrchestratorOverhead(overhead);
    printSkipped(data.skipped);
    return;
  }
  const outputRuns = runs.map(stripInternal);

  if (opts.json) {
    console.log(JSON.stringify({ schema_version: SCHEMA_VERSION, runs: outputRuns, skipped: data.skipped }, null, 2));
    return;
  }
  printTable(outputRuns);
  printSkipped(data.skipped);
}
