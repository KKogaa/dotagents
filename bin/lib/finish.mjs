import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { die } from "./cli.mjs";
import { CONFIG } from "./config.mjs";
import { takeStep } from "./finish-act.mjs";
import { isRotation, nextStep, outOfScope, parkedKey, reworkNamePrefix, turnIsOver, withLimits } from "./finish-step.mjs";
import {
  DEFAULT_BASE_BRANCHES, checkResults, gitTry, inspectWorktree, isInPr, isPersonalSlug, makeGhHelper, resolvePrForWorker, uncommittedPaths,
} from "./git.mjs";
import { describeHold, holdsOn, isLookHold } from "./holds.mjs";
import { deliverNotices } from "./notices-deliver.mjs";
import { addNotice, MODES } from "./notices.mjs";
import { isRunningFooter, openHumanPrompt } from "./panes.mjs";
import { reviewOnHead } from "./reviews.mjs";
import { rotationLimit } from "./rotate.mjs";
import {
  agentAt, agentFor, capture, defaultBase, headOf, originDefault, originSlug, originalBase, quotaMenuOpen, pendingLook, readLookFacts, readTurn, reportedBlock, reportsFinished, resolveWorktreeOwner, squashMatchesBase, workerAutonomy,
} from "./runtime.mjs";
import {
  appendFinishLog, branchesOf, handedOffTo, isAhead, mergeArmed, quotaWait, quotaWaitText, readFinish, readWorkers, saveFinish, sleep, targetOf, unfinishedHandoff, workerLock,
} from "./state.mjs";
import * as workmux from "./workmux.mjs";

const SETTLE_MS = CONFIG.finish.settle_seconds * 1000;
const LIMITS = { maxTries: CONFIG.finish.max_tries, maxActions: CONFIG.finish.max_actions, maxReviewRounds: CONFIG.finish.max_review_rounds };

const isBusy = (w, agent, text) => !openHumanPrompt(text, w.harness) && !quotaMenuOpen(w, text) && (agent.status === "working" || isRunningFooter(text));

function turnOf(w, agent, text) {
  const settled = readTurn(w, agent, text);
  if (settled.code === 2) return !openHumanPrompt(text, w.harness) && readLookFacts(w, agent, text)?.released ? "ended" : "gate";
  if (settled.code === 4) return "limit";
  if (settled.code === 7) return "rate-limited";
  if (settled.code === 6) return "gone";
  if (settled.subagent) return "subagent";
  if (settled.backgroundTask) return "background";
  return settled.done ? "ended" : "working";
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
    look: pendingLook(w, agent, text),
  };
}

const isAncestor = (worktree, older, newer) => gitTry(worktree, ["merge-base", "--is-ancestor", older, newer]) !== null;

function remoteBranchHead(worktree, branch) {
  const out = gitTry(worktree, ["ls-remote", "origin", `refs/heads/${branch}`], { GIT_TERMINAL_PROMPT: "0" });
  return out === null ? { read: false } : { read: true, oid: out.split(/\s/)[0] || null };
}

const isDefaultBranch = (w, branch, base) => DEFAULT_BASE_BRANCHES.has(branch) || branch === base || branch === originDefault(w.repo);

function readWorktree(w) {
  const base = String(originalBase(w) || defaultBase(w.repo)).replace(/^origin\//, "");
  const { branch, headOid: head, commitsAhead: ahead, baseRef } = inspectWorktree(w.path, base);
  if (!head || ahead === null) return { unreadable: "git could not compare its branch with the base" };
  try {
    const { files, untracked } = uncommittedPaths(w.path, { throwOnError: true });
    return {
      git: { branch, base: baseRef === "origin/HEAD" ? defaultBase(w.repo) : base, baseRef, isDefault: isDefaultBranch(w, branch, base), head, tracked: files.filter((f) => !untracked.includes(f)), untracked, ahead },
    };
  } catch (e) {
    return { unreadable: e.message };
  }
}

function readRemote(w, { branch, base, head, ahead }, pr) {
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
    pushesToDefault: isDefaultBranch(w, pushTo, base),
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

const mayNeedStep = (w) => isCurrent(w) || (!w.pruned && Boolean(unfinishedHandoff(targetOf(w))));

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

function lookOnPr(holds) {
  const hold = holds.find(isLookHold);
  return hold ? { look: { question: null, hold, isNew: false } } : {};
}

function readPrFacts(w, slug, gh, pr, { head, baseRef, agents }) {
  const { number, state, isDraft, headRefOid, headRefName, mergeable } = pr;
  const isStartedToFinish = (other) => other.pr === number && other.name.startsWith(reworkNamePrefix(number));
  const startedToFinish = isStartedToFinish(w);
  const { active } = holdsOn(gh, { slug, pr: number, branches: [headRefName, ...branchesOf(w)] }, w.repo);
  const onIt = writersOf(w, pr).find((other) => targetOf(other) !== targetOf(w) &&
    (agentFor(other, agents) || (isDraft && !startedToFinish && isStartedToFinish(other))));
  return {
    onIt: onIt ? targetOf(onIt) : null,
    startedToFinish,
    pr: {
      number, state, isDraft, fork: Boolean(pr.isCrossRepository), autoMerge: Boolean(pr.autoMergeRequest), head: headRefOid, mergeable, checks: checksOf(pr),
      hasHead: isInPr(pr, head) || (state === "MERGED" && squashMatchesBase(w.path, baseRef, pr.mergeCommit?.oid)),
    },
    review: { ...reviewOnHead(pr), reviewerLive: reviewerIsLive(w, pr, agents) },
    holds: active.map(describeHold),
    ...lookOnPr(active),
    armed: mergeArmed(slug, pr),
  };
}

function readWorkFacts(w, slug) {
  const { unreadable, git } = readWorktree(w);
  if (unreadable) return { unreadable };
  const found = readPr(w, slug, w.pushTo ?? git.branch);
  if (found.unreadable) return { git, unreadable: found.unreadable };
  const { gh, pr } = found;
  const remote = readRemote(w, git, pr);
  if (remote.unreadable) return { git, unreadable: remote.unreadable };
  const agents = workmux.status();
  if (!agents) return { git, unreadable: "workmux could not say whether a reviewer is running" };
  return { git: { ...git, ...remote }, ...(pr ? readPrFacts(w, slug, gh, pr, { head: git.head, baseRef: git.baseRef, agents }) : { pr: null }) };
}

function readLimitFacts(w, savedWait) {
  const seen = readTurnFacts(w);
  const wait = quotaWait(savedWait, seen.turnId);
  if (!wait && seen.turn !== "limit") return seen;
  return { ...seen, turn: "limit", rotationLimit: rotationLimit(w), ...(wait ? { wait } : {}), ...(isAhead(wait?.until) ? { waiting: quotaWaitText(wait) } : {}) };
}

const realPath = (p) => (fs.existsSync(p) ? fs.realpathSync(p) : p);

function excludedWorktrees() {
  const { exclude } = CONFIG.finish;
  if (!Array.isArray(exclude) || !exclude.every((p) => typeof p === "string")) die("finish.exclude is not an array of worktree paths: nothing done");
  return exclude.map((p) => realPath(path.resolve(p.replace(/^~(?=$|\/)/, () => os.homedir()))));
}

const isExcluded = (w) => Boolean(w.path) && excludedWorktrees().includes(realPath(w.path));

export function readFacts(w, { tries = {}, parked = null, wait = null } = {}) {
  if (isExcluded(w)) return { excluded: true };
  const resume = unfinishedHandoff(targetOf(w));
  const known = {
    autonomy: workerAutonomy(w), recorded: Boolean(readWorkers()[targetOf(w)]), pruned: Boolean(w.pruned),
    handedOffTo: resume ? null : handedOffTo(targetOf(w)),
    worktree: Boolean(w.path) && fs.existsSync(w.path), role: w.role, planner: w.agent === "planner", tries, parked, look: pendingLook(w),
  };
  if (outOfScope(known) || parked || known.look) return known;
  if (resume) return { ...known, resume, turnId: agentAt(agentFor(w, workmux.status())) };
  const facts = { ...known, ...readLimitFacts(w, wait) };
  if (facts.look || !turnIsOver(facts) || facts.blocked) return facts;
  const slug = originSlug(w.repo);
  if (!slug) return { ...facts, unreadable: "its repo has no GitHub origin" };
  return { ...facts, personal: isPersonalSlug(slug), ...(isReviewer(w) ? readReviewerFacts(w, slug) : readWorkFacts(w, slug)) };
}

function runFinish(w, { dryRun, retry, trigger, rotate, unlock }) {
  if (isExcluded(w)) {
    const facts = readFacts(w);
    return { ...nextStep(facts, LIMITS), taken: false, facts };
  }
  const target = targetOf(w);
  const head = headOf(w);
  if (retry && !dryRun) saveFinish(target, head, () => null);
  const saved = readFinish(target, head, retry ? {} : undefined);
  const facts = readFacts(w, saved);
  const next = withLimits(nextStep(facts, LIMITS), facts.turnId, saved, LIMITS);
  if (isRotation(next) && rotate === "off") return { ...next, step: "none", why: "finish.rotate is off", taken: false, facts };
  if (dryRun || (isRotation(next) && rotate !== "on")) return { ...next, dryRun: true, taken: false, facts };
  const result = { ...takeStep(w, next, facts, { head, unlock, finishOther: (other) => finishWorker(other, { trigger, rotate }) }), facts };
  if (result.state === "held" && facts.pr) {
    const slug = originSlug(w.repo);
    const human = (facts.holds ?? []).filter((h) => h.includes(" held until the human releases it: "));
    if (slug && human.length) {
      const hold = human.join("; ");
      addNotice(w, { kind: "held", pr: { slug, number: facts.pr.number }, reason: hold, key: `${slug}#${facts.pr.number}:${facts.pr.head}:${hold}` });
    }
  }
  return result;
}

const BUSY = { state: "busy", step: "none", why: "another fleet-worker command is on it", taken: false };

const isUnchangedParked = (result) =>
  result.state === "parked" && Boolean(result.facts?.parked?.logged) && result.facts.parked.logged === parkedKey(result.facts.parked);

function skipParkedLog(target, result, dryRun) {
  if (result.state !== "parked") return false;
  const key = parkedKey(result.facts?.parked);
  if (!key) return false;
  if (result.facts.parked.logged === key) return true;
  if (!dryRun) {
    saveFinish(target, result.facts.parked.head, (entry) => (
      entry.parked && parkedKey(entry.parked) === key ? { ...entry, parked: { ...entry.parked, logged: key } } : entry
    ));
  }
  return false;
}

export function finishWorker(w, { dryRun = false, retry = false, trigger = "typed", turn, rotate = "on" } = {}) {
  const worker = targetOf(w);
  const unlock = dryRun ? null : workerLock(worker);
  try {
    const result = { worker, trigger, turn, dryRun, ...(dryRun || unlock ? runFinish(w, { dryRun, retry, trigger, rotate, unlock }) : BUSY) };
    if (!skipParkedLog(worker, result, dryRun)) appendFinishLog(result);
    return result;
  } finally {
    unlock?.();
  }
}

const shown = (value) => (typeof value === "string" ? value : JSON.stringify(value));

function automaticMode(name) {
  const mode = CONFIG.finish[name];
  return MODES.includes(mode) ? mode : die(`finish.${name} "${mode}" is not off, dry-run or on: nothing done`);
}

function finishUnasked(w, how) {
  try {
    return finishWorker(w, how);
  } catch (e) {
    const result = { worker: targetOf(w), ...how, state: "error", step: "none", why: e.message, taken: false, failed: true };
    appendFinishLog(result);
    return result;
  }
}

/** workmux's on_turn_end names the agent only by its pane and its folder. */
function hookedWorkers(folder) {
  const dir = realPath(folder);
  return Object.values(readWorkers()).filter((w) => mayNeedStep(w) && w.path && `${dir}${path.sep}`.startsWith(`${realPath(w.path)}${path.sep}`));
}

function finishHooked(how) {
  const { WORKMUX_WORKTREE: folder, WORKMUX_TURN: turn } = process.env;
  if (!folder) die("finish --hook is for workmux's on_turn_end, which sets WORKMUX_WORKTREE");
  return hookedWorkers(folder).map((w) => finishUnasked(w, { ...how, trigger: "hook", turn }));
}

function sweep(how) {
  const trigger = "sweep";
  if (!workmux.status()) {
    const result = { worker: null, trigger, dryRun: how.dryRun, state: "unreadable", step: "none", why: "workmux could not say what its agents are doing, so every worker would look gone", taken: false };
    appendFinishLog(result);
    return [result];
  }
  return Object.keys(readWorkers()).flatMap((target) => {
    const w = readWorkers()[target];
    return w && mayNeedStep(w) && fs.existsSync(w.path ?? "") && workerAutonomy(w) === "codemaxxing" ? [finishUnasked(w, { ...how, trigger })] : [];
  });
}

function deliverAfterwards(orchestrator) {
  try {
    deliverNotices(orchestrator);
  } catch (e) {
    console.error(`warning: notices not delivered: ${e.message}`);
  }
}

function finishAutomatic(opts) {
  if (opts.retry) die("--retry needs a worker name");
  const mode = automaticMode("mode");
  const how = { rotate: automaticMode("rotate"), dryRun: mode === "dry-run" || Boolean(opts["dry-run"]) };
  const orchestrator = opts.hook ? process.env.WORKMUX_ORCHESTRATOR : undefined;
  const results = mode === "off" || orchestrator ? [] : (opts.hook ? finishHooked : sweep)(how);
  if (opts.json) console.log(JSON.stringify(results, null, 2));
  else results.filter((result) => !isUnchangedParked(result)).forEach((result) => console.log(asLine(result)));
  if (!opts["dry-run"]) deliverAfterwards(orchestrator);
  if (results.some((result) => result.failed)) process.exit(1);
}

export function finishCmd(sel, opts) {
  excludedWorktrees();
  if ([sel, opts.hook, opts.all].filter(Boolean).length !== 1) die("finish needs one of: a worker name, --hook, --all");
  if (!sel) return finishAutomatic(opts);
  const result = finishWorker(resolveWorktreeOwner(sel), { dryRun: Boolean(opts["dry-run"]), retry: Boolean(opts.retry) });
  console.log(opts.json ? JSON.stringify(result, null, 2) : asText(result));
  if (result.failed) process.exit(1);
}

const outcomeOf = ({ dryRun, taken }) => (dryRun ? "dry run, not taken" : taken ? "taken" : "not taken");

const asLine = (result) => `finish ${result.worker ?? "--all"}: ${result.state}: ${result.step} (${outcomeOf(result)}): ${result.note ?? result.why}`;

function asText({ worker, dryRun, state, step, why, taken, note, facts = {} }) {
  return [
    worker, `state: ${state}`, `step: ${step} (${outcomeOf({ dryRun, taken })})`, `why: ${why}`, ...(note ? [`note: ${note}`] : []), "facts:",
    ...Object.entries(facts).filter(([, value]) => value !== undefined).map(([name, value]) => `  ${name}: ${shown(value)}`),
  ].join("\n");
}
