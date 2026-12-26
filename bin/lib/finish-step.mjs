const some = (list) => `${list.slice(0, 5).join(", ")}${list.length > 5 ? ", ..." : ""}`;

const changedFiles = ({ tracked, untracked }) => [...tracked, ...untracked];

export function outOfScope({ autonomy, recorded, pruned, handedOffTo, worktree }) {
  if (!recorded) return "it is not a worker fleet-worker started";
  if (handedOffTo) return `it was handed off to ${handedOffTo}`;
  if (pruned) return "it was already cleaned up";
  if (!worktree) return "its worktree is gone";
  if (autonomy !== "codemaxxing") return "codemaxxing is off now";
  return null;
}

const TURN_STEPS = {
  unreadable: ["unreadable", "none", "workmux could not say what it is doing"],
  working: ["working", "none", "its turn is still running"],
  background: ["working", "none", "a background task is still running"],
  subagent: ["subagent", "none", "a subagent is still running; wait nudges it after its grace time"],
  limit: ["usage limit", "none", "workmux failover or handoff owns it"],
  "rate-limited": ["rate limited", "continue", "the limit is transient: tell it to go on"],
  gate: ["waiting for an answer", "answer", "nobody will answer it: take the recommended option"],
};

export const turnIsOver = ({ turn }) => turn === "ended" || turn === "gone";

function strayBranch({ branch, pushTo, ownBranch, isDefault, diverged }) {
  if (!branch) return "HEAD is detached";
  if (isDefault) return `it is on the default branch ${branch}`;
  if (!ownBranch) return `${branch} is not its own branch`;
  if (diverged) return `origin's ${pushTo} has commits this worktree doesn't`;
  return null;
}

function needsRework({ isDraft, mergeable, checks }) {
  if (isDraft) return "is a draft";
  if (mergeable === "CONFLICTING") return "has conflicts";
  if (checks === "red") return "has red CI";
  return null;
}

function workStep({ git, pr, turn, tries }, { maxTries }) {
  const gone = turn === "gone";
  const mayAsk = !gone && (tries.ask ?? 0) < maxTries;
  const askOr = (state, wanted, fallback) => (mayAsk ? [state, "ask", `ask it to ${wanted}`] : [state, ...fallback]);
  const files = gone ? git.tracked : changedFiles(git);
  if (files.length) {
    return askOr("uncommitted work", `commit ${some(files)}`, gone
      ? ["commit", `the agent is gone: commit ${some(files)}`]
      : ["park", `it was asked ${maxTries} times to commit ${some(files)}`]);
  }
  if (!git.ahead && !pr) return ["uncommitted work", "park", `the agent is gone and left only untracked ${some(git.untracked)}`];
  if (git.unpushed) return askOr("unpushed commits", `push to ${git.pushTo}`, ["push", `push to ${git.pushTo}`]);
  if (!pr || pr.state === "MERGED") return askOr("no open PR", `open the PR for ${git.pushTo}`, ["open-pr", `open the PR for ${git.pushTo}`]);
  return null;
}

function reviewStep({ pr, review, role, turn, tries }, { maxTries, maxReviewRounds }) {
  const rework = needsRework(pr);
  const how = turn === "gone" ? "start a developer on it" : "tell the worker";
  if (rework) return ["PR needs work", "rework", `#${pr.number} ${rework}: ${how}`];
  if (review.verdict === "ready" && !review.left) return null;
  if (review.verdict) {
    if (review.rounds < maxReviewRounds) return ["review findings", "rework", `the review of #${pr.number} left findings: ${how}`];
    const stuck = `#${pr.number} is not passed after ${review.rounds} reviews`;
    return ["review findings", ...(role === "hard" ? ["park", `${stuck}, already on hard`] : ["handoff", `${stuck}: hand off to hard`])];
  }
  if (review.reviewerLive) return ["in review", "none", `a reviewer is on #${pr.number}`];
  const unreviewed = `no review of #${pr.number} covers its head commit`;
  return turn === "gone" || (tries.ask ?? 0) >= maxTries
    ? ["not reviewed", "review", `${unreviewed}: start a reviewer`]
    : ["not reviewed", "ask", `${unreviewed}: ask it to run its reviewer`];
}

function passedStep({ pr, personal, holds, armed }) {
  if (!personal) return ["reviewed", "stop", `#${pr.number} is ready for a person to merge`];
  if (holds.length) return ["held", "none", holds.join("; ")];
  if (armed) return ["merge armed", "cleanup", `fleet-merge has #${pr.number}`];
  return ["passed", "merge", `run fleet-merge ${pr.number} --head ${pr.head}, then clean up`];
}

function decide(facts, limits) {
  const { git, pr, turn } = facts;
  const why = outOfScope(facts);
  if (why) return ["out of scope", "none", why];
  if (!turnIsOver(facts)) return TURN_STEPS[turn];
  if (facts.blocked) return ["blocked", "park", facts.blocked];
  if (facts.unreadable) return ["unreadable", "none", facts.unreadable];
  if (facts.role === "review") {
    return facts.owner
      ? ["reviewer done", "finish-owner", `run finish for ${facts.owner}, then clean up the reviewer`]
      : ["reviewer done", "cleanup", "no worker owns the PR it reviewed"];
  }
  const files = changedFiles(git);
  const nothingMade = !git.ahead && !files.length && !pr;
  if (facts.planner || nothingMade) {
    const state = facts.planner ? "planner done" : "nothing to ship";
    return facts.reported || turn === "gone"
      ? [state, "cleanup", facts.reported ? "it ended with its final report" : "the agent is gone"]
      : [state, "ask", "ask it to continue or report"];
  }
  const stray = strayBranch(git);
  if (stray) return ["wrong branch", "park", stray];
  if (pr?.state === "MERGED" && pr.hasHead) return ["merged", "cleanup", `#${pr.number} is merged with its commits${files.length ? `; cleanup keeps uncommitted ${some(files)}` : ""}`];
  if (pr?.state === "CLOSED") return ["PR closed", "park", `a person closed #${pr.number} without merging it`];
  return workStep(facts, limits) ?? reviewStep(facts, limits) ?? passedStep(facts);
}

export function nextStep(facts, limits) {
  const [state, step, why] = decide(facts, limits);
  return { state, step, why };
}
