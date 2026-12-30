import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as workmux from "./workmux.mjs";
import { die } from "./cli.mjs";
import { ROOT, CONFIG, TERMINAL } from "./config.mjs";
import { agyBackgroundTask } from "./panes.mjs";
import { targetOf, readState, readWorkers, mergeArmed } from "./state.mjs";
import { branchHasIssue, gitTry, isPersonalSlug, parseRepoSlug, makeGhHelper, ghCall, ghFail, GhUnavailable, GH_UNAVAILABLE_EXIT, PERSONAL_OWNER } from "./git.mjs";
import { readLatestFacts } from "./facts.mjs";
import { agentFor, capture, AUTONOMY_LINE, endsOnReleasedLook, implementationRole, pendingLook, settle, SOURCE } from "./runtime.mjs";
import {
  KIND_HARNESS, QUOTA, WINDOW_SECONDS, blockAtFor, choose, effectiveCap, liveWorkerCounts,
  markActive, markKeys, poolOf, quotaFor, toktopQuota, windowName,
} from "./router.mjs";
import { appendCycle } from "./foreman-log.mjs";
import { SIGNAL_ITEM_RE, SIGNAL_SOURCES, isSignalBranch, newSignalBranch } from "./foreman-signals.mjs";
import { emptySlotReason, noDesignReason, overlapReason, storyNotes } from "./foreman-disjoint.mjs";
import { PROPOSER, proposerProblem, runProposer } from "./foreman-proposer.mjs";
import { startBoardSync } from "./board-sync.mjs";
import { diskShortage } from "./worker-disk.mjs";

const FOREMAN_CONTRACT = 1;

const FOREMAN_PR_FIELDS = "number,state,headRefName,headRefOid,autoMergeRequest,closingIssuesReferences,closedAt,mergedAt";

const FOREMAN = { board_timeout_seconds: 120, pr_list_limit: 200, ...(CONFIG.foreman || {}) };

const ITEM_RE = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/;
const PARK_LABEL = "needs-decision";
const PARK_MARKER = "<!-- foreman-parked -->";

function candidateKey(c) {
  const pool = c.model ? poolOf(c.harness, c.model) : null;
  return pool ? `${c.harness}:${pool}` : c.harness;
}

function resolveForemanConfig(quotaCfg) {
  if (!quotaCfg.role) {
    if (!quotaCfg.harness) die("config error: foreman.quota needs a role or harness");
    return { legacyMode: true, legacyHarness: quotaCfg.harness, candidates: [{ harness: quotaCfg.harness, model: null, effort: null }] };
  }
  const roleDef = CONFIG.roles?.[quotaCfg.role];
  if (!roleDef || !Array.isArray(roleDef.candidates) || !roleDef.candidates.length) {
    die(`config error: foreman.quota.role "${quotaCfg.role}" has no candidates`);
  }
  return { legacyMode: false, legacyHarness: null, candidates: roleDef.candidates };
}

function limitsFor(quotaCfg, key) {
  const harness = key.split(":")[0];
  const override = { ...quotaCfg.limits?.[harness], ...quotaCfg.limits?.[key] };
  return {
    slice_pct: override.slice_pct ?? quotaCfg.slice_pct,
    ceiling_pct: override.ceiling_pct ?? quotaCfg.ceiling_pct,
    cycle_interval_seconds: quotaCfg.cycle_interval_seconds,
  };
}

function validateForemanLimits(quotaCfg, keys) {
  for (const key of keys) {
    const lim = limitsFor(quotaCfg, key);
    if (!(lim.slice_pct > 0 && lim.cycle_interval_seconds > 0)) {
      die("config error: foreman.quota needs a positive slice_pct and cycle_interval_seconds");
    }
    const blockAt = blockAtFor(key);
    if (!(lim.ceiling_pct < blockAt)) {
      die(`config error: foreman.quota.ceiling_pct (${lim.ceiling_pct}) for ${key} must be below block_at_used_pct (${blockAt})`);
    }
  }
}

function priorQuotaMap(rawQuota, legacyHarness) {
  if (!rawQuota || typeof rawQuota !== "object") return {};
  const isFlat = Object.values(rawQuota).some((v) => v && typeof v === "object" && typeof v.baseline_pct === "number");
  if (!isFlat) return rawQuota;
  return legacyHarness ? { [legacyHarness]: rawQuota } : {};
}

function itemKey(item, input) {
  const orch = input.orchestrators.find((o) => o.item === item && o.harness);
  if (orch) {
    const harness = KIND_HARNESS[orch.harness] || orch.harness;
    return candidateKey({ harness, model: orch.model || null });
  }
  const assigned = input.policy_state?.assignments?.[item];
  if (assigned?.harness) {
    const harness = KIND_HARNESS[assigned.harness] || assigned.harness;
    return assigned.pool ? `${harness}:${assigned.pool}` : candidateKey({ harness, model: assigned.model || null });
  }
  return null;
}

const finishedItems = (outcomes) => new Set(outcomes.filter((o) => o.result !== "gated").map((o) => o.item));

function inFlightCounts(input, outcomes) {
  const finished = finishedItems(outcomes);
  const byKey = {};
  let unknown = 0;
  for (const item of input.in_flight) {
    if (finished.has(item)) continue;
    const key = itemKey(item, input);
    if (key) byKey[key] = (byKey[key] || 0) + 1;
    else unknown += 1;
  }
  return { byKey, unknown };
}

function expectedWindowsFor(key, rows, disabled) {
  const knownKeys = Object.keys(WINDOW_SECONDS);
  if (rows.length && rows.every((q) => !knownKeys.includes(q.window))) {
    return [...new Set(rows.map((q) => q.window))];
  }
  return knownKeys.filter((w) => !disabled.has(`${key}:${w}`));
}

function evaluateKey(key, { quotaCfg, live, counts, prior, now, retryAt, disabled }) {
  const lim = limitsFor(quotaCfg, key);
  const { rows } = quotaFor(key, 1);
  const expected = expectedWindowsFor(key, rows, disabled);
  const unread = expected.filter((w) => !rows.some((q) => q.window === w && q.used_pct !== null));
  if (unread.length || !rows.length) {
    const why = toktopQuota().why || (unread.length ? `no ${unread.map(windowName).join(" or ")} reading` : "no reading");
    return { state: "unknown", readyAt: retryAt, why, short: `quota unknown (${why})`, windows: prior[key] ?? null };
  }
  const running = (counts.byKey[key] || 0) + counts.unknown;
  const reserved = running * QUOTA.reserve_pct_per_worker;
  const busy = Math.max(live[key] || 0, running) * QUOTA.reserve_pct_per_worker;
  const windows = Object.fromEntries(rows.filter((q) => q.used_pct !== null).map((q) => {
    const name = windowName(q.window);
    const last = prior[key]?.[name];
    const sameWindow = last && !(Date.parse(last.resets_at) <= now) && q.used_pct >= last.baseline_pct;
    const baseline = sameWindow ? last.baseline_pct : q.used_pct;
    return [name, { resets_at: q.resets_at ?? (sameWindow ? last.resets_at : null), baseline_pct: baseline,
      used_pct: q.used_pct, spent_pct: q.used_pct - baseline, reserved_pct: reserved }];
  }));
  const over = Object.entries(windows).flatMap(([name, w]) => {
    const until = Date.parse(w.resets_at) || retryAt;
    const row = rows.find((q) => windowName(q.window) === name);
    const cap = effectiveCap(key, row, lim.ceiling_pct);
    if (w.used_pct + busy >= cap.cap) {
      const shown = `${Math.round(w.used_pct + busy)}/${Math.round(cap.cap)}${cap.ramped ? ` (${cap.note})` : ""}`;
      return [{ until, reason: `quota ceiling reached (${name}: ${shown})`, short: `${name} ${shown}` }];
    }
    const spent = w.spent_pct + reserved;
    if (!cap.full && spent >= lim.slice_pct) {
      return [{ until, reason: `quota slice reached (${name}: +${Math.round(spent)}/${lim.slice_pct})`,
        short: `${name} +${Math.round(spent)}/${lim.slice_pct}` }];
    }
    return [];
  });
  if (!over.length) return { state: "ok", windows };
  return {
    state: "over",
    readyAt: Math.max(...over.map((o) => o.until)),
    why: over.map((o) => o.reason).join("; "),
    short: over.map((o) => o.short).join(", "),
    windows,
  };
}

function candidateReadyAt(c, evals, status, marks, retryAt, now) {
  const hs = status[c.harness];
  if (!hs?.installed || !hs?.authorized) return null;
  const blockers = [];
  const k = candidateKey(c);
  const ev = evals[k];
  if (ev?.state === "over") blockers.push(ev.readyAt);
  if (ev?.state === "unknown") blockers.push(retryAt);
  const blockAt = blockAtFor(k);
  const pool = poolOf(c.harness, c.model);
  const rows = pool ? (hs.pools?.[pool]?.quota || []) : (hs.quota || []);
  for (const q of rows) {
    if (typeof q.used_pct === "number" && q.used_pct >= (q.effective_cap_pct ?? blockAt)) {
      blockers.push(Date.parse(q.resets_at) || retryAt);
    }
  }
  for (const mk of markKeys(c.harness, c.model)) {
    const m = marks[mk];
    if (!markActive(m, now)) continue;
    if (m.until === null) return null;
    blockers.push(Date.parse(m.until));
  }
  if (hs.max_concurrent !== null && hs.live_workers >= hs.max_concurrent) {
    blockers.push(retryAt);
  }
  return blockers.length ? Math.max(...blockers) : null;
}

function skipSummary(tried, evals) {
  const seen = new Set();
  const parts = [];
  for (const t of tried) {
    const k = candidateKey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    const ev = evals[k];
    const why = t.skipped === "skipped" && ev?.short ? ev.short : t.skipped;
    parts.push(`${k}: ${why}`);
  }
  return parts;
}

function pauseSummary(candidates, evals, status) {
  const seen = new Set();
  const parts = [];
  for (const c of candidates) {
    const k = candidateKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    const hs = status[c.harness];
    const pool = poolOf(c.harness, c.model);
    const ev = evals[k];
    let why = ev?.short;
    if (!hs?.installed) why = "not installed";
    else if (!hs?.authorized) why = "not signed in";
    else if (!why || ev?.state === "ok") {
      why = pool && hs.pools?.[pool] && !hs.pools[pool].available
        ? hs.pools[pool].reasons.join("; ")
        : (hs.reasons || []).join("; ") || "unavailable";
    }
    parts.push(`${k} (${why})`);
  }
  return parts.join("; ");
}

function formatDispatchTag(choice, tried, evals) {
  const model = `${choice.harness} ${choice.model}${choice.effort ? `/${choice.effort}` : ""}`;
  const notes = [];
  const skipped = skipSummary(tried, evals);
  if (skipped.length) notes.push(`skipped ${skipped.join(", ")}`);
  if (choice.balanced?.from?.harness) notes.push(`balanced from ${choice.balanced.from.harness}`);
  return `[${model}${notes.length ? `; ${notes.join("; ")}` : ""}]`;
}

function foremanPreCheck(input, outcomes) {
  const quotaCfg = FOREMAN.quota || {};
  const { legacyMode, legacyHarness, candidates } = resolveForemanConfig(quotaCfg);
  const keys = [...new Set(candidates.map(candidateKey))];
  const proposing = proposerEnabled();
  validateForemanLimits(quotaCfg, proposing ? [...new Set([...keys, FOREMAN.proposer.harness])] : keys);
  const now = Date.now();
  const retryAt = now + quotaCfg.cycle_interval_seconds * 1000;
  const pause = (until, reason) => ({ action: "pause_until", until: new Date(until).toISOString(), reason });
  const state = readState();
  const live = liveWorkerCounts(state, SOURCE);
  const counts = inFlightCounts(input, outcomes);
  const disabled = toktopQuota().disabled || new Set();
  const prior = priorQuotaMap(input.policy_state?.quota, legacyHarness || "claude-code");
  const evals = Object.fromEntries(keys.map((k) => [k, evaluateKey(k, { quotaCfg, live, counts, prior, now, retryAt, disabled })]));
  const proposer = proposing
    ? proposerQuota({ quotaCfg, evals, live, counts, now, retryAt, disabled, marks: state.marks || {}, prior: input.policy_state?.proposer?.quota })
    : null;
  if (legacyMode) {
    const k = keys[0];
    const ev = evals[k];
    if (ev.state === "unknown") return { pause: pause(retryAt, `quota unknown for ${k} (${ev.why})`) };
    if (ev.state === "over") return { windows: ev.windows, pause: pause(ev.readyAt, ev.why) };
    return { windows: ev.windows, proposer };
  }
  const nextQuota = { ...prior };
  for (const k of keys) {
    if (evals[k].windows) nextQuota[k] = evals[k].windows;
  }
  const foremanSkip = new Set(keys.filter((k) => evals[k].state === "over" || evals[k].state === "unknown"));
  const { choice, tried, status } = choose(quotaCfg.role, foremanSkip, SOURCE, { withUsage: false });
  if (!choice) {
    const marks = state.marks || {};
    const readyAts = candidates.map((c) => candidateReadyAt(c, evals, status, marks, retryAt, now)).filter((t) => t !== null);
    const until = readyAts.length ? Math.min(...readyAts) : retryAt;
    return { windows: nextQuota, pause: pause(until, `all harnesses unavailable: ${pauseSummary(candidates, evals, status)}`) };
  }
  const spec = { harness: choice.harness, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) };
  return { windows: nextQuota, proposer, choice, spec, tag: formatDispatchTag(choice, tried, evals) };
}

function startOfLocalDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

function budgetLimit() {
  const raw = FOREMAN.budget?.usd_per_day;
  if (raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) die("config error: foreman.budget.usd_per_day must be a positive number");
  return raw;
}

function runCost(cost) {
  const entries = Array.isArray(cost?.entries) ? cost.entries : null;
  const priced = (entries || []).filter((e) => typeof e?.cost_usd === "number");
  return { usd: priced.reduce((sum, e) => sum + e.cost_usd, 0), partial: !entries || priced.length < entries.length };
}

function foremanBudgetPause(input, now) {
  const limit = budgetLimit();
  if (limit === null) return null;
  const dayStart = startOfLocalDay(now);
  const repo = path.resolve(input.repo);
  const costs = readLatestFacts("cost");
  const runs = [...readLatestFacts("start").values()]
    .filter((s) => s.repo && path.resolve(s.repo) === repo && Date.parse(s.at) >= dayStart.getTime())
    .map((s) => runCost(costs.get(s.run_id)));
  const spent = runs.reduce((sum, r) => sum + r.usd, 0);
  if (spent < limit) return null;
  const unpriced = runs.filter((r) => r.partial).length;
  const partial = unpriced ? `; total is partial, ${unpriced} of ${runs.length} runs are not fully priced` : "";
  const midnight = new Date(dayStart);
  midnight.setDate(midnight.getDate() + 1);
  return { until: midnight.getTime(), reason: `daily budget reached ($${spent.toFixed(2)} of $${limit.toFixed(2)} today${partial})` };
}

function readForemanInput() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch (e) {
    die(`foreman-cycle needs one JSON object on stdin: ${e.message}`);
  }
  if (input?.v !== FOREMAN_CONTRACT) die(`unknown contract version ${JSON.stringify(input?.v)} (this command speaks v${FOREMAN_CONTRACT})`);
  const lists = ["orchestrators", "in_flight", "parked"];
  if (typeof input.repo !== "string" || lists.some((k) => !Array.isArray(input[k]))) {
    die(`bad input: "repo" must be a path and ${lists.join(", ")} must be arrays`);
  }
  const bad = [...input.in_flight, ...input.parked].find((i) => !ITEM_RE.test(i) && !SIGNAL_ITEM_RE.test(i));
  if (bad !== undefined) die(`bad in_flight or parked item ${JSON.stringify(bad)}: expected owner/repo#n, ci:<workflow> or alert:<n>`);
  return input;
}

function readReady(context) {
  const r = runBoard(context, "ready");
  if (r.outage) throw new GhUnavailable(r.outage);
  if (r.error || (r.status !== 0 && r.status !== 2)) die(`board failed: ${r.err}`);
  return JSON.parse(r.stdout).ready;
}

function boardItems(context) {
  const { board } = context;
  if (board.outage) throw new GhUnavailable(board.outage);
  return (board.ready ?? readReady(context)).filter((x) => x.status).map((x) => ({
    item: `${x.repo}#${x.number}`, title: x.title, url: x.url, dependsOn: x.dependsOn,
    source: "board", priority: x.priority, size: x.size, labels: x.labels || [],
  }));
}

const FOREMAN_SOURCES = { board: boardItems, ...SIGNAL_SOURCES };

function proposerEnabled() {
  if (!FOREMAN.sources?.includes(PROPOSER)) return false;
  const problem = proposerProblem(FOREMAN.proposer);
  if (problem) die(`config error: ${problem}`);
  return true;
}

function proposerQuota({ quotaCfg, evals, live, counts, now, retryAt, disabled, marks, prior }) {
  const { harness } = FOREMAN.proposer;
  const ev = evals[harness] ?? evaluateKey(harness, { quotaCfg, live, counts, prior: { [harness]: prior }, now, retryAt, disabled });
  const mark = markKeys(harness, null).some((k) => markActive(marks[k], now));
  let blocked = null;
  if (ev.state !== "ok") blocked = `waits for ${harness} quota (${ev.short})`;
  else if (mark) blocked = `waits: ${harness} is marked exhausted`;
  return { blocked, windows: ev.windows };
}

function enabledSources() {
  if (!Array.isArray(FOREMAN.sources) || !FOREMAN.signals) die("config error: foreman needs a sources list and a signals block");
  const unknown = FOREMAN.sources.filter((s) => s !== PROPOSER && !Object.hasOwn(FOREMAN_SOURCES, s));
  if (unknown.length) die(`config error: unknown foreman.sources ${unknown.join(", ")}`);
  return Object.entries(FOREMAN_SOURCES).filter(([name]) => FOREMAN.sources.includes(name)).map(([, source]) => source);
}

function assertDependenciesReadable(next, slug, gh) {
  for (const n of next.dependsOn || []) {
    const r = ghCall(gh, ["issue", "view", String(n), "-R", slug, "--json", "state"], slug);
    if (!r.ok && (r.unavailable || !/could not resolve/i.test(r.err))) ghFail(r, `could not read dependency #${n} of ${next.item}`);
    if (r.ok && JSON.parse(r.out).state === "OPEN") die(`dependency #${n} of ${next.item} is open although board listed the item as ready`);
  }
}

function workLines(next, repo) {
  if (!next.task) {
    const number = next.item.split("#")[1];
    const { role, why } = implementationRole({ repo, issue: number, labels: next.labels });
    const hard = role === "hard";
    return [`Have the developer agent implement this one item and nothing else, in one worker (\`fleet-worker spawn ${hard ? role : "developer"} <type>/${number}-<slug> --codemaxxing\`). Keep the issue number in the branch name.`,
      ...(hard ? [`Spawn it as \`hard\` (${why}).`] : [])];
  }
  return [
    next.task,
    `Have the developer agent fix this one item and nothing else, in one worker (\`fleet-worker spawn developer ${newSignalBranch(next.item)} --codemaxxing\`). Use exactly that branch name.`,
    "Only fix what is red: never create issues or add features.",
  ];
}

function foremanPrompt(input, next) {
  return [
    AUTONOMY_LINE,
    `Item: ${next.item} "${next.title}" (${next.url})`,
    `Repo: ${input.repo}`,
    `Loop objective: ${input.objective ?? ""}`,
    "",
    ...workLines(next, input.repo),
    "Autonomy: codemaxxing — answer every gate, dialog, and question with the recommended option and log it to the orchestrator ledger. A question about how something looks is the human's: leave it to them.",
    'Merge policy: follow the "Merge policy" section of the repo\'s profile (fleet skill profiles/; none: never merge).',
  ].join("\n");
}

function prClosesItem(pr, slug, number) {
  const closes = (pr.closingIssuesReferences || []).some((i) => i.number === number &&
    (!i.repository || `${i.repository.owner?.login}/${i.repository.name}`.toLowerCase() === slug.toLowerCase()));
  return closes || branchHasIssue(pr.headRefName, number);
}

function itemRef(item, repoSlug) {
  const board = item.match(ITEM_RE);
  if (!board) {
    const onBranch = (b) => isSignalBranch(item, b);
    return { slug: repoSlug, onBranch, claims: (pr) => onBranch(pr.headRefName) };
  }
  const [, slug, digits] = board;
  const number = Number(digits);
  return { slug, onBranch: (b) => branchHasIssue(b, number), claims: (pr) => prClosesItem(pr, slug, number) };
}

function workersForItem({ slug, onBranch }, prs, since) {
  return Object.values(readWorkers()).filter((w) => w.role !== "review" &&
    Date.parse(w.spawnedAt) >= since &&
    (onBranch(w.branch) || prs.some((p) => p.number === w.pr)) &&
    parseRepoSlug(gitTry(w.repo, ["remote", "get-url", "origin"]))?.toLowerCase() === slug.toLowerCase());
}

export function workerState(w, agents) {
  const agent = agentFor(w, agents);
  if (!agent) return { state: "ended" };
  const text = capture(w);
  if (text === null) die(`could not read the output of ${targetOf(w)}`);
  const res = settle(w, agent, text);
  if (res.code === 2 && endsOnReleasedLook(w, agent, text)) return { state: "ended" };
  if (res.code === 2 || pendingLook(w, agent, text)?.question) return { state: "gated", detail: `${targetOf(w)} is waiting on the human` };
  return { state: res.done ? "ended" : "running" };
}

function orchestratorRunning(o, agents) {
  if (o.state === "running") return true;
  const agent = o.window && (agents || []).find((a) => a.window_name === o.window || a.worktree === o.window);
  if (!agent || agent.status !== "done") return false;
  const harness = KIND_HARNESS[agent.agent_kind] || o.harness;
  if (harness !== "agy") return false;
  const target = agent.pane_id || (agent.project && agent.worktree ? `${agent.project}:${agent.worktree}` : o.window);
  const text = workmux.capture(target, TERMINAL.capture_lines);
  return text !== null && agyBackgroundTask(text, harness);
}

function itemOutcome(item, { input, repoSlug, dispatchedAt, prsOf, agents }) {
  const ref = itemRef(item, repoSlug);
  const { slug } = ref;
  const orchestrators = input.orchestrators.filter((o) => o.item === item);
  const since = Date.parse(orchestrators[0]?.started_at ?? dispatchedAt[item]) || 0;
  const current = (at) => !since || Date.parse(at) >= since;
  const prs = prsOf(slug).filter((p) => ref.claims(p) &&
    (p.state === "OPEN" || current(p.mergedAt || p.closedAt)));
  const merged = prs.find((p) => p.state === "MERGED");
  if (merged) return { item, result: "merged", detail: `PR #${merged.number} merged` };
  const workers = workersForItem(ref, prs, since).map((w) => workerState(w, agents));
  const gated = workers.find((w) => w.state === "gated");
  if (gated) return { item, result: "gated", detail: gated.detail };
  if (orchestrators.some((o) => orchestratorRunning(o, agents)) || workers.some((w) => w.state === "running")) return null;
  const open = prs.find((p) => p.state === "OPEN");
  if (open) {
    if (!isPersonalSlug(slug)) return { item, result: "gated", detail: `PR #${open.number} waits for a human to merge it` };
    return mergeArmed(slug, open) ? null : { item, result: "gated", detail: `PR #${open.number} is open and not armed to merge` };
  }
  const closed = prs.find((p) => p.state === "CLOSED");
  return { item, result: "failed", detail: closed ? `PR #${closed.number} closed unmerged` : "the worker ended without a PR" };
}

const foremanPrList = (gh, slug) =>
  ghCall(gh, ["pr", "list", "-R", slug, "--state", "all", "--limit", String(FOREMAN.pr_list_limit), "--json", FOREMAN_PR_FIELDS], slug);

function prLister(gh) {
  const cache = new Map();
  return (slug) => {
    if (!cache.has(slug)) {
      const r = foremanPrList(gh, slug);
      if (!r.ok) ghFail(r, `gh could not list the PRs of ${slug}`);
      cache.set(slug, JSON.parse(r.out));
    }
    return cache.get(slug);
  };
}

function foremanOutcomes(input, { repoSlug, prsOf, dispatchedAt }) {
  if (!input.in_flight.length) return [];
  const agents = workmux.status() || die("could not read workmux status");
  return input.in_flight.map((item) => itemOutcome(item, { input, repoSlug, dispatchedAt, prsOf, agents })).filter(Boolean);
}

function disjointConfig() {
  const { file_extensions: extensions, reasons_shown: reasonsShown } = FOREMAN.disjoint || {};
  if (!Array.isArray(extensions) || !(reasonsShown > 0)) die("config error: foreman.disjoint needs file_extensions and a positive reasons_shown");
  return { extensions, reasonsShown };
}

function notesReader(gh, config) {
  const cache = new Map();
  const read = (item) => {
    const board = item.match(ITEM_RE);
    if (!board) return storyNotes("", "", config);
    const [, slug, number] = board;
    const r = ghCall(gh, ["issue", "view", number, "-R", slug, "--json", "body"], slug);
    if (!r.ok) ghFail(r, `could not read the notes of ${item}`);
    return storyNotes(slug, JSON.parse(r.out).body, config);
  };
  return (item) => {
    if (!cache.has(item)) cache.set(item, { item, ...read(item) });
    return cache.get(item);
  };
}

function activeItems(input, outcomes) {
  const finished = finishedItems(outcomes);
  const items = [...input.in_flight, ...input.orchestrators.map((o) => o.item)];
  return [...new Set(items.filter((i) => i && !finished.has(i)))];
}

function foremanDecision(input, context, outcomes) {
  const held = new Set([...input.in_flight, ...input.parked, ...input.orchestrators.map((o) => o.item)]
    .map((i) => String(i).toLowerCase()));
  const { extensions, reasonsShown } = disjointConfig();
  const notesOf = notesReader(context.gh, { extensions, repo: input.repo });
  const active = activeItems(input, outcomes).map(notesOf);
  const { ui_label: uiLabel, design_doc: designDoc } = CONFIG.routing;
  const hasDesign = fs.existsSync(path.join(input.repo, designDoc));
  const undesigned = [];
  const designed = (x) => {
    if (hasDesign || !x.labels?.includes(uiLabel)) return true;
    undesigned.push({ item: x.item, why: `waiting for ${designDoc}` });
    return false;
  };
  const skipped = [];
  const disjoint = (x) => {
    if (!active.length) return true;
    const why = overlapReason(notesOf(x.item), active);
    if (why) skipped.push({ item: x.item, why });
    return !why;
  };
  for (const source of enabledSources()) {
    const next = source(context).find((x) => !held.has(x.item.toLowerCase()) && designed(x) && disjoint(x));
    if (!next) continue;
    assertDependenciesReadable(next, context.slug, context.gh);
    return { action: "dispatch", item: next.item, prompt: foremanPrompt(input, next),
      reason: next.reason ?? `${next.source}: ${next.priority || "-"} ${next.size || "-"} #${next.item.split("#")[1]}` };
  }
  const reasons = [
    ...(undesigned.length ? [noDesignReason(undesigned, reasonsShown)] : []),
    ...(skipped.length ? [emptySlotReason(skipped, reasonsShown)] : []),
  ];
  if (reasons.length) return { action: "idle", reason: reasons.join("; ") };
  return { action: "idle", reason: "backlog empty", backlogEmpty: true };
}

function foremanAttemptLog(input, outcomes, dispatchedAt) {
  const log = { ...input.policy_state?.attempt_log };
  for (const { item, result, detail } of outcomes) {
    if (result === "merged") {
      delete log[item];
      continue;
    }
    const attempt = dispatchedAt[item] ?? input.orchestrators.find((o) => o.item === item)?.started_at ?? "unknown";
    log[item] = { ...log[item], [attempt]: `${result}: ${detail}` };
  }
  return log;
}

function parkComment(item, { gh, attempts, log }) {
  const [, slug, digits] = item.match(ITEM_RE);
  const listed = foremanPrList(gh, slug);
  if (!listed.ok) return null;
  const prs = JSON.parse(listed.out);
  const reasons = Object.values(log[item] || {});
  const links = prs.filter((p) => prClosesItem(p, slug, Number(digits))).map((p) => `- https://github.com/${slug}/pull/${p.number}`);
  return [
    PARK_MARKER,
    `foreman parked this item after ${attempts[item] ?? reasons.length} attempt(s). Remove the \`${PARK_LABEL}\` label to let it try again.`,
    "",
    "Attempts:",
    ...(reasons.length ? reasons.map((r, i) => `${i + 1}. ${r}`) : ["- no reason recorded"]),
    "",
    "Pull requests:",
    ...(links.length ? links : ["- none"]),
  ].join("\n");
}

function reflectParked(item, { liftedParkComments, ...context }) {
  const [, slug, number] = item.match(ITEM_RE);
  if (!isPersonalSlug(slug)) return { error: `${item} not labelled: not a ${PERSONAL_OWNER} repo` };
  const call = (...args) => ghCall(context.gh, ["issue", ...args, "-R", slug], slug);
  const failed = (what, r) => ({ error: `could not ${what} ${item}: ${r.err.split("\n")[0]}` });
  const view = call("view", number, "--json", "labels,comments");
  if (!view.ok) return failed("read", view);
  const { labels, comments } = JSON.parse(view.out);
  const labelled = labels.some((l) => l.name.toLowerCase() === PARK_LABEL);
  const mine = comments.filter((c) => c.viewerDidAuthor && c.body.startsWith(PARK_MARKER) && !liftedParkComments.includes(c.url));
  if (mine.length) return labelled ? {} : { unpark: mine.map((c) => c.url) };
  if (!labelled) {
    const added = call("edit", number, "--add-label", PARK_LABEL);
    if (!added.ok) return failed("label", added);
  }
  const body = parkComment(item, context);
  if (body === null) return { error: `could not comment on ${item}: gh could not list the PRs of ${slug}` };
  const posted = call("comment", number, "--body", body);
  return posted.ok ? {} : failed("comment on", posted);
}

function foremanParked(input, { gh, outcomes, dispatchedAt }) {
  const log = foremanAttemptLog(input, outcomes, dispatchedAt);
  const parked = new Set(input.parked.filter((i) => ITEM_RE.test(i)));
  const lifted = Object.entries(input.policy_state?.unparked || {});
  const unparked = Object.fromEntries(lifted.filter(([item]) => parked.has(item)));
  const newlySpent = lifted.filter(([item]) => !parked.has(item))
    .map(([item, urls]) => [item, [...(input.policy_state?.spent_parks?.[item] || []), ...urls]]);
  const spent = { ...input.policy_state?.spent_parks, ...Object.fromEntries(newlySpent) };
  const unpark = [];
  const errors = [];
  for (const item of parked) {
    const res = reflectParked(item, { gh, log, attempts: input.attempts || {}, liftedParkComments: spent[item] || [] });
    if (res.error) errors.push(res.error);
    if (!res.unpark) continue;
    unpark.push(item);
    unparked[item] = res.unpark;
    delete log[item];
  }
  return { unpark, errors, state: { attempt_log: log, unparked, spent_parks: spent } };
}

function runBoard({ slug, gh, project }, ...args) {
  const seconds = FOREMAN.board_timeout_seconds;
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "board"), ...args, "--json", "--repo", slug,
    ...(project ? ["--project", project] : [])], { encoding: "utf8", env: gh.envFor(slug), timeout: seconds * 1000 });
  const err = (r.stderr || r.error?.message || `exit ${r.status}`).trim();
  if (r.error?.code === "ETIMEDOUT") return { ...r, err, outage: `GitHub unavailable: board gave no answer in ${seconds}s` };
  if (r.status === GH_UNAVAILABLE_EXIT) return { ...r, err, outage: err.split("\n")[0].replace(/^board: /, "") };
  return { ...r, err };
}

function parseReconcile(r) {
  try {
    const data = JSON.parse(r.stdout || "null");
    if (Array.isArray(data?.actions) && Array.isArray(data.failures)) return { data };
    return { problem: r.error || r.status !== 0 ? r.err.split("\n")[0] : null };
  } catch (e) {
    return { problem: r.error || r.status !== 0 ? r.err.split("\n")[0] : `invalid JSON (${e.message})` };
  }
}

/** Repairs the board and lists its ready stories in one read. `ready` is missing when reconcile itself failed. */
function reconcileBoard(target) {
  const r = runBoard(target, "reconcile", "--ready");
  if (r.outage) return { outage: r.outage, notes: [r.outage] };
  const { data, problem } = parseReconcile(r);
  if (!data) return { notes: problem ? [`reconcile failed: ${problem}`] : [] };
  const failed = data.failures.map((f) => `reconcile failed #${f.number}: ${String(f.error || "").split("\n")[0]}`);
  return { ready: data.ready, notes: [...(data.actions.length && data.summary ? [data.summary] : []), ...failed] };
}

/** Runs a step that reads GitHub; an outage becomes an idle answer instead of a failed cycle. */
function untilOutage(step) {
  try {
    return { value: step() };
  } catch (e) {
    if (!(e instanceof GhUnavailable)) throw e;
    return { idle: { action: "idle", reason: e.message } };
  }
}

function mergePauses(quotaPause, budget) {
  const until = Math.max(budget.until, Date.parse(quotaPause?.until) || 0);
  const reason = [budget.reason, quotaPause?.reason].filter(Boolean).join("; ");
  return { action: "pause_until", until: new Date(until).toISOString(), reason };
}

export function foremanCycle(opts) {
  const startedAt = Date.now();
  const input = readForemanInput();
  const slug = parseRepoSlug(gitTry(input.repo, ["remote", "get-url", "origin"])) ||
    die(`${input.repo} is not a git repo with a GitHub origin`);
  const gh = makeGhHelper();
  const board = reconcileBoard({ slug, gh, project: opts.project });
  const dispatchedAt = input.policy_state?.started || {};
  const prsOf = prLister(gh);
  const seen = untilOutage(() => foremanOutcomes(input, { repoSlug: slug, prsOf, dispatchedAt }));
  const outcomes = seen.value ?? [];
  const quota = foremanPreCheck(input, outcomes);
  const park = foremanParked(input, { gh, outcomes, dispatchedAt });
  const budget = foremanBudgetPause(input, Date.now());
  const pause = budget ? mergePauses(quota.pause, budget) : quota.pause;
  const decide = () => {
    const context = { slug, gh, prsOf, board, signals: FOREMAN.signals, project: opts.project };
    const decided = untilOutage(() => foremanDecision(input, context, outcomes));
    return decided.value ?? decided.idle;
  };
  const shortage = diskShortage();
  const { backlogEmpty, ...decision } = pause || (shortage && { action: "idle", reason: shortage }) || seen.idle || decide();
  const proposed = backlogEmpty && quota.proposer
    ? runProposer({ input, slug, gh, project: opts.project, config: FOREMAN.proposer, startedAt,
      state: input.policy_state?.proposer || {}, blocked: quota.proposer.blocked })
    : null;
  const lastRunAt = proposed?.ranAt ?? input.policy_state?.proposer?.last_run_at;
  const unboarded = proposed?.unboarded ?? input.policy_state?.proposer?.unboarded ?? [];
  const proposerState = quota.proposer
    ? { proposer: { ...(lastRunAt ? { last_run_at: lastRunAt } : {}), ...(unboarded.length ? { unboarded } : {}),
      ...(quota.proposer.windows ? { quota: quota.proposer.windows } : {}) } }
    : {};
  const started = Object.fromEntries(input.in_flight.filter((i) => dispatchedAt[i]).map((i) => [i, dispatchedAt[i]]));
  const priorAssignments = input.policy_state?.assignments || {};
  const assignments = Object.fromEntries(input.in_flight.filter((i) => priorAssignments[i]).map((i) => [i, priorAssignments[i]]));
  if (decision.action === "dispatch") {
    started[decision.item] = new Date().toISOString();
    if (quota.choice) {
      const pool = poolOf(quota.choice.harness, quota.choice.model);
      assignments[decision.item] = { harness: quota.choice.harness, model: quota.choice.model, ...(pool ? { pool } : {}) };
    }
  }
  const hasAssignments = Object.keys(assignments).length > 0 || input.policy_state?.assignments !== undefined;
  const specFields = !pause && quota.spec ? quota.spec : {};
  const reasonParts = [decision.action === "dispatch" && quota.tag ? `${decision.reason} ${quota.tag}` : decision.reason,
    ...(proposed ? [proposed.reason] : []), ...board.notes, ...(seen.idle ? [seen.idle.reason] : []), ...park.errors];
  const answer = { v: FOREMAN_CONTRACT, ...decision, ...specFields, reason: [...new Set(reasonParts)].join("; "),
    ...(outcomes.length ? { outcomes } : {}), ...(park.unpark.length ? { unpark: park.unpark } : {}),
    policy_state: { ...input.policy_state, started, ...(hasAssignments ? { assignments } : {}), ...park.state, ...proposerState,
      ...(quota.windows ? { quota: quota.windows } : {}) } };
  appendCycle({ input, slug, answer, outcomes, parked: input.parked.length, quota: quota.windows, proposed,
    readProposals: () => readLatestFacts("proposal") });
  console.log(JSON.stringify(answer));
  startBoardSync(slug, { project: opts.project, ready: board.ready });
}

// ---------- permissions ----------
