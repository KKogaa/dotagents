import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as workmux from "./workmux.mjs";
import { die } from "./cli.mjs";
import { ROOT, CONFIG } from "./config.mjs";
import { targetOf, readState, readWorkers, mergeArmed } from "./state.mjs";
import { gitTry, isPersonalSlug, parseRepoSlug, makeGhHelper, ghCall, PERSONAL_OWNER } from "./git.mjs";
import { agentFor, capture, AUTONOMY_LINE, settle, SOURCE } from "./runtime.mjs";
import {
  QUOTA, WINDOW_SECONDS, liveWorkerCounts, quotaFor, toktopQuota, windowName,
} from "./router.mjs";
import { SIGNAL_ITEM_RE, SIGNAL_SOURCES, isSignalBranch, newSignalBranch } from "./foreman-signals.mjs";

const FOREMAN_CONTRACT = 1;

const FOREMAN_HARD_STOPS = "production data or deploys, real messages to real people, secrets, irreversible destructive actions, " +
  "money, scope beyond the approved goal, and a denied permission";

const FOREMAN_PR_FIELDS = "number,state,headRefName,headRefOid,autoMergeRequest,closingIssuesReferences,closedAt,mergedAt";

const FOREMAN = { board_timeout_seconds: 120, pr_list_limit: 200, ...(CONFIG.foreman || {}) };

const ITEM_RE = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/;
const PARK_LABEL = "needs-decision";
const PARK_MARKER = "<!-- foreman-parked -->";

function foremanPreCheck(input, outcomes) {
  const { harness, slice_pct, ceiling_pct, cycle_interval_seconds } = FOREMAN.quota || {};
  if (!(slice_pct > 0 && cycle_interval_seconds > 0)) {
    die("config error: foreman.quota needs a positive slice_pct and cycle_interval_seconds");
  }
  if (!(ceiling_pct < QUOTA.block_at_used_pct)) {
    die(`config error: foreman.quota.ceiling_pct (${ceiling_pct}) must be below quota.block_at_used_pct (${QUOTA.block_at_used_pct})`);
  }
  const now = Date.now();
  const retryAt = now + cycle_interval_seconds * 1000;
  const pause = (until, reason) => ({ action: "pause_until", until: new Date(until).toISOString(), reason });
  const live = liveWorkerCounts(readState(), SOURCE);
  const { rows } = quotaFor(harness, 1);
  const unread = Object.keys(WINDOW_SECONDS).filter((w) => !rows.some((q) => q.window === w && q.used_pct !== null));
  if (unread.length || !rows.length) {
    const why = toktopQuota().why || (unread.length ? `no ${unread.map(windowName).join(" or ")} reading` : "no reading");
    return { pause: pause(retryAt, `quota unknown for ${harness} (${why})`) };
  }
  const finished = new Set(outcomes.filter((o) => o.result !== "gated").map((o) => o.item));
  const running = input.in_flight.filter((i) => !finished.has(i)).length;
  const reserved = running * QUOTA.reserve_pct_per_worker;
  const busy = Math.max(live[harness] || 0, running) * QUOTA.reserve_pct_per_worker;
  const windows = Object.fromEntries(rows.filter((q) => q.used_pct !== null).map((q) => {
    const name = windowName(q.window);
    const last = input.policy_state?.quota?.[name];
    const sameWindow = last && !(Date.parse(last.resets_at) <= now) && q.used_pct >= last.baseline_pct;
    const baseline = sameWindow ? last.baseline_pct : q.used_pct;
    return [name, { resets_at: q.resets_at ?? (sameWindow ? last.resets_at : null), baseline_pct: baseline,
      used_pct: q.used_pct, spent_pct: q.used_pct - baseline, reserved_pct: reserved }];
  }));
  const over = Object.entries(windows).flatMap(([name, w]) => {
    const until = Date.parse(w.resets_at) || retryAt;
    if (w.used_pct + busy >= ceiling_pct) {
      return [{ until, reason: `quota ceiling reached (${name}: ${Math.round(w.used_pct + busy)}/${ceiling_pct})` }];
    }
    const spent = w.spent_pct + reserved;
    return spent >= slice_pct ? [{ until, reason: `quota slice reached (${name}: +${Math.round(spent)}/${slice_pct})` }] : [];
  });
  if (!over.length) return { windows };
  return { windows, pause: pause(Math.max(...over.map((o) => o.until)), over.map((o) => o.reason).join("; ")) };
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

function boardItems({ slug, gh, project }) {
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "board"), "ready", "--json", "--repo", slug,
    ...(project ? ["--project", project] : [])], { encoding: "utf8", env: gh.envFor(slug), timeout: FOREMAN.board_timeout_seconds * 1000 });
  if (r.error || (r.status !== 0 && r.status !== 2)) die(`board failed: ${(r.stderr || r.error?.message || "").trim()}`);
  return JSON.parse(r.stdout).ready.filter((x) => x.status).map((x) => ({
    item: `${x.repo}#${x.number}`, title: x.title, url: x.url, dependsOn: x.dependsOn,
    source: "board", priority: x.priority, size: x.size,
  }));
}

const FOREMAN_SOURCES = { board: boardItems, ...SIGNAL_SOURCES };

function enabledSources() {
  if (!Array.isArray(FOREMAN.sources) || !FOREMAN.signals) die("config error: foreman needs a sources list and a signals block");
  const unknown = FOREMAN.sources.filter((s) => !Object.hasOwn(FOREMAN_SOURCES, s));
  if (unknown.length) die(`config error: unknown foreman.sources ${unknown.join(", ")}`);
  return Object.entries(FOREMAN_SOURCES).filter(([name]) => FOREMAN.sources.includes(name)).map(([, source]) => source);
}

function assertDependenciesReadable(next, slug, gh) {
  for (const n of next.dependsOn || []) {
    const r = ghCall(gh, ["issue", "view", String(n), "-R", slug, "--json", "state"], slug);
    if (!r.ok && !/could not resolve/i.test(r.err)) die(`could not read dependency #${n} of ${next.item}: ${r.err.split("\n")[0]}`);
    if (r.ok && JSON.parse(r.out).state === "OPEN") die(`dependency #${n} of ${next.item} is open although board listed the item as ready`);
  }
}

function workLines(next) {
  if (!next.task) {
    const number = next.item.split("#")[1];
    return [`Have the developer agent implement this one item and nothing else, in one worker (\`fleet-worker spawn developer <type>/${number}-<slug> --codemaxxing\`). Keep the issue number in the branch name.`];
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
    ...workLines(next),
    `Hard stops, where you stop and ask the human: ${FOREMAN_HARD_STOPS}.`,
    'Merge policy: follow the "Merge policy" section of the repo\'s profile (fleet skill profiles/; none: never merge).',
  ].join("\n");
}

const branchHasIssue = (branch, number) => new RegExp(`^(?:[a-z]+[/-])?${number}(?:-|$)`).test(String(branch || ""));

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

function workerState(w, agents) {
  const agent = agentFor(w, agents);
  if (!agent) return { state: "ended" };
  const text = capture(w);
  if (text === null) die(`could not read the output of ${targetOf(w)}`);
  const res = settle(w, agent, text);
  if (res.code === 2) return { state: "gated", detail: `${targetOf(w)} is waiting on the human` };
  return { state: res.done ? "ended" : "running" };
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
  if (orchestrators.some((o) => o.state === "running") || workers.some((w) => w.state === "running")) return null;
  const open = prs.find((p) => p.state === "OPEN");
  if (open) {
    if (!isPersonalSlug(slug)) return { item, result: "gated", detail: `PR #${open.number} waits for a human to merge it` };
    return mergeArmed(slug, open) ? null : { item, result: "gated", detail: `PR #${open.number} is open and not armed to merge` };
  }
  const closed = prs.find((p) => p.state === "CLOSED");
  return { item, result: "failed", detail: closed ? `PR #${closed.number} closed unmerged` : "the worker ended without a PR" };
}

const foremanPrList = (gh, slug) =>
  gh.json(["pr", "list", "-R", slug, "--state", "all", "--limit", String(FOREMAN.pr_list_limit), "--json", FOREMAN_PR_FIELDS], slug);

function prLister(gh) {
  const cache = new Map();
  return (slug) => {
    if (!cache.has(slug)) {
      cache.set(slug, foremanPrList(gh, slug) || die(`gh could not list the PRs of ${slug}`));
    }
    return cache.get(slug);
  };
}

function foremanOutcomes(input, { repoSlug, prsOf, dispatchedAt }) {
  if (!input.in_flight.length) return [];
  const agents = workmux.status() || die("could not read workmux status");
  return input.in_flight.map((item) => itemOutcome(item, { input, repoSlug, dispatchedAt, prsOf, agents })).filter(Boolean);
}

function foremanDecision(input, context) {
  const held = new Set([...input.in_flight, ...input.parked, ...input.orchestrators.map((o) => o.item)]
    .map((i) => String(i).toLowerCase()));
  for (const source of enabledSources()) {
    const next = source(context).find((x) => !held.has(x.item.toLowerCase()));
    if (!next) continue;
    assertDependenciesReadable(next, context.slug, context.gh);
    return { action: "dispatch", item: next.item, prompt: foremanPrompt(input, next),
      reason: next.reason ?? `${next.source}: ${next.priority || "-"} ${next.size || "-"} #${next.item.split("#")[1]}` };
  }
  return { action: "idle", reason: "backlog empty" };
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
  const prs = foremanPrList(gh, slug);
  if (!prs) return null;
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

export function foremanCycle(opts) {
  const input = readForemanInput();
  const slug = parseRepoSlug(gitTry(input.repo, ["remote", "get-url", "origin"])) ||
    die(`${input.repo} is not a git repo with a GitHub origin`);
  const gh = makeGhHelper();
  const dispatchedAt = input.policy_state?.started || {};
  const prsOf = prLister(gh);
  const outcomes = foremanOutcomes(input, { repoSlug: slug, prsOf, dispatchedAt });
  const quota = foremanPreCheck(input, outcomes);
  const park = foremanParked(input, { gh, outcomes, dispatchedAt });
  const decision = quota.pause || foremanDecision(input, { slug, gh, prsOf, signals: FOREMAN.signals, project: opts.project });
  const started = Object.fromEntries(input.in_flight.filter((i) => dispatchedAt[i]).map((i) => [i, dispatchedAt[i]]));
  if (decision.action === "dispatch") started[decision.item] = new Date().toISOString();
  console.log(JSON.stringify({ v: FOREMAN_CONTRACT, ...decision, reason: [decision.reason, ...park.errors].join("; "),
    ...(outcomes.length ? { outcomes } : {}), ...(park.unpark.length ? { unpark: park.unpark } : {}),
    policy_state: { ...input.policy_state, started, ...park.state, ...(quota.windows ? { quota: quota.windows } : {}) } }));
}

// ---------- permissions ----------
