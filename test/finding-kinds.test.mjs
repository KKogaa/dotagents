// Repeated review findings are counted once per PR, from new and old review formats.
import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseList, readRows, againFromReviews, recordFromReviews, recordKinds, repeated, stuck, withInlineComments, STORE } from "../bin/lib/finding-kinds.mjs";
import { findingKinds, reviewRounds } from "../bin/lib/reviews.mjs";

const signed = (...lines) => ({ state: "COMMENTED", authorAssociation: "OWNER", body: [...lines, "<sub>reviewed by the dotagents reviewer</sub>"].join("\n") });

test("kinds come from the new findings of signed reviews only", () => {
  const pr = { reviews: [
    signed("## Findings", "### [Important] Twice — `a:1` · kind: `nested-loop`", "### [Suggestion] Again · kind: `nested-loop`",
      "```", "### [Blocker] Quoted · kind: `quoted`", "```", "## Previous findings", "### [Blocker] Old · kind: `old`"),
    { state: "COMMENTED", body: "### [Blocker] Someone else · kind: `unsigned`" },
  ] };
  assert.deepEqual(findingKinds(pr), ["nested-loop"]);
});

const unsigned = (...lines) => ({ state: "COMMENTED", authorAssociation: "OWNER", body: lines.join("\n"), comments: [] });
const reviewed = "Reviewed commit: `abc1234`";

test("an unsigned review with the reviewer's verdict line counts, in a first review or a re-review", () => {
  const pr = { reviews: [
    unsigned("## Verdict", `**Ready to merge** · ${reviewed}`, "### [Important] A · kind: `first`"),
    unsigned(`**Verdict:** Needs discussion · ${reviewed}`, "### [Important] B · kind: `again`"),
  ] };
  assert.deepEqual(findingKinds(pr), ["first", "again"]);
  assert.deepEqual(reviewRounds(pr).map((r) => [r.verdict, r.commit]), [["ready", "abc1234"], ["discussion", "abc1234"]]);
});

test("quoted, fenced or incomplete verdict lines do not make a review", () => {
  const pr = { reviews: [
    unsigned(`> **Verdict:** Ready to merge · ${reviewed}`, "### [Important] A · kind: `quoted`"),
    unsigned("```", "## Verdict", `Ready to merge · ${reviewed}`, "```", "### [Important] B · kind: `fenced`"),
    unsigned("## Verdict", "Ready to merge", "### [Important] C · kind: `no-commit`"),
    unsigned(""),
  ] };
  assert.deepEqual(findingKinds(pr), []);
  assert.deepEqual(reviewRounds(pr).map((r) => r.verdict), [null, null, null]);
});

test("bold severity headings count like ### ones, a list item does not", () => {
  const pr = { reviews: [{ ...unsigned("## Verdict", `Ready to merge · ${reviewed}`, "- [Important] Listed"),
    comments: [{ body: "**[Important] A · kind: `bold`**\n\nWhy." }] }] };
  assert.deepEqual(findingKinds(pr), ["bold"]);
  assert.deepEqual(reviewRounds(pr)[0].findings, { blocker: 0, important: 1, suggestion: 0 });
});

test("a finding listed in the body and inline counts once, a second title counts again", () => {
  const pr = { reviews: [{ ...unsigned("## Verdict", `Ready to merge · ${reviewed}`, "### [Important] A — `a:1` · kind: `x`"),
    comments: [{ body: "**[Important] A**" }, { body: "### [Important] B — `b:2`" }] }] };
  assert.equal(reviewRounds(pr)[0].findings.important, 2);
});

test("a kind written only on the inline heading is kept, another title's kind does not move", () => {
  const review = (title) => ({ ...unsigned("## Verdict", `Ready to merge · ${reviewed}`, "### [Important] A — `a:1`"),
    comments: [{ body: `**[Important] ${title} · kind: \`x\`**` }] });
  assert.deepEqual(findingKinds({ reviews: [review("A")] }), ["x"]);
  assert.equal(reviewRounds({ reviews: [review("A")] })[0].findings.important, 1);
  assert.equal(reviewRounds({ reviews: [review("B")] })[0].findings.important, 2);
});

test("counts stay unknown until the inline comments are read", () => {
  const view = { number: 1, url: "https://github.com/o/r/pull/1",
    reviews: [{ state: "COMMENTED", authorAssociation: "OWNER", body: `## Verdict\nReady to merge · ${reviewed}` }] };
  const comments = [inline(0, "[Blocker] A")];
  assert.equal(reviewRounds(withInlineComments(apiGh(view.reviews, comments), view))[0].findings.blocker, 1);
  assert.equal(reviewRounds(withInlineComments(apiGh(view.reviews, null), view))[0].findings, null);
});

test("a review without kinds still counts its findings", () => {
  const pr = { reviews: [{ ...signed("## Findings", "### [Important] Old format — `a:1`"), comments: [] }] };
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

const apiGh = (reviews, comments, posted = []) => ({ json: (args) => {
  const url = args.at(-1);
  if (url.includes("/issues/")) return [posted];
  const rows = url.includes("/comments") ? comments
    : reviews?.map((r, id) => ({ id, body: r.body, submitted_at: r.submittedAt, author_association: r.authorAssociation }));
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

const MARKER = `<!-- dotagents-review verdict=blockers commit=${"a".repeat(40)} blocker=1 important=0 suggestion=0 -->`;
const postedReview = (day, association, ...lines) => ({
  author_association: association, created_at: `2026-01-0${day}`, body: signed(...lines, MARKER).body,
});

test("again counts reviews posted as PR comments, except a stranger's", () => {
  const open = ["## Previous findings", "- [Important] A: **Open**, still reachable."];
  const { reviews } = rounds(["### [Important] A · kind: `race-condition`"]);
  const again = (association) => againFromReviews(
    apiGh(reviews, [], [postedReview(2, association, ...open), postedReview(3, association, ...open)]), "o/r", 1).join();
  assert.match(again("COLLABORATOR"), /3 reviews/);
  assert.equal(again("NONE"), "nothing came back");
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
