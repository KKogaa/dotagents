import { spawnSync } from "node:child_process";
import { MERGE_CLI, fleetWorker, parentArgs } from "./merge.mjs";
import { commit, firstLine, openPr, push, run } from "./finish-fallback.mjs";
import { nothingMade, parkedKey, reworkNamePrefix, reworkReason } from "./finish-step.mjs";
import { makeGhHelper } from "./git.mjs";
import { addNotice } from "./notices.mjs";
import { HandoffParked, rotate } from "./rotate.mjs";
import {
  NothingAvailable, agentAt, agentFor, autoAnswer, capture, nudgeStalledSubagentWait, oneLine, originSlug, readLookFacts, recordLook, runCleanup, sendContinue, workerAutonomy,
} from "./runtime.mjs";
import {
  appendLedger, quotaWaitText, readFinish, readWorkers, saveFinish, saveHandoff, targetOf, unconfirmedSource, workerLock,
} from "./state.mjs";
import * as workmux from "./workmux.mjs";

const NOBODY = "Nobody will answer you, so don't end your turn with a question or an offer.";
const REFUSED = "If a refused step stops you from finishing, don't retry it: write `Blocked: <why>` as the report's last line.";
const REPORT = "end with a message that starts with `Final report:`";

const askText = (facts) => (facts.planner || nothingMade(facts)
  ? `${NOBODY} Do what is left of your task, then ${REPORT}. ${REFUSED}`
  : `${NOBODY} Finish the work yourself: commit it, run the project's fast checks, push this branch to ${facts.git.pushTo}, ` +
    "open the PR, get the review and publish it on the PR for its current head commit (as a COMMENT, never approve, " +
    "with the `<!-- dotagents-review ... -->` marker for that commit and ending with `<sub>reviewed by the dotagents reviewer</sub>` " +
    `— a review only in chat does not count; if a review was already done, publish it), then ${REPORT}. ${REFUSED}`);

const reworkText = (facts) => `${reworkReason(facts)}. ${NOBODY} ${facts.pr.isDraft ? "Finish it and mark it ready" : "Fix it"}, ` +
  `run the project's fast checks, push, get the review again, then ${REPORT}. ${REFUSED}`;

/** With the login of the repo's owner: a worker on a PR is checked out with gh. */
const runWorkerCli = (w, args, how) =>
  run(() => fleetWorker(args, { cwd: w.repo, env: makeGhHelper().envFor(originSlug(w.repo)) }), how);

function spawnOnPr(w, agent, name, { pr }, prompt) {
  const args = ["spawn", agent, "--pr", String(pr.number), "--repo", w.repo, "--name", `${name}-${Date.now().toString(36)}`,
    "--codemaxxing", "--no-sync", "--json", ...parentArgs(w.parent), "--prompt", prompt];
  const r = runWorkerCli(w, args, `starting a ${agent}`);
  return r.ok ? { ok: true, note: `started ${JSON.parse(r.out).worker}` } : r;
}

function tell(w, text) {
  const failed = sendContinue(w, text, { answer: autoAnswer });
  return failed ? { ok: false, note: failed.outcome } : { ok: true, note: "told the worker" };
}

function cleanUp(w, opts = {}) {
  const item = runCleanup({ kill: true }, { worker: w, mode: "finished", ...opts })?.candidates[0];
  if (item?.action === "killed") return { ok: true, note: `removed the worker (${item.reason})` };
  return { ok: false, note: `kept the worker: ${item?.skipReasons.join("; ") || "cleanup did not take it"}` };
}

function answer(w) {
  const answered = autoAnswer(w, agentFor(w, workmux.status()), capture(w));
  return answered.answered ? { ok: true, note: "answered with the recommended option" } : { ok: false, park: true, note: answered.outcome };
}

function rework(w, facts) {
  if (facts.turn !== "gone") return tell(w, reworkText(facts));
  return spawnOnPr(w, "developer", reworkNamePrefix(facts.pr.number), facts, reworkText(facts));
}

const review = (w, facts) => spawnOnPr(w, "reviewer", `review-pr-${facts.pr.number}`, facts,
  `Review PR #${facts.pr.number} and publish the review and inline finding comments on the PR (already confirmed by the user; do not approve or request changes).`);

/** The handoff takes the worker's lock itself, and closes the old worker. */
function handoff(w, facts, { unlock }) {
  unlock();
  const r = runWorkerCli(w, ["handoff", targetOf(w), "--agent", "hard", "--why", "stuck", "--spawn", "--json"], "the handoff");
  return r.ok ? { ok: true, note: "handed off to hard" } : r;
}

function rotateWorker(w, facts, why) {
  const { stoppedUntil, session } = facts.wait ?? {};
  try {
    const { spawned, old } = rotate(w, { spawn: true, codemaxxing: true, why, stoppedUntil, session });
    return old?.kept ? { ok: false, note: `handed off to ${spawned}, but the old worker is kept: ${old.kept}` } : { ok: true, note: `handed off to ${spawned}` };
  } catch (e) {
    if (e instanceof HandoffParked) return { ok: false, park: !e.mayRetry, note: e.message };
    if (!(e instanceof NothingAvailable)) throw e;
    const wait = { until: e.resetsAt, stoppedUntil: e.stoppedUntil, session: workmux.sessionOf(agentFor(w, workmux.status())?.pane_id) ?? session };
    return { ok: false, wait, started: e.started, note: `${quotaWaitText(wait)}: ${e.message}` };
  }
}

function merge(w, { pr }) {
  const r = run(() => spawnSync(process.execPath, [MERGE_CLI, String(pr.number), "--head", pr.head], { cwd: w.repo, encoding: "utf8" }), "fleet-merge");
  return r.ok ? { ok: true, note: `${firstLine(r.out)}; ${cleanUp(w).note}` } : r;
}

function finishOwner(w, facts, { finishOther }) {
  const owner = finishOther(readWorkers()[facts.owner]);
  const did = `${facts.owner}: ${owner.step} (${owner.note ?? owner.why})`;
  if (owner.failed || owner.state === "busy") return { ok: false, busy: !owner.failed, note: did };
  const { ok, note } = cleanUp(w, { owned: true });
  return { ok, note: `${did}; ${note}` };
}

const ACTIONS = {
  continue: (w) => tell(w),
  ask: (w, facts) => tell(w, askText(facts)),
  answer,
  commit,
  push,
  "open-pr": openPr,
  rework,
  review,
  handoff,
  rotate: (w, facts) => rotateWorker(w, facts, "quota"),
  resume: (w, facts) => rotateWorker(w, facts),
  merge,
  cleanup: cleanUp,
  stop: cleanUp,
  "finish-owner": finishOwner,
};

const ledger = (w, text, max = 400) => appendLedger(w.repo, `finish: ${targetOf(w)} ${oneLine(text, max)}`);

const UNCONFIRMED = "the handoff that started it is not confirmed yet";

const confirmHandoffNothingReruns = (source) =>
  saveHandoff(source, (e) => (e?.step === "starting" && !e.closes ? { ...e, step: "confirmed" } : e));

function holdForHandoff(target) {
  const source = unconfirmedSource(target);
  if (!source) return null;
  const release = workerLock(source);
  if (!release) return UNCONFIRMED;
  try {
    return confirmHandoffNothingReruns(source)?.step === "starting" ? UNCONFIRMED : null;
  } finally {
    release();
  }
}

function logHeld(w, head) {
  if (readFinish(targetOf(w), head).held) return;
  saveFinish(targetOf(w), head, (entry) => ({ ...entry, held: true }));
  appendLedger(w.repo, `finish: ${targetOf(w)} held: ${UNCONFIRMED}`);
}

/** The facts took a while to read: what makes the step wrong is read again right before it. */
function changedSince(w, facts, head) {
  const held = facts.turn === "limit" ? holdForHandoff(targetOf(w)) : null;
  if (held) {
    logHeld(w, head);
    return held;
  }
  if (readFinish(targetOf(w), head).parked) return "it was parked while the facts were read";
  if (workerAutonomy(w) !== "codemaxxing") return "codemaxxing was turned off";
  const agents = workmux.status();
  if (!agents) return "workmux could not say what it is doing";
  const agent = agentFor(w, agents);
  if (facts.turn === "gone" && agent) return "its agent is back";
  if (agentAt(agent) !== facts.turnId) return "its turn changed while the facts were read";
  return readLookFacts(w, agent, agent && capture(w)) ? "it waits for the human to approve the look" : null;
}

const noticePr = (w, pr) => {
  const number = pr === null ? null : (pr?.number ?? w.pr);
  const slug = number ? originSlug(w.repo) : null;
  return slug ? { slug, number } : null;
};

function park(w, next, head, pr) {
  const parked = { why: next.why, head };
  parked.logged = parkedKey(parked);
  saveFinish(targetOf(w), head, (entry) => ({ ...entry, parked }));
  ledger(w, `parked: ${next.why}`);
  const ref = noticePr(w, pr);
  if (next.state === "PR closed" && ref) {
    addNotice(w, { kind: "closed", pr: ref, reason: next.why, key: `${ref.slug}#${ref.number}:closed` });
  } else {
    addNotice(w, { kind: "parked", pr: ref, reason: next.why, key: `${w.runId ?? targetOf(w)}\n${head ?? ""}\n${next.why}\n${Date.now()}` });
  }
  return { ...next, step: "park", taken: true };
}

function nudgeSubagent(w, next) {
  const nudged = () => readWorkers()[targetOf(w)]?.subagentNudgedTurn;
  const before = nudged();
  const failed = nudgeStalledSubagentWait(w, agentFor(w, workmux.status()), { answer: autoAnswer });
  if (failed) return { ...next, taken: false, failed: true, note: failed.outcome };
  if (nudged() === before) return { ...next, taken: false };
  ledger(w, "asked it to collect a subagent's result");
  return { ...next, taken: true, note: "asked it to collect the subagent's result" };
}

function attempt(action, ...args) {
  try {
    return action(...args);
  } catch (e) {
    return { ok: false, note: e.message };
  }
}

const giveBack = (entry, step) => ({ ...entry, turnId: null, tries: { ...entry.tries, [step]: entry.tries[step] - 1 }, actions: entry.actions - 1 });

function waitForReset(w, next, { wait, started, note }, { turnId, wait: before }, head) {
  saveFinish(targetOf(w), head, (entry) => ({
    ...(started ? { ...entry, turnId: null } : giveBack(entry, next.step)), wait: { ...wait, turnId: before?.turnId ?? turnId },
  }));
  if (started || !before || before.until !== wait.until) {
    ledger(w, note, 1000);
    addNotice(w, { kind: "limit", pr: noticePr(w), reason: note, key: `${w.runId ?? targetOf(w)}\n${wait.until ?? ""}` });
  }
  return { ...next, taken: false, note };
}

export function takeStep(w, next, facts, ctx) {
  const { step, why } = next;
  if (facts.look) recordLook(w, facts.look);
  if (step === "none" && (facts.look || facts.turn !== "subagent")) return { ...next, taken: false };
  const changed = changedSince(w, facts, ctx.head);
  if (changed) return { ...next, step: "none", why: changed, taken: false };
  if (facts.turn === "subagent") return nudgeSubagent(w, next);
  if (step === "park") return park(w, next, ctx.head, facts.pr);
  const target = targetOf(w);
  saveFinish(target, ctx.head, (entry) => ({
    ...entry, turnId: facts.turnId, step, tries: { ...entry.tries, [step]: (entry.tries[step] ?? 0) + 1 }, actions: entry.actions + 1,
  }));
  const done = attempt(ACTIONS[step], w, facts, ctx);
  if (done.park) return park(w, { ...next, why: done.note }, ctx.head, facts.pr);
  if (done.wait) return waitForReset(w, next, done, facts, ctx.head);
  ledger(w, `${step}: ${why}; ${done.note}`);
  if (done.ok) return { ...next, taken: true, note: done.note };
  if (done.busy) {
    saveFinish(target, ctx.head, (entry) => giveBack(entry, step));
    return { ...next, taken: false, note: done.note };
  }
  saveFinish(target, ctx.head, (entry) => ({ ...entry, turnId: null }));
  return { ...next, taken: false, failed: true, note: done.note };
}
