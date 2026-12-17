import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { die, program, shq } from "./cli.mjs";
import { ROOT, CONFIG } from "./config.mjs";
import {
  STATE, sleep, targetOf, acquireSpawnLock, readState, writeState, appendLedger, mergeKey, watcherAlive,
} from "./state.mjs";
import {
  gitTry, PERSONAL_OWNER, isPersonalSlug, parseRepoSlug, makeGhHelper, inspectWorktree, checkResults, ghCall, resolvePrForWorker,
} from "./git.mjs";

const WORKER_CLI = path.join(ROOT, "bin", "lib", "worker-cli.mjs");
const MERGE_CLI = path.join(ROOT, "bin", "fleet-merge");

/** The only way to a worker from here: fleet-worker, as a subprocess. */
const fleetWorker = (args) => spawnSync(process.execPath, [WORKER_CLI, ...args], { encoding: "utf8" });

function fleetWorkerJson(args) {
  const r = fleetWorker([...args, "--json"]);
  if (r.status === 0) return JSON.parse(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.status ?? 1);
}

const listWorkers = (sel) => fleetWorkerJson(["list", ...(sel ? [sel] : [])]);
const callerAutonomy = () => fleetWorkerJson(["autonomy"]).autonomy;

const MERGE = { grace_seconds: 90, admin_grace_seconds: 30, timeout_minutes: 60, poll_seconds: 30, max_poll_seconds: 300, max_fix_attempts: 2, ...(CONFIG.merge || {}) };

const MERGE_KEEP_MS = 7 * 86400e3;

const MERGE_VIEW_FIELDS = "number,state,isDraft,headRefOid,headRefName,baseRefName,url,mergeable,mergeStateStatus,reviewDecision,isCrossRepository,autoMergeRequest,statusCheckRollup";

function workflowTriggers(yaml) {
  const lines = yaml.split("\n").filter((l) => !/^\s*(#|$)/.test(l));
  const at = lines.findIndex((l) => /^["']?on["']?\s*:/.test(l));
  if (at < 0) return { events: [], needsInputs: false, pathFiltered: false };
  const inline = lines[at].slice(lines[at].indexOf(":") + 1).replace(/#.*/, "").trim();
  if (inline) return { events: inline.match(/[a-z_]+/g) || [], needsInputs: false, pathFiltered: false };
  const end = lines.findIndex((l, i) => i > at && !/^(\s|-)/.test(l));
  const block = lines.slice(at + 1, end < 0 ? undefined : end);
  const indent = block[0]?.match(/^\s*/)[0].length;
  const events = block.filter((l) => l.match(/^\s*/)[0].length === indent)
    .map((l) => l.trim().match(/^(?:- )?([a-z_]+)/)?.[1]).filter(Boolean);
  const has = (lines, re) => lines.some((l) => re.test(l));
  const pull = eventBlock(block, indent, "pull_request");
  const types = listUnder(pull, "types");
  return {
    events,
    // `types: [closed]` is a post-merge job (often a deploy), not a check on the PR
    onlyAfterClose: Boolean(types?.length) && types.every((x) => x === "closed"),
    onPush: !types || types.some((x) => ["opened", "synchronize", "reopened"].includes(x)),
    branches: listUnder(pull, "branches"),
    needsInputs: has(block, /^\s+required:\s*true/),
    pathFiltered: has(pull, /^\s+paths(-ignore)?:/),
  };
}

/** The lines of one event under `on:`. */
function eventBlock(block, indent, event) {
  const depth = (l) => l.match(/^\s*/)[0].length;
  const from = block.findIndex((l) => depth(l) === indent && l.trim().startsWith(`${event}:`));
  if (from < 0) return [];
  const rest = block.slice(from + 1);
  const to = rest.findIndex((l) => depth(l) <= indent);
  return to < 0 ? rest : rest.slice(0, to);
}

/** The values of a `key:` list, inline or dashed; null when the key is absent. */
function listUnder(lines, key) {
  const at = lines.findIndex((l) => l.trim().startsWith(`${key}:`));
  if (at < 0) return null;
  const inline = lines[at].slice(lines[at].indexOf(":") + 1).replace(/#.*/, "").trim();
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => !l.trim().startsWith("- "));
  const values = inline ? inline.replace(/^\[|\]$/g, "").split(",")
    : rest.slice(0, end < 0 ? undefined : end).map((l) => l.trim().slice(2).replace(/\s#.*/, ""));
  return values.map((v) => v.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

function readPrWorkflows(gh, slug, sha, base) {
  const list = ghCall(gh, ["api", `repos/${slug}/contents/.github/workflows?ref=${sha}`], slug);
  if (!list.ok) return /404|not found/i.test(list.err) ? [] : null;
  const found = [];
  for (const f of JSON.parse(list.out).filter((e) => /\.ya?ml$/.test(e.name))) {
    const file = gh.json(["api", `repos/${slug}/contents/${f.path}?ref=${sha}`], slug);
    if (!file) return null;
    const t = workflowTriggers(atob(String(file.content).replace(/\s/g, "")));
    if (t.events.includes("pull_request") && !t.onlyAfterClose) {
      const dispatchable = t.events.includes("workflow_dispatch") && !t.needsInputs;
      // a glob may match the base, so only a list of plain names rules it out
      const otherBase = Boolean(t.branches?.every((b) => !/[*?+[!]/.test(b) && b !== base));
      const mayNotRun = t.pathFiltered || otherBase || t.onPush === false;
      found.push({ path: f.path, name: f.name, dispatchable, expected: dispatchable || !mayNotRun });
    }
  }
  return found;
}

function requiredChecks(gh, slug, base) {
  const branch = gh.json(["api", `repos/${slug}/branches/${base}`], slug);
  return branch?.protection?.required_status_checks?.contexts || [];
}

function updateMerge(key, change) {
  const releaseLock = acquireSpawnLock();
  try {
    const state = readState();
    const merges = Object.fromEntries(Object.entries(state.merges || {})
      .filter(([, m]) => m.status === "armed" || Date.now() - Date.parse(m.updatedAt) < MERGE_KEEP_MS));
    merges[key] = { ...merges[key], ...change, updatedAt: new Date().toISOString() };
    writeState({ ...state, merges });
    return merges[key];
  } finally {
    releaseLock();
  }
}

function mergeTarget(gh, sel, opts) {
  if (/^\d+$/.test(sel)) {
    const repo = gitTry(opts.repo || process.cwd(), ["rev-parse", "--show-toplevel"])?.trim() ||
      die(`${opts.repo || "this folder"} is not a git repo`);
    const slug = parseRepoSlug(gitTry(repo, ["remote", "get-url", "origin"]));
    // the main checkout, not this worktree: it is gone once the worker is cleaned up
    const common = gitTry(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
    return { repo: common ? path.dirname(common) : repo, slug, number: Number(sel), worker: null };
  }
  const [worker] = listWorkers(sel);
  const slug = parseRepoSlug(gitTry(worker.repo, ["remote", "get-url", "origin"]));
  const branch = inspectWorktree(worker.path, "main").branch;
  const number = resolvePrForWorker(gh, slug, worker, branch)?.number || die(`no PR found for ${targetOf(worker)}`);
  return { repo: worker.repo, slug, number, worker };
}

/** The worker to tell about this PR: spawned on it, or working on its branch. */
function workerForPr(slug, number, branch) {
  const mine = listWorkers().filter((w) => w.role !== "reviewer" && !w.pruned &&
    parseRepoSlug(gitTry(w.repo, ["remote", "get-url", "origin"])) === slug);
  return mine.find((w) => String(w.pr) === String(number)) ||
    mine.find((w) => (inspectWorktree(w.path, "main").branch || w.branch) === branch) || null;
}

function startWatcher(key, token, log) {
  const env = ["PATH", "HOME", "XDG_STATE_HOME"].filter((k) => process.env[k]).map((k) => `${k}=${shq(process.env[k])}`);
  const command = [process.execPath, MERGE_CLI, "merge-watch", key, token].map(shq);
  const script = `exec env ${[...env, ...command].join(" ")} >> ${shq(log)} 2>&1`;
  return spawnSync("tmux", ["run-shell", "-b", script.replaceAll("#", "##")], { timeout: 10000 }).status === 0;
}

export function merge(sel, opts) {
  const gh = makeGhHelper();
  const target = mergeTarget(gh, sel, opts);
  const { slug, number } = target;
  if (!isPersonalSlug(slug)) die(`merge is only for ${PERSONAL_OWNER} repos (${slug || "no GitHub origin"}); a human merges there`);
  const pr = gh.json(["pr", "view", String(number), "-R", slug, "--json", MERGE_VIEW_FIELDS], slug) ||
    die(`could not read PR #${number} in ${slug}`);
  const key = mergeKey(slug, number);
  if (pr.state === "MERGED") return console.log(`${key}: already merged`);
  if (pr.state !== "OPEN") die(`${key} is ${pr.state.toLowerCase()}`);
  if (pr.isDraft) die(`${key} is a draft`);
  if (pr.mergeable === "CONFLICTING") die(`${key} has conflicts with ${pr.baseRefName}: rebase it first`);
  const prior = readState().merges?.[key];
  if (prior?.status === "armed" && prior.head === pr.headRefOid && watcherAlive(prior)) {
    return console.log(`${key}: already armed (${prior.mode}), log ${prior.log}`);
  }
  const commitChecks = gh.json(["api", `repos/${slug}/commits/${pr.headRefOid}/check-runs?per_page=100`], slug)?.check_runs || [];
  const { failed } = checkResults([...(pr.statusCheckRollup || []), ...commitChecks]);
  if (failed.length) die(`${key}: CI is red (${failed.join(", ")}): fix it, push and get the review again`);
  warnDispatchOnlyRepo(gh, slug, pr.headRefOid, pr.baseRefName);

  const worker = target.worker || workerForPr(slug, number, pr.headRefName);
  const repo = worker?.repo || target.repo;
  // an auto-merge armed for an earlier commit would otherwise stay on
  if (pr.autoMergeRequest) ghCall(gh, ["pr", "merge", String(number), "-R", slug, "--disable-auto"], slug);

  // --auto only waits for required checks: without any, GitHub merges while CI is still pending
  let mode = "watch";
  if (gh.json(["api", `repos/${slug}`], slug)?.allow_auto_merge && requiredChecks(gh, slug, pr.baseRefName).length) {
    const r = ghCall(gh, ["pr", "merge", String(number), "-R", slug, "--squash", "--auto", "--delete-branch",
      "--match-head-commit", pr.headRefOid], slug);
    if (r.ok) mode = "auto";
    else console.error(`${program}: auto-merge was refused (${r.err.split("\n")[0]}); watching the checks instead`);
  }
  const handoffDir = path.join(path.dirname(STATE), "handoffs");
  fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
  const log = path.join(handoffDir, `merge-${slug.replace("/", "-")}-${number}.log`);
  const token = `${Date.now()}-${process.pid}`;
  const autonomy = worker?.autonomy === "codemaxxing" || callerAutonomy() === "codemaxxing" ? "codemaxxing" : "attended";
  updateMerge(key, { slug, pr: number, head: pr.headRefOid, repo, worker: worker ? targetOf(worker) : null, autonomy,
    mode, token, log, pid: null, status: "armed", note: null, armedAt: new Date().toISOString() });
  const how = mode === "auto" ? "auto-merge armed" : "watcher armed";
  if (!startWatcher(key, token, log)) {
    updateMerge(key, { status: mode === "auto" ? "armed" : "failed", note: "tmux run-shell failed" });
    if (mode !== "auto") die(`${key}: could not start the watcher (tmux run-shell failed)`);
    return console.log(`${key}: auto-merge armed, but no watcher (tmux run-shell failed): red CI won't be reported`);
  }
  console.log(`${key}: ${how} at ${pr.headRefOid.slice(0, 7)}; no need to wait for CI. Log: ${log}`);
}

function reportUnmerged(gh, m, why) {
  if (m.mode === "auto") ghCall(gh, ["pr", "merge", String(m.pr), "-R", m.slug, "--disable-auto"], m.slug);
  const fix = `PR #${m.pr} (${m.slug}) was not merged: ${why}.`;
  const alive = m.worker ? listWorkers().find((w) => w.target === m.worker)?.alive : false;
  const sent = alive && fleetWorker(["notify", m.worker,
    `${fix} Fix it, push, get the review again, then run ~/.aiglobal/bin/fleet-merge ${m.pr}.`]).status === 0;
  const next = sent ? `Sent to ${m.worker}.` :
    `Resume with: fleet-worker spawn developer --pr ${m.pr} --repo ${shq(m.repo)} --prompt ${shq(fix)}`;
  const key = mergeKey(m.slug, m.pr);
  updateMerge(key, { status: "failed", note: why });
  noteInLedger(m, `${fix} ${next}`);
  if (m.autonomy === "codemaxxing" && !alive && why !== "it was closed") spawnMergeFixer(key, m, fix);
}

/** Codemaxxing: nobody is left to fix an unmerged PR, so start a codemaxxing developer on it (up to merge.max_fix_attempts). */
function spawnMergeFixer(key, m, fix) {
  const used = readState().merges?.[key]?.fixAttempts || 0;
  if (used >= MERGE.max_fix_attempts) {
    return noteInLedger(m, `PR #${m.pr} (${m.slug}): ${used} fixer attempt(s) failed: escalate to the human.`);
  }
  const r = fleetWorker(["spawn", "developer", "--pr", String(m.pr), "--repo", m.repo, "--name", `pr-${m.pr}-fix${used + 1}`,
    "--codemaxxing", "--no-sync", "--json",
    "--prompt", `${fix} Fix it, push, get the review again, then run ~/.aiglobal/bin/fleet-merge ${m.pr}.`]);
  if (r.status !== 0) {
    const why = r.stderr.trim().split("\n")[0].replace(/^fleet-worker: /, "");
    return noteInLedger(m, `PR #${m.pr} (${m.slug}): could not start a fixer (${why}): escalate to the human.`);
  }
  updateMerge(key, { fixAttempts: used + 1 });
  noteInLedger(m, `PR #${m.pr} (${m.slug}): started codemaxxing fixer ${JSON.parse(r.stdout).worker} (attempt ${used + 1} of ${MERGE.max_fix_attempts}).`);
}

function noteInLedger(m, line) {
  appendLedger(m.repo, `merge: ${line}`);
  console.log(line);
}

/** `left` is the merged PR when its branch may still be on GitHub. */
function finishMerged(gh, m, left) {
  // `gh pr merge --auto --delete-branch` leaves the branch behind once GitHub merges it.
  if (left && !left.isCrossRepository) {
    const ref = gh.json(["api", `repos/${m.slug}/git/ref/heads/${left.headRefName}`], m.slug);
    // commits pushed after the merge exist only on the branch
    if (ref?.object?.sha === left.headRefOid) {
      ghCall(gh, ["api", "-X", "DELETE", `repos/${m.slug}/git/refs/heads/${left.headRefName}`], m.slug);
    }
  }
  updateMerge(mergeKey(m.slug, m.pr), { status: "merged" });
  if (left && left.headRefOid !== m.head) {
    return noteInLedger(m, `PR #${m.pr} (${m.slug}) merged at ${left.headRefOid.slice(0, 7)}, but only ` +
      `${m.head.slice(0, 7)} was reviewed: check the later commits.`);
  }
  console.log(`PR #${m.pr} (${m.slug}) merged`);
}

function startWorkflowsThatNeverRan(gh, slug, branch, ctx, ran) {
  for (const f of ctx.workflows.filter((x) => x.dispatchable && !ran(x) && !ctx.dispatched.has(x.path))) {
    const r = ghCall(gh, ["workflow", "run", f.name, "-R", slug, "--ref", branch], slug);
    console.log(r.ok ? `started ${f.name} on ${branch}` : `could not start ${f.name}: ${r.err.split("\n")[0]}`);
    if (r.ok) ctx.dispatched.add(f.path);
  }
}

function warnDispatchOnlyRepo(gh, slug, sha, base) {
  if (readState().dispatchOnlyWarned?.[slug]) return;
  const workflows = readPrWorkflows(gh, slug, sha, base);
  if (!workflows?.length) return;
  const prRuns = gh.json(["api", `repos/${slug}/actions/runs?event=pull_request&per_page=1`], slug);
  const pushRuns = gh.json(["api", `repos/${slug}/actions/runs?event=push&per_page=1`], slug);
  if (!prRuns || !pushRuns) return;
  if ((prRuns.total_count || prRuns.workflow_runs?.length) || (pushRuns.total_count || pushRuns.workflow_runs?.length)) return;
  console.error(`${program}: warning: ${slug} has no push or pull_request Actions runs. If this is a fork, enable workflows in the repo's Actions tab (https://github.com/${slug}/actions) so CI runs automatically on PRs.`);
  const releaseLock = acquireSpawnLock();
  try {
    const state = readState();
    writeState({ ...state, dispatchOnlyWarned: { ...(state.dispatchOnlyWarned || {}), [slug]: new Date().toISOString() } });
  } finally {
    releaseLock();
  }
}

function ciState(gh, m, pr, ctx) {
  const rollupChecks = checkResults(pr.statusCheckRollup);
  if (rollupChecks.failed.length) {
    return { failed: rollupChecks.failed, pending: rollupChecks.pending, ready: false, unlinkedRequired: false, succeeded: [] };
  }
  const commitChecks = gh.json(["api", `repos/${m.slug}/commits/${m.head}/check-runs?per_page=100`], m.slug);
  if (!commitChecks) return { failed: [], pending: ["GitHub lookup"], ready: false, unlinkedRequired: false, succeeded: [] };
  const checks = checkResults([...(pr.statusCheckRollup || []), ...(commitChecks.check_runs || [])]);
  if (checks.failed.length) {
    return { failed: checks.failed, pending: checks.pending, ready: false, unlinkedRequired: false, succeeded: checks.succeeded };
  }
  ctx.workflows ??= readPrWorkflows(gh, m.slug, m.head, pr.baseRefName);
  const listed = gh.json(["api", `repos/${m.slug}/actions/runs?head_sha=${m.head}&per_page=100`], m.slug);
  if (!ctx.workflows || !listed) {
    return { failed: [], pending: ["GitHub lookup"], ready: false, unlinkedRequired: false, succeeded: checks.succeeded };
  }
  const runs = (listed.workflow_runs || []).filter((r) => ctx.workflows.some((f) => r.path?.startsWith(f.path)));
  const { failed, pending } = checkResults(runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })));
  const ran = (f) => runs.some((r) => r.path.startsWith(f.path));
  const graceOver = Date.now() - Date.parse(m.armedAt) >= MERGE.grace_seconds * 1000;
  if (graceOver && !pr.isCrossRepository) startWorkflowsThatNeverRan(gh, m.slug, pr.headRefName, ctx, ran);
  const missing = ctx.workflows.filter((f) => (ctx.dispatched.has(f.path) || f.dispatchable) && !ran(f)).map((f) => f.name);
  const unseen = ctx.required.filter((n) => !checks.passed.includes(n));
  const started = !ctx.workflows.some((f) => f.expected) || runs.length > 0;
  const waiting = [...new Set([...checks.pending, ...pending, ...missing, ...unseen])];
  if (!started && !waiting.length) waiting.push("CI that never started");
  const unlinkedRequired = ctx.required.length > 0 && ctx.required.some((n) => !rollupChecks.passed.includes(n));
  return { failed, pending: waiting, ready: graceOver && !waiting.length, unlinkedRequired, succeeded: checks.succeeded };
}

function canAdminMerge(m, pr, ctx, ci) {
  return isPersonalSlug(m.slug)
    && pr.state === "OPEN"
    && !pr.isDraft
    && pr.headRefOid === m.head
    && pr.mergeable !== "CONFLICTING"
    && pr.mergeable !== "UNKNOWN"
    && pr.reviewDecision !== "REVIEW_REQUIRED"
    && pr.reviewDecision !== "CHANGES_REQUESTED"
    && !["BEHIND", "DIRTY", "DRAFT", "UNKNOWN"].includes(pr.mergeStateStatus)
    && ci.ready
    && !ci.failed.length
    && !ci.pending.length
    && ci.unlinkedRequired
    && ctx.required.every((n) => ci.succeeded.includes(n));
}

function tryAdminMerge(gh, m, why) {
  const r = ghCall(gh, ["pr", "merge", String(m.pr), "-R", m.slug, "--squash", "--admin", "--delete-branch",
    "--match-head-commit", m.head], m.slug);
  if (!r.ok) {
    const err = r.err.split("\n")[0];
    console.log(`admin merge failed: ${err}`);
    return { ok: false, err };
  }
  updateMerge(mergeKey(m.slug, m.pr), { status: "merged", note: `admin fallback: ${why}` });
  noteInLedger(m, `PR #${m.pr} (${m.slug}) merged with --admin at ${m.head.slice(0, 7)}: ${why}.`);
  return { ok: true, err: "" };
}

function watchFinished(gh, m, ctx) {
  const pr = gh.json(["pr", "view", String(m.pr), "-R", m.slug, "--json", MERGE_VIEW_FIELDS], m.slug);
  const expired = Date.now() - Date.parse(m.armedAt) >= MERGE.timeout_minutes * 60e3;
  if (!pr) {
    if (expired) reportUnmerged(gh, m, "timed out: GitHub could not be read");
    return expired;
  }
  if (pr.state === "MERGED") return finishMerged(gh, m, pr), true;
  const dead = pr.state !== "OPEN" ? "it was closed"
    : pr.headRefOid !== m.head ? "a commit was pushed after the merge was armed"
      : pr.mergeable === "CONFLICTING" ? `it has conflicts with ${pr.baseRefName}` : null;
  if (dead) return reportUnmerged(gh, m, dead), true;
  ctx.required ??= requiredChecks(gh, m.slug, pr.baseRefName);
  const ci = ciState(gh, m, pr, ctx);
  if (ci.failed.length) return reportUnmerged(gh, m, `CI is red (${ci.failed.join(", ")})`), true;
  ctx.readyAt = ci.ready ? (ctx.readyAt ?? Date.now()) : null;
  let refused = "";
  if (ci.ready && m.mode === "watch") {
    const r = ghCall(gh, ["pr", "merge", String(m.pr), "-R", m.slug, "--squash", "--delete-branch",
      "--match-head-commit", m.head], m.slug);
    if (r.ok) return finishMerged(gh, m, null), true;
    refused = r.err.split("\n")[0];
    console.log(`merge failed: ${refused}`);
    if (canAdminMerge(m, pr, ctx, ci)) {
      const why = `required checks (${ctx.required.join(", ")}) passed on head check-runs but normal merge was refused (${refused || "dispatch-only CI"})`;
      const admin = tryAdminMerge(gh, m, why);
      if (admin.ok) return true;
      refused = admin.err || refused;
    }
  } else if (m.mode === "auto" && canAdminMerge(m, pr, ctx, ci) && Date.now() - ctx.readyAt >= MERGE.admin_grace_seconds * 1000) {
    const why = `required checks (${ctx.required.join(", ")}) passed on head check-runs but were not linked to the PR (dispatch-only CI)`;
    const admin = tryAdminMerge(gh, m, why);
    if (admin.ok) return true;
    refused = admin.err;
  }
  if (!expired) return false;
  const left = ci.pending.length ? `still waiting for ${ci.pending.join(", ")}` : refused || "GitHub has not merged it";
  return reportUnmerged(gh, m, `timed out after ${MERGE.timeout_minutes} minutes, ${left}`), true;
}

export function mergeWatch(key, token) {
  const gh = makeGhHelper();
  const ctx = { dispatched: new Set() };
  const current = () => {
    const m = readState().merges?.[key];
    return m?.status === "armed" && m.token === token ? m : null;
  };
  if (!current()) return;
  updateMerge(key, { pid: process.pid });
  for (let delay = MERGE.poll_seconds; ; delay = Math.min(delay * 1.5, MERGE.max_poll_seconds)) {
    const m = current();
    if (!m || watchFinished(gh, m, ctx)) return;
    // auto-merge stays on for new commits until we turn it off, so don't back off there
    sleep((m.mode === "auto" ? MERGE.poll_seconds : delay) * 1000);
  }
}
