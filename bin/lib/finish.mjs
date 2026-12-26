import fs from "node:fs";
import { CONFIG } from "./config.mjs";
import { takeStep } from "./finish-act.mjs";
import { nextStep, outOfScope, turnIsOver, withLimits } from "./finish-step.mjs";
import {
  DEFAULT_BASE_BRANCHES, checkResults, gitTry, inspectWorktree, isInPr, isPersonalSlug, makeGhHelper, resolvePrForWorker, uncommittedPaths,
} from "./git.mjs";
import { describeHold, holdsOn } from "./holds.mjs";
import { isRunningFooter, openHumanPrompt } from "./panes.mjs";
import { reviewOnHead } from "./reviews.mjs";
import {
  agentAt, agentFor, capture, defaultBase, headOf, originSlug, originalBase, quotaMenuOpen, readTurn, reportedBlock, reportsFinished, resolveWorker, squashMatchesBase, workerAutonomy,
} from "./runtime.mjs";
import {
  appendFinishLog, branchesOf, handedOffTo, mergeArmed, readFinish, readWorkers, saveFinish, sleep, targetOf, workerLock,
} from "./state.mjs";
import * as workmux from "./workmux.mjs";

const SETTLE_MS = CONFIG.finish.settle_seconds * 1000;
const LIMITS = { maxTries: CONFIG.finish.max_tries, maxActions: CONFIG.finish.max_actions, maxReviewRounds: CONFIG.finish.max_review_rounds };

const isBusy = (w, agent, text) => !openHumanPrompt(text, w.harness) && !quotaMenuOpen(w, text) && (agent.status === "working" || isRunningFooter(text));

function turnOf(w, agent, text) {
  const settled = readTurn(w, agent, text);
  if (settled.code === 2) return "gate";
  if (settled.code === 4) return "limit";
  if (settled.code === 7) return "rate-limited";
  if (settled.code === 6) return "gone";
  if (settled.subagent) return "subagent";
  if (settled.backgroundTask) return "background";
  if (!settled.done) return "working";
  return agent.status === "check" ? "limit" : "ended";
}

/** agy shows done for a moment when it yields to a subagent. */
function readTurnFacts(w) {
  const look = () => {
    const agents = workmux.status();
    return agents && { agent: agentFor(w, agents), text: capture(w) };
  };
  const unreadable = (seen) => !seen || (seen.agent && seen.text === null);
  const first = look();
  if (unreadable(first)) return { turn: "unreadable" };
  if (first.agent && isBusy(w, first.agent, first.text)) return { turn: "working" };
  sleep(SETTLE_MS);
  const second = look();
  if (unreadable(second)) return { turn: "unreadable" };
  const { agent, text } = second;
  const moved = agent?.status !== first.agent?.status || agentAt(agent) !== agentAt(first.agent);
  if (moved || (agent && isBusy(w, agent, text))) return { turn: "working" };
  return {
    turn: turnOf(w, agent, text),
    turnId: agentAt(agent),
    reported: reportsFinished(w, agent, text),
    blocked: reportedBlock(w, agent, text),
  };
}

const isAncestor = (worktree, older, newer) => gitTry(worktree, ["merge-base", "--is-ancestor", older, newer]) !== null;

function remoteBranchHead(worktree, branch) {
  const out = gitTry(worktree, ["ls-remote", "origin", `refs/heads/${branch}`], { GIT_TERMINAL_PROMPT: "0" });
  return out === null ? { read: false } : { read: true, oid: out.split(/\s/)[0] || null };
}

function readWorktree(w) {
  const base = String(originalBase(w) || defaultBase(w.repo)).replace(/^origin\//, "");
  const { branch, headOid: head, commitsAhead: ahead, baseRef } = inspectWorktree(w.path, base);
  if (!head || ahead === null) return { unreadable: "git could not compare its branch with the base" };
  try {
    const { files, untracked } = uncommittedPaths(w.path, { throwOnError: true });
    return {
      baseRef,
      git: { branch, isDefault: DEFAULT_BASE_BRANCHES.has(branch) || branch === base, head, tracked: files.filter((f) => !untracked.includes(f)), untracked, ahead },
    };
  } catch (e) {
    return { unreadable: e.message };
  }
}

function readRemote(w, { branch, head, ahead }, pr) {
  const isItsPr = Boolean(w.pr) && w.pr === pr?.number;
  const pushTo = isItsPr ? pr.headRefName : w.pushTo ?? branch;
  const remote = branch ? remoteBranchHead(w.path, pushTo) : { read: true, oid: null };
  if (!remote.read) return { unreadable: "origin could not be read" };
  const { oid } = remote;
  const behind = Boolean(oid) && ((pr?.headRefOid === oid && isInPr(pr, head)) || isAncestor(w.path, head, oid));
  if (pr?.state === "OPEN" && ![head, oid].includes(pr.headRefOid)) return { unreadable: `#${pr.number} is not on the commit origin's ${pushTo} is on` };
  if (oid && !behind && gitTry(w.path, ["cat-file", "-e", `${oid}^{commit}`]) === null) {
    return { unreadable: `origin's ${pushTo} has commits that are not fetched` };
  }
  return {
    pushTo,
    ownBranch: branch === w.branch || (isItsPr && branch === pr.headRefName),
    remoteHead: oid,
    unpushed: ahead > 0 && !behind && oid !== head && !isInPr(pr, head),
    diverged: Boolean(oid) && !behind && !isAncestor(w.path, oid, head),
  };
}

function checksOf(pr) {
  const { failed, pending, passed } = checkResults(pr.statusCheckRollup);
  if (failed.length) return "red";
  if (pending.length) return "pending";
  return passed.length ? "green" : "none";
}

const isReviewer = (w) => w.role === "review";

const isCurrent = (w) => !w.pruned && !handedOffTo(targetOf(w));

/** A reviewer that just started has no status yet. */
function reviewerIsLive(w, pr, agents) {
  return Object.values(readWorkers()).some((other) => {
    const agent = agentFor(other, agents);
    return isReviewer(other) && isCurrent(other) && other.repo === w.repo && other.pr === pr.number && agent && !["done", "check"].includes(agent.status);
  });
}

/** The workers that write to this PR. A fork's branch can have the same name as ours. */
const writersOf = (w, pr) => Object.values(readWorkers()).filter((other) => !isReviewer(other) && isCurrent(other) && other.repo === w.repo &&
  (other.pr === pr.number || (!pr.isCrossRepository && branchesOf(other).includes(pr.headRefName))));

function readPr(w, slug, branch) {
  const gh = makeGhHelper();
  const pr = resolvePrForWorker(gh, slug, w, branch);
  return gh.failed() ? { unreadable: "GitHub could not be read" } : { gh, pr };
}

function readReviewerFacts(w, slug) {
  const { unreadable, pr } = readPr(w, slug, null);
  if (unreadable) return { unreadable };
  const owner = pr && writersOf(w, pr).at(-1);
  return { owner: owner ? targetOf(owner) : null };
}

function readPrFacts(w, slug, gh, pr, { head, baseRef, agents }) {
  const { number, state, isDraft, headRefOid, headRefName, mergeable } = pr;
  const { active } = holdsOn(gh, { slug, pr: number, branches: [headRefName, ...branchesOf(w)] }, w.repo);
  const onIt = writersOf(w, pr).find((other) => targetOf(other) !== targetOf(w) && agentFor(other, agents));
  return {
    onIt: onIt ? targetOf(onIt) : null,
    pr: {
      number, state, isDraft, head: headRefOid, mergeable, checks: checksOf(pr),
      hasHead: isInPr(pr, head) || (state === "MERGED" && squashMatchesBase(w.path, baseRef, pr.mergeCommit?.oid)),
    },
    review: { ...reviewOnHead(pr), reviewerLive: reviewerIsLive(w, pr, agents) },
    holds: active.map(describeHold),
    armed: mergeArmed(slug, pr),
  };
}

function readWorkFacts(w, slug) {
  const { unreadable, git, baseRef } = readWorktree(w);
  if (unreadable) return { unreadable };
  const found = readPr(w, slug, w.pushTo ?? git.branch);
  if (found.unreadable) return { git, unreadable: found.unreadable };
  const { gh, pr } = found;
  const remote = readRemote(w, git, pr);
  if (remote.unreadable) return { git, unreadable: remote.unreadable };
  const agents = workmux.status();
  if (!agents) return { git, unreadable: "workmux could not say whether a reviewer is running" };
  return { git: { ...git, ...remote }, ...(pr ? readPrFacts(w, slug, gh, pr, { head: git.head, baseRef, agents }) : { pr: null }) };
}

export function readFacts(w, { tries = {}, parked = null } = {}) {
  const known = {
    autonomy: workerAutonomy(w), recorded: Boolean(readWorkers()[targetOf(w)]), pruned: Boolean(w.pruned),
    handedOffTo: handedOffTo(targetOf(w)),
    worktree: Boolean(w.path) && fs.existsSync(w.path), role: w.role, planner: w.agent === "planner", tries, parked,
  };
  if (outOfScope(known) || parked) return known;
  const facts = { ...known, ...readTurnFacts(w) };
  if (!turnIsOver(facts) || facts.blocked) return facts;
  const slug = originSlug(w.repo);
  if (!slug) return { ...facts, unreadable: "its repo has no GitHub origin" };
  return { ...facts, personal: isPersonalSlug(slug), ...(isReviewer(w) ? readReviewerFacts(w, slug) : readWorkFacts(w, slug)) };
}

function runFinish(w, { dryRun, retry, unlock }) {
  const target = targetOf(w);
  const head = headOf(w);
  if (retry && !dryRun) saveFinish(target, head, () => null);
  const saved = readFinish(target, head, retry ? {} : undefined);
  const facts = readFacts(w, saved);
  const next = withLimits(nextStep(facts, LIMITS), facts.turnId, saved, LIMITS);
  if (dryRun) return { ...next, taken: false, facts };
  return { ...takeStep(w, next, facts, { head, unlock, finishOther: finishWorker }), facts };
}

const BUSY = { state: "busy", step: "none", why: "another fleet-worker command is on it", taken: false };

export function finishWorker(w, { dryRun = false, retry = false } = {}) {
  const worker = targetOf(w);
  const unlock = dryRun ? null : workerLock(worker);
  try {
    const result = { worker, dryRun, ...(dryRun || unlock ? runFinish(w, { dryRun, retry, unlock }) : BUSY) };
    appendFinishLog(result);
    return result;
  } finally {
    unlock?.();
  }
}

const shown = (value) => (typeof value === "string" ? value : JSON.stringify(value));

export function finishCmd(sel, opts) {
  const result = finishWorker(resolveWorker(sel), { dryRun: Boolean(opts["dry-run"]), retry: Boolean(opts.retry) });
  console.log(opts.json ? JSON.stringify(result, null, 2) : asText(result));
  if (result.failed) process.exit(1);
}

function asText({ worker, dryRun, state, step, why, taken, note, facts = {} }) {
  const outcome = dryRun ? "dry run, not taken" : taken ? "taken" : "not taken";
  return [
    worker, `state: ${state}`, `step: ${step} (${outcome})`, `why: ${why}`, ...(note ? [`note: ${note}`] : []), "facts:",
    ...Object.entries(facts).filter(([, value]) => value !== undefined).map(([name, value]) => `  ${name}: ${shown(value)}`),
  ].join("\n");
}
