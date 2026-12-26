// One next step per state, and the order that decides when several states hold at once.
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextStep, withLimits } from "../bin/lib/finish-step.mjs";

const HEAD = "a".repeat(40);
const LIMITS = { maxTries: 2, maxReviewRounds: 3 };

const facts = ({ git, pr, review, ...over } = {}) => ({
  autonomy: "codemaxxing", personal: true, recorded: true, pruned: false, worktree: true, role: "implement", planner: false,
  turn: "ended", reported: true, blocked: null, holds: [], armed: false, tries: {},
  git: { branch: "feat/x", pushTo: "feat/x", ownBranch: true, isDefault: false, head: HEAD, tracked: [], untracked: [], ahead: 1, remoteHead: HEAD,
    unpushed: false, diverged: false, ...git },
  pr: pr === null ? null : { number: 5, state: "OPEN", isDraft: false, head: HEAD, mergeable: "MERGEABLE", checks: "green", hasHead: true, ...pr },
  review: { verdict: "ready", left: false, onHead: true, rounds: 1, reviewerLive: false, ...review },
  ...over,
});

const NOTHING_MADE = { git: { ahead: 0, remoteHead: null }, pr: null };
const DIRTY = { git: { tracked: ["a.js"], untracked: ["b.js"] } };
const UNPUSHED = { git: { unpushed: true, remoteHead: null }, pr: null };
const NO_PR = { pr: null };
const NO_VERDICT = { review: { verdict: null, onHead: false, rounds: 0 } };
const BLOCKERS = { review: { verdict: "blockers" } };
const STUCK = { review: { verdict: "blockers", rounds: 3 } };
const gone = { turn: "gone", reported: false };
const LOOK = { look: { question: "Mock A or B?", hold: null, isNew: true } };
const asked = { tries: { ask: 2 } };

for (const [what, over, step, why] of [
  ["codemaxxing off now", { autonomy: "attended" }, "none", /codemaxxing is off/],
  ["no worktree", { worktree: false }, "none", /worktree is gone/],
  ["already pruned", { pruned: true }, "none", /cleaned up/],
  ["not a fleet worker", { recorded: false }, "none", /not a worker/],
  ["status unreadable", { turn: "unreadable" }, "none", /could not say/],
  ["parked", { parked: { why: "asked 2 times" } }, "none", /asked 2 times; a new commit or finish --retry/],
  ["turn running", { turn: "working" }, "none", /turn is still running/],
  ["background task running", { turn: "background" }, "none", /background task/],
  ["subagent running", { turn: "subagent" }, "none", /subagent/],
  ["usage limit", { turn: "limit" }, "rotate", /hand it off/],
  ["usage limit after its last handoff", { turn: "limit", rotationLimit: "the last of 4 handoffs" }, "park", /last of 4/],
  ["usage limit, nothing free yet", { turn: "limit", waiting: "waiting for quota until 05:50Z" }, "none", /until 05:50Z/],
  ["handoff cut short, whatever the turn", { turn: "working", resume: "proj:w-2" }, "resume", /handoff to proj:w-2/],
  ["handoff cut short, parked", { resume: "proj:w-2", parked: { why: "tried 2 times" } }, "none", /tried 2 times/],
  ["rate limited", { turn: "rate-limited" }, "continue", /transient/],
  ["a question", { turn: "gate" }, "answer", /recommended option/],
  ["the look not approved", LOOK, "none", /only the human approves the look/],
  ["a Blocked: line", { blocked: "needs a login" }, "park", /needs a login/],
  ["GitHub unreadable", { unreadable: "GitHub could not be read" }, "none", /could not be read/],
  ["a reviewer whose PR has an owner", { role: "review", owner: "proj:w" }, "finish-owner", /finish for proj:w/],
  ["a reviewer whose PR has none", { role: "review", owner: null }, "cleanup", /no worker owns/],
  ["a planner that reported", { planner: true, ...NOTHING_MADE }, "cleanup", /final report/],
  ["a planner that did not report", { planner: true, reported: false, ...NOTHING_MADE }, "ask", /continue or report/],
  ["nothing made, reported", NOTHING_MADE, "cleanup", /final report/],
  ["nothing made, not reported", { reported: false, ...NOTHING_MADE }, "ask", /continue or report/],
  ["nothing made, agent gone", { ...gone, ...NOTHING_MADE }, "cleanup", /agent is gone/],
  ["detached HEAD", { git: { branch: null } }, "park", /detached/],
  ["the default branch", { git: { branch: "main", isDefault: true } }, "park", /default branch main/],
  ["someone else's branch", { git: { branch: "other", ownBranch: false } }, "park", /other is not its own/],
  ["a branch that pushes to the default one", { git: { pushTo: "main", pushesToDefault: true } }, "park", /default branch main/],
  ["a branch diverged from origin", { git: { diverged: true } }, "park", /commits this worktree doesn't/],
  ["a merged PR with this work", { pr: { state: "MERGED" } }, "cleanup", /#5 is merged with its commits$/],
  ["a merged PR with files left over", { ...DIRTY, pr: { state: "MERGED" } }, "cleanup", /keeps uncommitted a\.js, b\.js/],
  ["a PR a person closed", { pr: { state: "CLOSED" } }, "park", /closed #5/],
  ["uncommitted work, alive", DIRTY, "ask", /commit a\.js, b\.js/],
  ["uncommitted work, gone", { ...DIRTY, ...gone }, "commit", /commit a\.js$/],
  ["only untracked files, gone", { git: { untracked: ["b.js"], unpushed: true }, pr: null, ...gone }, "push", /push to feat\/x/],
  ["only untracked files and no commit, gone", { git: { untracked: ["b.js"], ahead: 0 }, pr: null, ...gone }, "park", /only untracked b\.js/],
  ["unpushed commits after a handoff", { git: { unpushed: true, branch: "feat/x-handoff-1", pushTo: "feat/x" }, pr: null }, "ask", /push to feat\/x$/],
  ["uncommitted work, asked twice", { ...DIRTY, ...asked }, "park", /asked 2 times/],
  ["unpushed commits, alive", UNPUSHED, "ask", /push to feat\/x/],
  ["unpushed commits, gone", { ...UNPUSHED, ...gone }, "push", /push to feat\/x/],
  ["unpushed commits on a fork's PR, gone", { git: { unpushed: true }, pr: { fork: true }, ...gone }, "park", /comes from a fork/],
  ["unpushed commits, asked twice", { ...UNPUSHED, ...asked }, "push", /push to feat\/x/],
  ["no PR, alive", NO_PR, "ask", /open the PR/],
  ["no PR, gone", { ...NO_PR, ...gone }, "open-pr", /open the PR/],
  ["no PR, asked twice", { ...NO_PR, ...asked }, "open-pr", /open the PR/],
  ["the last PR merged without these commits", { pr: { state: "MERGED", hasHead: false } }, "ask", /open the PR/],
  ["a draft PR", { pr: { isDraft: true } }, "rework", /draft/],
  ["a draft PR, gone", { pr: { isDraft: true }, ...gone }, "rework", /start a developer/],
  ["a draft PR its own developer left", { pr: { isDraft: true }, startedToFinish: true, ...gone }, "park", /left it a draft/],
  ["conflicts", { pr: { mergeable: "CONFLICTING" } }, "rework", /conflicts/],
  ["red CI", { pr: { checks: "red" } }, "rework", /red CI/],
  ["findings, alive", BLOCKERS, "rework", /tell the worker/],
  ["ready with findings left", { review: { left: true } }, "rework", /left findings/],
  ["findings, gone", { ...BLOCKERS, ...gone }, "rework", /start a developer/],
  ["findings, gone, another worker on it", { ...BLOCKERS, ...gone, onIt: "proj:next" }, "none", /proj:next is on #5/],
  ["findings, alive, another worker on it", { ...BLOCKERS, onIt: "proj:next" }, "rework", /tell the worker/],
  ["findings after 3 rounds", STUCK, "handoff", /3 reviews/],
  ["findings after 3 rounds on hard", { ...STUCK, role: "hard" }, "park", /already on hard/],
  ["no verdict, reviewer live", { review: { ...NO_VERDICT.review, reviewerLive: true } }, "none", /a reviewer is on #5/],
  ["no verdict, alive", NO_VERDICT, "ask", /run its reviewer/],
  ["no verdict, gone", { ...NO_VERDICT, ...gone }, "review", /start a reviewer/],
  ["no verdict, asked twice", { ...NO_VERDICT, ...asked }, "review", /start a reviewer/],
  ["passed in someone else's repo", { personal: false }, "stop", /a person to merge/],
  ["passed and held", { holds: ["#5 is held: real database"] }, "none", /held: real database/],
  ["passed and armed", { armed: true }, "cleanup", /fleet-merge has #5/],
  ["passed", {}, "merge", new RegExp(`fleet-merge 5 --head ${HEAD}`)],
  ["passed with checks pending", { pr: { checks: "pending" } }, "merge", /fleet-merge 5/],
]) {
  test(`${what}: ${step}`, () => {
    const next = nextStep(facts(over), LIMITS);
    assert.equal(next.step, step);
    assert.match(next.why, why);
  });
}

for (const [what, over, step] of [
  ["codemaxxing off beats a question", { autonomy: "attended", turn: "gate" }, "none"],
  ["a running turn beats a passed review", { turn: "working" }, "none"],
  ["a refused step beats uncommitted work", { blocked: "refused", ...DIRTY }, "park"],
  ["a wrong branch beats uncommitted work", { git: { ...DIRTY.git, ownBranch: false } }, "park"],
  ["uncommitted work beats a passed review", DIRTY, "ask"],
  ["red CI beats a passed review", { pr: { checks: "red" } }, "rework"],
  ["red CI beats an armed merge", { pr: { checks: "red" }, armed: true }, "rework"],
  ["findings beat an armed merge", { ...BLOCKERS, armed: true }, "rework"],
  ["a hold beats an armed merge", { holds: ["held"], armed: true }, "none"],
  ["a repo that isn't personal beats a hold", { personal: false, holds: ["held"] }, "stop"],
  ["the look beats a question", { ...LOOK, turn: "gate" }, "none"],
  ["the look beats a usage limit", { ...LOOK, turn: "limit" }, "none"],
  ["the look beats a handoff cut short", { ...LOOK, resume: "proj:w-2" }, "none"],
  ["the look beats uncommitted work of a gone agent", { ...LOOK, ...DIRTY, ...gone }, "none"],
  ["the look beats unpushed commits", { ...LOOK, ...UNPUSHED, ...gone }, "none"],
  ["the look beats a missing PR", { ...LOOK, ...NO_PR, ...gone }, "none"],
  ["the look beats a passed review", LOOK, "none"],
]) {
  test(what, () => assert.equal(nextStep(facts(over), LIMITS).step, step));
}

const CAPS = { maxTries: 2, maxActions: 12 };
const saved = (over) => ({ turnId: 1, step: "ask", tries: {}, actions: 0, ...over });

for (const [what, step, turnId, entry, expected] of [
  ["a first step", "ask", 2, saved(), "ask"],
  ["the same step on the same turn", "ask", 1, saved(), "none"],
  ["another step on the same turn", "merge", 1, saved(), "merge"],
  ["the same step after it failed", "ask", 1, saved({ turnId: null }), "ask"],
  ["a gone agent, which has no turn", "review", null, saved({ turnId: null, step: "review" }), "review"],
  ["a step tried twice on this commit", "rework", 2, saved({ tries: { rework: 2 } }), "park"],
  ["another step tried twice", "rework", 2, saved({ tries: { ask: 2 } }), "rework"],
  ["a second question after two answers", "answer", 2, saved({ tries: { answer: 2 } }), "answer"],
  ["12 steps in all", "merge", 2, saved({ actions: 12 }), "park"],
  ["12 steps in all and nothing to do", "none", 2, saved({ actions: 12 }), "none"],
  ["12 steps in all and a push", "push", null, saved({ actions: 12 }), "park"],
  ["a push tried twice on this commit", "push", null, saved({ tries: { push: 2 } }), "park"],
]) {
  test(`limits: ${what} gives ${expected}`, () => {
    assert.equal(withLimits({ state: "s", step, why: "w" }, turnId, entry, CAPS).step, expected);
  });
}
