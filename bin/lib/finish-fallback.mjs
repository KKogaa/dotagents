import { spawnSync } from "node:child_process";
import { CONFIG } from "./config.mjs";
import { branchIssue, git, makeGhHelper } from "./git.mjs";
import { disableAutoMerge } from "./holds.mjs";
import { originSlug, workerWindowOpen } from "./runtime.mjs";
import { filesWithSecrets } from "./secrets.mjs";
import * as workmux from "./workmux.mjs";

const TIMEOUT_MS = CONFIG.finish.fallback_timeout_seconds * 1000;

export const SAVED_WORK = "chore: save unfinished work";

export const firstLine = (text) => String(text || "").trim().split("\n")[0];

export function run(cli, how) {
  const r = cli();
  return r.status === 0 ? { ok: true, out: r.stdout } : { ok: false, note: `${how} failed: ${firstLine(r.stderr) || r.error?.message || `exit ${r.status}`}` };
}

const parked = (note) => ({ ok: false, park: true, note });

function execute(w, how, [name, ...args]) {
  const env = { ...makeGhHelper().envFor(originSlug(w.repo)), GIT_TERMINAL_PROMPT: "0" };
  return run(() => spawnSync(name, args, { cwd: w.path, env, encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: Infinity }), how);
}

function executeWithHooks(w, how, command) {
  const done = execute(w, how, command);
  return done.ok ? done : { ok: false, note: `${how} failed: run it in the worktree to see why, a hook's output can quote a secret` };
}

function denied(w, command) {
  const reason = workmux.refusal(w.path, command);
  return reason && parked(`${command.slice(0, 2).join(" ")} was not run: ${reason}`);
}

const subjectsSince = (w, ref) => git(w.path, ["log", "--reverse", "--format=%s", `${ref}..HEAD`], {}, { throwOnError: true }).split("\n").filter(Boolean);

/** Without an agent there may still be a window: a harness that reports no status looks gone too. */
export function commit(w, { git: { tracked, untracked } }) {
  if (workerWindowOpen(w)) return parked("no agent is reported but its window is still open, so its work is not committed for it");
  const suspects = filesWithSecrets(w.path, tracked);
  if (suspects.length) return parked(`nothing was committed: ${suspects.join(", ")} may hold a secret`);
  const done = executeWithHooks(w, "git commit", ["git", "--literal-pathspecs", "commit", "-m", SAVED_WORK, "-m", "Its author stopped before committing it.", "--", ...tracked]);
  if (!done.ok) return done;
  return { ok: true, note: `committed ${tracked.join(", ")}${untracked.length ? `; left untracked: ${untracked.join(", ")}` : ""}` };
}

/** Commits nobody reviewed must not be merged by an auto-merge armed earlier, nor unfinished ones be reviewed as done. */
function holdBackPr(w, { git: { remoteHead, baseRef }, pr }) {
  const slug = originSlug(w.repo);
  const did = [];
  if (pr.autoMerge) {
    const refused = denied(w, ["gh", "pr", "merge", String(pr.number), "-R", slug, "--disable-auto"]);
    if (refused) return { ...refused, did };
    const problem = disableAutoMerge(makeGhHelper(), slug, pr.number, w.repo);
    if (problem) return { ok: false, note: problem, did };
    did.push(`turned off the auto-merge of #${pr.number}`);
  }
  if (pr.isDraft || !subjectsSince(w, remoteHead ?? baseRef).includes(SAVED_WORK)) return { ok: true, did };
  const toDraft = ["gh", "pr", "ready", String(pr.number), "-R", slug, "--undo"];
  const drafted = denied(w, toDraft) ?? execute(w, "gh pr ready --undo", toDraft);
  if (drafted.ok) did.push(`made #${pr.number} a draft`);
  return { ...drafted, did };
}

export function push(w, facts) {
  const command = ["git", "push", "origin", `HEAD:refs/heads/${facts.git.pushTo}`];
  const refused = denied(w, command);
  if (refused) return refused;
  const { did, ...held } = facts.pr?.state === "OPEN" ? holdBackPr(w, facts) : { ok: true, did: [] };
  const pushed = held.ok ? executeWithHooks(w, "git push", command) : held;
  return { ...pushed, note: [...did, pushed.ok ? `pushed to ${facts.git.pushTo}` : pushed.note].join("; ") };
}

/** Commit subjects go in a code block: there an @name or a "closes #5" does nothing. */
const prBody = (commits, { draft, issue }) => [
  "**Summary**",
  `The worker that made these commits did not open the PR itself.${draft ? ` "${SAVED_WORK}" is what it had not committed: it still has to be finished.` : ""}`,
  "**Changes**",
  commits.map((subject) => `    ${subject}`).join("\n"),
  "**Verification**",
  "No local check run is known for the last commit: CI and the review are its checks.",
  ...(issue ? [`Closes #${issue}`] : []),
].join("\n\n");

function openIssue(slug, branch, cwd) {
  const issue = branchIssue(branch);
  return issue && makeGhHelper().json(["issue", "view", String(issue), "-R", slug, "--json", "state"], slug, { cwd })?.state === "OPEN" ? issue : null;
}

export function openPr(w, { git: { pushTo, base, baseRef } }) {
  const slug = originSlug(w.repo);
  const commits = subjectsSince(w, baseRef);
  const draft = commits.includes(SAVED_WORK);
  const title = commits.find((subject) => subject !== SAVED_WORK) ?? SAVED_WORK;
  const body = prBody(commits, { draft, issue: openIssue(slug, pushTo, w.repo) });
  const command = ["gh", "pr", "create", "-R", slug, "--head", pushTo, "--base", base, "--title", title, "--body", body, ...(draft ? ["--draft"] : [])];
  const opened = denied(w, command) ?? execute(w, "gh pr create", command);
  return opened.ok ? { ok: true, note: `opened ${firstLine(opened.out)}${draft ? " as a draft" : ""}` } : opened;
}
