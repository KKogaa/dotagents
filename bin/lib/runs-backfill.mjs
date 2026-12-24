import fs from "node:fs";
import path from "node:path";
import { program } from "./cli.mjs";
import { MAX_ROW_BYTES, readLatestFacts, readStatusEvents, tokensForRun } from "./facts.mjs";
import { checkResults, gitTry, makeGhHelper, parseRepoSlug, resolvePrForWorker } from "./git.mjs";
import { withInlineComments } from "./finding-kinds.mjs";
import { reviewRounds } from "./reviews.mjs";
import { STATE } from "./state.mjs";

const DEFAULT_BASE_BRANCHES = new Set(["main", "master", "develop"]);
const REVIEW_DECISIONS = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  REVIEW_REQUIRED: "review_required",
};
const RUN_ID_RE = /\[run:\s*([^\s\]]+)\]/;
const PR_LINE_RE = /PR #(\d+)\s+\((MERGED|CLOSED|OPEN)\)/i;

function backfillPaths() {
  const dotagentsDir = path.dirname(STATE);
  const stateHome = path.dirname(dotagentsDir);
  const workmuxDir = path.join(stateHome, "workmux");
  return {
    runs: path.join(workmuxDir, "runs.jsonl"),
    facts: path.join(dotagentsDir, "run-facts.jsonl"),
    cleanupLog: path.join(dotagentsDir, "cleanup.log"),
  };
}

function toRfc3339(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function toRfc3339FromUnix(sec) {
  return typeof sec === "number" && Number.isFinite(sec) ? toRfc3339(sec * 1000) : null;
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function readRunHeaders(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const headers = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = parseJsonLine(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.id === "string" && parsed.id) {
      headers.push(parsed);
    }
  }
  return headers;
}

function readCleanupPrMap(filePath) {
  const byRunId = new Map();
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return byRunId;
    throw e;
  }
  for (const line of text.split("\n")) {
    const runMatch = line.match(RUN_ID_RE);
    const prMatch = line.match(PR_LINE_RE);
    if (!runMatch || !prMatch) continue;
    byRunId.set(runMatch[1], { pr: Number(prMatch[1]), state: prMatch[2].toLowerCase() });
  }
  return byRunId;
}

function prCiResult(pr) {
  if (!Array.isArray(pr.statusCheckRollup)) return null;
  if (pr.statusCheckRollup.length === 0) return "none";
  const res = checkResults(pr.statusCheckRollup);
  if (res.failed.length) return "fail";
  if (res.pending.length) return "pending";
  return "pass";
}

function prReviewDecision(pr) {
  if (pr.reviewDecision === undefined) return { value: null, missing: true };
  if (pr.reviewDecision === null || pr.reviewDecision === "") return { value: null, missing: false };
  const mapped = REVIEW_DECISIONS[String(pr.reviewDecision).toUpperCase()];
  return mapped ? { value: mapped, missing: false } : { value: null, missing: true };
}

function prDiffCounts(pr) {
  const commits = Array.isArray(pr.commits) ? pr.commits.length
    : Number.isInteger(pr.commits) ? pr.commits : null;
  const hasFiles = Array.isArray(pr.files);
  const changedFiles = hasFiles ? pr.files.length
    : Number.isInteger(pr.changedFiles) ? pr.changedFiles : null;
  const additions = hasFiles ? pr.files.reduce((n, f) => n + (Number(f.additions) || 0), 0)
    : Number.isInteger(pr.additions) ? pr.additions : null;
  const deletions = hasFiles ? pr.files.reduce((n, f) => n + (Number(f.deletions) || 0), 0)
    : Number.isInteger(pr.deletions) ? pr.deletions : null;
  return { commits, changedFiles, additions, deletions };
}

function outcomeFromPr(pr, ghFailed, spawnedAt) {
  if (!pr) {
    return {
      fields: {
        pr: null, pr_state: null, pr_created_at: null, merged_at: null, closed_at: null,
        spawn_to_merge_seconds: null, ci: null, review_decision: null, merge_commit: null,
        commits: null, changed_files: null, additions: null, deletions: null,
      },
      missing: ghFailed ? ["pr"] : [],
    };
  }
  const missing = [];
  const prState = pr.state ? String(pr.state).toLowerCase() : null;
  const prCreatedAt = toRfc3339(pr.createdAt);
  if (pr.createdAt === undefined || (pr.createdAt !== null && prCreatedAt === null)) missing.push("pr_created_at");
  const mergedAt = toRfc3339(pr.mergedAt);
  if (prState === "merged" && mergedAt === null) missing.push("merged_at");
  const closedAt = toRfc3339(pr.closedAt);
  if ((prState === "merged" || prState === "closed") && pr.closedAt === undefined) missing.push("closed_at");
  const spawnMs = spawnedAt ? Date.parse(spawnedAt) : NaN;
  const mergeMs = mergedAt ? Date.parse(mergedAt) : NaN;
  const spawnToMerge = Number.isFinite(spawnMs) && Number.isFinite(mergeMs)
    ? Math.max(0, Math.round((mergeMs - spawnMs) / 1000))
    : null;
  const ci = prCiResult(pr);
  if (ci === null) missing.push("ci");
  const review = prReviewDecision(pr);
  if (review.missing) missing.push("review_decision");
  const mergeCommit = pr.mergeCommit?.oid || null;
  if (prState === "merged" && pr.mergeCommit === undefined) missing.push("merge_commit");
  const counts = prDiffCounts(pr);
  if (counts.commits === null) missing.push("commits");
  if (counts.changedFiles === null) missing.push("changed_files");
  if (counts.additions === null) missing.push("additions");
  if (counts.deletions === null) missing.push("deletions");
  return {
    fields: {
      pr: pr.number ?? null,
      pr_state: prState,
      pr_created_at: prCreatedAt,
      merged_at: mergedAt,
      closed_at: closedAt,
      spawn_to_merge_seconds: spawnToMerge,
      ci,
      review_decision: review.value,
      merge_commit: mergeCommit,
      commits: counts.commits,
      changed_files: counts.changedFiles,
      additions: counts.additions,
      deletions: counts.deletions,
    },
    missing,
  };
}

function stopReasonForBackfill({ handoff, prState, statusEvents, tokens, hasPr }) {
  if (handoff) return "handoff";
  if (prState === "merged") return "merged";
  if (prState === "closed") return "closed";
  if (Array.isArray(statusEvents) && statusEvents.length > 0 && !statusEvents.some((e) => e.to === "working") && tokens === 0) {
    return "dead-spawn";
  }
  if (tokens === 0 && !hasPr) return "dead-spawn";
  if (!hasPr) return "abandoned";
  return "unknown";
}

function appendFactAt(factsPath, type, runId, at, fields) {
  const row = Buffer.from(`${JSON.stringify({ schema_version: 1, run_id: runId, at, type, ...fields })}\n`);
  if (row.length > MAX_ROW_BYTES) {
    console.error(`${program}: warning: backfill ${type} row for ${runId} is ${row.length} bytes, over ${MAX_ROW_BYTES}`);
    return false;
  }
  fs.mkdirSync(path.dirname(factsPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(factsPath, row, { flag: "a", mode: 0o600 });
  return true;
}

function appendReviewRounds(factsPath, runId, at, pr) {
  for (const round of reviewRounds(pr)) appendFactAt(factsPath, "review", runId, at, round);
}

function makeSlugResolver() {
  const cache = new Map();
  return (repoPath) => {
    if (!repoPath) return null;
    if (cache.has(repoPath)) return cache.get(repoPath);
    const url = gitTry(repoPath, ["remote", "get-url", "origin"]);
    const slug = url ? parseRepoSlug(url) : null;
    cache.set(repoPath, slug);
    return slug;
  };
}

function resolvePrCached(gh, prCache, slug, branch, cleanupPr) {
  if (!slug || (!cleanupPr && (!branch || DEFAULT_BASE_BRANCHES.has(branch)))) {
    return { pr: null, ghFailed: false };
  }
  const key = `${slug}\0${cleanupPr ?? ""}\0${branch}`;
  if (prCache.has(key)) return prCache.get(key);
  const before = gh.failedCount();
  const pr = resolvePrForWorker(gh, slug, { pr: cleanupPr ?? null, branch }, null);
  const result = { pr, ghFailed: !pr && gh.failedCount() > before };
  prCache.set(key, result);
  return result;
}

function buildStartFields(header) {
  return {
    agent: header.agent ?? null,
    role: null,
    harness: header.harness ?? null,
    model: header.model ?? null,
    effort: header.effort ?? null,
    repo: header.repo ?? null,
    branch: header.branch ?? null,
    base: null,
    worktree_path: header.worktree_path ?? null,
    prompt_path: null,
    prompt_bytes: null,
    spawn_cwd: null,
    config: null,
    source: "backfill",
  };
}

export function runsBackfill(opts = {}) {
  const dryRun = Boolean(opts["dry-run"]);
  const paths = backfillPaths();
  const headers = readRunHeaders(paths.runs);
  const existingStarts = readLatestFacts("start");
  const existingOutcomes = readLatestFacts("outcome");
  const existingHandoffs = readLatestFacts("handoff");
  const cleanupByRun = readCleanupPrMap(paths.cleanupLog);
  const candidates = headers.filter((h) => !existingOutcomes.has(h.id));

  const gh = makeGhHelper();
  const slugFor = makeSlugResolver();
  const prCache = new Map();
  const nowAt = toRfc3339(Date.now());

  let written = 0;
  let withPr = 0;
  let noPr = 0;

  for (const header of candidates) {
    const slug = slugFor(header.repo);
    const cleanupEntry = cleanupByRun.get(header.id);
    const { pr, ghFailed } = resolvePrCached(gh, prCache, slug, header.branch, cleanupEntry?.pr ?? null);
    if (pr) withPr += 1;
    else noPr += 1;

    if (dryRun) continue;

    const startedAt = toRfc3339FromUnix(header.started_at) || nowAt;
    if (!existingStarts.has(header.id)) {
      appendFactAt(paths.facts, "start", header.id, startedAt, buildStartFields(header));
    }
    const { fields, missing } = outcomeFromPr(pr, ghFailed, startedAt);
    const statusEvents = readStatusEvents(header.id);
    const tokens = tokensForRun(header.id);
    const stopReason = stopReasonForBackfill({
      handoff: existingHandoffs.has(header.id),
      prState: fields.pr_state,
      statusEvents,
      tokens,
      hasPr: Boolean(pr),
    });
    const endedAt = toRfc3339FromUnix(header.ended_at) || fields.merged_at || fields.closed_at || null;
    if (appendFactAt(paths.facts, "outcome", header.id, nowAt, {
      stop_reason: stopReason,
      ...fields,
      ended_at: endedAt,
      ...(missing.length ? { missing } : {}),
      source: "backfill",
    })) {
      written += 1;
    }
    appendReviewRounds(paths.facts, header.id, nowAt, withInlineComments(gh, pr));
  }

  if (dryRun) {
    console.log(`Backfill (dry run): would write rows for ${candidates.length} run(s) (${withPr} with PR, ${noPr} with no PR found).`);
    return;
  }
  console.log(`Backfill: wrote rows for ${written} run(s) (${withPr} with PR, ${noPr} with no PR found).`);
}
