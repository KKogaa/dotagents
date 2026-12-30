import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  GATE, agyBackgroundTask, agyDialog, asksHuman, awaitsSubagent, blockedReason, classifyDialog, copilotQuestionForm, finalReport, interrupted, isRunningFooter, messageReportsFinished, openAnyDialog, openClaudeDialog, openHumanPrompt, outputTail, permissionDialog, showsReportLine,
} from "./panes.mjs";
import { lastAssistantMessage } from "./claude-transcript.mjs";
import { agyQuotaMenu } from "./quota-screen.mjs";
import * as workmux from "./workmux.mjs";
import { looksSecret } from "./secrets.mjs";
import { createPacer, lastSeqs, openWaiter } from "./events.mjs";
import { die, parseDuration, program, shq } from "./cli.mjs";
import { ROOT, CONFIG, CONFIG_SHA256, TERMINAL } from "./config.mjs";
import { MAX_ROW_BYTES, countFailedReviews, readLatestFacts, readStatusEvents, tokensForRun, tryAppendFact, newRunId } from "./facts.mjs";
import { withInlineComments } from "./finding-kinds.mjs";
import { isPassed, reviewOnHead, reviewRounds } from "./reviews.mjs";
import { diskShortage, makeWorkerTmp, removeWorkerTmp } from "./worker-disk.mjs";
import { listProcesses, stopProcesses } from "./worktree-procs.mjs";
import {
  STATE, FleetError, sleep, targetOf, acquireSpawnLock, createSpawnReservation, readSpawnReservations, markSpawnReservationCreated, releaseSpawnReservation, readState, writeState, readWorkers, saveWorker, forgetWorker, branchesOf, saveHandoff, handedOffTo, workerLock, appendLedger, mergeArmed, readFinish, saveFinish, isAhead, quotaWait, quotaWaitText, readLastLook, saveLastLook,
} from "./state.mjs";
import { LOOK_REASON, addHold, undoHold, removeHolds, stopAutoMerge, describeHold, holdMatches, isLookHold, listHolds, parseHoldUntil } from "./holds.mjs";
import { addNotice, moveNotices, noticesIn } from "./notices.mjs";
import { deliverNotices } from "./notices-deliver.mjs";
import { asksSomething, lookInDialog, lookInMessage, lookKey, lookOnScreen } from "./look.mjs";
import {
  gitTry, git, uncommittedPaths, isPersonalSlug, parseRepoSlug, branchHasIssue, branchIssue, makeGhHelper, inspectWorktree, checkResults, isInPr, resolvePrForWorker,
} from "./git.mjs";
import {
  globMatch, isImplementation, poolOf, markActive, resolveImplRole, roleForDifficulty, choose, splitList, printBalanced, agentCommand, KIND_HARNESS, RETRY_PROMPT, classifyWorker, endedOnItsOwn, recordFinding, sync, toktopCost, toktopSessions,
} from "./router.mjs";

export const asSnapshot = (a) => ({
  target: `${a.project}:${a.worktree}`, address: addressOf(a), name: a.worktree, project: a.project, harness: KIND_HARNESS[a.agent_kind],
  status: a.status, detail: a.detail, atMs: agentAt(a),
  get text() {
    return capture(this);
  },
});

export const SOURCE = { name: "workmux", snapshots: () => workmux.status()?.map(asSnapshot) ?? null };

export function listCmd(sel) {
  const workers = sel ? [resolveWorker(sel)] : Object.values(readWorkers());
  const agents = workmux.status();
  const alive = (w) => Boolean(!w.pruned && w.path && fs.existsSync(w.path) && agentFor(w, agents));
  const holds = listHolds();
  const holdsOf = (w) => {
    if (!holds.length || !w.repo) return [];
    const target = { slug: slugOrPath(w.repo), pr: w.pr, branches: branchesOf(w) };
    return holds.filter((h) => holdMatches(h, target));
  };
  const { finishes } = readState();
  const waitOf = (w) => {
    const { wait: saved, parked } = finishes?.[targetOf(w)] ?? {};
    const wait = alive(w) && !parked && quotaWait(saved, agentAt(agentFor(w, agents)));
    return wait && (!wait.until || isAhead(wait.until)) ? quotaWaitText(wait) : null;
  };
  const rows = workers.map((w) => {
    const held = holdsOf(w);
    const waiting = waitOf(w);
    return { ...w, target: targetOf(w), alive: alive(w), ...(waiting ? { waiting } : {}), ...(held.length ? { holds: held } : {}) };
  });
  console.log(JSON.stringify(rows, null, 2));
  // on stderr so the JSON array stays parseable; a hold can outlive its worker
  for (const h of sel ? [] : holds) console.error(describeHold(h));
}

export const originSlug = (repo) => parseRepoSlug(gitTry(repo, ["remote", "get-url", "origin"]));

const slugOrPath = (repo) => originSlug(repo) ?? repo;

function holdRepo(opts) {
  const top = gitTry(opts.repo || process.cwd(), ["rev-parse", "--show-toplevel"])?.trim();
  if (!top) throw new FleetError(`${opts.repo || process.cwd()} is not a git repo`);
  const repo = mainRoot(top);
  return { repo, slug: slugOrPath(repo) };
}

const prNumber = (sel) => Number(String(sel).match(/^#?(\d+)$/)?.[1]) || null;

const headBranch = (slug, pr, cwd) => makeGhHelper().json(["pr", "view", String(pr), "-R", slug, "--json", "headRefName"], slug, { cwd })?.headRefName;

export function holdCmd(sel, opts) {
  try {
    const pr = prNumber(sel);
    if (!pr) throw new FleetError(`hold needs a PR number (got "${sel}"); for a PR that doesn't exist yet use spawn --hold`);
    const until = parseHoldUntil(opts.until);
    const { repo, slug } = holdRepo(opts);
    if (!originSlug(repo)) throw new FleetError(`${repo} has no GitHub origin`);
    const isLook = Boolean(opts.reason) && isLookHold({ until, reason: opts.reason });
    const hold = addHold({ slug, repo, pr, head: isLook ? headBranch(slug, pr, repo) : null, reason: opts.reason, until });
    console.log(describeHold(hold.hold));
    const problem = stopAutoMerge(makeGhHelper(), slug, pr, repo);
    if (problem) die(`the hold is recorded, but ${problem}`);
  } catch (e) {
    if (e instanceof FleetError) die(e.message, e.code);
    throw e;
  }
}

function unreleasedLooks(targets) {
  return Object.values(readWorkers()).filter((w) => {
    const saved = w.repo && w.role !== "review" ? readLastLook(targetOf(w)) : null;
    return saved && !saved.released && saved.runId === (w.runId ?? null) && targets.some((t) => holdMatches(t, holdTarget(w)));
  });
}

function recordPick(repo, workers) {
  for (const w of workers) {
    saveLastLook(targetOf(w), { ...readLastLook(targetOf(w)), released: true });
    appendLedger(repo, `the human released the look question of ${targetOf(w)}`);
    console.log(`released the look question of ${targetOf(w)}`);
  }
}

export function releaseCmd(sel, opts) {
  try {
    const { repo, slug } = holdRepo(opts);
    const pr = prNumber(sel);
    const here = listHolds().filter((h) => h.slug === slug);
    const head = pr && (opts.human || here.some((h) => h.branch))
      ? headBranch(slug, pr, repo)
      : null;
    const target = { slug, pr, branches: [pr ? head : sel] };
    const mine = here.filter((h) => holdMatches(h, target));
    const free = mine.filter((h) => (opts.look ? opts.human && isLookHold(h) : opts.human || h.until !== "human"));
    const asked = opts.human && (opts.look || free.some(isLookHold)) ? unreleasedLooks([...free.filter(isLookHold), { slug, pr, head, branch: pr ? head : sel }]) : [];
    if (!mine.length && !asked.length) throw new FleetError(`no hold on ${slug} ${pr ? `#${pr}` : `branch ${sel}`}`);
    removeHolds(free, opts.human ? "by the human" : "release");
    for (const h of free) console.log(`released: ${describeHold(h)}`);
    recordPick(repo, asked);
    const kept = mine.filter((h) => !free.includes(h));
    if (kept.length) {
      throw new FleetError(`${kept.map(describeHold).join("; ")}. Ask the human; only after their yes run \`fleet-worker release ${sel} --human${kept.every(isLookHold) ? " --look" : ""}\``);
    }
    if (pr) console.log(`merge it with \`fleet-merge ${pr}\``);
  } catch (e) {
    if (e instanceof FleetError) die(e.message, e.code);
    throw e;
  }
}

/** Text in quotes or backticks is being talked about, not ordered. */
const NO_MERGE_ORDERS = [
  /\b(?:do not|don['’]t|never)\s+(?:run\s+(?:\S*\/)?fleet-merge|merge\s+(?:it\b|this\b|the pr\b|the pull request\b|your pr\b|pr\s*#?\d|#\d))/i,
  /\b(?:do not|don['’]t|never)\s+merge\s*(?:[.;!)]|$|(?:yet|until|before|unless|the branch)\b)/im,
  /\bwithout merging(?!\s+(?:main|master|develop|the base))\b/i,
  /\b(?:the )?orchestrator (?:merges|will merge|does the merg)/i,
  /\bleave (?:it|the pr|the pull request) unmerged\b/i,
];

export function noMergeOrder(task) {
  const unquoted = String(task).replace(/`[^`\n]*`|"[^"\n]*"|“[^”\n]*”/g, " … ");
  for (const re of NO_MERGE_ORDERS) {
    const found = unquoted.match(re);
    if (found) return found[0].trim();
  }
  return null;
}

/** The open PR that already carries this story: same branch, same issue number in its branch, or closing it. */
function openStoryPr(repo, branch, issue) {
  const slug = originSlug(repo);
  if (!slug) return { pr: null };
  const prs = makeGhHelper().json(["pr", "list", "-R", slug, "--state", "open", "--limit", "200",
    "--json", "number,headRefName,isCrossRepository,url,closingIssuesReferences"], slug, { cwd: repo });
  if (!Array.isArray(prs)) return { pr: null, unread: slug };
  const onOurBranch = (p) => !p.isCrossRepository && (p.headRefName === branch || (issue && branchHasIssue(p.headRefName, issue)));
  const pr = prs.find((p) => onOurBranch(p) || (issue && p.closingIssuesReferences?.some((i) => i.number === issue)));
  return { pr: pr || null };
}

const sameStory = (other, story) => other.branch === story.branch ||
  Boolean(story.issue && branchIssue(other.branch) === story.issue);

const finishedPlanner = (w, agent) => w.agent === "planner" && agent.status === "done";

/** Run under the spawn lock: a recorded live worker, or a spawn still in flight, already has this story. */
function refuseDuplicate(story) {
  const state = readState();
  const agents = workmux.status();
  const live = Object.values(state.workers || {}).find((w) => {
    const agent = agentFor(w, agents);
    return !w.pruned && w.role !== "review" && !handedOffTo(targetOf(w), state) && agent && sameStory(w, story) && w.path && fs.existsSync(w.path) &&
      !finishedPlanner(w, agent) && mainRoot(w.repo) === story.repo;
  });
  const what = story.issue ? `issue #${story.issue}` : `branch ${story.branch}`;
  if (live) throw new FleetError(`${what} already has a live worker: ${targetOf(live)} (branch ${live.branch})`);
  const pending = readSpawnReservations(state, agents, Date.now()).find((r) => r.story &&
    r.story.repo === story.repo && sameStory(r.story, story) && !(r.target && state.workers?.[targetOf(r.target)]));
  if (pending) throw new FleetError(`${what} is being spawned right now (branch ${pending.story.branch})`);
}

export function notifyCmd(sel, text) {
  const workers = readWorkers();
  const recorded = workers[sel] || Object.values(workers).find((w) => w.name === sel);
  const agents = recorded ? [] : workmux.status() || [];
  const live = recorded ? [] : agentsAt(sel, agents);
  if (live.length > 1) {
    console.error(`${program}: ${ambiguous(sel, live)}`);
    process.exitCode = 1;
    return;
  }
  const known = recorded || (live.length ? workerOf(live[0], agents) : null);
  const look = known && isCodemaxxing(known) && waitsOnLook(known, agentFor(known, workmux.status()), capture(known));
  if (look) {
    console.error(`${program}: ${sel}: not sent: ${look.outcome}`);
    process.exitCode = look.code;
    return;
  }
  const w = known || (live.length ? unrecorded(live[0]) : null);
  if (w?.harness === "agy") {
    const screen = capture(w);
    if (agyQuotaMenu(screen)) {
      const res = quotaMenuResult(w, agentFor(w, workmux.status()), screen);
      console.error(`${program}: ${sel}: ${res.outcome}`);
      process.exitCode = res.code;
      return;
    }
  }
  process.exitCode = workmux.send(w ? targetOf(w) : sel, text).code === 0 ? 0 : 1;
}

const WORKER_RULES = path.join(ROOT, ".rulesync", "skills", "fleet", "references", "worker-rules.md");

const addressOf = (a) => a.name ?? a.pane_id;

const answersTo = (sel, a) => a.name === sel || a.pane_id === sel;

const agentsIn = (w, agents) => (agents || []).filter((a) => a.worktree === w.name &&
  (!a.project || !w.project || a.project === w.project));

export function agentFor(w, agents) {
  const inWorktree = agentsIn(w, agents);
  const own = inWorktree.find((a) => answersTo(targetOf(w), a));
  return own ?? (w.address ? undefined : inWorktree[0]);
}

function agentsAt(sel, agents) {
  const exact = agents.filter((a) => answersTo(sel, a));
  return exact.length ? exact : agents.filter((a) => a.worktree === sel || `${a.project}:${a.worktree}` === sel);
}

const ambiguous = (sel, agents) => `worker "${sel}" is ambiguous; use one of: ${agents.map(addressOf).join(", ")}`;

const runsWorker = (w, agent, agents) => agentFor(w, agents) === agent &&
  (answersTo(targetOf(w), agent) || agentsIn(w, agents).length === 1);

const workerOf = (agent, agents) => Object.values(readWorkers()).find((w) => !w.pruned && runsWorker(w, agent, agents));

const unrecorded = (a) => ({
  name: a.worktree, address: addressOf(a), project: a.project, repo: a.project_path, path: a.workdir, branch: a.branch,
  harness: KIND_HARNESS[a.agent_kind] || a.agent_kind || null, model: null, role: null, agent: null,
});

const TURN_ENDED = new Set(["done", "waiting", "check"]);

/** A fresh worker is listed before its first turn, with no status. */
const endedTurn = (agent) => TURN_ENDED.has(agent.status);

export const headOf = (w) => (w.path && gitTry(w.path, ["rev-parse", "HEAD"])?.trim()) || null;

export const agentAt = (a) => (a?.updated_ts ? a.updated_ts * 1000 : null);

const toWholeSeconds = (ms) => Math.floor(ms / 1000) * 1000;

export function reserveChoice(target, skip, story, refuse) {
  const releaseLock = acquireSpawnLock();
  try {
    if (story) refuseDuplicate(story);
    const { role, choice } = chooseOrThrow(target, skip, refuse);
    return { role, choice, reservation: createSpawnReservation(choice, story) };
  } finally {
    releaseLock();
  }
}

export const capture = (w, lines = TERMINAL.capture_lines) => workmux.capture(targetOf(w), lines);

/**
 * A worker by name or project:name: the one fleet-route started, else a live workmux agent by
 * its worktree, its own name or its pane ID (harness from its agent kind; model unknown).
 */
export function resolveWorker(sel) {
  const [project, name] = String(sel).includes(":") ? String(sel).split(":", 2) : [null, String(sel)];
  const known = Object.values(readWorkers()).filter((w) => w.name === name && (!project || w.project === project));
  if (known.length > 1) die(`worker "${sel}" is ambiguous; use one of: ${known.map(targetOf).join(", ")}`);
  if (known.length) return known[0];
  const agents = workmux.status() || [];
  const live = agentsAt(String(sel), agents);
  if (live.length > 1) die(ambiguous(sel, live));
  if (!live.length) die(`no worker "${sel}" (not started by fleet-worker and no live workmux agent)`);
  return workerOf(live[0], agents) ?? unrecorded(live[0]);
}

export function resolveWorktreeOwner(sel) {
  const w = resolveWorker(sel);
  const sharing = w.address ? agentsIn(w, workmux.status()) : [];
  if (sharing.length > 1) die(`${targetOf(w)} shares its worktree with other agents (${sharing.map(addressOf).join(", ")}); this command acts on the whole worktree`);
  return w;
}

export const originDefault = (repo) => gitTry(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.trim().replace(/^origin\//, "") || null;

/** The branch new work starts from: develop when origin has it, else origin's default branch. */
export function defaultBase(repo) {
  if (gitTry(repo, ["rev-parse", "--verify", "-q", "refs/remotes/origin/develop"]) !== null) return "develop";
  return originDefault(repo) ?? "main";
}

/** The agent a worker acts as: the agent named, or a role's first agent. */
const agentOf = (target) => (CONFIG.roles[target] ? CONFIG.roles[target].agents?.[0] || "developer" : target);

export const stampNow = () => new Date().toISOString().replace(/[:.]/g, "-");

const homeFile = (setting) => setting.replace(/^~(?=\/)/, os.homedir());

function readSettings(file, failure) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new FleetError(`${failure}: ${file} is not valid JSON (${e.message}); fix it or trust the folder by hand`);
  }
}

function writeSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const exists = fs.existsSync(file);
  const real = exists ? fs.realpathSync(file) : file;
  const mode = exists ? fs.statSync(real).mode & 0o777 : 0o600;
  const tmp = `${real}.fleet-route-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, real);
}

/**
 * Add a worker's folder to, or remove it from, the trusted list of a harness that asks
 * before it starts in a new folder (agy: `trust_file` in fleet-models.json, its
 * `trustedWorkspaces` list). agy doesn't trust the subfolders of a trusted folder, so the
 * exact worktree path is used. Idempotent; other keys are kept. Returns true when it changed
 * the list. Throws FleetError on an unreadable file.
 */
function setTrust(harness, dir, trust) {
  const setting = CONFIG.harnesses[harness]?.trust_file;
  if (!setting) return false;
  const file = homeFile(setting);
  const settings = readSettings(file, `can't ${trust ? "trust" : "untrust"} ${dir} for ${harness}`);
  const trusted = Array.isArray(settings.trustedWorkspaces) ? settings.trustedWorkspaces : [];
  if (trusted.includes(dir) === trust) return false;
  settings.trustedWorkspaces = trust ? [...trusted, dir] : trusted.filter((d) => d !== dir);
  writeSettings(file, settings);
  return true;
}

/** Claude Code keys a worktree's trust on the main checkout's root, not on the worktree. */
function mainRoot(repo) {
  const common = gitTry(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
  return common && path.basename(common) === ".git" ? path.dirname(common) : repo;
}

const isEscalationExempt = (model) => CONFIG.routing.escalation_exempt_models.some((p) => globMatch(p, String(model)));

function liveReviews(repo, issue) {
  const root = mainRoot(repo);
  const slug = parseRepoSlug(gitTry(repo, ["remote", "get-url", "origin"]));
  const helper = makeGhHelper();
  const gh = { json: (args, forSlug) => helper.json(args, forSlug, { timeout: CONFIG.routing.lookup_timeout_ms }) };
  const runs = Object.values(readWorkers()).filter((w) => w.runId && !isEscalationExempt(w.model)
    && branchHasIssue(w.branch, issue) && mainRoot(w.repo) === root);
  return runs.flatMap((w) => reviewRounds(withInlineComments(gh, resolvePrForWorker(gh, slug, w, null))).map((round) => ({ run_id: w.runId, ...round })));
}

export function implementationRole({ repo, issue, labels }) {
  const extraReviews = labels.includes(CONFIG.routing.hard_label) ? [] : liveReviews(repo, issue);
  const priorFailedReviews = countFailedReviews(mainRoot(repo), issue, { isExempt: isEscalationExempt, extraReviews });
  const resolved = resolveImplRole({ requestedRole: "developer", labels, priorFailedReviews, routing: CONFIG.routing });
  const why = { label: `label: ${CONFIG.routing.hard_label}`, "review-failures": `${priorFailedReviews} failed reviews` };
  return { ...resolved, why: why[resolved.reason] };
}

function issueLabels(repo, issue) {
  const slug = parseRepoSlug(gitTry(repo, ["remote", "get-url", "origin"]));
  if (!slug) return [];
  const labels = makeGhHelper().json(["api", `repos/${slug}/issues/${issue}`, "--jq", "[.labels[].name]"], slug,
    { timeout: CONFIG.routing.lookup_timeout_ms });
  return Array.isArray(labels) ? labels : [];
}

export function targetByDifficulty(target, { branch, repo = process.cwd(), pr, difficulty }) {
  if (difficulty !== undefined) return roleForDifficulty(target, difficulty);
  const issue = pr ? null : branchIssue(branch);
  if (!issue || !isImplementation(target)) return target;
  const { role, why } = implementationRole({ repo, issue, labels: issueLabels(repo, issue) });
  if (role !== "hard") return target;
  console.error(`${program}: using hard for #${issue} (${why})`);
  return role;
}

function trustProject(harness, repo) {
  const setting = CONFIG.harnesses[harness]?.project_trust_file;
  if (!setting) return;
  const root = mainRoot(repo);
  const file = homeFile(setting);
  const settings = readSettings(file, `can't trust ${root} for ${harness}`);
  const project = settings.projects?.[root];
  if (project?.hasTrustDialogAccepted === true) return;
  writeSettings(file, { ...settings, projects: { ...settings.projects, [root]: { ...project, hasTrustDialogAccepted: true } } });
}

const callerAutonomy = (dir) => workmux.autonomy(process.env.TMUX_PANE, dir);

function callerOrchestrator() {
  const pane = process.env.TMUX_PANE;
  const orchestrator = workmux.orchestratorId(pane);
  return orchestrator ? { pane, orchestrator } : null;
}

/** tmux reuses pane ids, so a pane that no longer carries the same orchestrator id is not asked. */
export function workerAutonomy(w) {
  if (!w.repo) return "attended";
  const { pane, orchestrator } = w.parent ?? {};
  const sameOrchestrator = Boolean(orchestrator) && workmux.orchestratorId(pane) === orchestrator;
  return workmux.autonomy(sameOrchestrator ? pane : null, w.repo).autonomy;
}

function parseParent(value) {
  if (value === undefined) return null;
  const [, pane, orchestrator] = /^(%\d+),(\S+)$/.exec(value) ?? die("--parent takes <pane>,<orchestrator id>");
  return { pane, orchestrator };
}

export function autonomyCmd(opts) {
  const found = callerAutonomy();
  if (opts.json) return console.log(JSON.stringify({ ...found, parent: callerOrchestrator() }));
  console.log(`${found.autonomy} (${found.reason})`);
  if (found.warning) console.error(`warning: ${found.warning}`);
}

export const AUTONOMY_LINE = "Autonomy: codemaxxing";

/** The dashboard label for a worker: "developer · sonnet/medium", or "developer · sonnet" without effort. */
function workerLabel(agent, choice, source, why) {
  const continues = source ? ` · continues ${source.name}${why ? ` (${why})` : ""}` : "";
  return `${agent} · ${choice.model}${choice.effort ? `/${choice.effort}` : ""}${continues}`;
}

function workerMetadata(agent, choice, runId, parentRunId) {
  return [
    `agent=${agent}`,
    `harness=${choice.harness}`,
    `model=${choice.model}`,
    ...(choice.effort ? [`effort=${choice.effort}`] : []),
    ...(workmux.addSupportsMeta("run_id") ? [`run_id=${runId}`] : []),
    ...(parentRunId && workmux.addSupportsMeta("parent_run_id") ? [`parent_run_id=${parentRunId}`] : []),
  ].flatMap((value) => ["--meta", value]);
}


function configVersion() {
  const commit = gitTry(ROOT, ["rev-parse", "--short", "HEAD"])?.trim();
  const changes = gitTry(ROOT, ["status", "--porcelain", "--", path.dirname(path.dirname(WORKER_RULES)), "fleet-models.json"]);
  if (!commit || changes === null) return null;
  return { commit, dirty: changes.trim() !== "", models_sha256: CONFIG_SHA256, workmux_version: workmux.version().stdout?.trim() || "" };
}

function recordStart(w) {
  tryAppendFact("start", w.runId, {
    agent: w.agent, role: w.role, harness: w.harness, model: w.model, effort: w.effort,
    ...(w.kind ? { kind: w.kind } : {}),
    ...(w.parentRunId ? { parent_run_id: w.parentRunId, root_run_id: w.rootRunId } : {}),
    repo: mainRoot(w.repo), branch: w.branch, base: w.base, worktree_path: w.path,
    prompt_path: w.prompt, prompt_bytes: fs.statSync(w.prompt).size, spawn_cwd: process.cwd(),
    config: configVersion(),
  });
}

/** Where `workmux add` will put the worktree (its --dry-run plan), so it can be trusted first. */
function plannedWorktree(args, repo) {
  const r = workmux.add(args, { cwd: repo, dryRun: true });
  const line = r.code === 0 ? r.out.split("\n").find((l) => l.startsWith("Worktree:")) : null;
  if (!line) throw new FleetError(`workmux add --dry-run failed (exit ${r.code ?? r.error?.code}): ${(r.err || r.out).trim().split("\n").at(-1) || "no worktree in its plan"}`);
  return line.slice("Worktree:".length).trim();
}

const WOULD_ASK_TRUST = "would ask to trust the folder";

export function trustRefusal({ repo, branch, name, pr, base }) {
  const top = gitTry(repo || process.cwd(), ["rev-parse", "--show-toplevel"])?.trim();
  if (!top) return undefined;
  const args = [branch, "--name", name, ...(pr ? ["--pr", String(pr)] : ["--base", base])];
  let worktree = null;
  if (Object.values(CONFIG.harnesses).some((h) => h.trust_file)) {
    try {
      worktree = plannedWorktree(args, top);
    } catch (e) {
      if (!(e instanceof FleetError)) throw e;
      console.error(`${program}: warning: ${e.message}`);
    }
  }
  const root = mainRoot(top);
  return (harness) => {
    const { trust_file: list, project_trust_file: projects } = CONFIG.harnesses[harness] || {};
    if (!list && !projects) return null;
    try {
      const settings = readSettings(homeFile(list || projects), "can't read the trust list");
      const trusted = list
        ? Array.isArray(settings.trustedWorkspaces) && settings.trustedWorkspaces.includes(worktree)
        : settings.projects?.[root]?.hasTrustDialogAccepted === true;
      return trusted ? null : WOULD_ASK_TRUST;
    } catch (e) {
      if (!(e instanceof FleetError)) throw e;
      return `${WOULD_ASK_TRUST} (${e.message})`;
    }
  };
}

const removeReplacedWorkerTmp = (project, name, repo) => {
  const old = readWorkers()[`${project}:${name}`];
  if (old && mainRoot(old.repo) === mainRoot(repo)) removeWorkerTmp(old.tmpDir);
};

const mayStillBeRunning = (w, agent) => Boolean(agent) || (fs.existsSync(w.repo) && workerWindowOpen(w));

/** The branch on origin a worker pushes to: a --pr worker's local one is named unlike the PR's. */
export function pushBranch(w) {
  if (w.pushTo || !w.pr) return w.pushTo ?? w.branch;
  const [remote, merge] = ["remote", "merge"].map((key) => gitTry(w.repo, ["config", `branch.${w.branch}.${key}`])?.trim());
  const isFork = remote !== "origin";
  return (!isFork && merge?.replace(/^refs\/heads\//, "")) || w.branch;
}

const baseIsContinuedBranch = (w) => Boolean(w.pushTo && !w.continues);
export const originalBase = (w) => (baseIsContinuedBranch(w) ? null : w.base ?? null);

/** Outside tmux (the timed sweep) workmux can only guess the session: a replacement opens where the worker it continues is. */
function sessionArgs(source, savedSession) {
  if (!source || process.env.TMUX_PANE || !workmux.addSupports("--parent-session")) return [];
  const session = workmux.sessionOf(agentFor(source, workmux.status())?.pane_id) ?? savedSession;
  return session ? ["--parent-session", session] : [];
}

/**
 * Start a worker in workmux on an already chosen harness and record it. The prompt is the
 * fleet worker rules followed by the task. Throws FleetError.
 */
export function spawnWorker({ role, choice, target, branch, task, repo: repoOpt, base: baseOpt, pr, name: nameOpt, from, why,
  source = from ? readWorkers()[from] : null, reservation, autonomy, hold, session, givenParent = null }) {
  const repo = gitTry(repoOpt || process.cwd(), ["rev-parse", "--show-toplevel"])?.trim();
  if (!repo) throw new FleetError(`${repoOpt || process.cwd()} is not a git repo`);
  const localBranch = branch || (pr ? `pr-${pr}` : null);
  if (!localBranch) throw new FleetError("spawn needs a branch name (or --pr)");
  const name = nameOpt || localBranch.replace(/[/\\]/g, "-");
  const project = path.basename(repo);
  let base = null;
  if (!pr && baseOpt) base = baseOpt;
  else if (!pr) {
    const b = defaultBase(repo);
    gitTry(repo, ["fetch", "-q", "origin", b]);
    base = gitTry(repo, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${b}`]) !== null ? `origin/${b}` : b;
  }
  const agent = agentOf(target);
  const startHead = from && base ? gitTry(repo, ["rev-parse", "--verify", "-q", `${base}^{commit}`])?.trim() : null;
  const parentRunId = source?.runId || null;
  const rootRunId = source?.rootRunId || source?.runId || null;
  const foreign = Boolean(pr || source?.pr || source?.foreign);
  const dir = path.join(path.dirname(STATE), "prompts");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const promptFile = path.join(dir, `${project}-${name}-${stampNow()}.md`);
  const rules = fs.readFileSync(WORKER_RULES, "utf8").replaceAll("{{agent}}", agent).trim();
  const taskText = String(task).trim();
  const stripped = taskText.replace(/^[ \t]*Autonomy:[ \t]*codemaxxing[ \t]*$/gim, "").trim();
  const taskBody = autonomy === "codemaxxing" ? `${AUTONOMY_LINE}\n${stripped}` : stripped;
  fs.writeFileSync(promptFile, `${rules}\n\n## Task\n\n${taskBody}\n`, { mode: 0o600 });
  const runId = newRunId();
  const tmpDir = makeWorkerTmp();
  const agentCmd = tmpDir ? agentCommand(choice, { TMPDIR: tmpDir }) : choice.agentCmd;
  const args = [localBranch, "-b", "--name", name, "-a", agentCmd, "-P", promptFile,
    ...(autonomy === "codemaxxing" ? ["--codemaxxing"] : []),
    ...(workmux.addSupports("--label") ? ["--label", workerLabel(agent, choice, source, why)] : []),
    ...(workmux.addSupports("--meta") ? workerMetadata(agent, choice, runId, parentRunId) : []),
    ...sessionArgs(source, session),
    ...(pr ? ["--pr", String(pr)] : ["--base", base])];
  let trustDir;
  let trusted;
  let addedAt;
  let held = null;
  try {
    // before the worker exists, so it can't merge ahead of its hold
    if (hold) held = addHold({ ...hold, repo: mainRoot(repo), ...(pr ? { pr: Number(pr) } : { branch: localBranch }) });
    const problem = held && pr ? stopAutoMerge(makeGhHelper(), hold.slug, Number(pr), repo) : null;
    if (problem) console.error(`${program}: warning: ${problem}`);
    trustDir = !foreign && CONFIG.harnesses[choice.harness]?.trust_file ? plannedWorktree(args, repo) : null;
    trusted = trustDir ? setTrust(choice.harness, trustDir, true) : false;
    if (!foreign) trustProject(choice.harness, repo);
    addedAt = Math.floor(Date.now() / 1000);
    const r = workmux.add(args, { cwd: repo });
    if (r.code !== 0) {
      if (trusted) setTrust(choice.harness, trustDir, false);
      releaseSpawnReservation(reservation);
      throw new FleetError(`workmux add failed (exit ${r.code ?? r.error?.code}): ${(r.err || r.out).trim().split("\n").at(-1) || "no output"}`);
    }
  } catch (e) {
    removeWorkerTmp(tmpDir);
    if (held) undoHold(held);
    throw e;
  }
  removeReplacedWorkerTmp(project, name, repo);
  const parent = source?.parent ?? givenParent ?? callerOrchestrator();
  const worktree = workmux.path(name, { cwd: repo });
  const worker = {
    runId: workmux.latestRunIdSince(worktree, addedAt) ?? runId,
    ...(parentRunId ? { parentRunId, rootRunId } : {}),
    name, project, repo, path: worktree, branch: localBranch,
    base: source && base === source.branch ? originalBase(source) : base, pr: pr ? Number(pr) : source?.pr ?? null, harness: choice.harness, model: choice.model, effort: choice.effort || null,
    role, agent, prompt: promptFile, spawnedAt: new Date().toISOString(), ...(trusted ? { trusted: trustDir } : {}),
    ...(choice.balanced ? { balanced: choice.balanced } : {}),
    ...(foreign ? { foreign } : {}),
    ...(autonomy === "codemaxxing" ? { autonomy } : {}),
    ...(parent ? { parent } : {}),
    ...(source?.branch ? { pushTo: pushBranch(source) } : {}),
    ...(from ? { continues: from, rotations: (source?.rotations ?? 0) + 1 } : {}),
    ...(from && why ? { why } : {}),
    ...(startHead ? { startHead } : {}),
    ...(tmpDir ? { tmpDir } : {}),
  };
  markSpawnReservationCreated(reservation, worker);
  saveWorker(worker);
  recordStart(worker);
  saveHandoff(targetOf(worker), () => null);
  saveFinish(targetOf(worker), null, () => null);
  if (from) {
    saveHandoff(from, (entry) => ({ ...(entry?.to === targetOf(worker) ? entry : {}), to: targetOf(worker),
      harness: choice.harness, model: choice.model, at: worker.spawnedAt, ...(why ? { why } : {}) }));
  }
  return worker;
}

export class NothingAvailable extends FleetError {
  constructor(message, details) {
    super(message, 3);
    Object.assign(this, details);
  }
}

export function chooseOrThrow(target, skip, refuse) {
  const { role, choice, tried, status, resetsAt } = choose(target, skip, SOURCE, { refuse });
  if (choice) return { role, choice };
  const why = tried.map((t) => `  ${t.harness} ${t.model}: ${t.skipped}`).join("\n");
  throw new NothingAvailable(`no harness available for ${role}\n${why}`, { status, resetsAt });
}

function spawnRefusal(branch, opts) {
  const source = opts.from ? readWorkers()[opts.from] : null;
  if (!(opts.pr || source?.pr || source?.foreign)) return undefined;
  const local = branch || (opts.pr ? `pr-${opts.pr}` : null);
  if (!local) return undefined;
  return trustRefusal({ repo: opts.repo, branch: local, name: opts.name || local.replace(/[/\\]/g, "-"),
    pr: opts.pr, base: opts.pr ? null : opts.base || defaultBase(opts.repo || process.cwd()) });
}

export function refuseLookHandoff(w) {
  const agent = agentFor(w, workmux.status());
  const look = isCodemaxxing(w) && waitsOnLook(w, agent, agent ? capture(w) : null);
  if (look && !look.isReleased) throw new FleetError(`${targetOf(w)} is not handed off: ${look.outcome}`, look.code);
}

function lockHandoff(from) {
  const source = readWorkers()[from];
  if (source) refuseLookHandoff(source);
  const release = workerLock(from);
  if (!release) throw new FleetError(`another fleet-worker command is working on ${from}; try again when it ends`);
  const to = handedOffTo(from);
  if (!to) return release;
  release();
  throw new FleetError(`${from} was already handed off to ${to}`);
}

export function spawnCmd(requested, branch, opts) {
  const task = opts["prompt-file"] ? fs.readFileSync(opts["prompt-file"], "utf8") : opts.prompt;
  if (!task) die("spawn needs --prompt-file or --prompt");
  const parent = parseParent(opts.parent);
  const taskText = String(task).trim();
  const maxTaskChars = CONFIG.prompt?.max_task_chars;
  if (!Number.isSafeInteger(maxTaskChars) || maxTaskChars < 1) {
    throw new FleetError("prompt.max_task_chars must be a positive integer");
  }
  const taskChars = Array.from(taskText).length;
  const warning = taskChars > maxTaskChars
    ? `task prompt is ${taskChars} characters (limit ${maxTaskChars}); keep handoffs concise and point to files or PRs`
    : null;
  if (warning && !opts.json) console.error(`${program}: warning: ${warning}`);
  const shortage = diskShortage();
  if (shortage) die(shortage, 3);
  const target = targetByDifficulty(requested, { branch, repo: opts.repo, pr: opts.pr, difficulty: opts.difficulty });
  if (!opts["no-sync"]) sync({ quiet: true }, SOURCE);
  const autonomy = opts.codemaxxing || callerAutonomy(opts.repo).autonomy === "codemaxxing" ? "codemaxxing" : undefined;
  const order = autonomy && noMergeOrder(taskText);
  if (order) {
    die(`the task tells a codemaxxing worker not to merge ("${order}"). Drop that line and record a hold instead: ` +
      "spawn --hold <reason> --until <pr|human>, or `fleet-worker hold <pr>` for an open PR");
  }
  let hold = null;
  let story = null;
  const warnings = warning ? [warning] : [];
  try {
    if (opts.hold !== undefined || opts.until !== undefined) {
      hold = { slug: holdRepo(opts).slug, reason: opts.hold, until: parseHoldUntil(opts.until) };
      if (!String(hold.reason || "").trim()) throw new FleetError("--until goes with --hold <reason>");
    }
    const top = gitTry(opts.repo || process.cwd(), ["rev-parse", "--show-toplevel"])?.trim();
    if (top && branch && !opts.pr && !opts.from) {
      story = { repo: mainRoot(top), branch, issue: branchIssue(branch) };
      const open = openStoryPr(story.repo, branch, story.issue);
      if (open.pr) {
        throw new FleetError(`${story.issue ? `issue #${story.issue}` : `branch ${branch}`} already has an open PR: ` +
          `#${open.pr.number} (branch ${open.pr.headRefName}) ${open.pr.url}; continue it with spawn --pr ${open.pr.number}`);
      }
      if (open.unread) {
        warnings.push(`could not list open PRs of ${open.unread}: duplicate PR check skipped`);
        if (!opts.json) console.error(`${program}: warning: ${warnings.at(-1)}`);
      }
    }
  } catch (e) {
    if (e instanceof FleetError) die(e.message, e.code);
    throw e;
  }
  let w;
  let reservation;
  let release;
  try {
    release = opts.from ? lockHandoff(opts.from) : null;
    const refuse = spawnRefusal(branch, opts);
    const selected = reserveChoice(target, new Set(splitList(opts.skip)), story, refuse);
    reservation = selected.reservation;
    w = spawnWorker({ role: selected.role, choice: selected.choice, target, branch, task: taskText,
      repo: opts.repo, base: opts.base, pr: opts.pr, name: opts.name, from: opts.from, why: opts.why, reservation,
      autonomy, hold, givenParent: parent });
  } catch (e) {
    release?.();
    if (!reservation?.created) releaseSpawnReservation(reservation);
    if (e instanceof FleetError) die(e.message, e.code);
    throw e;
  }
  release?.();
  if (opts.json) {
    console.log(JSON.stringify({ worker: targetOf(w), ...w, warnings }, null, 2));
    return;
  }
  console.log(`${targetOf(w)}: ${w.agent} on ${w.harness} ${w.model}${w.effort ? ` (effort ${w.effort})` : ""}, ` +
    `branch ${w.branch} ${w.pr ? `(PR #${w.pr})` : `from ${opts.base ?? w.base}`}`);
  printBalanced(w.balanced);
  console.log(`  worktree: ${w.path}`);
  if (hold) console.log(`  its PR is held: ${hold.reason}`);
  console.log(`  check it started: fleet-worker wait ${targetOf(w)} --first-turn`);
}

// ---------- wait / send ----------

const handoffHint = (w) => `hand off with \`fleet-worker handoff ${targetOf(w)}\``;

export const isCodemaxxing = (w) =>
  w?.autonomy === "codemaxxing" || callerAutonomy(w?.repo).autonomy === "codemaxxing";

/** Under codemaxxing the runtime auto-answers worker gates instead of relaying them. */
function codemaxxingHint(w) {
  return isCodemaxxing(w)
    ? "; codemaxxing: auto-answered with the recommended option and logged to the ledger"
    : "";
}

export const oneLine = (s, max) => {
  const flat = s.replaceAll("\n", " ⏎ ");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

function gateQuestion(text) {
  const tail = outputTail(text);
  return tail.findLast((l) => /\?\s*$/.test(l) && GATE.some((re) => re.test(l))) ?? tail.at(-1) ?? "";
}

/** The line a worker's plain-text gate asks, to tell it apart from a later one. */
function questionHash(text) {
  return createHash("sha256").update(gateQuestion(text)).digest("hex");
}

function gateType(text) {
  const q = gateQuestion(text);
  if (/\b(permission|allow)\b/i.test(q)) return "permission";
  if (/\bplan\b/i.test(q)) return "plan";
  if (/\b(approve|approval|confirm|go ahead|proceed|push gate|ok to push)\b/i.test(q)) return "approval";
  return "question";
}

function plainGate(agent, text) {
  const qHash = questionHash(text);
  const type = gateType(text);
  return { gate: { turn: agentAt(agent), question: qHash }, gateEvent: { type, key: `${type}:${qHash}` } };
}

/** The open plain-text gate of a worker fleet-route started; null clears it. */
function recordGate(w, gate, gateEvent) {
  let shouldLog = false;
  const releaseLock = acquireSpawnLock();
  try {
    const state = readState();
    const known = state.workers?.[targetOf(w)];
    if (!known) return;
    let changed = false;
    if (gate !== undefined) {
      if (gate) known.gate = gate;
      else {
        delete known.gate;
        delete known.lastGateKey;
      }
      changed = true;
    }
    if (gateEvent && known.lastGateKey !== gateEvent.key) {
      known.lastGateKey = gateEvent.key;
      shouldLog = Boolean(w.runId);
      changed = true;
    }
    if (changed) writeState(state);
  } finally {
    releaseLock();
  }
  if (shouldLog) tryAppendFact("intervention", w.runId, { kind: "gate", gate: gateEvent.type });
}

/** Whether the question recorded for this worker has been answered some other way. */
function gateAnswered(w, text) {
  const gate = readWorkers()[targetOf(w)]?.gate;
  const agent = gate && agentFor(w, workmux.status());
  if (!agent) return false;
  return agentAt(agent) !== gate.turn || questionHash(text) !== gate.question || isRunningFooter(text) ||
    (agent.status === "working" && !openHumanPrompt(text, w.harness));
}

/** A permission dialog is answered where it shows, so the human is asked only once. */
function windowOwned(w) {
  return `tell the human that ${targetOf(w)} (${w.harness}) is at a permission dialog, to answer in that worker's window (\`workmux dashboard\`); don't ask them its question yourself or offer to answer it, and fix the standing permissions instead (\`fleet-route permissions\`)`;
}

/** What the orchestrator needs to answer a permission dialog, or point the human at it. */
function dialogResult(w, dialog) {
  const codemaxxing = isCodemaxxing(w);
  const { safe, reason } = classifyDialog(dialog, w.path, { codemaxxing });
  const sel = targetOf(w);
  const who = dialog.agent ? `its ${dialog.agent} subagent` : "the worker";
  const deny = `\`fleet-worker deny ${sel}\``;
  const next = codemaxxing
    ? `codemaxxing and ${reason}: auto-approving (or ${deny})`
    : `${windowOwned(w)} (dialog id ${dialog.id})`;
  return {
    outcome: `permission dialog open, raised by ${who}: ${dialog.tool}: ${oneLine(dialog.detail, Infinity)} | next: ${next}`,
    code: 2,
    gateEvent: { type: "permission", key: `permission:${dialog.id}` },
  };
}

const holdTarget = (w) => ({ slug: slugOrPath(w.repo), pr: w.pr, branches: [...branchesOf(w), pushBranch(w)] });

function lookHoldOn(w) {
  if (!w.repo || w.role === "review") return null;
  const looks = listHolds().filter(isLookHold);
  if (!looks.length) return null;
  const target = holdTarget(w);
  return looks.find((h) => holdMatches(h, target)) ?? null;
}

function lookAsked(w, agent, text) {
  const shown = lookOnScreen(text, w.harness, w.agent);
  if (shown || w.harness !== "claude-code" || !endedTurn(agent)) return shown;
  return lookInMessage(lastAssistantMessage(agent.workdir, workmux.sessionId(agent.pane_id, agent.workdir)), w.agent);
}

export function readLookFacts(w, agent, text) {
  const isAsking = Boolean(agent && text) && (endedTurn(agent) || openHumanPrompt(text, w.harness));
  const asked = isAsking ? lookAsked(w, agent, text) : null;
  const hold = lookHoldOn(w);
  const saved = readLastLook(targetOf(w));
  const isSaved = Boolean(saved) && saved.runId === (w.runId ?? null);
  if (asked) {
    const isSame = isSaved && saved.key === lookKey(w, asked);
    return { question: asked, hold, isNew: !isSame, released: !hold && isSame && Boolean(saved.released) };
  }
  if (!hold) return null;
  const question = isSaved ? saved.question : (isAsking && asksSomething(text, w.harness) ? gateQuestion(text) : null);
  return { question, hold, isNew: false };
}

/** A turn that ends in the question the human already released is over. */
export const endsOnReleasedLook = (w, agent, text) => !openHumanPrompt(text, w.harness) && Boolean(readLookFacts(w, agent, text)?.released);

/** The look finish and cleanup still wait on: not the question the human already released. */
export function pendingLook(w, agent, text) {
  const look = readLookFacts(w, agent, text);
  return look && !look.released ? look : undefined;
}

export function recordLook(w, { question, hold, isNew }) {
  if (!isNew) return hold;
  const key = lookKey(w, question);
  const on = hold ?? addHold({
    slug: slugOrPath(w.repo), repo: w.repo, ...(w.pr ? { pr: w.pr } : { branch: w.pushTo ?? w.branch }), until: "human", reason: `${LOOK_REASON}: ${oneLine(question, 300)}`,
  }).hold;
  saveLastLook(targetOf(w), { key, question, runId: w.runId ?? null });
  appendLedger(w.repo, `waiting on the human (codemaxxing): ${targetOf(w)} asks about the look: ${oneLine(question, 300)}`);
  addNotice(w, {
    kind: "look",
    pr: on?.pr ? { slug: on.slug, number: on.pr } : null,
    reason: question,
    key: `${w.runId ?? targetOf(w)}\n${key}`,
  });
  const problem = !hold && w.pr ? stopAutoMerge(makeGhHelper(), on.slug, w.pr, w.repo) : null;
  if (problem) appendLedger(w.repo, `${targetOf(w)} is held for the look, but ${problem}`);
  return on;
}

export function waitsOnLook(w, agent, text) {
  const look = readLookFacts(w, agent, text);
  if (!look?.question) return null;
  const hold = recordLook(w, look);
  const asks = `waiting on the human: it asks about the look: "${oneLine(look.question, 300)}"`;
  const dialog = openAnyDialog(text, w.harness);
  const send = dialog
    ? `give their answer with \`fleet-worker approve\` or \`deny\` \`${targetOf(w)} --human ${dialog.id}\``
    : `send it their answer with \`fleet-worker send ${targetOf(w)}\``;
  if (!hold) return { outcome: `${asks} | next: the look was released: ${send}`, code: 2, isReleased: true };
  const release = `fleet-worker release ${hold.pr ?? hold.branch} --human --look --repo ${shq(w.repo)}`;
  return { outcome: `${asks} | next: ask the human; only after their answer run \`${release}\`, then ${send}`, code: 2 };
}

function orLook(w, agent, text, res) {
  if (!agent || ![0, 2].includes(res.code) || !isCodemaxxing(w)) return res;
  const dialog = openAnyDialog(text, w.harness);
  return (dialog && !lookInDialog(dialog, w.harness) ? null : waitsOnLook(w, agent, text)) ?? res;
}

const AUTO_ANSWER_MAX_ATTEMPTS = CONFIG.finish.max_tries;
const AUTO_ANSWER_GATE_TEXT = "Proceed with your recommended option.";
const AUTO_ANSWER_CONTINUE_TEXT = "Continue with the recommended option.";

function dialogStepKeys(dialog, verb = "approve") {
  if (!dialog.harness || dialog.harness === "claude-code") {
    const key = verb === "approve" ? dialog.yes : dialog.no;
    return { args: ["-l", String(key)], label: String(key) };
  }
  const target = dialog.harness === "agy"
    ? (verb === "approve" ? dialog.yes : dialog.no)
    : (verb === "approve" ? dialog.yesIndex : dialog.noIndex);
  const cursor = dialog.harness === "agy" ? dialog.cursor : dialog.cursorIndex;
  if (target === null || target === undefined) return { args: ["Enter"], label: "Enter" };
  const delta = cursor === null || cursor === undefined ? 0 : target - cursor;
  const move = delta > 0 ? "Down" : "Up";
  const moves = Array(Math.abs(delta)).fill(move);
  const args = [...moves, "Enter"];
  return { args, label: args.join("+") };
}

function sendDialogKey(agent, dialog, verb = "approve") {
  if (!agent?.pane_id) return { ok: false, error: "workmux reports no pane id" };
  const { args, label } = dialogStepKeys(dialog, verb);
  const r = spawnSync("tmux", ["send-keys", "-t", agent.pane_id, ...args], { encoding: "utf8" });
  if (r.status !== 0) return { ok: false, error: `tmux send-keys failed: ${(r.stderr || "").trim()}` };
  return { ok: true, label };
}

function bumpAttempt(attempts, key) {
  const count = (attempts.get(key) || 0) + 1;
  attempts.set(key, count);
  return count;
}

function stopAutoAnswer(w, kind, id, count) {
  appendLedger(w.repo, `auto-answer-stopped (codemaxxing): ${targetOf(w)} ${kind} ${id}: failed after ${count} attempts`);
  return { answered: false, outcome: `codemaxxing auto-answer stopped for ${kind} ${id} after ${count} attempts`, code: 1 };
}

export const quotaMenuOpen = (w, text) => w.harness === "agy" && Boolean(text) && Boolean(agyQuotaMenu(text));

/** Whether its agent still has work running, which workmux can show as "done" for agy. */
export const stillWorking = (w, agent, text) => Boolean(agent) && !quotaMenuOpen(w, text) &&
  (agent.status === "working" || isRunningFooter(text) || Boolean(agyBackgroundTask(text, w.harness)) ||
    (w.harness === "agy" && awaitsSubagent(text)));

function quotaMenuResult(w, agent, text) {
  const f = classifyWorker(w, agent && asSnapshot(agent), text);
  if (f?.kind === "quota") {
    recordFinding(w, f);
    return { outcome: `not sent: agy's quota menu is open (resets by ${f.until}); Enter picks a paid option; ${handoffHint(w)}`, code: 4 };
  }
  return { outcome: `not sent: agy's quota menu is open; Enter picks a paid option; ${handoffHint(w)}`, code: 4 };
}

/** Counted with `finish`'s tries, so `wait`, `send` and `finish` share one limit per question and commit. */
function savedAttempts(w) {
  const target = targetOf(w);
  if (!readWorkers()[target]) return new Map();
  const head = headOf(w);
  return {
    get: (key) => readFinish(target, head).tries[key],
    set: (key, count) => saveFinish(target, head, (entry) => ({ ...entry, tries: { ...entry.tries, [key]: count } })),
  };
}

/** `wait`, `send` and `finish` can see the same question at once: the lock leaves it to one of them. */
function answerUnlessBusy(w, agent, text, attempts) {
  const release = workerLock(targetOf(w));
  if (!release) return { answered: false, busy: true, outcome: "another fleet-worker command is on it", code: 5 };
  try {
    const now = agentFor(w, workmux.status());
    if (agentAt(now) !== agentAt(agent)) return { answered: false, busy: true, outcome: "its turn changed before it was answered", code: 5 };
    return autoAnswer(w, agent, text, attempts);
  } finally {
    release();
  }
}

export function autoAnswer(w, agent, text, attempts = savedAttempts(w)) {
  if (quotaMenuOpen(w, text)) {
    const res = quotaMenuResult(w, agent, text);
    return { answered: false, outcome: res.outcome, code: res.code };
  }
  const sel = targetOf(w);
  const dialog = agent ? openAnyDialog(text, w.harness) : null;
  const look = dialog && !lookInDialog(dialog, w.harness) ? null : waitsOnLook(w, agent, text);
  if (look) return { answered: false, outcome: look.outcome, code: look.code };
  if (dialog) {
    const count = bumpAttempt(attempts, `dialog:${dialog.id}`);
    if (count > AUTO_ANSWER_MAX_ATTEMPTS) return stopAutoAnswer(w, "dialog", dialog.id, count);
    const sent = sendDialogKey(agent, dialog, "approve");
    if (!sent.ok || !dialogClosed(w, dialog.id, "dialog")) {
      return stopAutoAnswer(w, "dialog", dialog.id, count);
    }
    const agentNote = dialog.agent ? ` (${dialog.agent} agent)` : "";
    appendLedger(w.repo, `auto-approve (codemaxxing): ${sel} ${dialog.tool}${agentNote}: ${oneLine(dialog.detail, 200)} -> key ${sent.label}`);
    recordGate(w, null);
    return { answered: true };
  }
  const form = agent && w.harness === "copilot" ? copilotQuestionForm(text) : null;
  if (form) {
    const count = bumpAttempt(attempts, `question-form:${form.id}`);
    if (count > AUTO_ANSWER_MAX_ATTEMPTS) return stopAutoAnswer(w, "question-form", form.id, count);
    const sent = sendDialogKey(agent, { harness: "copilot", yesIndex: form.optionIndex, cursorIndex: form.cursorIndex }, "approve");
    if (!sent.ok || !dialogClosed(w, form.id, "question-form")) {
      return stopAutoAnswer(w, "question-form", form.id, count);
    }
    appendLedger(w.repo, `auto-answer (codemaxxing): ${sel} question-form: ${oneLine(form.question, 200)} -> ${oneLine(form.choiceText, 200)}`);
    recordGate(w, null);
    return { answered: true };
  }
  if (agent && interrupted(text, w.harness)) {
    const count = bumpAttempt(attempts, "interrupted:turn");
    if (count > AUTO_ANSWER_MAX_ATTEMPTS) return stopAutoAnswer(w, "interrupted", "turn", count);
    const r = workmux.send(sel, AUTO_ANSWER_CONTINUE_TEXT);
    if (r.code !== 0) return stopAutoAnswer(w, "interrupted", "turn", count);
    appendLedger(w.repo, `auto-answer (codemaxxing): ${sel} interrupted -> "${AUTO_ANSWER_CONTINUE_TEXT}"`);
    return { answered: true };
  }
  const qHash = questionHash(text).slice(0, 8);
  const count = bumpAttempt(attempts, `gate:${qHash}`);
  if (count > AUTO_ANSWER_MAX_ATTEMPTS) return stopAutoAnswer(w, "gate", qHash, count);
  const tail = outputTail(text);
  const question = tail.findLast((l) => /\?\s*$/.test(l) && GATE.some((re) => re.test(l))) ?? tail.at(-1) ?? "";
  const r = workmux.send(sel, AUTO_ANSWER_GATE_TEXT);
  if (r.code !== 0) return stopAutoAnswer(w, "gate", qHash, count);
  appendLedger(w.repo, `auto-answer (codemaxxing): ${sel} gate: ${oneLine(question, 200)} -> "${AUTO_ANSWER_GATE_TEXT}"`);
  recordGate(w, null);
  return { answered: true };
}

export function settle(w, agent, text = capture(w)) {
  const { finding, ...settled } = readTurn(w, agent, text);
  if (finding?.kind === "quota") recordFinding(w, finding);
  if (finding?.kind === "suspected") sync({ quiet: true }, SOURCE);
  return settled;
}

export function readTurn(w, agent, text) {
  const dialog = agent ? openClaudeDialog(text, w.harness) : null;
  if (dialog) return dialogResult(w, dialog);
  if (agent && interrupted(text, w.harness)) {
    return { outcome: `its turn was interrupted: tell it what to do with \`fleet-worker send ${targetOf(w)}\``, code: 2, gate: null };
  }
  const f = classifyWorker(w, agent && asSnapshot(agent), text);
  if (f?.kind === "rate-limit") {
    return { outcome: "rate limited (transient); retry after backoff or re-run with --retry-rate-limit", code: 7 };
  }
  if (f?.kind === "quota") {
    return { outcome: `usage limit, resets by ${f.until}; ${handoffHint(w)}`, code: 4, finding: f };
  }
  if (f?.kind === "suspected") {
    return { outcome: `quota-like error with no reset time in its output; ${handoffHint(w)}`, code: 4, finding: f };
  }
  if (!agent) return { outcome: `agent gone (exited, or its window closed); ${handoffHint(w)}`, code: 6 };
  if (openHumanPrompt(text, w.harness)) {
    const dialog = w.harness === "agy" ? agyDialog(text) : null;
    if (dialog || permissionDialog(text)) {
      const id = dialog?.id || questionHash(text).slice(0, 16);
      return {
        outcome: `waiting for the human on ${w.harness === "agy" ? "an" : "a"} ${w.harness} permission dialog: ${windowOwned(w)}`,
        code: 2,
        gateEvent: { type: "permission", key: `permission:${id}` },
      };
    }
    return { outcome: `waiting for the human: read \`workmux capture ${targetOf(w)}\` and relay its question${codemaxxingHint(w)}`, code: 2, ...plainGate(agent, text) };
  }
  if ((endedOnItsOwn(agent.status) || agent.status === "waiting") && asksHuman(text)) {
    return { outcome: `${w.harness} shows ${agent.status}, but its last output asks the human something: treat it as waiting and read \`workmux capture ${targetOf(w)}\`${codemaxxingHint(w)}`, code: 2, ...plainGate(agent, text) };
  }
  if (agent.status === "waiting") return { outcome: "workmux reports waiting without an open prompt; still waiting (its output asks nothing)", code: 5 };
  if (agent.status === "working") return { outcome: "took its first turn (working)", code: 0 };
  if (awaitsSubagent(text)) {
    return { outcome: `${w.harness} shows done, but it is waiting on a subagent and wakes with the result: wait again`, code: 5, subagent: true };
  }
  if (endedOnItsOwn(agent.status) && agyBackgroundTask(text, w.harness)) {
    return { outcome: `${w.harness} shows done, but a background task is still running`, code: 5, backgroundTask: true };
  }
  if (!endedTurn(agent)) return { outcome: "it has not reported a turn yet", code: 5 };
  return { outcome: `done; read its final report (\`workmux capture ${targetOf(w)} -n 60\`) before acting`, code: 0, done: true, gate: null };
}

function prunedResult(w) {
  const pruned = readWorkers()[targetOf(w)]?.pruned;
  if (!pruned || fs.existsSync(w.path)) return null;
  return { outcome: `done; it pruned itself, its last output is in ${pruned.log}`, code: 0 };
}

// Claude Code's screen has no scrollback, so a long report pushes its own first line off it.
function reportOffScreen(w, agent, text) {
  if (w.harness !== "claude-code" || !text || showsReportLine(text)) return null;
  const message = lastAssistantMessage(agent.workdir, workmux.sessionId(agent.pane_id, agent.workdir));
  return messageReportsFinished(message) ? message : null;
}

export const reportedBlock = (w, agent, text) => blockedReason((agent && reportOffScreen(w, agent, text)) ?? text);

const finishedTurn = (w, agent, text) => agent?.status === "done" ||
  (agent?.status === "check" && classifyWorker(w, asSnapshot(agent), text)?.kind === "ok");

export const reportsFinished = (w, agent, text) => finishedTurn(w, agent, text) &&
  (finalReport(text) || reportOffScreen(w, agent, text)) &&
  !isRunningFooter(text) && !openHumanPrompt(text, w.harness) && (!asksHuman(text) || Boolean(readLookFacts(w, agent, text)?.released)) &&
  !awaitsSubagent(text) &&
  !agyBackgroundTask(text, w.harness);

function pruneMode(w, res, firstTurn) {
  if (firstTurn && res.code === 6) return "never-started";
  if (!res.done || !endedOnItsOwn(res.agent?.status)) return null;
  return reportsFinished(w, res.agent, capture(w)) ? "finished" : "done-merged";
}

function pruneAfterWait(w, res, firstTurn) {
  const known = readWorkers()[targetOf(w)];
  if (!known || known.pruned || !fs.existsSync(w.path)) return res;
  const mode = pruneMode(w, res, firstTurn);
  if (!mode) return res;
  const lastOutput = capture(w, 40)?.trimEnd();
  let item;
  try {
    item = runCleanup({ kill: true, "kill-dirty": mode === "never-started" }, { worker: w, mode })?.candidates[0];
  } catch (e) {
    return { ...res, outcome: `${res.outcome}; cleanup failed: ${e.message}` };
  }
  if (!item) return res;
  const { reason, action, skipReasons, patchFile, releasedIssue, log } = item;
  const removed = action === "killed";
  const note = removed
    ? `removed the worker (${reason})${log ? `, full output in ${log}` : ""}${patchFile ? `, uncommitted changes saved in ${patchFile}` : ""}${releasedIssue ? `, released #${releasedIssue}` : ""}`
    : `kept the worker: ${skipReasons.join("; ")}${patchFile ? ` (patch: ${patchFile})` : ""}`;
  const outcome = removed && mode === "never-started" ? "never started; spawn it again" : res.outcome;
  return {
    ...res, outcome: `${outcome}; ${note}`,
    cleanup: { reason, removed, skipReasons, patchFile, releasedIssue },
    ...(removed && lastOutput ? { lastOutput } : {}),
  };
}

const REPORTED_CODES = new Set([0, 2, 4, 6, 7]);

function tellCallerNotices(w, code, outcome) {
  try {
    const parent = w.parent?.orchestrator;
    if (!parent) return;
    if (workmux.orchestratorId(process.env.TMUX_PANE) === parent) {
      const sawOutcome = REPORTED_CODES.has(code) && !String(outcome).startsWith("not sent: the question you are answering");
      if (!sawOutcome) return;
      const target = targetOf(w);
      if (noticesIn("pending").some((n) => n.orchestrator === parent && n.worker === target)) {
        moveNotices((n) => n.orchestrator === parent && n.worker === target, "pending", "seen");
      }
      return;
    }
    deliverNotices(parent);
  } catch (e) {
    console.error(`warning: notices not updated: ${e.message}`);
  }
}

function report(w, { outcome, code, cleanup, lastOutput, gate, gateEvent }, start, opts, retries = 0) {
  if (gate !== undefined || gateEvent !== undefined) recordGate(w, gate, gateEvent);
  tellCallerNotices(w, code, outcome);
  const agent = agentFor(w, workmux.status());
  const r = {
    worker: targetOf(w), harness: w.harness, status: agent?.status || "gone", outcome,
    waitedSeconds: Math.round((Date.now() - start) / 1000),
    ...(retries ? { retries } : {}),
    ...(cleanup ? { cleanup } : {}),
    ...(lastOutput ? { lastOutput } : {}),
  };
  if (opts.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`${r.worker}: ${outcome} (status ${r.status}, waited ${r.waitedSeconds}s${retries ? `, ${retries} ${retries === 1 ? "retry" : "retries"}` : ""})`);
    if (lastOutput) console.log(`--- last output ---\n${lastOutput}`);
  }
  process.exit(code);
}

function timedOut(w, agent, attempts) {
  const settleOrAnswer = (text) => {
    const res = settle(w, agent, text);
    const look = orLook(w, agent, text, res);
    if (look !== res || res.code !== 2 || !isCodemaxxing(w)) return look;
    const answered = answerUnlessBusy(w, agent, text, attempts);
    return answered.answered
      ? { outcome: "timed out; auto-answered open gate", code: 5 }
      : { outcome: answered.outcome, code: answered.code };
  };
  const text = capture(w);
  if (agent?.status === "check") return settleOrAnswer(text);
  if (openHumanPrompt(text, w.harness) || agent?.status === "waiting" ||
    (agent?.status === "done" && (awaitsSubagent(text) || agyBackgroundTask(text, w.harness)))) {
    return settleOrAnswer(text);
  }
  if (agent && agent.status !== "working" && !endedTurn(agent)) return { outcome: "timed out; it has not reported a turn yet", code: 5 };
  return { outcome: "timed out; still working", code: 5 };
}

export function pacerFor(w, { timeout, interval, paced }, { open = openWaiter, instanceOf = workmux.instance, pause = sleep } = {}) {
  const since = paced ? lastSeqs() : null;
  const subscribe = (paneId) => {
    const instance = instanceOf();
    if (!instance) return undefined;
    return open({ instance, worktree: w.path, paneId, since, connectTimeoutMs: TERMINAL.event_connect_timeout_ms });
  };
  return createPacer({
    timeout, interval, sleep: pause, now: Date.now,
    safety: Math.max(interval, TERMINAL.safety_check_seconds * 1000),
    subscribe: paced ? subscribe : null,
  });
}

export function pollTurn(w, turn) {
  const pace = pacerFor(w, turn);
  try {
    return watchTurn(w, turn, pace);
  } finally {
    pace.close();
  }
}

function watchTurn(w, { start, prevAt, timeout, interval, firstTurn, any }, pace) {
  let seen = false;
  let sawWorking = false;
  let statusReadRetries = 0;
  let agent = null;
  const attempts = readWorkers()[targetOf(w)] ? undefined : new Map();
  const resolveExit2 = (res, curAgent, curText) => {
    const look = orLook(w, curAgent, curText, res);
    if (look !== res || res.code !== 2 || !isCodemaxxing(w)) return { ...look, agent: curAgent };
    const answered = answerUnlessBusy(w, curAgent, curText, attempts);
    return answered.answered || answered.busy ? null : { outcome: answered.outcome, code: answered.code, agent: curAgent };
  };
  const check = () => {
    const agents = workmux.status();
    if (!agents) {
      if (statusReadRetries++ >= TERMINAL.status_read_max_retries) {
        return { outcome: `could not read workmux status after ${TERMINAL.status_read_max_retries} retries`, code: 1, agent: null };
      }
      return null;
    }
    statusReadRetries = 0;
    agent = agentFor(w, agents);
    if (agent) seen = true;
    const text = agent ? capture(w) : null;
    const runningFooter = isRunningFooter(text);
    if (agent && quotaMenuOpen(w, text)) {
      return { ...settle(w, agent, text), agent };
    }
    if (agent?.status === "working" || runningFooter || agyBackgroundTask(text, w.harness)) sawWorking = true;
    const at = agentAt(agent) || 0;
    const fresh = prevAt !== null ? (at >= start && at > prevAt) : at >= start;
    if (agent && openHumanPrompt(text, w.harness)) {
      return resolveExit2(settle(w, agent, text), agent, text);
    }
    if (agent && runningFooter) {
      if (firstTurn) return { outcome: "took its first turn (working)", code: 0, agent };
      return null;
    }
    if (agent?.status === "waiting") {
      if (asksHuman(text)) {
        return resolveExit2(settle(w, agent, text), agent, text);
      }
      const look = isCodemaxxing(w) && !openAnyDialog(text, w.harness) && waitsOnLook(w, agent, text);
      return look ? { ...look, agent } : null;
    }
    if (endedOnItsOwn(agent?.status) && awaitsSubagent(text)) {
      const settled = settle(w, agent, text);
      if (!settled.subagent) {
        return resolveExit2(settled, agent, text);
      }
      if (firstTurn) return { outcome: "took its first turn (waiting on a subagent)", code: 0, agent };
      const failed = nudgeStalledSubagentWait(w, agent);
      if (failed) return { ...failed, agent };
      return null;
    }
    if (endedOnItsOwn(agent?.status) && agyBackgroundTask(text, w.harness)) {
      const settled = settle(w, agent, text);
      if (!settled.backgroundTask) {
        return resolveExit2(settled, agent, text);
      }
      if (firstTurn) return { outcome: "took its first turn (running a background task)", code: 0, agent };
      return null;
    }
    if (agent && agent.status !== "working" && !endedTurn(agent)) return null;
    if (agent && (firstTurn || (agent.status !== "working" && (any || sawWorking || fresh)))) {
      return resolveExit2(settle(w, agent, text), agent, text);
    }
    if (!agent && seen) return { ...settle(w, null), agent: null };
    return null;
  };
  const watch = () => check() ?? (pace.next({ paneId: agent?.pane_id, hurry: statusReadRetries > 0 }) ? watch() : null);
  const settled = watch();
  if (settled) return settled;
  if (firstTurn && !seen) {
    const s = settle(w, null);
    return s.code === 4 || s.code === 7 ? { ...s, agent: null } : {
      outcome: `never reported a status: look at its window (\`workmux dashboard\`; a folder-trust dialog stops it here) and check that status hooks are installed (\`workmux setup --hooks\`); release the claim and ${handoffHint(w)}`,
      code: 6,
      agent: null,
    };
  }
  return { ...timedOut(w, agent, attempts), agent };
}

/**
 * Sends the collect-the-result prompt, once per ended turn, when a subagent wait has passed
 * its grace period: the result was probably lost. Only for workers fleet-route started, the
 * ones it can record the nudge on. Returns a settled result if the send failed.
 */
export function nudgeStalledSubagentWait(w, agent, sendOpts) {
  const { grace_seconds: grace, prompt } = TERMINAL.subagent_wait;
  const turnEnded = agentAt(agent);
  if (!turnEnded || Date.now() - turnEnded < grace * 1000) return null;
  const known = readWorkers()[targetOf(w)];
  if (!known || known.subagentNudgedTurn === turnEnded) return null;
  const failed = sendContinue(w, prompt, sendOpts);
  if (failed) return failed;
  saveWorker({ ...known, subagentNudgedTurn: turnEnded });
  return null;
}

/** `answer` is for a caller that holds the worker's lock already. */
export function sendContinue(w, prompt = RETRY_PROMPT, { answer = answerUnlessBusy } = {}) {
  const screen = capture(w);
  if (quotaMenuOpen(w, screen)) return quotaMenuResult(w, agentFor(w, workmux.status()), screen);
  const look = isCodemaxxing(w) && waitsOnLook(w, agentFor(w, workmux.status()), screen);
  if (look) return { outcome: `not sent: ${look.outcome}`, code: look.code };
  const dialog = openAnyDialog(screen, w.harness);
  if (dialog) {
    if (!isCodemaxxing(w)) return dialogResult(w, dialog);
    const agent = agentFor(w, workmux.status());
    const answered = answer(w, agent, screen);
    if (!answered.answered) return { outcome: answered.outcome, code: answered.code };
  }
  const r = workmux.send(targetOf(w), prompt);
  if (r.code === 0) {
    if (w.runId) tryAppendFact("intervention", w.runId, { kind: "continue", actor: "auto" });
    return null;
  }
  if (r.code === 3) {
    if (isCodemaxxing(w)) {
      const retryScreen = capture(w);
      const answered = answer(w, agentFor(w, workmux.status()), retryScreen);
      return answered.answered ? null : { outcome: answered.outcome, code: answered.code };
    }
    return { outcome: `not sent: it is waiting on a dialog your text would answer; read \`workmux capture ${targetOf(w)}\``, code: 2 };
  }
  if (r.code === 5 || r.code === 7) return settle(w, null);
  return { outcome: `workmux send failed (exit ${r.code}): ${r.err.trim().split("\n")[0] || "no output"}`, code: 1 };
}

export const FIRST_TURN_TIMEOUT = "3m";

export function waitFor(sel, opts) {
  const w = resolveWorker(sel);
  const firstTurn = !!opts["first-turn"];
  const timeout = Math.min(parseDuration(opts.timeout || (firstTurn ? FIRST_TURN_TIMEOUT : "10m"), "--timeout"), 30 * 60e3);
  const { interval, paced } = pacing(opts);
  const retryRateLimit = !!opts["retry-rate-limit"];
  const backoffMs = retryRateLimit
    ? parseDuration(opts.backoff || `${TERMINAL.rate_limit_retry.backoff_seconds}s`, "--backoff") : 0;
  const maxRetries = opts["max-retries"] !== undefined
    ? Number(opts["max-retries"]) : TERMINAL.rate_limit_retry.max_retries;
  if (retryRateLimit && (!Number.isInteger(maxRetries) || maxRetries < 0)) {
    die("--max-retries must be a non-negative integer");
  }
  const overallStart = Date.now();
  const gone = prunedResult(w);
  if (gone) report(w, gone, overallStart, opts);
  const attempts = retryRateLimit ? maxRetries + 1 : 1;
  let attemptStart = overallStart;
  let prevAt = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const res = pollTurn(w, {
      start: attemptStart,
      prevAt,
      timeout,
      interval,
      paced,
      firstTurn: firstTurn && attempt === 0,
      any: attempt === 0 ? !!opts.any : false,
    });
    if (!retryRateLimit || res.code !== 7) {
      report(w, prunedResult(w) || pruneAfterWait(w, res, firstTurn && attempt === 0), overallStart, opts, attempt);
    }
    if (attempt >= maxRetries) {
      report(w, { outcome: `rate limited (transient); gave up after ${maxRetries} ${maxRetries === 1 ? "retry" : "retries"}`, code: 7 }, overallStart, opts, attempt);
    }
    prevAt = agentAt(res.agent) || 0;
    sleep(backoffMs);
    const sendErr = sendContinue(w);
    if (sendErr) report(w, sendErr, overallStart, opts, attempt + 1);
    attemptStart = toWholeSeconds(Date.now());
  }
}

const pollInterval = (opts) => Math.max(1e3, Math.min(parseDuration(opts.interval || "5s", "--interval"), 60e3));

export const pacing = (opts) => ({ interval: pollInterval(opts), paced: !opts.interval });

const turnTimeout = (opts) => Math.min(parseDuration(opts.timeout || "10m", "--timeout"), 30 * 60e3);

function followTurn(w, { start, timeout, interval, paced }) {
  const left = Math.max(0, timeout - (Date.now() - start));
  return pollTurn(w, { start, prevAt: null, timeout: left, interval, paced, firstTurn: false, any: true });
}

function sent(w, window) {
  const agent = agentFor(w, workmux.status());
  if (agent && !endedTurn(agent)) return followTurn(w, window);
  const text = capture(w);
  const res = settle(w, agent, text);
  const isNewTurn = agentAt(agent) >= toWholeSeconds(window.start);
  return { ...(isNewTurn ? orLook(w, agent, text, res) : res), agent };
}

function pruneIfTurnEndedSinceSend(w, res, sentAt) {
  const endedSince = agentAt(res.agent) >= toWholeSeconds(sentAt);
  return res.done && endedSince && reportsFinished(w, res.agent, capture(w)) ? pruneAfterWait(w, res, false) : res;
}

const SEND_EXITS = {
  0: sent,
  3: (w, window) => {
    const screen = capture(w);
    if (quotaMenuOpen(w, screen)) return quotaMenuResult(w, agentFor(w, workmux.status()), screen);
    const dialog = openAnyDialog(screen, w.harness);
    if (isCodemaxxing(w)) {
      const agent = agentFor(w, workmux.status());
      if (!dialog && waitsOnLook(w, agent, screen)) {
        return { outcome: `not sent: its question about the look is open as a form: the human picks in that worker's window (\`workmux dashboard\`)`, code: 2 };
      }
      const answered = answerUnlessBusy(w, agent, screen);
      return answered.answered ? followTurn(w, window) : { outcome: answered.outcome, code: answered.code };
    }
    return dialog ? dialogResult(w, dialog)
      : { outcome: `not sent: it is waiting on a dialog your text would answer; read \`workmux capture ${targetOf(w)}\``, code: 2 };
  },
  5: (w) => settle(w, null),
  7: (w) => settle(w, null),
  124: (w) => timedOut(w, agentFor(w, workmux.status())),
};

export function sendCmd(sel, text, opts) {
  const w = resolveWorker(sel);
  if (!text && !opts.file) die("send needs text or --file");
  const window = { start: Date.now(), timeout: turnTimeout(opts), ...pacing(opts) };
  const screen = capture(w);
  if (quotaMenuOpen(w, screen)) {
    report(w, quotaMenuResult(w, agentFor(w, workmux.status()), screen), window.start, opts);
  }
  const look = isCodemaxxing(w) && waitsOnLook(w, agentFor(w, workmux.status()), screen);
  if (look && !look.isReleased) report(w, { ...look, outcome: `not sent: ${look.outcome}` }, window.start, opts);
  const dialog = openAnyDialog(screen, w.harness);
  if (dialog) {
    if (!isCodemaxxing(w)) {
      const res = dialogResult(w, dialog);
      report(w, { ...res, outcome: `not sent: ${res.outcome}` }, window.start, opts);
    }
    const answered = answerUnlessBusy(w, agentFor(w, workmux.status()), screen);
    if (!answered.answered) report(w, { outcome: answered.outcome, code: answered.code }, window.start, opts);
  }
  if (!opts.force && gateAnswered(w, screen)) {
    report(w, { outcome: `not sent: the question you are answering was already answered in its window; read \`workmux capture ${targetOf(w)}\`, and if it asks something now run \`fleet-worker wait ${targetOf(w)}\` (--force sends anyway)`, code: 2 }, window.start, opts);
  }
  const secs = Math.round(window.timeout / 1000);
  const until = workmux.sendSupports("check") ? "working,done,waiting,check" : "working,done,waiting";
  const r = workmux.send(targetOf(w), text, { wait: true, until, timeoutSeconds: secs, file: opts.file });
  if (r.code === 0 || r.code === 124) {
    recordGate(w, null);
    saveLastLook(targetOf(w), null);
    if (w.runId) {
      let textBytes = null;
      if (!opts.file) textBytes = Buffer.byteLength(String(text ?? ""), "utf8");
      else {
        try {
          textBytes = fs.statSync(opts.file).size;
        } catch (e) {
          console.error(`${program}: warning: send text size not read: ${e.message.replaceAll("\n", " ")}`);
        }
      }
      tryAppendFact("intervention", w.runId, {
        kind: "send",
        actor: "orchestrator",
        ...(textBytes !== null ? { text_bytes: textBytes } : {}),
      });
    }
  }
  const handle = SEND_EXITS[r.code];
  const res = handle ? handle(w, window) : { outcome: `workmux send failed (exit ${r.code}): ${r.err.trim().split("\n")[0] || "no output"}`, code: 1 };
  report(w, r.code === 0 ? pruneIfTurnEndedSinceSend(w, res, window.start) : res, window.start, opts);
}

// ---------- approve / deny ----------

/** Waits for the answered dialog to leave the pane; false when it is still the open one. */
function dialogClosed(w, id, kind = "dialog") {
  for (let i = 0; i < 10; i++) {
    sleep(500);
    const open = kind === "question-form"
      ? copilotQuestionForm(capture(w))?.id
      : openAnyDialog(capture(w), w.harness)?.id;
    if (open !== id) return true;
  }
  return false;
}

export function answerCmd(verb, sel, opts) {
  const w = resolveWorker(sel);
  const codemaxxing = isCodemaxxing(w);
  const window = { start: Date.now(), timeout: turnTimeout(opts), ...pacing(opts) };
  const agent = agentFor(w, workmux.status());
  const screen = agent ? capture(w) : null;
  if (screen && quotaMenuOpen(w, screen)) {
    const res = quotaMenuResult(w, agent, screen);
    die(`${targetOf(w)}: ${res.outcome}`, res.code);
  }
  const dialog = screen ? openAnyDialog(screen, w.harness) : null;
  if (!dialog) die(`${targetOf(w)}: no ${codemaxxing ? "" : "Claude Code "}permission dialog is open; nothing sent`);
  if (verb === "approve" && !codemaxxing && dialog.unreadable) {
    die(`${targetOf(w)}: not approved, nothing sent. ${dialogResult(w, dialog).outcome}`, 2);
  }
  if (opts.human && opts.human !== dialog.id) {
    die(`${targetOf(w)}: the open dialog is ${dialog.id}, not ${opts.human}; nothing sent. ${dialogResult(w, dialog).outcome}`, 2);
  }
  if (verb === "approve" && !codemaxxing && !opts.human && !classifyDialog(dialog, w.path).safe) {
    die(`${targetOf(w)}: not approved, nothing sent. ${dialogResult(w, dialog).outcome}`, 2);
  }
  const look = codemaxxing && lookInDialog(dialog, w.harness) && waitsOnLook(w, agent, screen);
  if (look && !(look.isReleased && opts.human)) die(`${targetOf(w)}: nothing sent: ${look.outcome}`, look.code);
  const sent = sendDialogKey(agent, dialog, verb);
  if (!sent.ok) die(`${targetOf(w)}: ${sent.error}; nothing sent`);
  if (!dialogClosed(w, dialog.id, "dialog")) die(`${targetOf(w)}: sent ${sent.label} but the dialog is still open; read \`workmux capture ${targetOf(w)}\``);
  if (look) saveLastLook(targetOf(w), null);
  const label = verb === "approve" && codemaxxing && !opts.human ? `${verb} (codemaxxing)` : verb;
  appendLedger(w.repo, `${label}: ${targetOf(w)} ${dialog.tool}${dialog.agent ? ` (${dialog.agent} agent)` : ""}` +
    `${opts.human ? ", approved by the human" : ""}: ${oneLine(dialog.detail, 200)}`);
  report(w, followTurn(w, window), window.start, opts);
}

// ---------- handoff ----------

/**
 * Save the worktree's uncommitted changes (tracked and untracked, .gitignore respected)
 * as a binary patch, through a throwaway index so the worktree and its index stay as
 * they are. Returns the changed paths and the patch file, or null when it's clean.
 */
export function exportChanges(worktree, patchFile, opts = {}) {
  const { files, links, tracked } = uncommittedPaths(worktree, opts);
  if (!files.length) return null;
  const tmpIndex = path.join(os.tmpdir(), `fleet-route-index-${process.pid}-${Date.now()}`);
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    git(worktree, ["read-tree", "HEAD"], env, opts);
    git(worktree, ["add", "-A"], env, opts);
    if (links.length) git(worktree, ["--literal-pathspecs", "rm", "-r", "--cached", "-q", "--", ...links], env, opts);
    if (tracked.length) git(worktree, ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...tracked], env, opts);
    const patch = git(worktree, ["diff", "--cached", "--binary", "HEAD"], env, opts);
    fs.writeFileSync(patchFile, patch, { mode: 0o600 });
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
  return { files, patchFile };
}

export function hasQuotaMark(harness, fromModel, now = Date.now()) {
  const marks = readState().marks || {};
  const pool = fromModel ? poolOf(harness, fromModel) : null;
  if (pool) return markActive(marks[`${harness}:${pool}`], now) || markActive(marks[harness], now);
  if (markActive(marks[harness], now)) return true;
  return Object.keys(CONFIG.harnesses[harness]?.pools || {}).some((p) => markActive(marks[`${harness}:${p}`], now));
}

// ---------- cleanup ----------

const IN_PROGRESS_STATUSES = new Set(["in progress", "doing", "in-progress"]);

const CLEANUP_IDLE_HOURS = Number(CONFIG.cleanup?.idle_hours ?? 24);
const SPARED_PROCESSES = CONFIG.cleanup?.spare_processes ?? [];

function allCommitsOnRemote(worktree, baseRef) {
  if (!worktree || !baseRef) return false;
  const rawCommits = gitTry(worktree, ["rev-list", `${baseRef}..HEAD`]);
  if (rawCommits === null) return false;
  const commits = rawCommits.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!commits.length) return true;
  const rawRefs = gitTry(worktree, ["for-each-ref", "--format=%(refname)", "refs/remotes/origin"]);
  if (rawRefs === null) return false;
  const remoteRefs = rawRefs.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!remoteRefs.length) return false;

  const remaining = new Set(commits);
  for (const ref of remoteRefs) {
    const out = gitTry(worktree, ["cherry", ref, "HEAD"]);
    if (out === null) continue;
    const plus = new Set();
    for (const line of out.split("\n")) {
      if (line.startsWith("+ ")) plus.add(line.slice(2).trim());
    }
    for (const sha of [...remaining]) {
      if (!plus.has(sha)) remaining.delete(sha);
    }
    if (remaining.size === 0) return true;
  }
  return remaining.size === 0;
}

export function squashMatchesBase(worktree, baseRef, mergeCommitOid) {
  if (!worktree) return false;
  const targets = [mergeCommitOid, baseRef].filter(Boolean);
  for (const target of targets) {
    if (gitTry(worktree, ["rev-parse", "--verify", "-q", `${target}^{commit}`]) === null) continue;
    const fullDiff = gitTry(worktree, ["diff", "--name-only", target, "HEAD"]);
    if (fullDiff !== null && fullDiff.trim() === "") return true;
    const mergeBase = gitTry(worktree, ["merge-base", target, "HEAD"])?.trim();
    if (!mergeBase) continue;
    const changedRaw = gitTry(worktree, ["diff", "--name-only", mergeBase, "HEAD"]);
    if (changedRaw === null) continue;
    const changed = changedRaw.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!changed.length) return true;
    const scopedDiff = gitTry(worktree, ["diff", "--name-only", target, "HEAD", "--", ...changed]);
    if (scopedDiff !== null && scopedDiff.trim() === "") return true;
  }
  return false;
}

function prCiNotRed(pr) {
  return Array.isArray(pr?.statusCheckRollup) && !checkResults(pr.statusCheckRollup).failed.length;
}

function extractIssueNumber(w, branch) {
  for (const s of [branch, w.branch, w.name]) {
    const m = String(s || "").match(/(?:^|\/)(\d+)(?:-|$)/);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Hands the removal to the tmux server, so it outlives the worker's own pane. */
/** A shell command printing HEAD and a tree of every file that isn't ignored, built in a throwaway index. */
function worktreeStateCommand(worktree) {
  const git = `git -C ${shq(worktree)}`;
  // status as well: the tree only records a submodule's commit, not edits inside it
  return `i=$(mktemp -u); ${git} rev-parse HEAD; ${git} status --porcelain --untracked-files=all; GIT_INDEX_FILE=$i ${git} read-tree HEAD && GIT_INDEX_FILE=$i ${git} add -A && GIT_INDEX_FILE=$i ${git} write-tree; rm -f "$i"`;
}

const worktreeState = (worktree) =>
  spawnSync("sh", ["-c", worktreeStateCommand(worktree)], { encoding: "utf8" }).stdout.replace(/\n+$/, "");

function schedulePrune(w, log, checked) {
  const procs = `${shq(process.execPath)} ${shq(path.join(ROOT, "bin", "lib", "worktree-procs.mjs"))}`;
  const removeTmp = w.tmpDir ? ` && { rm -rf -- ${shq(w.tmpDir)} || :; }` : "";
  const script = [
    "sleep 60", `[ -d ${shq(w.path)} ] || exit 0`, "umask 077",
    `${workmux.captureShell(targetOf(w), 200)} > ${shq(log)} 2>&1`,
    // anything written since the checks passed would be lost without a patch: keep the worker
    `[ "$(${worktreeStateCommand(w.path)})" = ${shq(checked)} ] || { echo "kept: the worktree changed after cleanup --self" >> ${shq(log)}; exit 0; }`,
    // run-shell shows any output in view mode over the user's pane: log it and show a short status message instead
    `left=$(${procs} list ${[w.path, mainRoot(w.repo), ...SPARED_PROCESSES].map(shq).join(" ")})`,
    `{ cd ${shq(w.repo)} && ${workmux.removeShell(w.name)}${removeTmp}; } >> ${shq(log)} 2>&1 && ` +
      `tmux display-message -d 4000 ${shq(`fleet: removed worktree ${w.name}`)} || ` +
      `tmux display-message -d 4000 ${shq(`fleet: could not remove ${w.name}, see ${log}`)}`,
    // only once the worktree is gone: a refused removal leaves the worker running
    `[ -d ${shq(w.path)} ] || ${procs} stop $left >> ${shq(log)} 2>&1`,
  ].join("; ");
  // tmux expands #{...} formats in the command, so a literal # has to be doubled
  return spawnSync("tmux", ["run-shell", "-b", script.replaceAll("#", "##")], { timeout: 10000 }).status === 0;
}

export function finalLog(w) {
  const dir = path.join(path.dirname(STATE), "handoffs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${w.project}-${w.name}-final.txt`);
}

function cleanupSelf(opts) {
  const top = gitTry(process.cwd(), ["rev-parse", "--show-toplevel"])?.trim();
  const real = (p) => (p && fs.existsSync(p) ? fs.realpathSync(p) : null);
  const own = top ? Object.values(readWorkers()).filter((w) => real(w.path) === real(top)) : [];
  if (own.length !== 1) die("--self runs inside the worktree of a worker started by spawn or handoff");
  // taken before the checks, so anything written while they run also keeps the worker
  const checked = worktreeState(own[0].path);
  const summary = runCleanup({ ...opts, kill: true }, { worker: own[0], mode: "self", checked });
  if (!summary) die("could not read workmux status");
  printCleanup(summary, opts);
  if (!summary.killed.length) process.exit(1);
}

export function cleanup(opts) {
  if (opts.self) return cleanupSelf(opts);
  const summary = runCleanup(opts);
  if (!summary) die("could not read workmux status");
  printCleanup(summary, opts);
}

const REVIEW_DECISIONS = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  REVIEW_REQUIRED: "review_required",
};

function toRfc3339(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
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
  const spawnToMerge = Number.isFinite(spawnMs) && Number.isFinite(mergeMs) ? Math.round((mergeMs - spawnMs) / 1000) : null;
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

export const STOP_REASON_ORDER = [
  "handoff",
  "merged",
  "closed",
  "report-saved",
  "quota",
  "dead-spawn",
  "abandoned",
  "unknown",
];

function isDeadSpawn({ statusEvents, tokens, reason, hasPr }) {
  if (Array.isArray(statusEvents) && statusEvents.length > 0) {
    return !statusEvents.some((e) => e.to === "working") && tokens === 0;
  }
  if (tokens === 0 && !hasPr) return true;
  return reason === "dead-spawn" && (tokens === null || tokens === undefined);
}

export function stopReasonFor({ handoff, prState, reportSaved, quota, statusEvents, tokens, reason, hasPr }) {
  if (handoff) return "handoff";
  if (prState === "merged") return "merged";
  if (prState === "closed") return "closed";
  if (reportSaved) return "report-saved";
  if (quota) return "quota";
  if (isDeadSpawn({ statusEvents, tokens, reason, hasPr })) return "dead-spawn";
  if (!hasPr) return "abandoned";
  return "unknown";
}

const costSort = (a, b) => {
  const aHas = typeof a.cost_usd === "number";
  const bHas = typeof b.cost_usd === "number";
  if (aHas && bHas) return b.cost_usd - a.cost_usd;
  if (aHas) return -1;
  if (bHas) return 1;
  return 0;
};

function costFactFields(runId, cost) {
  if (cost.missing) return { entries: null, missing: cost.missing };
  const sorted = [...cost.entries].sort(costSort);
  const fits = (payload) => Buffer.byteLength(`${JSON.stringify({
    schema_version: 1, run_id: runId, at: "0000-00-00T00:00:00Z", type: "cost", ...payload,
  })}\n`) <= MAX_ROW_BYTES;
  const full = { scope: cost.scope, entries: sorted };
  if (fits(full)) return full;
  const kept = [];
  for (const entry of sorted) {
    if (!fits({ scope: cost.scope, entries: [...kept, entry], truncated: true })) break;
    kept.push(entry);
  }
  return { scope: cost.scope, entries: kept, truncated: true };
}

const sessionSort = (a, b) => (Date.parse(b.last_at) || 0) - (Date.parse(a.last_at) || 0);

function sessionsFactFields(runId, sessions) {
  if (sessions.missing) return { entries: null, missing: sessions.missing };
  const sorted = [...sessions.entries].sort(sessionSort);
  const fits = (payload) => Buffer.byteLength(`${JSON.stringify({
    schema_version: 1, run_id: runId, at: "0000-00-00T00:00:00Z", type: "sessions", ...payload,
  })}\n`) <= MAX_ROW_BYTES;
  const full = { entries: sorted };
  if (fits(full)) return full;
  const kept = [];
  for (const entry of sorted) {
    if (!fits({ entries: [...kept, entry], truncated: true })) break;
    kept.push(entry);
  }
  return { entries: kept, truncated: true };
}

function recordOutcome(w, {
  pr, ghFailed, reason, agent, handoffs, now,
  finalText = null, reportSaved = false,
  spawnedAt = w.spawnedAt, endedAt = null, target = targetOf(w), recordCost = true, recordSessions = true,
}) {
  if (!w.runId) return false;
  const { fields, missing } = outcomeFromPr(pr, ghFailed, spawnedAt);
  const lastMs = agentAt(agent) || now;
  const endTs = endedAt ?? toRfc3339(lastMs);
  if (recordCost) {
    const cost = toktopCost(w.path, { since: toRfc3339(spawnedAt), until: endTs });
    const prevCost = readLatestFacts("cost").get(w.runId);
    const hasCostEntries = Array.isArray(prevCost?.entries);
    if (!(hasCostEntries && cost.missing)) {
      tryAppendFact("cost", w.runId, costFactFields(w.runId, cost));
    }
  }
  if (recordSessions) {
    const sessions = toktopSessions(w.path, { harness: w.harness || null, since: toRfc3339(spawnedAt), until: endTs });
    const prevSessions = readLatestFacts("sessions").get(w.runId);
    const hasSessionEntries = Array.isArray(prevSessions?.entries);
    if (!(hasSessionEntries && sessions.missing)) {
      tryAppendFact("sessions", w.runId, sessionsFactFields(w.runId, sessions));
    }
  }
  const quota = Boolean(w.harness && (hasQuotaMark(w.harness, w.model, lastMs) ||
    (finalText && classifyWorker(w, agent && asSnapshot(agent), finalText)?.kind === "quota")));
  const statusEvents = readStatusEvents(w.runId);
  const tokens = tokensForRun(w.runId);
  const stopReason = stopReasonFor({
    handoff: Boolean(handoffs[target]),
    prState: fields.pr_state,
    reportSaved: Boolean(w.kind === "report" && reportSaved),
    quota,
    statusEvents,
    tokens,
    reason,
    hasPr: Boolean(pr),
  });
  tryAppendFact("outcome", w.runId, {
    stop_reason: stopReason,
    ...fields,
    ended_at: endTs,
    ...(missing.length ? { missing } : {}),
  });
  for (const round of reviewRounds(withInlineComments(makeGhHelper(), pr))) tryAppendFact("review", w.runId, round);
  return true;
}

function refreshOutcomes({ gh, slugOf, onlyRepo, recordedRunIds, handoffs, now }) {
  const outcomes = readLatestFacts("outcome");
  if (!outcomes.size) return;
  const starts = readLatestFacts("start");
  const costs = readLatestFacts("cost");
  const sessionsByRun = readLatestFacts("sessions");
  for (const [runId, prev] of outcomes) {
    if (recordedRunIds.has(runId)) continue;
    const needsRefresh = prev.pr_state === "open" || (Array.isArray(prev.missing) && prev.missing.includes("pr"));
    if (!needsRefresh) continue;
    const start = starts.get(runId);
    if (!start?.repo || (onlyRepo && start.repo !== onlyRepo)) continue;
    const slug = slugOf(start.repo);
    if (!slug) continue;
    const pr = resolvePrForWorker(gh, slug, { pr: prev.pr, branch: start.branch }, null);
    if (!pr || (pr.state !== "MERGED" && pr.state !== "CLOSED")) continue;
    const prevCost = costs.get(runId);
    const hasCostEntries = Array.isArray(prevCost?.entries);
    const cost = toktopCost(start.worktree_path ?? null, { since: toRfc3339(start.at), until: prev.ended_at ?? null });
    const prevSessions = sessionsByRun.get(runId);
    const hasSessionEntries = Array.isArray(prevSessions?.entries);
    const sessions = toktopSessions(start.worktree_path ?? null, { harness: start.harness || null, since: toRfc3339(start.at), until: prev.ended_at ?? null });
    recordOutcome(
      { runId, path: start.worktree_path ?? null, harness: start.harness, model: start.model, repo: start.repo, branch: start.branch, spawnedAt: start.at },
      { pr, ghFailed: false, reason: null, agent: null, handoffs, now, spawnedAt: start.at, endedAt: prev.ended_at ?? null, target: "", recordCost: false, recordSessions: false },
    );
    if (!(hasCostEntries && cost.missing)) {
      tryAppendFact("cost", runId, costFactFields(runId, cost));
    }
    if (!(hasSessionEntries && sessions.missing)) {
      tryAppendFact("sessions", runId, sessionsFactFields(runId, sessions));
    }
  }
}

function ownedByOther(w, pr, workers) {
  return Boolean(pr) && workers.some((other) =>
    other.role !== "review" && targetOf(other) !== targetOf(w) && other.repo === w.repo && !other.pruned && !handedOffTo(targetOf(other)) &&
    (other.pr === pr.number || (!pr.isCrossRepository && branchesOf(other).includes(pr.headRefName))));
}

function recordCleanupNotice(w, { reason, slug, pr, log = null, owned = false, atLimit = false, workers = [] }) {
  const ref = pr && slug ? { slug, number: pr.number } : null;
  if (reason === "self-finished") {
    if (w.role === "review" && (owned || ownedByOther(w, pr, workers))) return;
    addNotice(w, { kind: "finished", pr: ref, log, key: w.runId ?? targetOf(w) });
  } else if (reason === "pr-ready-for-merge" && ref) {
    addNotice(w, { kind: "ready", pr: ref, key: `${slug}#${pr.number}:${pr.headRefOid}` });
  } else if (reason === "pr-merged" && ref) {
    addNotice(w, { kind: "merged", pr: ref, key: `${slug}#${pr.number}:merged` });
  } else if ((reason === "dead-spawn" && !atLimit) || reason === "worktree-gone") {
    addNotice(w, { kind: "died", pr: ref, reason, key: w.runId ?? targetOf(w) });
  }
}

export function runCleanup(opts, only = null) {
  const mode = only?.mode;
  const idleMs = opts.idle !== undefined ? parseDuration(opts.idle, "--idle") : CLEANUP_IDLE_HOURS * 3600e3;
  const now = Date.now();
  const dateStamp = new Date(now).toISOString().slice(0, 10).replace(/-/g, "");
  const handoffDir = path.join(path.dirname(STATE), "handoffs");
  const agents = workmux.status();
  if (!agents) return null;
  const onlyRepo = opts.repo ? gitTry(opts.repo, ["rev-parse", "--show-toplevel"])?.trim() || die(`${opts.repo} is not a git repo`) : null;
  const workers = Object.values(readWorkers()).filter((w) => !onlyRepo || w.repo === onlyRepo);

  const gh = makeGhHelper();
  const slugs = new Map();
  const boardInProgress = new Map();
  const openPrsByRepo = new Map();
  const handoffs = readState().handoffs || {};
  const boardScript = path.join(ROOT, "bin", "board");
  const slugOf = (repo) => {
    if (!slugs.has(repo)) slugs.set(repo, parseRepoSlug(gitTry(repo, ["remote", "get-url", "origin"])));
    return slugs.get(repo);
  };
  const issueRes = (num) => [new RegExp(`(?<!\\w)#${num}\\b`), new RegExp(`(?:^|[/\\-_])${num}(?:$|[/\\-_])`)];

  const hasOpenPrForIssue = (slug, num) => {
    if (!slug) return false;
    if (!openPrsByRepo.has(slug)) {
      const list = gh.json(["pr", "list", "-R", slug, "--state", "open", "--limit", "100",
        "--json", "number,headRefName,title,body"], slug);
      openPrsByRepo.set(slug, Array.isArray(list) ? list : null);
    }
    const prs = openPrsByRepo.get(slug);
    if (prs === null) return true;
    const [reHash, reSeg] = issueRes(num);
    return prs.some((p) => reSeg.test(String(p.headRefName || "")) || reHash.test(String(p.title || "")) || reHash.test(String(p.body || "")));
  };

  const hasLiveSiblingForIssue = (w, num) => {
    const [, reSeg] = issueRes(num);
    return workers.some((other) => targetOf(other) !== targetOf(w) && other.repo === w.repo &&
      agentFor(other, agents) && reSeg.test(String(other.branch || "")));
  };

  const inProgressIssues = (slug) => {
    if (!slug) return new Set();
    if (!boardInProgress.has(slug)) {
      const r = spawnSync(process.execPath, [boardScript, "status", "--repo", slug, "--json"], {
        encoding: "utf8", env: gh.envFor(slug), timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
      });
      const nums = new Set();
      if (r.status === 0) {
        try {
          const cols = JSON.parse(r.stdout).columns || {};
          for (const [col, list] of Object.entries(cols)) {
            if (IN_PROGRESS_STATUSES.has(col.toLowerCase())) {
              for (const it of list) nums.add(Number(it.number));
            }
          }
        } catch {
          /* ignore unparseable board output */
        }
      }
      boardInProgress.set(slug, nums);
    }
    return boardInProgress.get(slug);
  };

  const candidates = [];
  const killed = [];
  const skipped = [];
  const released = [];
  const recordedRunIds = new Set();

  for (const w of only ? [only.worker] : workers) {
    const agent = agentFor(w, agents);
    if (agent?.status === "working" && !["self", "rotated"].includes(mode) && !only?.atLimit) continue;
    const target = targetOf(w);
    if (!only && handoffs[target]?.step === "starting" && now - Date.parse(handoffs[target].at) < CLEANUP_IDLE_HOURS * 3600e3) continue;
    if (!w.path || !fs.existsSync(w.path)) {
      // a self-pruned entry stays for a day so `wait` can still say what happened
      if (only || (w.pruned && now - Date.parse(w.pruned.at) < CLEANUP_IDLE_HOURS * 3600e3)) continue;
      if (w.tmpDir && mayStillBeRunning(w, agent)) {
        if (opts.kill) skipped.push({ worker: target, reasons: ["worktree gone but the worker may still be running"] });
        continue;
      }
      const slug = slugOf(w.repo);
      const failBefore = gh.failedCount();
      const pr = opts.kill ? resolvePrForWorker(gh, slug, w, null) : null;
      const ghFailed = Boolean(opts.kill && !pr && gh.failedCount() > failBefore);
      candidates.push({ worker: target, repo: slug, branch: w.branch, reason: "worktree-gone",
        pr: pr ? { number: pr.number, state: pr.state, url: pr.url || null } : null,
        runId: w.runId || null,
        commitsAhead: null, safeToKill: true, skipReasons: [], patchFile: null, releaseIssue: null, resumeCommand: null,
        action: opts.kill ? "forgotten" : "would-forget" });
      if (opts.kill) {
        if (recordOutcome(w, { pr, ghFailed, reason: "worktree-gone", agent, handoffs, now })) recordedRunIds.add(w.runId);
        removeWorkerTmp(w.tmpDir);
        forgetWorker(w);
        if (!w.pruned && !handoffs[target]) recordCleanupNotice(w, { reason: "worktree-gone", slug, pr });
      }
      continue;
    }
    let capturedText = null;
    const captureOnce = () => (capturedText ??= capture(w));
    const finished = mode === "finished" ||
      (!only && !w.pruned && endedOnItsOwn(agent?.status) && reportsFinished(w, agent, captureOnce()));
    const lastMs = Math.max(agentAt(agent) || 0, Date.parse(w.spawnedAt) || 0);
    const idlePastThreshold = !only && lastMs > 0 && (now - lastMs) > idleMs;
    const waitingOnHuman = !["self", "never-started", "rotated"].includes(mode) && (agent?.status === "waiting" ||
      (endedOnItsOwn(agent?.status) && asksHuman(captureOnce()) && !readLookFacts(w, agent, captureOnce())?.released) || Boolean(lookHoldOn(w)));
    if (waitingOnHuman && !idlePastThreshold) continue;

    const slug = slugOf(w.repo);
    const baseBranch = String(w.base || defaultBase(w.repo)).replace(/^origin\//, "");
    const wt = inspectWorktree(w.path, baseBranch);
    const failBeforePr = gh.failedCount();
    const pr = resolvePrForWorker(gh, slug, w, wt.branch);
    const didNothing = mode === "never-started" && Boolean(w.startHead) && wt.headOid === w.startHead;
    const onlyReviewed = w.role === "review" && isInPr(pr, wt.headOid);
    const commitsAhead = didNothing || onlyReviewed ? 0 : wt.commitsAhead;
    const reviewer = w.role === "review" && commitsAhead === 0;
    const prGhFailed = !pr && gh.failedCount() > failBeforePr;
    const nonPersonal = Boolean(slug && !isPersonalSlug(slug));
    const ownBranches = branchesOf(w, wt.branch);
    const prOwnedByOtherBranch = Boolean(pr?.state === "OPEN" && ownBranches.length && pr.headRefName && !ownBranches.includes(pr.headRefName));

    const stoppedForCheck = agent?.status === "check" && !finished;
    let reason = null;
    let resumeCommand = null;
    if (reviewer) {
      if (pr && (pr.state === "MERGED" || pr.state === "CLOSED")) reason = `reviewer-pr-${pr.state.toLowerCase()}`;
      else if (idlePastThreshold && !stoppedForCheck) reason = "reviewer-idle";
    } else if (pr && pr.state === "OPEN") {
      if (prOwnedByOtherBranch && idlePastThreshold && !stoppedForCheck) {
        reason = "pr-superseded";
      } else if (!prOwnedByOtherBranch && !stoppedForCheck && nonPersonal && isPassed(reviewOnHead(pr)) && prCiNotRed(pr)) {
        reason = "pr-ready-for-merge";
        resumeCommand = `fleet-worker spawn developer --pr ${pr.number} --repo ${shq(w.repo)} --prompt "<follow-up>"`;
      } else if (!prOwnedByOtherBranch && !stoppedForCheck && !nonPersonal && mergeArmed(slug, pr)) {
        reason = "merge-armed";
      }
    } else if (pr && (pr.state === "MERGED" || pr.state === "CLOSED")) {
      reason = pr.state === "MERGED" ? "pr-merged" : "pr-closed";
    } else if (!pr) {
      if (mode !== "self" && commitsAhead === 0 && !agent && !workerWindowOpen(w)) reason = "dead-spawn";
      else if (idlePastThreshold && !stoppedForCheck) reason = commitsAhead === 0 ? "idle-finished" : "idle-pushed";
    }
    const skipReasons = [];
    if ((mode === "self" || finished) && !reason) {
      const open = !reviewer && pr?.state === "OPEN";
      reason = open ? "pr-open" : "self-finished";
      if (open) skipReasons.push(`PR #${pr.number} is open`);
    } else if (mode === "done-merged" && !reason?.endsWith("pr-merged")) {
      continue;
    } else if (mode === "rotated") {
      reason = "rotated";
    } else if (mode === "never-started") {
      reason = "dead-spawn";
      const text = capture(w);
      if (commitsAhead !== 0 || (pr && !reviewer && !w.continues)) skipReasons.push("it has commits or a PR");
      const asking = openHumanPrompt(text, w.harness) && !only.atLimit;
      if (isRunningFooter(text) || asking) skipReasons.push("its window shows it running or asking");
    }
    if (!reason) continue;
    if ((only || finished) && prGhFailed && mode !== "rotated") skipReasons.push("could not check for a PR");

    if (wt.dirty && !opts["kill-dirty"]) {
      const listed = w.agent === "planner" ? uncommittedPaths(w.path).files : [];
      skipReasons.push(listed.length
        ? `planner has uncommitted changes (it must not edit code): ${listed.slice(0, 20).join(", ")}${listed.length > 20 ? ", ..." : ""}`
        : "has uncommitted changes");
    }

    const headMatchesPr = Boolean(wt.exists && wt.headOid && pr?.headRefOid && wt.headOid === pr.headRefOid);
    const mergedMatchesHead = pr?.state === "MERGED" && headMatchesPr;
    const onRemote = commitsAhead > 0 && wt.exists && wt.baseRef ? allCommitsOnRemote(w.path, wt.baseRef) : false;
    const squashMatches = commitsAhead > 0 && pr?.state === "MERGED" && wt.exists
      ? squashMatchesBase(w.path, wt.baseRef, pr.mergeCommit?.oid || null) : false;

    const handoffHasCommits = mode === "rotated";
    if (commitsAhead === null && !handoffHasCommits) {
      if (!mergedMatchesHead) skipReasons.push("cannot verify commits ahead of base");
    } else if (commitsAhead > 0 && !handoffHasCommits) {
      if (pr?.state === "MERGED") {
        if (!mergedMatchesHead && !squashMatches && !onRemote) skipReasons.push("branch tip does not match merged PR headRefOid");
      } else if (reason === "pr-ready-for-merge" || reason === "merge-armed") {
        if (!headMatchesPr && !onRemote) skipReasons.push("branch has unpushed commits");
      } else if (!onRemote) {
        skipReasons.push("branch has unpushed commits");
      }
    }

    let releaseIssue = null;
    const continuesRecorded = workers.some((other) => targetOf(other) === w.continues && !other.pruned);
    if (reason === "dead-spawn" && slug && !handoffs[target] && !continuesRecorded) {
      const num = extractIssueNumber(w, wt.branch);
      if (num && inProgressIssues(slug).has(num) && !hasLiveSiblingForIssue(w, num) && !hasOpenPrForIssue(slug, num)) {
        releaseIssue = num;
      }
    }

    // written only when the removal goes ahead: a skipped or dry run leaves no file behind
    let patchFile = null;
    if (wt.dirty && opts.kill && !skipReasons.length) {
      fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
      const targetPatch = path.join(handoffDir, `${w.project}-${w.name}-${dateStamp}.patch`);
      try {
        exportChanges(w.path, targetPatch, { throwOnError: true });
        patchFile = targetPatch;
      } catch {
        skipReasons.push("failed to save a patch of uncommitted changes");
      }
    }

    const item = {
      worker: target, repo: slug, branch: wt.branch || w.branch || null, reason,
      pr: pr ? { number: pr.number, state: pr.state, url: pr.url || null } : null,
      runId: w.runId || null,
      commitsAhead, safeToKill: skipReasons.length === 0, skipReasons, patchFile, releaseIssue, resumeCommand,
      action: skipReasons.length ? "skip" : (opts.kill ? "kill" : "would-kill"),
    };

    if (opts.kill) {
      if (skipReasons.length) {
        skipped.push({ worker: target, reasons: skipReasons, ...(patchFile ? { patchFile } : {}) });
      } else if (mode === "self") {
        const log = finalLog(w);
        saveWorker({ ...w, pruned: { at: new Date(now).toISOString(), log } });
        if (schedulePrune(w, log, only.checked)) {
          const finalText = capturedText ?? (agent ? captureOnce() : null);
          if (recordOutcome(w, { pr, ghFailed: prGhFailed, reason, agent, handoffs, now, finalText, reportSaved: Boolean(log) })) {
            recordedRunIds.add(w.runId);
          }
          recordCleanupNotice(w, { reason, slug, pr, log, owned: Boolean(only?.owned), workers });
          item.action = "scheduled";
          item.log = log;
          killed.push(target);
          if (w.trusted) setTrust(w.harness, w.trusted, false);
        } else {
          saveWorker(w);
          item.action = "kill-failed";
          item.skipReasons.push("tmux run-shell failed");
          skipped.push({ worker: target, reasons: ["tmux run-shell failed"] });
        }
      } else {
        const log = finished || mode === "rotated" ? finalLog(w) : null;
        const savedText = log ? (capture(w, 200) || "") : null;
        if (log && !(mode === "rotated" && fs.existsSync(log))) fs.writeFileSync(log, savedText, { mode: 0o600 });
        const finalText = capturedText ?? savedText ?? (agent ? captureOnce() : null);
        const leftovers = listProcesses(w.path, mainRoot(w.repo), SPARED_PROCESSES);
        const kr = workmux.remove(w.name, { cwd: w.repo });
        if (kr.code === 0) {
          stopProcesses(leftovers);
          removeWorkerTmp(w.tmpDir);
          if (recordOutcome(w, { pr, ghFailed: prGhFailed, reason, agent, handoffs, now, finalText, reportSaved: Boolean(log) })) {
            recordedRunIds.add(w.runId);
          }
          recordCleanupNotice(w, { reason, slug, pr, log, owned: Boolean(only?.owned), atLimit: Boolean(only?.atLimit), workers });
          item.action = "killed";
          killed.push(target);
          if (log) {
            item.log = log;
            saveWorker({ ...w, pruned: { at: new Date(now).toISOString(), log } });
          } else forgetWorker(w);
          if (w.trusted) setTrust(w.harness, w.trusted, false);
          if (releaseIssue) {
            const rr = spawnSync(process.execPath, [boardScript, "release", String(releaseIssue), "--repo", slug], {
              encoding: "utf8", env: gh.envFor(slug), timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
            });
            if (rr.status === 0) {
              item.releasedIssue = releaseIssue;
              released.push({ repo: slug, issue: releaseIssue, worker: target });
            }
          }
        } else {
          item.action = "kill-failed";
          const failed = `workmux remove failed (${workmux.removeFailure(kr, looksSecret)})`;
          item.skipReasons.push(failed);
          skipped.push({ worker: target, reasons: [failed] });
        }
      }
    }
    candidates.push(item);
  }

  if (opts.kill && !only) {
    refreshOutcomes({ gh, slugOf, onlyRepo, recordedRunIds, handoffs, now });
  }

  return { dryRun: !opts.kill, idleHours: idleMs / 3600e3, candidates, killed, skipped, released };
}

function printCleanup(summary, opts) {
  const { candidates } = summary;
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  if (!candidates.length) {
    console.log("no finished workers to clean up");
    return;
  }
  for (const c of candidates) {
    const prTag = c.pr ? ` PR #${c.pr.number} (${c.pr.state})` : "";
    const runTag = c.runId ? ` [run: ${c.runId}]` : "";
    const skipTag = c.skipReasons.length ? ` [skip: ${c.skipReasons.join("; ")}]` : "";
    const patchTag = c.patchFile ? ` [patch: ${c.patchFile}]` : "";
    const relTag = c.releasedIssue ? ` [released #${c.releasedIssue}]`
      : c.releaseIssue ? ` [would release #${c.releaseIssue}]` : "";
    const resumeTag = c.resumeCommand ? ` [resume: ${c.resumeCommand}]` : "";
    const logTag = c.log ? ` [${c.action === "scheduled" ? "removed in 60s, " : ""}last output: ${c.log}]` : "";
    console.log(`${c.worker.padEnd(32)} ${c.reason.padEnd(18)} ${c.action}${prTag}${runTag}${skipTag}${patchTag}${relTag}${resumeTag}${logTag}`);
  }
  if (!opts.kill && !opts.self) console.log("\ndry run: pass --kill to remove safe workers and release dead-spawn board claims");
}

/** Whether the worker's tmux window is still open (`workmux list --json` in its repo). */
export function workerWindowOpen(w) {
  const listed = workmux.list({ cwd: w.repo, name: w.name });
  return !Array.isArray(listed) || listed.some((x) => x.handle === w.name && x.is_open);
}
