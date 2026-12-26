import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewOnHead } from "../bin/lib/reviews.mjs";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const SIGNATURE = "<sub>reviewed by the dotagents reviewer</sub>";
const marker = (verdict, commit = HEAD) => `<!-- dotagents-review verdict=${verdict} commit=${commit} blocker=0 important=0 suggestion=0 -->`;
const report = (verdict, commit) => `## Verdict\n${marker(verdict, commit)}\n${SIGNATURE}`;
const at = (minute) => `2026-01-01T00:0${minute}:00Z`;
const review = (body, minute = 1, over = {}) => ({ state: "COMMENTED", body, submittedAt: at(minute), commit: { oid: HEAD }, ...over });
const comment = (body, minute = 1) => ({ body, createdAt: at(minute) });
const pr = (over) => ({ headRefOid: HEAD, body: "", reviews: [], comments: [], ...over });
const person = (state, oid = HEAD, minute = 1) => review("", minute, { state, commit: { oid } });

for (const [what, over] of [
  ["a signed review", { reviews: [review(report("ready"))] }],
  ["a signed PR comment", { comments: [comment(report("ready"))] }],
  ["a person's approval", { reviews: [person("APPROVED")] }],
  ["a ready re-review after blockers on an older commit", { reviews: [review(report("ready"), 2), review(report("blockers", OLD), 1)] }],
]) {
  test(`${what} on the head commit is ready`, () => {
    const { verdict, commit, onHead } = reviewOnHead(pr(over));
    assert.deepEqual({ verdict, commit, onHead }, { verdict: "ready", commit: HEAD, onHead: true });
  });
}

for (const [what, over] of [
  ["a ready verdict on an old commit", { reviews: [review(report("ready", OLD))] }],
  ["the marker in the PR body", { body: report("ready") }],
  ["a comment without the signature", { comments: [comment(marker("ready"))] }],
  ["a signed comment without the marker", { comments: [comment(`Ready to merge\n${SIGNATURE}`)] }],
  ["a marker quoted in a code fence", { comments: [comment(`\`\`\`\n${marker("ready")}\n\`\`\`\n${SIGNATURE}`)] }],
  ["a review not submitted yet", { reviews: [review(report("ready"), 1, { state: "PENDING" })] }],
  ["an approval of an old commit", { reviewDecision: "APPROVED", reviews: [person("APPROVED", OLD)] }],
  ["no review at all", {}],
  ["a PR read without its reviews or head", { headRefOid: undefined, reviews: undefined, comments: undefined }],
]) {
  test(`${what} gives no verdict`, () => {
    const { verdict, onHead } = reviewOnHead(pr(over));
    assert.deepEqual({ verdict, onHead }, { verdict: null, onHead: false });
  });
}

for (const [what, over] of [
  ["blockers in a later comment", { comments: [comment(report("blockers"), 2)] }],
  ["changes a person requested later", { reviews: [person("CHANGES_REQUESTED", HEAD, 2), review(report("ready"))] }],
]) {
  test(`${what} beat a ready review of the same head`, () => {
    assert.equal(reviewOnHead(pr({ reviews: [review(report("ready"))], ...over })).verdict, "blockers");
  });
}

test("rounds count the reviewer's verdicts, not people's reviews or other comments", () => {
  const { rounds } = reviewOnHead(pr({
    reviews: [review(report("blockers", OLD), 1), person("APPROVED", HEAD, 2), review("thanks", 3)],
    comments: [comment(report("ready"), 4), comment("ok", 5)],
  }));
  assert.equal(rounds, 2);
});
