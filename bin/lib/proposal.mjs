import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { die } from "./cli.mjs";
import { CONFIG, ROOT } from "./config.mjs";
import { newRunId, tryAppendFact } from "./facts.mjs";
import { ghCall, makeGhHelper, PERSONAL_OWNER } from "./git.mjs";
import { loadRuns } from "./runs.mjs";

const SLUG = `${PERSONAL_OWNER}/dotagents`;
const MODELS_FILE = "fleet-models.json";
const SKILL_FILE = ".rulesync/skills/fleet/SKILL.md";
const ALLOWED = [MODELS_FILE, SKILL_FILE];
const HARNESS_LABEL = { agy: "agy", "claude-code": "Claude Code", copilot: "Copilot", opencode: "OpenCode" };
const BRANCH_PREFIX = "chore/fleet-proposal-";
const AVAILABILITY_STOPS = new Set(["handoff", "quota"]);

const name = (c) => `${c.harness} ${c.model}${c.effort ? ` (effort ${c.effort})` : ""}`;
const cell = (c) => `${HARNESS_LABEL[c.harness] || c.harness} \`${c.model}\`${c.effort ? ` (${c.effort})` : ""}`;
const pct = (rate) => `${Math.round(rate * 100)}%`;

function tally(values) {
  const counts = new Map();
  values.forEach((v) => counts.set(v, (counts.get(v) || 0) + 1));
  return [...counts].map(([value, n]) => `${value} x${n}`).join(", ") || "-";
}

function stats(runs, candidate) {
  const own = runs.filter((r) => r.harness === candidate.harness && r.model === candidate.model
    && (r.effort ?? null) === (candidate.effort ?? null));
  const successes = own.filter((r) => r.success).length;
  return {
    candidate: name(candidate),
    runs: own.length,
    successes,
    success_rate: own.length ? successes / own.length : null,
    agents: tally(own.map((r) => r.agent ?? "unknown")),
    configs: tally(own.map((r) => r._configCommit ?? "unknown")),
  };
}

function compareRole(role, candidates, runs, settings) {
  const [first, ...later] = candidates;
  const roleRuns = runs.filter((r) => r._role === role);
  const baseline = stats(roleRuns, first);
  return later.filter((c) => c.balance !== false).map((candidate) => {
    const challenger = stats(roleRuns, candidate);
    const enough = Math.min(baseline.runs, challenger.runs) >= settings.min_runs;
    const better = enough && challenger.success_rate - baseline.success_rate >= settings.min_advantage - 1e-9;
    const result = enough ? (better ? "better" : "no clear difference") : "not enough data";
    return { role, result, baseline, challenger, candidate };
  });
}

function changesFor(roles, comparisons) {
  return Object.entries(roles).flatMap(([role, { candidates }]) => {
    const [best] = comparisons.filter((c) => c.role === role && c.result === "better")
      .sort((a, b) => b.challenger.success_rate - a.challenger.success_rate);
    if (!best) return [];
    const after = [best.candidate, ...candidates.filter((c) => c !== best.candidate)];
    return [{ role, before: candidates, after, baseline: best.baseline, challenger: best.challenger }];
  });
}

function comparedRuns() {
  const runs = loadRuns();
  const handedOff = new Set(runs.filter((r) => r.handoffs > 0).map((r) => r.run_id));
  return runs.filter((r) => r.success !== null && !AVAILABILITY_STOPS.has(r.stop_reason)
    && !(handedOff.has(r._parentRunId) && r.pr === null));
}

function analyze(checkout, settings) {
  const { roles } = JSON.parse(fs.readFileSync(path.join(checkout, MODELS_FILE), "utf8"));
  const runs = comparedRuns();
  const comparisons = Object.entries(roles).flatMap(([role, r]) => compareRole(role, r.candidates, runs, settings));
  return { comparisons, changes: changesFor(roles, comparisons) };
}

const sample = (s) => `${s.candidate}: ${s.successes}/${s.runs} succeeded${s.runs ? ` (${pct(s.success_rate)})` : ""}`;

const comparisonLine = (c) => `${c.role}: ${sample(c.baseline)} vs ${sample(c.challenger)}: ${c.result}`;

function changeSection(change, settings) {
  const { role, before, after, baseline, challenger } = change;
  const order = (list) => list.map(name).join(" > ");
  return [
    `### \`${MODELS_FILE}\` and \`${SKILL_FILE}\`: role \`${role}\``,
    "",
    `- Before: ${order(before)}`,
    `- After: ${order(after)}`,
    ...[baseline, challenger].map((s) => `- ${sample(s)}; agents: ${s.agents}; configs: ${s.configs}`),
    `- Wrong if: after the merge, ${challenger.candidate} has ${settings.min_runs} or more ended \`${role}\` runs on the new config and succeeds in less than ${pct(baseline.success_rate)} of them (the rate of ${baseline.candidate} above). Revert then.`,
  ].join("\n");
}

function prBody({ comparisons, changes }, commit, settings) {
  return [
    "## Summary",
    `Proposed from fleet run data, based on config \`${commit}\`. For review: the job never merges it.`,
    "",
    `A run succeeds when its PR merged with passing CI. Runs stopped by quota or handed off are left out. A group needs ${settings.min_runs} ended runs, and a change needs a success rate ${Math.round(settings.min_advantage * 100)} points higher.`,
    "",
    "## Changes",
    changes.map((c) => changeSection(c, settings)).join("\n\n"),
    "",
    "## All comparisons",
    ...comparisons.map((c) => `- ${comparisonLine(c)}`),
    "",
  ].join("\n");
}

function reorderModels(text, { role, before, after }) {
  const lines = text.split("\n");
  const roleAt = lines.findIndex((l, i) => l.trim() === `"${role}": {` && i > lines.findIndex((x) => x.trim() === '"roles": {'));
  const start = lines.findIndex((l, i) => i > roleAt && l.trim() === '"candidates": [') + 1;
  const block = lines.slice(start, start + before.length);
  const moved = after.map((c, i) => `${block[before.indexOf(c)].replace(/,\s*$/, "")}${i < after.length - 1 ? "," : ""}`);
  lines.splice(start, before.length, ...moved);
  const result = lines.join("\n");
  if (roleAt < 0 || JSON.stringify(JSON.parse(result).roles[role].candidates) !== JSON.stringify(after)) {
    die(`cannot reorder role "${role}" in ${MODELS_FILE}: expected one candidate per line`);
  }
  return result;
}

function reorderSkill(text, { role, after }) {
  const row = new RegExp(`^(\\| \`${role}\` \\| [^|]+ \\| )[^|]+ \\| [^|]+ \\|$`, "m");
  if (!row.test(text)) die(`no model table row for role "${role}" in ${SKILL_FILE}`);
  const [first, ...rest] = after.map(cell);
  return text.replace(row, (_, head) => `${head}${first} | ${rest.join(", ")} |`);
}

function rewrite(checkout, file, changes, apply) {
  const target = path.join(checkout, file);
  fs.writeFileSync(target, changes.reduce(apply, fs.readFileSync(target, "utf8")));
}

function run(command, args, env) {
  const r = spawnSync(command, args, { encoding: "utf8", env, timeout: 120000, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error || r.status !== 0) die(`${command} ${args.join(" ")} failed: ${(r.stderr || r.error?.message || "").trim()}`);
  return r.stdout.trim();
}

function openProposal(gh) {
  const listed = ghCall(gh, ["pr", "list", "-R", SLUG, "--state", "open", "--limit", "200", "--json", "headRefName,url"], SLUG);
  if (!listed.ok) die(`cannot list open PRs: ${listed.err}`);
  return JSON.parse(listed.out).find((pr) => pr.headRefName.startsWith(BRANCH_PREFIX));
}

function openPr(checkout, gh, env, analysis, commit, settings) {
  const git = (...args) => run("git", ["-C", checkout, ...args], env);
  const open = openProposal(gh);
  if (open) die(`a proposal is already open: ${open.url}`);
  const identity = ["user.name", "user.email"].flatMap((key) => ["-c", `${key}=${run("git", ["-C", ROOT, "config", key], env)}`]);
  rewrite(checkout, MODELS_FILE, analysis.changes, reorderModels);
  rewrite(checkout, SKILL_FILE, analysis.changes, reorderSkill);
  const touched = git("diff", "--name-only").split("\n");
  if (touched.some((f) => !ALLOWED.includes(f))) die(`refusing to commit outside ${ALLOWED.join(", ")}: ${touched.join(", ")}`);
  const roles = analysis.changes.map((c) => c.role);
  const branch = `${BRANCH_PREFIX}${commit}-${roles.join("-")}-${newRunId().slice(-6)}`;
  const title = `chore(fleet): reorder ${roles.join(", ")} models from run data`;
  git("switch", "-q", "-c", branch);
  git(...identity, "commit", "-q", "-m", title, "--", ...ALLOWED);
  git("push", "-q", "origin", branch);
  const created = ghCall(gh, ["pr", "create", "-R", SLUG, "--head", branch, "--title", title,
    "--body", prBody(analysis, commit, settings)], SLUG, { cwd: checkout });
  const pr = Number(created.out.match(/\/pull\/(\d+)/)?.[1]);
  if (!created.ok || !pr) die(`gh pr create failed for branch ${branch}: ${created.err || created.out.trim()}`);
  tryAppendFact("proposal", process.env.WORKMUX_RUN_ID || newRunId(), { config_commit: commit, pr });
  return pr;
}

function report({ comparisons, changes }, settings) {
  comparisons.forEach((c) => console.log(comparisonLine(c)));
  if (!changes.length) {
    console.log("No change is supported by the data: no pull request.");
    return;
  }
  console.log(`\n${changes.map((c) => changeSection(c, settings)).join("\n\n")}`);
}

function proposeIn(checkout, opts, settings, gh) {
  const env = { ...gh.envFor(SLUG), GIT_TERMINAL_PROMPT: "0" };
  const cloned = ghCall(gh, ["repo", "clone", SLUG, checkout, "--", "--quiet", "--depth", "1"], SLUG);
  if (!cloned.ok) die(`cannot clone ${SLUG}: ${cloned.err}`);
  const commit = run("git", ["-C", checkout, "rev-parse", "--short=7", "HEAD"], env);
  const analysis = analyze(checkout, settings);
  report(analysis, settings);
  if (!analysis.changes.length) return;
  if (!opts.open) {
    console.log("\nDry run: pass --open to push this and open the pull request.");
    return;
  }
  console.log(`\nOpened https://github.com/${SLUG}/pull/${openPr(checkout, gh, env, analysis, commit, settings)}`);
}

export function propose(opts) {
  const settings = CONFIG.proposal;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-proposal-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  proposeIn(path.join(dir, "dotagents"), opts, settings, makeGhHelper());
}
