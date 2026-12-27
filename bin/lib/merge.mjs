import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { die, program, shq } from "./cli.mjs";
import { ROOT, CONFIG } from "./config.mjs";
import {
  STATE, sleep, targetOf, acquireSpawnLock, readState, writeState, appendLedger, branchesOf, handedOffTo, mergeKey, watcherAlive,
} from "./state.mjs";
import {
  gitTry, PERSONAL_OWNER, isPersonalSlug, parseRepoSlug, makeGhHelper, inspectWorktree, checkResults, ghCall, resolvePrForWorker,
} from "./git.mjs";
import { recordFromReviews } from "./finding-kinds.mjs";
import { activeHolds, describeHold, disableAutoMerge } from "./holds.mjs";
import { addNotice } from "./notices.mjs";

const WORKER_CLI = path.join(ROOT, "bin", "lib", "worker-cli.mjs");
export const MERGE_CLI = path.join(ROOT, "bin", "fleet-merge");

/** The only way to a worker from here: fleet-worker, as a subprocess. */
export const fleetWorker = (args, opts = {}) => spawnSync(process.execPath, [WORKER_CLI, ...args], { encoding: "utf8", ...opts });

function fleetWorkerJson(args, opts = {}) {
  const r = fleetWorker([...args, "--json"], opts);
  if (r.status === 0) return JSON.parse(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.status ?? 1);
}

const listWorkers = (sel, opts) => fleetWorkerJson(["list", ...(sel ? [sel] : [])], opts);

/** Names the orchestrator a new worker belongs to: the one that spawned `parent`'s worker, not the caller's window. */
export const parentArgs = (parent) => (parent ? ["--parent", `${parent.pane},${parent.orchestrator}`] : []);

const MERGE = { grace_seconds: 90, timeout_minutes: 60, poll_seconds: 30, max_poll_seconds: 300, max_fix_attempts: 2, ...(CONFIG.merge || {}) };

const MERGE_KEEP_MS = 7 * 86400e3;

const MERGE_VIEW_FIELDS = "number,state,isDraft,headRefOid,headRefName,baseRefName,url,mergeable,mergeStateStatus,reviewDecision,isCrossRepository,autoMergeRequest,statusCheckRollup";

function requiredChecks(gh, slug, base, cwd) {
  const branch = gh.json(["api", `repos/${slug}/branches/${base}`], slug, cwd ? { cwd } : {});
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

function mainRepoRoot(dir) {
  const top = gitTry(dir, ["rev-parse", "--show-toplevel"])?.trim();
  if (!top) return null;
  const common = gitTry(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
  return common ? path.dirname(common) : path.resolve(top);
}

function mergeTarget(gh, sel, opts) {
  if (/^\d+$/.test(sel)) {
    const repo = mainRepoRoot(opts.repo || process.cwd()) ||
      die(`${opts.repo || "this folder"} is not a git repo`);
    const slug = parseRepoSlug(gitTry(repo, ["remote", "get-url", "origin"]));
    return { repo, slug, number: Number(sel), worker: null };
  }
  const [worker] = listWorkers(sel);
  const repo = mainRepoRoot(worker.repo) || path.resolve(worker.repo);
  const slug = parseRepoSlug(gitTry(repo, ["remote", "get-url", "origin"]));
  const branch = inspectWorktree(worker.path, "main").branch;
  const number = resolvePrForWorker(gh, slug, worker, branch)?.number || die(`no PR found for ${targetOf(worker)}`);
  return { repo, slug, number, worker };
}

/** The worker to tell about this PR: spawned on it, or working on its branch. */
function workerForPr(slug, { number, headRefName, isCrossRepository }) {
  const mine = listWorkers().filter((w) => w.role !== "review" && !w.pruned && !handedOffTo(targetOf(w)) &&
    parseRepoSlug(gitTry(w.repo, ["remote", "get-url", "origin"])) === slug);
  return mine.find((w) => String(w.pr) === String(number)) ||
    (!isCrossRepository && mine.find((w) => branchesOf(w, inspectWorktree(w.path, "main").branch || w.branch).includes(headRefName))) || null;
}

function startWatcher(key, token, log, repo) {
  const env = ["PATH", "HOME", "XDG_STATE_HOME"].filter((k) => process.env[k]).map((k) => `${k}=${shq(process.env[k])}`);
  const command = [process.execPath, MERGE_CLI, "merge-watch", key, token].map(shq);
  const script = `cd ${shq(repo)} && exec env ${[...env, ...command].join(" ")} >> ${shq(log)} 2>&1`;
  return spawnSync("tmux", ["run-shell", "-b", script.replaceAll("#", "##")], { cwd: repo, timeout: 10000 }).status === 0;
}

export function merge(sel, opts) {
  const gh = makeGhHelper();
  const target = mergeTarget(gh, sel, opts);
  const { slug, number } = target;
  if (!isPersonalSlug(slug)) die(`merge is only for ${PERSONAL_OWNER} repos (${slug || "no GitHub origin"}); a human merges there`);
  const pr = gh.json(["pr", "view", String(number), "-R", slug, "--json", MERGE_VIEW_FIELDS], slug, { cwd: target.repo }) ||
    die(`could not read PR #${number} in ${slug}`);
  const key = mergeKey(slug, number);
  if ("head" in opts && opts.head !== pr.headRefOid) die(`${key} is at ${pr.headRefOid}, not ${opts.head || "a given commit"}: not merged`);
  if (pr.state === "MERGED") return console.log(`${key}: already merged`);
  if (pr.state !== "OPEN") die(`${key} is ${pr.state.toLowerCase()}`);
  if (pr.isDraft) die(`${key} is a draft`);
  const worker = target.worker || workerForPr(slug, pr);
  const holds = activeHolds(gh, { slug, pr: number, branches: [pr.headRefName, ...(worker ? branchesOf(worker) : [])] }, target.repo);
  if (holds.length) {
    const problem = pr.autoMergeRequest ? disableAutoMerge(gh, slug, number, target.repo) : null;
    die(`${key} is held, not merged: ${holds.map(describeHold).join("; ")}${problem ? `; ${problem}` : ""}`);
  }
  if (pr.mergeable === "CONFLICTING") die(`${key} has conflicts with ${pr.baseRefName}: merge ${pr.baseRefName} into it first`);
  const prior = readState().merges?.[key];
  if (prior?.status === "armed" && prior.head === pr.headRefOid && watcherAlive(prior)) {
    return console.log(`${key}: already armed (${prior.mode}), log ${prior.log}`);
  }
  const { failed } = checkResults(pr.statusCheckRollup);
  if (failed.length) die(`${key}: CI is red (${failed.join(", ")}): fix it, push and get the review again`);

  const repo = worker?.repo ? (mainRepoRoot(worker.repo) || path.resolve(worker.repo)) : target.repo;
  // an auto-merge armed for an earlier commit would otherwise stay on
  if (pr.autoMergeRequest) ghCall(gh, ["pr", "merge", String(number), "-R", slug, "--disable-auto"], slug, { cwd: repo });

  // --auto only waits for required checks: without any, GitHub merges while CI is still pending
  let mode = "watch";
  if (gh.json(["api", `repos/${slug}`], slug, { cwd: repo })?.allow_auto_merge && requiredChecks(gh, slug, pr.baseRefName, repo).length) {
    const r = ghCall(gh, ["pr", "merge", String(number), "-R", slug, "--squash", "--auto", "--delete-branch",
      "--match-head-commit", pr.headRefOid], slug, { cwd: repo });
    if (r.ok) mode = "auto";
    else console.error(`${program}: auto-merge was refused (${r.err.split("\n")[0]}); watching the checks instead`);
  }
  const handoffDir = path.join(path.dirname(STATE), "handoffs");
  fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
  const log = path.join(handoffDir, `merge-${slug.replace("/", "-")}-${number}.log`);
  const token = `${Date.now()}-${process.pid}`;
  const caller = fleetWorkerJson(["autonomy"], { cwd: repo });
  const autonomy = [worker?.autonomy, caller.autonomy].includes("codemaxxing") ? "codemaxxing" : "attended";
  const parent = worker?.parent ?? caller.parent ?? null;
  updateMerge(key, { slug, pr: number, head: pr.headRefOid, repo, worker: worker ? targetOf(worker) : null, autonomy,
    mode, token, log, pid: null, status: "armed", note: null, parent, armedAt: new Date().toISOString() });
  const how = mode === "auto" ? "auto-merge armed" : "watcher armed";
  if (!startWatcher(key, token, log, repo)) {
    updateMerge(key, { status: mode === "auto" ? "armed" : "failed", note: "tmux run-shell failed" });
    if (mode !== "auto") die(`${key}: could not start the watcher (tmux run-shell failed)`);
    return console.log(`${key}: auto-merge armed, but no watcher (tmux run-shell failed): red CI won't be reported`);
  }
  console.log(`${key}: ${how} at ${pr.headRefOid.slice(0, 7)}; no need to wait for CI. Log: ${log}`);
}

function reportUnmerged(gh, m, why) {
  const ghOpts = { cwd: m.repo };
  const workerOpts = { cwd: m.repo, env: gh.envFor(m.slug) };
  if (m.mode === "auto") ghCall(gh, ["pr", "merge", String(m.pr), "-R", m.slug, "--disable-auto"], m.slug, ghOpts);
  const fix = `PR #${m.pr} (${m.slug}) was not merged: ${why}.`;
  const alive = m.worker ? listWorkers(undefined, workerOpts).find((w) => w.target === m.worker)?.alive : false;
  const notified = alive ? fleetWorker(["notify", m.worker,
    `${fix} Fix it, push, get the review again, then run ~/.aiglobal/bin/fleet-merge ${m.pr}.`], workerOpts).status : null;
  const next = notified === 0 ? `Sent to ${m.worker}.` :
    notified === 2 ? `${m.worker} can't take a message until its open question or menu is answered: do that, then send it this.` :
    `Resume with: fleet-worker spawn developer --pr ${m.pr} --repo ${shq(m.repo)} --prompt ${shq(fix)}`;
  const key = mergeKey(m.slug, m.pr);
  updateMerge(key, { status: "failed", note: why });
  noteInLedger(m, `${fix} ${next}`);
  if (why === "it was closed") {
    return notifyMerge(gh, m, { kind: "closed", reason: why, key: `${m.slug}#${m.pr}:closed` });
  }
  if (m.autonomy === "codemaxxing" && !alive) return spawnMergeFixer(gh, key, m, fix);
  if (!alive) notifyMerge(gh, m, { kind: "unmerged", reason: why, key: `${m.slug}#${m.pr}:${m.head}:${why}` });
}

/** A hold placed after arming: stop without calling a fixer, since nothing is broken. False to try again. */
function stopForHold(gh, m, holds, { expired, armed }) {
  const problem = armed ? disableAutoMerge(gh, m.slug, m.pr, m.repo) : null;
  if (problem && !expired) {
    console.log(`${problem}; retrying`);
    return false;
  }
  const why = holds.map(describeHold).join("; ");
  updateMerge(mergeKey(m.slug, m.pr), { status: problem ? "failed" : "held", note: why });
  noteInLedger(m, `PR #${m.pr} (${m.slug}) is held: ${why}. ${problem || `Run fleet-merge ${m.pr} after the release.`}`);
  if (holds.some((h) => h.until === "human")) {
    notifyMerge(gh, m, { kind: "unmerged", reason: why, key: `${m.slug}#${m.pr}:${m.head}:${why}` });
  }
  return true;
}

/** Codemaxxing: nobody is left to fix an unmerged PR, so start a codemaxxing developer on it (up to merge.max_fix_attempts). */
function spawnMergeFixer(gh, key, m, fix) {
  const used = readState().merges?.[key]?.fixAttempts || 0;
  if (used >= MERGE.max_fix_attempts) {
    const why = `${used} fixer attempt(s) failed`;
    noteInLedger(m, `PR #${m.pr} (${m.slug}): ${why}: escalate to the human.`);
    return notifyMerge(gh, m, { kind: "unmerged", reason: why, key: `${m.slug}#${m.pr}:${m.head}:${why}` });
  }
  const r = fleetWorker(["spawn", "developer", "--pr", String(m.pr), "--repo", m.repo, "--name", `pr-${m.pr}-fix${used + 1}`,
    "--codemaxxing", "--no-sync", "--json", ...parentArgs(m.parent),
    "--prompt", `${fix} Fix it, push, get the review again, then run ~/.aiglobal/bin/fleet-merge ${m.pr}.`],
    { cwd: m.repo, env: gh.envFor(m.slug) });
  if (r.status !== 0) {
    const reason = r.stderr.trim().split("\n")[0].replace(/^fleet-worker: /, "");
    const why = `could not start a fixer (${reason})`;
    noteInLedger(m, `PR #${m.pr} (${m.slug}): ${why}: escalate to the human.`);
    return notifyMerge(gh, m, { kind: "unmerged", reason: why, key: `${m.slug}#${m.pr}:${m.head}:${why}` });
  }
  updateMerge(key, { fixAttempts: used + 1 });
  noteInLedger(m, `PR #${m.pr} (${m.slug}): started codemaxxing fixer ${JSON.parse(r.stdout).worker} (attempt ${used + 1} of ${MERGE.max_fix_attempts}).`);
}

function noticeTarget(m) {
  const [project = "", name = `pr-${m.pr}`] = (m.worker ?? "").split(":");
  return { address: m.worker ?? `${path.basename(m.repo)}:pr-${m.pr}`, project, name, repo: m.repo, parent: m.parent };
}

function notifyMerge(gh, m, notice) {
  addNotice(noticeTarget(m), { ...notice, pr: { slug: m.slug, number: m.pr } });
  if (m.parent?.orchestrator && CONFIG.finish?.notify === "on") {
    fleetWorker(["notices", "--deliver", "--orchestrator", m.parent.orchestrator], { cwd: m.repo, env: gh.envFor(m.slug) });
  }
}

function noteInLedger(m, line) {
  appendLedger(m.repo, `merge: ${line}`);
  console.log(line);
}

/** Bookkeeping for a PR that already merged: it must never fail the merge. */
function saveKinds(gh, m) {
  try {
    if (!recordFromReviews(gh, m.slug, m.pr, { cwd: m.repo })) console.log(`finding kinds of #${m.pr} not saved: GitHub could not be read`);
  } catch (err) {
    console.log(`finding kinds of #${m.pr} not saved: ${err.message}`);
  }
}

/** `left` is the merged PR when its branch may still be on GitHub. */
function finishMerged(gh, m, left) {
  const ghOpts = { cwd: m.repo };
  // `gh pr merge --auto --delete-branch` leaves the branch behind once GitHub merges it.
  if (left && !left.isCrossRepository) {
    const ref = gh.json(["api", `repos/${m.slug}/git/ref/heads/${left.headRefName}`], m.slug, ghOpts);
    // commits pushed after the merge exist only on the branch
    if (ref?.object?.sha === left.headRefOid) {
      ghCall(gh, ["api", "-X", "DELETE", `repos/${m.slug}/git/refs/heads/${left.headRefName}`], m.slug, ghOpts);
    }
  }
  updateMerge(mergeKey(m.slug, m.pr), { status: "merged" });
  saveKinds(gh, m);
  notifyMerge(gh, m, { kind: "merged", key: `${m.slug}#${m.pr}:merged` });
  if (left && left.headRefOid !== m.head) {
    return noteInLedger(m, `PR #${m.pr} (${m.slug}) merged at ${left.headRefOid.slice(0, 7)}, but only ` +
      `${m.head.slice(0, 7)} was reviewed: check the later commits.`);
  }
  console.log(`PR #${m.pr} (${m.slug}) merged`);
}

function actionsDisabledReason(gh, slug, cwd) {
  const r = ghCall(gh, ["api", `repos/${slug}/actions/permissions`], slug, cwd ? { cwd } : {});
  const fix = `enable Actions at https://github.com/${slug}/actions`;
  if (!r.ok) {
    return /actions (?:has been|is) disabled/i.test(r.err) ? `Actions is disabled for ${slug}: ${fix}` : null;
  }
  try {
    return JSON.parse(r.out)?.enabled === false ? `Actions is disabled for ${slug}: ${fix}` : null;
  } catch (err) {
    console.log(`could not parse actions/permissions for ${slug}: ${err.message}`);
    return null;
  }
}

function ciState(gh, m, pr, ctx) {
  const rollup = pr.statusCheckRollup || [];
  const checks = checkResults(rollup);
  if (checks.failed.length) {
    return { failed: checks.failed, pending: checks.pending, ready: false, escalate: null };
  }
  const unseen = ctx.required.filter((n) => !checks.passed.includes(n));
  const waiting = [...new Set([...checks.pending, ...unseen])];
  const hasChecks = rollup.length > 0;
  const graceOver = Date.now() - Date.parse(m.armedAt) >= MERGE.grace_seconds * 1000;
  if (!hasChecks || unseen.length > 0) {
    const disabled = actionsDisabledReason(gh, m.slug, m.repo);
    if (disabled) return { failed: [], pending: [], ready: false, escalate: disabled };
  }
  if (!hasChecks && graceOver) {
    return {
      failed: [],
      pending: [],
      ready: false,
      escalate: `no check runs appeared on the PR after ${MERGE.grace_seconds}s: enable Actions at https://github.com/${m.slug}/actions`,
    };
  }
  return { failed: [], pending: waiting, ready: graceOver && hasChecks && !waiting.length, escalate: null };
}

function watchFinished(gh, m, ctx) {
  const ghOpts = { cwd: m.repo };
  const pr = gh.json(["pr", "view", String(m.pr), "-R", m.slug, "--json", MERGE_VIEW_FIELDS], m.slug, ghOpts);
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
  const holds = activeHolds(gh, { slug: m.slug, pr: m.pr, branches: [pr.headRefName] }, m.repo);
  if (holds.length) return stopForHold(gh, m, holds, { expired, armed: Boolean(pr.autoMergeRequest) });
  ctx.required ??= requiredChecks(gh, m.slug, pr.baseRefName, m.repo);
  const ci = ciState(gh, m, pr, ctx);
  if (ci.failed.length) return reportUnmerged(gh, m, `CI is red (${ci.failed.join(", ")})`), true;
  if (ci.escalate) return reportUnmerged(gh, m, ci.escalate), true;
  let refused = "";
  if (ci.ready && m.mode === "watch") {
    const r = ghCall(gh, ["pr", "merge", String(m.pr), "-R", m.slug, "--squash", "--delete-branch",
      "--match-head-commit", m.head], m.slug, ghOpts);
    if (r.ok) return finishMerged(gh, m, null), true;
    refused = r.err.split("\n")[0];
    console.log(`merge failed: ${refused}`);
  }
  if (!expired) return false;
  const left = ci.pending.length ? `still waiting for ${ci.pending.join(", ")}` : refused || "GitHub has not merged it";
  return reportUnmerged(gh, m, `timed out after ${MERGE.timeout_minutes} minutes, ${left}`), true;
}

export function mergeWatch(key, token) {
  const gh = makeGhHelper();
  const ctx = {};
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
