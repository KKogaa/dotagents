const SIGNATURE = "<sub>reviewed by the dotagents reviewer</sub>";
const MARKER_RE = /^<!-- dotagents-review verdict=(ready|blockers|discussion) commit=([0-9a-f]{7,40}) blocker=(\d+) important=(\d+) suggestion=(\d+) -->\s*$/;
const FENCE_RE = /^\s*(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
const SEVERITY_RE = /^(?:###\s*|\*\*)\[(Blocker|Important|Suggestion)\]/;
const VERDICT_LABEL_RE = /^\*\*Verdict:\*\*/;
const REVIEWED_RE = /Reviewed commit:\s*`([0-9a-f]{7,40})`/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const KIND_RE = /\bkind:\s*`([a-z0-9]+(?:-[a-z0-9]+)*)`(?:\*\*)?\s*$/;
const VERDICTS = [
  ["ready to merge", "ready"],
  ["ready once the blockers are fixed", "blockers"],
  ["needs discussion", "discussion"],
];

function unfencedLines(body) {
  const lines = [];
  let fence = null;
  for (const line of body.split(/\r?\n/)) {
    const [, marks, info] = line.match(FENCE_RE) || [];
    if (!fence && marks) fence = marks;
    else if (!fence) lines.push(line);
    else if (marks?.startsWith(fence) && !info.trim()) fence = null;
  }
  return lines;
}

/** The line under "## Verdict", else the "**Verdict:**" line of a re-review. */
function verdictLine(lines) {
  const at = lines.findIndex((l) => /^##\s+Verdict\s*$/.test(l));
  const under = at < 0 ? undefined : lines.slice(at + 1).find((l) => l.trim());
  return under ?? lines.find((l) => VERDICT_LABEL_RE.test(l)) ?? "";
}

function lineVerdict(line) {
  const text = line.replace(VERDICT_LABEL_RE, "").trim().replace(/^\*+/, "").toLowerCase();
  return VERDICTS.find(([prefix]) => text.startsWith(prefix))?.[1] ?? null;
}

/** Headings of the findings a review reports for the first time. */
function findingHeadings(lines) {
  let previous = false;
  return lines.filter((line) => {
    if (/^##\s/.test(line)) previous = /^##\s+Previous findings/.test(line);
    return !previous && SEVERITY_RE.test(line);
  });
}

function headingCounts(headings, verdict) {
  const counts = { blocker: 0, important: 0, suggestion: 0 };
  for (const line of headings) counts[line.match(SEVERITY_RE)[1].toLowerCase()] += 1;
  return headings.length || verdict ? counts : null;
}

const isSigned = (body) => body.trimEnd().endsWith(SIGNATURE);

const markerIn = (lines) => lines.map((l) => l.match(MARKER_RE)).findLast(Boolean);

function signedMarker(entry) {
  const body = String(entry.body || "");
  return isSigned(body) ? markerIn(unfencedLines(body)) : null;
}

const TRUSTED_AUTHORS = new Set(["OWNER", "COLLABORATOR"]);

/** On a public repo anyone can post a signed verdict: only these authors' ones count. */
const isTrusted = (entry) => TRUSTED_AUTHORS.has(entry.authorAssociation) || entry.viewerDidAuthor === true;

/** `gh pr view` says `viewerDidAuthor` for comments but not for reviews. */
export function markOwnPosts(gh, slug, pr) {
  const { reviews = [], comments = [] } = pr ?? {};
  if ([...reviews, ...comments].every(isTrusted)) return pr;
  const login = gh.json(["api", "user"], slug)?.login;
  if (!login) return pr;
  const mark = (post) => (post.author?.login === login ? { ...post, viewerDidAuthor: true } : post);
  return { ...pr, reviews: reviews.map(mark), comments: comments.map(mark) };
}

function isReviewerReview(review) {
  if (!isTrusted(review)) return false;
  const body = String(review.body || "");
  if (isSigned(body)) return true;
  const line = verdictLine(unfencedLines(body));
  return Boolean(lineVerdict(line)) && REVIEWED_RE.test(line);
}

/** A finding's severity and title, the same in its body heading and its inline comment. */
const headingKey = (line) => line.replace(/^(?:###\s*|\*\*)/, "").split(/ — | · kind:|\*\*\s*$/)[0].trim();

/** The finding headings of one review, from its body and inline comments, once when listed in both. */
function reviewHeadings(review) {
  const headingsOf = ({ body }) => findingHeadings(unfencedLines(String(body || "")));
  const own = headingsOf(review);
  const inline = (review.comments || []).flatMap(headingsOf);
  const listed = new Set(own.map(headingKey));
  const kinded = new Map(inline.filter((line) => KIND_RE.test(line)).map((line) => [headingKey(line), line]));
  return [
    ...own.map((line) => (KIND_RE.test(line) ? line : kinded.get(headingKey(line)) ?? line)),
    ...inline.filter((line) => !listed.has(headingKey(line))),
  ];
}

const postedAt = (entry) => Date.parse(entry.submittedAt || entry.createdAt) || 0;

/** The reviewer's report posted as a PR comment, when the API refused the review. */
const isReviewComment = (comment) => isTrusted(comment) && Boolean(signedMarker(comment));

const reviewsAndComments = (pr) => [...(pr?.reviews || []), ...(pr?.comments || []).filter(isReviewComment).map((c) => ({ ...c, comments: [] }))]
  .sort((a, b) => postedAt(a) - postedAt(b));

/** The kinds labelled on the findings of a PR's reviewer reviews, each once. */
export function findingKinds(pr) {
  const headings = reviewsAndComments(pr)
    .filter(isReviewerReview)
    .flatMap(reviewHeadings);
  return [...new Set(headings.map((line) => line.match(KIND_RE)?.[1]).filter(Boolean))];
}

const SERIOUS_RE = /^(?:###\s*|\*\*)\[(Blocker|Important)\]/;
const OPEN_RE = /\*\*Open\b|\bOpen\*\*/;

/** A Blocker or Important finding an earlier review reported that this one says is still open. */
function hasOpenFinding(lines) {
  let previous = false;
  return lines.some((line) => {
    if (/^##\s/.test(line)) previous = /^##\s+Previous findings/.test(line);
    return previous && OPEN_RE.test(line) && !line.includes("Suggestion");
  });
}

function seriousFindings(review) {
  const headings = reviewHeadings(review).filter((line) => SERIOUS_RE.test(line));
  const { findings } = parseReview(review);
  const open = hasOpenFinding(unfencedLines(String(review.body)));
  return { headings, open, left: headings.length > 0 || findings?.blocker + findings?.important > 0 || open };
}

/** Per reviewer review, oldest first: the kinds of its new Blocker and Important findings, and whether any are left. */
export function seriousRounds(pr) {
  return reviewsAndComments(pr)
    .filter(isReviewerReview)
    .map((review) => {
      const { headings, open, left } = seriousFindings(review);
      return { kinds: headings.map((line) => line.match(KIND_RE)?.[1]).filter(Boolean), open, left };
    });
}

function parseReview(review) {
  const body = String(review.body || "");
  const oid = SHA_RE.test(review.commit?.oid || "") ? review.commit.oid : null;
  if (!isReviewerReview(review)) return { verdict: null, commit: oid, findings: null };
  const lines = unfencedLines(body);
  const marker = markerIn(lines);
  if (marker) {
    const [, verdict, commit, blocker, important, suggestion] = marker;
    return { verdict, commit, findings: { blocker: Number(blocker), important: Number(important), suggestion: Number(suggestion) } };
  }
  const verdict = lineVerdict(verdictLine(lines));
  const written = body.match(REVIEWED_RE)?.[1] ?? null;
  const inlineCommentsRead = Array.isArray(review.comments);
  const findings = inlineCommentsRead ? headingCounts(reviewHeadings(review), verdict) : null;
  return { verdict, commit: oid ?? written, findings };
}

function isRound(review) {
  const state = String(review?.state || "").toUpperCase();
  if (state === "PENDING") return false;
  return state === "APPROVED" || state === "CHANGES_REQUESTED" || Boolean(String(review?.body || "").trim());
}

const GITHUB_VERDICTS = { APPROVED: "ready", CHANGES_REQUESTED: "blockers" };

function gateVerdict(entry) {
  const marker = signedMarker(entry);
  if (marker) return { verdict: marker[1], commit: marker[2], byReviewer: true, left: seriousFindings(entry).left };
  const verdict = GITHUB_VERDICTS[String(entry.state || "").toUpperCase()] ?? null;
  return { verdict, commit: entry.commit?.oid ?? null, byReviewer: false, left: false };
}

export const isPassed = ({ verdict, left }) => verdict === "ready" && !left;

export function reviewOnHead(pr) {
  const verdicts = reviewsAndComments(pr)
    .filter((entry) => isTrusted(entry) && isRound(entry))
    .map(gateVerdict)
    .filter((v) => v.verdict);
  const latest = verdicts.at(-1);
  const commit = latest?.commit ?? null;
  const onHead = Boolean(commit) && commit === pr.headRefOid;
  return { verdict: onHead ? latest.verdict : null, left: onHead && latest.left, commit, onHead, rounds: verdicts.filter((v) => v.byReviewer).length };
}

export function reviewRounds(pr) {
  return reviewsAndComments(pr)
    .filter(isRound)
    .map((review, i) => ({ round: i + 1, ...parseReview(review) }));
}
