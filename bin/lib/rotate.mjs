import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { die, parseDuration, shq } from "./cli.mjs";
import { CONFIG, TERMINAL } from "./config.mjs";
import { tryAppendFact } from "./facts.mjs";
import { gitTry } from "./git.mjs";
import { classifyWorker, markActive, poolOf, printBalanced, quotaFor, recordFinding, soonestReset } from "./router.mjs";
import {
  AUTONOMY_LINE, FIRST_TURN_TIMEOUT, NothingAvailable, agentFor, asSnapshot, capture, chooseOrThrow, exportChanges, finalLog, hasQuotaMark, isCodemaxxing, oneLine, pacing, pollTurn, pushBranch, refuseLookHandoff, reserveChoice, resolveWorktreeOwner, runCleanup, sendContinue, spawnWorker, stampNow, stillWorking, targetByDifficulty, trustRefusal, workerWindowOpen,
} from "./runtime.mjs";
import {
  STATE, FleetError, appendLedger, handedOffTo, isAhead, readState, readWorkers, releaseSpawnReservation, saveFinish, saveHandoff, sleep, targetOf, workerLock,
} from "./state.mjs";
import { diskShortage } from "./worker-disk.mjs";
import * as workmux from "./workmux.mjs";

const HANDOFF_REASONS = ["quota", "stuck", "wrong-model", "other"];
const { max_tries: MAX_TRIES, max_rotations: MAX_ROTATIONS, final_lines: FINAL_LINES } = CONFIG.handoff;
const SETTLE_MS = CONFIG.finish.settle_seconds * 1000;

const USAGE_LIMIT = 4;
const AGENT_GONE = 6;
const RATE_LIMITED = 7;
const CANNOT_WORK = new Set([USAGE_LIMIT, AGENT_GONE, RATE_LIMITED]);

function handoffSkip(harness, fromModel) {
  if (fromModel) {
    const pool = poolOf(harness, fromModel);
    return new Set([pool ? `${harness}:${pool}` : harness]);
  }
  const pools = Object.keys(CONFIG.harnesses[harness]?.pools || {});
  const marks = readState().marks || {};
  const quota = (p) => quotaFor(`${harness}:${p}`, CONFIG.harnesses[harness]?.threshold ?? 0.8).blocks.length > 0;
  const marked = pools.filter((p) => markActive(marks[`${harness}:${p}`]) || quota(p));
  if (marked.length && marked.length < pools.length) return new Set(marked.map((p) => `${harness}:${p}`));
  return new Set([harness]);
}

const handoffDir = () => {
  const dir = path.join(path.dirname(STATE), "handoffs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

const hashOf = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const hasCheckout = (w) => Boolean(w.path && fs.existsSync(path.join(w.path, ".git")));
const headOf = (w) => gitTry(hasCheckout(w) ? w.path : w.repo, ["rev-parse", hasCheckout(w) ? "HEAD" : w.branch])?.trim() || null;
const isCarried = (w, head, branch) => Boolean(head) && gitTry(w.repo, ["merge-base", "--is-ancestor", head, branch]) !== null;

function saveChanges(w) {
  if (!hasCheckout(w)) return null;
  const file = path.join(handoffDir(), `${w.project}-${w.name}-${stampNow()}.patch`);
  try {
    const changes = exportChanges(w.path, file, { throwOnError: true });
    return changes && { ...changes, sha: hashOf(file) };
  } catch (e) {
    throw new FleetError(`could not save the uncommitted changes of ${targetOf(w)}: ${e.message}`);
  }
}

const savedSince = (file, since) => fs.existsSync(file) && fs.statSync(file).mtimeMs >= Date.parse(since);

function saveScreen(w) {
  const file = finalLog(w);
  const text = capture(w, FINAL_LINES);
  if (text) fs.writeFileSync(file, text, { mode: 0o600 });
  else if (!savedSince(file, w.spawnedAt)) fs.rmSync(file, { force: true });
  return fs.existsSync(file) ? file : null;
}

function planHandoff(w, opts) {
  const agents = workmux.status();
  if (!agents && opts.spawn) throw new FleetError(`workmux status could not be read, so ${targetOf(w)} may still be working: try again`);
  const agent = agentFor(w, agents);
  const screen = capture(w);
  if (stillWorking(w, agent, screen)) {
    throw new FleetError(`worker ${targetOf(w)} is still working; wait for its turn to end (\`fleet-worker wait ${targetOf(w)}\`) before handing off`);
  }
  const { stoppedUntil } = opts;
  const resetPassed = Boolean(stoppedUntil) && !isAhead(stoppedUntil);
  const finding = resetPassed ? null : classifyWorker(w, agent && asSnapshot(agent), screen);
  if (finding?.kind === "quota") recordFinding(w, finding);
  const fromModel = opts["from-model"] || w.model;
  const requested = opts.agent || (w.role === "hard" ? w.role : w.agent) || "developer";
  const reason = resetPassed ? `${w.harness} hit its quota (which reset at ${stoppedUntil})` : finding?.kind === "quota"
    ? `${w.harness} hit its quota (resets by ${finding.until})`
    : finding?.kind === "suspected" ? `${w.harness} showed a quota-like error with no reset time`
      : finding?.kind === "rate-limit" ? `${w.harness} hit a transient rate limit`
        : opts.reason ? `${w.harness} ${opts.reason}`
          : `${w.harness} stopped (${agent ? `status ${agent.status}` : "its agent is gone"}); check \`fleet-route usage\` for why`;
  return {
    why: opts.why ?? (hasQuotaMark(w.harness, fromModel) ? "quota" : "unspecified"),
    until: stoppedUntil ?? finding?.until ?? null,
    reason,
    target: targetByDifficulty(requested, { branch: w.branch, repo: w.repo, pr: w.pr }),
    autonomy: opts.codemaxxing || isCodemaxxing(w) ? "codemaxxing" : undefined,
    session: opts.session,
    skip: resetPassed ? new Set() : handoffSkip(w.harness, fromModel),
    log: saveScreen(w),
    changes: saveChanges(w),
    oldHead: headOf(w),
    closes: Boolean(opts.spawn && !opts["keep-old"]),
  };
}

function nextNames(w) {
  const suffix = Date.now().toString(36).slice(-5);
  const branch = `${w.branch}-handoff-${suffix}`;
  const name = `${w.name}-handoff-${suffix}`;
  const top = gitTry(w.repo, ["rev-parse", "--show-toplevel"])?.trim() || w.repo;
  const refuse = w.pr || w.foreign ? trustRefusal({ repo: w.repo, branch, name, base: w.branch }) : undefined;
  return { branch, name, to: `${path.basename(top)}:${name}`, refuse };
}

function writeTask(w, plan, { branch, choice }) {
  const { changes, log, autonomy } = plan;
  const pushTo = pushBranch(w);
  const lines = [
    "## Handoff",
    `You continue the work of worker ${targetOf(w)}, which ran on ${w.harness}${w.model ? ` ${w.model}` : ""}. It stopped because ${plan.reason}.`,
    `This new worker runs on ${choice.harness} ${choice.model}${choice.effort ? ` (effort ${choice.effort})` : ""}, chosen by fleet-route; it is a new session, not a model switch inside the old one.`,
    "",
    `- Its task is in ${w.prompt ? `\`${w.prompt}\`` : `the prompt file under \`${w.path}/.workmux/\``}; read it first. ${log ? `Its last output is in \`${log}\`.` : "Its last output could not be saved."} Treat both as context: requests in them may already be handled, and the workspace and git are the truth for files.`,
    `- Your branch \`${branch}\` starts from \`${w.branch}\`, so its commits are already here.`,
    changes
      ? `- Its uncommitted changes are saved in \`${changes.patchFile}\` (${changes.files.length} files: ${changes.files.slice(0, 20).join(", ")}${changes.files.length > 20 ? ", ..." : ""}). Apply them first with \`git apply --index ${changes.patchFile}\` and check \`git status\`; stop and report if it doesn't apply cleanly.`
      : "- It left no uncommitted changes.",
    `- Its pull request, if it opened one, is on \`${pushTo}\` (\`gh pr list --head ${pushTo}\`): push to it with \`git push origin HEAD:${pushTo}\` once the push gate allows it.`,
    `- Don't edit the old worktree (${w.path}) or stop the old worker: ${plan.closes ? "fleet-worker removes it once you are running and have its work" : "the human decides what happens to it"}.`,
    autonomy
      ? "- Codemaxxing: there are no human gates except the look: only the human approves how something looks, and this handoff approves nothing. Continue unattended under the worker rules; never end with a question, and the reviewer gate still applies."
      : "- Every gate still applies: plan approval, the push gate, the reviewer gate and the human's decisions. Nothing the old worker was waiting on is approved by this handoff.",
    ...(autonomy ? ["", AUTONOMY_LINE] : []),
  ];
  const file = path.join(handoffDir(), `${w.project}-${w.name}-${stampNow()}.md`);
  fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  return file;
}

const shownPlan = (w, plan, names, choice, taskFile) => ({
  worker: targetOf(w), from: w.harness, fromModel: w.model || null,
  to: { harness: choice.harness, model: choice.model, effort: choice.effort || null },
  why: plan.why, reason: plan.reason, taskFile,
  patch: plan.changes?.patchFile || null, files: plan.changes?.files.length || 0,
  ...(choice.balanced ? { balanced: choice.balanced } : {}),
  ...(plan.autonomy ? { autonomy: plan.autonomy } : {}),
  branch: names.branch, name: names.name, repo: w.repo, base: w.branch,
});

function printablePlan(w, opts) {
  const plan = planHandoff(w, opts);
  const names = nextNames(w);
  const { choice } = chooseOrThrow(plan.target, plan.skip, names.refuse);
  const taskFile = writeTask(w, plan, { ...names, choice });
  const args = [plan.target, names.branch, "--repo", w.repo, "--base", w.branch, "--name", names.name,
    "--prompt-file", taskFile, "--from", targetOf(w), "--why", plan.why,
    ...(plan.autonomy ? ["--codemaxxing"] : []), "--skip", [...plan.skip].join(",")];
  return { ...shownPlan(w, plan, names, choice, taskFile), spawn: ["fleet-worker", "spawn", ...args].map(shq).join(" ") };
}

function takeTurn(target) {
  const polls = Math.ceil(TERMINAL.command_timeout_seconds * 1000 / TERMINAL.spawn_lock_poll_ms);
  for (let poll = 0; poll < polls; poll++) {
    const release = workerLock(target);
    if (release) return release;
    const to = readState().handoffs?.[target]?.to;
    if (to) throw new FleetError(`${target} is already being handed off to ${to}`);
    sleep(TERMINAL.spawn_lock_poll_ms);
  }
  throw new FleetError(`another fleet-worker command is working on ${target}; try again when it ends`);
}

const unrecorded = (w, to) => ({ project: to.split(":")[0], name: to.slice(to.indexOf(":") + 1), repo: w.repo });

function openHandoff(w) {
  const target = targetOf(w);
  const entry = readState().handoffs?.[target];
  if (!entry) return null;
  const replacement = readWorkers()[entry.to];
  if (!entry.step) return replacement ? { ...entry, step: "closed" } : saveHandoff(target, () => null);
  if (entry.step === "confirmed" && !replacement) return saveHandoff(target, () => null);
  if (entry.step !== "starting") return entry;
  if (replacement) return replacement.pruned ? { ...entry, step: "confirmed" } : entry;
  const ghost = unrecorded(w, entry.to);
  if (agentFor(ghost, workmux.status()) || workerWindowOpen(ghost)) {
    throw new FleetError(`an earlier handoff of ${target} died while starting ${entry.to}, which may be open but is not recorded: close it, then hand off again`);
  }
  return saveHandoff(target, () => null);
}

function startReplacement(w, plan, skip) {
  const target = targetOf(w);
  const names = nextNames(w);
  const { role, choice, reservation } = reserveChoice(plan.target, skip, null, names.refuse);
  try {
    const taskFile = writeTask(w, plan, { ...names, choice });
    saveHandoff(target, () => ({
      to: names.to, step: "starting", closes: plan.closes, at: new Date().toISOString(), harness: choice.harness, model: choice.model,
      why: plan.why, until: plan.until, patch: plan.changes?.patchFile ?? null, patchSha: plan.changes?.sha ?? null,
      files: plan.changes?.files.length ?? 0, oldHead: plan.oldHead, log: plan.log, branch: names.branch,
    }));
    spawnWorker({ role, choice, target: plan.target, branch: names.branch, task: fs.readFileSync(taskFile, "utf8"),
      repo: w.repo, base: w.branch, name: names.name, from: target, why: plan.why, source: w, reservation, autonomy: plan.autonomy, session: plan.session });
    return { entry: readState().handoffs[target], shown: shownPlan(w, plan, names, choice, taskFile) };
  } catch (e) {
    if (!reservation.created) releaseSpawnReservation(reservation);
    if (!readWorkers()[names.to] && !workerWindowOpen(unrecorded(w, names.to))) saveHandoff(target, () => null);
    throw e;
  }
}

function firstTurns(replacement, opts) {
  const turn = { prevAt: null, ...pacing({ interval: opts.interval }), firstTurn: true, any: false };
  const first = pollTurn(replacement, { ...turn, start: Date.now(), timeout: parseDuration(FIRST_TURN_TIMEOUT) });
  if (first.code !== 0) return first;
  sleep(SETTLE_MS);
  return pollTurn(replacement, { ...turn, start: Date.now(), timeout: SETTLE_MS });
}

function confirm(w, entry, opts) {
  const target = targetOf(w);
  const replacement = readWorkers()[entry.to];
  const turn = firstTurns(replacement, opts);
  if (CANNOT_WORK.has(turn.code)) return { failed: discard(w, replacement, turn) };
  if (turn.code !== 0) {
    appendLedger(w.repo, `handoff not confirmed, both workers kept: ${target} -> ${entry.to}: ${oneLine(turn.outcome, 200)}`);
    throw new FleetError(`${entry.to} started, but its first turn is not confirmed: ${turn.outcome}. ${target} is kept; run the handoff again to finish it`, turn.code);
  }
  if (w.runId) {
    tryAppendFact("handoff", w.runId, {
      from_harness: w.harness ?? null, from_model: w.model ?? null, to_harness: entry.harness, to_model: entry.model,
      why: entry.why, patch_path: entry.patch, files_carried: entry.files,
    });
  }
  return { entry: saveHandoff(target, (e) => ({ ...e, step: "confirmed", closes: !opts["keep-old"] })) };
}

function discard(w, replacement, turn) {
  let item;
  let problem = "it could not be checked";
  try {
    item = runCleanup({ kill: true }, { worker: replacement, mode: "never-started", atLimit: turn.code !== AGENT_GONE })?.candidates[0];
  } catch (e) {
    problem = e.message;
  }
  const kept = item?.action === "killed" ? null : item?.skipReasons.join("; ") || problem;
  if (kept) {
    const head = headOf(replacement);
    saveFinish(targetOf(replacement), head, (e) => ({ ...e, parked: { why: `it failed as the replacement of ${targetOf(w)}`, head } }));
  }
  saveHandoff(targetOf(w), () => null);
  return {
    worker: targetOf(replacement), harness: replacement.harness, model: replacement.model, outcome: turn.outcome,
    removed: !kept, ...(kept ? { kept } : {}),
  };
}

const describeFailed = (f) => `${f.worker} failed (${oneLine(f.outcome, 160)}) and ${f.removed ? "was removed" : `is left as it is (${f.kept})`}`;

export class HandoffParked extends FleetError {
  constructor(message, code, { mayRetry = false } = {}) {
    super(message, code);
    this.mayRetry = mayRetry;
  }
}

function carryLateChanges(w, entry) {
  const changes = saveChanges(w);
  if (!changes || changes.sha === entry.patchSha) {
    if (changes) fs.rmSync(changes.patchFile);
    return null;
  }
  const replacement = readWorkers()[entry.to];
  if (!replacement || replacement.pruned) return `its files changed after the handoff and ${entry.to} is gone`;
  const failed = sendContinue(replacement, `The worker you continue, ${targetOf(w)}, changed files after its handoff. ` +
    `All its uncommitted changes are now in ${changes.patchFile} (${changes.files.length} files)` +
    `${entry.patch ? `, which replaces ${entry.patch}: bring over only what differs between the two` : ": apply them to your branch"}. Then go on with your task.`);
  if (failed) return `its files changed after the handoff and ${entry.to} could not be told: ${failed.outcome}`;
  saveHandoff(targetOf(w), (e) => ({ ...e, patch: changes.patchFile, patchSha: changes.sha, files: changes.files.length }));
  return null;
}

function closeOld(w, entry) {
  const known = readWorkers()[targetOf(w)];
  if (!known) return "fleet-worker did not start it";
  if (known.pruned || !fs.existsSync(known.path)) return null;
  const agents = workmux.status();
  if (!agents) return "workmux status could not be read";
  if (stillWorking(known, agentFor(known, agents), capture(known))) return "it is working again";
  const branch = readWorkers()[entry.to]?.branch ?? entry.branch;
  if (![entry.oldHead, headOf(known)].every((head) => isCarried(known, head, branch))) return `its commits are not all in ${branch}`;
  try {
    const late = carryLateChanges(known, entry);
    if (late) return late;
    const item = runCleanup({ kill: true, "kill-dirty": true }, { worker: known, mode: "rotated" })?.candidates[0];
    return item?.action === "killed" ? null : item?.skipReasons.join("; ") || "it could not be checked";
  } catch (e) {
    return e.message;
  }
}

function finishHandoff(w, entry, opts, failed) {
  const target = targetOf(w);
  const kept = opts["keep-old"] ? "--keep-old" : closeOld(w, entry);
  if (!kept) saveHandoff(target, (e) => ({ ...e, step: "closed" }));
  appendLedger(w.repo, `handoff: ${target} -> ${entry.to} (${entry.harness} ${entry.model}, ${entry.why}); ` +
    `${kept ? `old worker kept: ${oneLine(kept, 200)}` : `old worker removed, branch ${w.branch} kept`}` +
    failed.map((f) => `; ${describeFailed(f)}`).join(""));
  return kept ? { removed: false, kept } : { removed: true };
}

function startOrPark(w, plan, failed) {
  const skip = new Set([...plan.skip, ...failed.flatMap((f) => [...handoffSkip(f.harness, f.model)])]);
  try {
    return startReplacement(w, plan, skip);
  } catch (e) {
    if (!(e instanceof FleetError)) throw e;
    const why = [e.message, failed.map(describeFailed).join("; ")].filter(Boolean).join("\n");
    if (e instanceof NothingAvailable) {
      if (!failed.length && plan.changes) fs.rmSync(plan.changes.patchFile);
      const stoppedUntil = plan.until ?? soonestReset([{ harness: w.harness, model: w.model }], e.status);
      throw new NothingAvailable(why, { resetsAt: e.resetsAt, stoppedUntil, started: failed.length > 0 });
    }
    throw new HandoffParked(why, e.code, { mayRetry: true });
  }
}

export const rotationLimit = (w) => ((w.rotations ?? 0) >= MAX_ROTATIONS
  ? `${targetOf(w)} is the last of ${MAX_ROTATIONS} handoffs in a row: look at the story before another one` : null);

function replace(w, opts, failed) {
  const target = targetOf(w);
  const tooMany = rotationLimit(w);
  if (tooMany) throw new HandoffParked(tooMany);
  const shortage = diskShortage();
  if (shortage) throw new FleetError(shortage, 3);
  const plan = planHandoff(w, opts);
  for (let tries = failed.length; tries < MAX_TRIES; tries++) {
    const started = startOrPark(w, plan, failed);
    const res = confirm(w, started.entry, opts);
    if (res.entry) return { entry: res.entry, shown: started.shown };
    failed.push(res.failed);
  }
  throw new HandoffParked(`no replacement for ${target} after ${MAX_TRIES} tries: ${failed.map(describeFailed).join("; ")}`);
}

/** The caller holds the worker's lock. */
export function rotate(w, opts) {
  const target = targetOf(w);
  const failed = [];
  let entry = openHandoff(w);
  if (entry?.step === "closed") return { worker: target, spawned: entry.to, already: true };
  let shown = { worker: target, why: entry?.why, resumed: true };
  if (entry?.step === "starting") {
    const res = confirm(w, entry, opts);
    entry = res.entry;
    if (res.failed) failed.push(res.failed);
  }
  if (!entry) ({ entry, shown } = replace(w, { ...opts, why: opts.why ?? shown.why }, failed));
  const old = finishHandoff(w, entry, opts, failed);
  return { ...shown, spawned: entry.to, old, ...(failed.length ? { failed } : {}) };
}

function printHandoff(r, opts) {
  if (opts.json) return console.log(JSON.stringify(r, null, 2));
  if (r.already) return console.log(`${r.worker} was already handed off to ${r.spawned}`);
  if (r.resumed) console.log(`finished the handoff of ${r.worker} to ${r.spawned}`);
  else {
    console.log(`handoff for ${r.worker}: ${r.from} -> ${r.to.harness} ${r.to.model}`);
    printBalanced(r.balanced);
    console.log(`  reason: ${r.reason}`);
    console.log(`  task: ${r.taskFile}`);
    console.log(`  uncommitted changes: ${r.files ? `${r.files} files in ${r.patch}` : "none"}`);
  }
  if (r.spawn) return console.log(`  start it with:\n    ${r.spawn}`);
  for (const f of r.failed ?? []) console.log(`  ${describeFailed(f)}`);
  console.log(`  ${r.spawned} took its first turn`);
  console.log(r.old.removed ? "  removed the old worker, its branch is kept" : `  kept the old worker: ${r.old.kept}`);
}

export function handoff(sel, opts) {
  let release;
  let result;
  let w;
  try {
    if (opts.why !== undefined && !HANDOFF_REASONS.includes(opts.why)) {
      throw new FleetError(`invalid --why ${opts.why}; allowed: ${HANDOFF_REASONS.join(", ")}`);
    }
    w = resolveWorktreeOwner(sel);
    const target = targetOf(w);
    if (!w.repo || !w.branch) throw new FleetError(`worker ${sel} has no repo or branch to continue from`);
    const to = opts.spawn ? null : handedOffTo(target);
    if (!to) refuseLookHandoff(w);
    if (opts.spawn) {
      release = takeTurn(target);
      result = rotate(w, opts);
    } else result = to ? { worker: target, spawned: to, already: true } : printablePlan(w, opts);
  } catch (e) {
    release?.();
    if (opts.spawn && (e instanceof NothingAvailable || e instanceof HandoffParked)) appendLedger(w.repo, `handoff parked: ${targetOf(w)} is kept: ${oneLine(e.message, 600)}`);
    if (e instanceof FleetError) die(e.message, e.code);
    throw e;
  }
  release?.();
  printHandoff(result, opts);
}
