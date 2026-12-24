// Repeated review findings are counted once per PR, from new and old review formats.
import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseList, readRows, againFromReviews, recordFromReviews, recordKinds, repeated, stuck, STORE } from "../bin/lib/finding-kinds.mjs";
import { findingKinds, reviewRounds } from "../bin/lib/reviews.mjs";

const signed = (...lines) => ({ state: "COMMENTED", body: [...lines, "<sub>reviewed by the dotagents reviewer</sub>"].join("\n") });

test("kinds come from the new findings of signed reviews only", () => {
  const pr = { reviews: [
    signed("## Findings", "### [Important] Twice — `a:1` · kind: `nested-loop`", "### [Suggestion] Again · kind: `nested-loop`",
      "```", "### [Blocker] Quoted · kind: `quoted`", "```", "## Previous findings", "### [Blocker] Old · kind: `old`"),
    { state: "COMMENTED", body: "### [Blocker] Someone else · kind: `unsigned`" },
  ] };
  assert.deepEqual(findingKinds(pr), ["nested-loop"]);
});

test("a review without kinds still counts its findings", () => {
  const pr = { reviews: [signed("## Findings", "### [Important] Old format — `a:1`")] };
  assert.deepEqual(findingKinds(pr), []);
  assert.equal(reviewRounds(pr)[0].findings.important, 1);
});

test("saving a PR twice does not count it twice", (t) => {
  fake(t);
  recordKinds("o/r", 1, ["a", "a"]);
  assert.deepEqual(recordKinds("o/r", 1, ["a", "b"]), ["b"]);
  fs.appendFileSync(STORE, "\nhalf a li");
  recordKinds("o/r", 2, ["c"]);
  assert.deepEqual(readRows().map((r) => r.kind), ["a", "b", "c"]);
});

test("only unchecked kinds seen in 2+ PRs are listed, or 1 PR for a first-sight kind", () => {
  const list = parseList("- `a`: text\n- `b`: text. Check: o/r, o/s.\n- `leak`: text [first sight]");
  const rows = [["r", 1, "a"], ["r", 2, "a"], ["r", 2, "a"], ["r", 1, "b"], ["r", 2, "b"], ["r", 3, "leak"], ["r", 1, "new"], ["t", 1, "b"], ["t", 2, "b"]]
    .map(([repo, pr, kind]) => ({ repo: `o/${repo}`, pr, kind }));
  assert.deepEqual(repeated(rows, list).map((f) => [f.repo, f.kind, f.prs]),
    [["o/r", "a", [1, 2]], ["o/r", "leak", [3]], ["o/t", "b", [1, 2]]]);
});

const rounds = (...bodies) => ({ reviews: bodies.map((lines, i) => ({ ...signed(...lines), submittedAt: `2026-01-0${i + 1}` })) });

test("a Blocker or Important kind found again by a later review came back", () => {
  const first = ["### [Important] A · kind: `race-condition`", "### [Suggestion] B · kind: `stale-docs`"];
  assert.deepEqual(stuck(rounds(first, ["### [Blocker] C · kind: `race-condition`"])).again, ["race-condition"]);
  const other = ["### [Important] D · kind: `bad-parsing`", "### [Suggestion] E · kind: `stale-docs`"];
  assert.deepEqual(stuck(rounds(first, other)).again, []);
});

test("three reviews with a Blocker or Important left escalate, a passed third one does not", () => {
  const found = ["### [Important] A · kind: `race-condition`"];
  const open = ["## Previous findings", "- [Important] A: **Open**, still reachable."];
  const fixed = ["## Previous findings", "- **Fixed** [Important] A", "- [Suggestion] B: **Open**"];
  assert.equal(stuck(rounds(found, open, open)).escalate, true);
  assert.equal(stuck(rounds(found, open, fixed)).escalate, false);
  assert.equal(stuck(rounds(found, open)).escalate, false);
  const redCi = ["## Verdict", "Ready once the blockers are fixed", "## Findings"];
  assert.equal(stuck(rounds(found, open, redCi)).escalate, false);
});

const apiGh = (reviews, comments) => ({ json: (args) => {
  const rows = args.at(-1).includes("/comments") ? comments : reviews?.map((r, id) => ({ id, body: r.body, submitted_at: r.submittedAt }));
  return rows && [rows];
} });
const inline = (review, heading, over) => ({ pull_request_review_id: review, body: `### ${heading}\n\nWhy.`, ...over });

test("findings that are only inline comments of a signed review are saved and counted in its round", (t) => {
  fake(t);
  const { reviews } = rounds(["## Verdict"], ["## Verdict"]);
  const gh = apiGh(reviews, [inline(0, "[Important] A · kind: `race-condition`"), inline(1, "[Blocker] B · kind: `race-condition`")]);
  assert.deepEqual(recordFromReviews(gh, "o/inline", 1), ["race-condition"]);
  assert.match(againFromReviews(gh, "o/inline", 1).join(), /came back: race-condition/);
});

test("replies and comments of unsigned or unknown reviews are ignored", (t) => {
  fake(t);
  const gh = apiGh([...rounds(["## Findings"]).reviews, { body: "not the reviewer" }], [
    inline(0, "[Important] A · kind: `reply`", { in_reply_to_id: 7 }),
    inline(1, "[Important] B · kind: `unsigned`"),
    inline(9, "[Important] C · kind: `orphan`"),
  ]);
  assert.deepEqual(recordFromReviews(gh, "o/ignored", 1), []);
});

test("again prints what to do, and nothing for reviews GitHub could not give", () => {
  const open = ["## Previous findings", "- [Important] A: **Open**, still reachable."];
  const gh = (view) => apiGh(view.reviews, []);
  assert.match(againFromReviews(gh(rounds(["### [Important] A"], open)), "o/r", 1).join(), /still open/);
  assert.deepEqual(againFromReviews(gh(rounds(["## Findings"])), "o/r", 1), ["nothing came back"]);
  assert.equal(againFromReviews(apiGh(null, []), "o/r", 1), null);
  assert.equal(againFromReviews(apiGh([], null), "o/r", 1), null);
});
