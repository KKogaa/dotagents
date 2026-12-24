const SIGNATURE = "<sub>reviewed by the dotagents reviewer</sub>";
const MARKER_RE = /^<!-- dotagents-review verdict=(ready|blockers|discussion) commit=([0-9a-f]{7,40}) blocker=(\d+) important=(\d+) suggestion=(\d+) -->\s*$/;
const FENCE_RE = /^\s*(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
const SEVERITY_RE = /^###\s*\[(Blocker|Important|Suggestion)\]/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const KIND_RE = /\bkind:\s*`([a-z0-9]+(?:-[a-z0-9]+)*)`\s*$/;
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

function headingVerdict(lines) {
  const at = lines.findIndex((l) => /^##\s+Verdict\s*$/.test(l));
  if (at < 0) return null;
  const text = (lines.slice(at + 1).find((l) => l.trim()) || "").trim().replace(/^\*+/, "").toLowerCase();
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

function headingCounts(lines, verdict) {
  const counts = { blocker: 0, important: 0, suggestion: 0 };
  const headings = findingHeadings(lines);
  for (const line of headings) counts[line.match(SEVERITY_RE)[1].toLowerCase()] += 1;
  return headings.length || verdict ? counts : null;
}

const isSigned = (body) => body.trimEnd().endsWith(SIGNATURE);

/** The kinds labelled on the findings of a PR's signed reviews, each once. */
export function findingKinds(pr) {
  const headings = (Array.isArray(pr?.reviews) ? pr.reviews : [])
    .map((review) => String(review.body || ""))
    .filter(isSigned)
    .flatMap((body) => findingHeadings(unfencedLines(body)));
  return [...new Set(headings.map((line) => line.match(KIND_RE)?.[1]).filter(Boolean))];
}

function parseReview(review) {
  const body = String(review.body || "");
  const oid = SHA_RE.test(review.commit?.oid || "") ? review.commit.oid : null;
  if (!isSigned(body)) return { verdict: null, commit: oid, findings: null };
  const lines = unfencedLines(body);
  const marker = lines.map((l) => l.match(MARKER_RE)).findLast(Boolean);
  if (marker) {
    const [, verdict, commit, blocker, important, suggestion] = marker;
    return { verdict, commit, findings: { blocker: Number(blocker), important: Number(important), suggestion: Number(suggestion) } };
  }
  const verdict = headingVerdict(lines);
  const written = body.match(/Reviewed commit:\s*`([0-9a-f]{7,40})`/)?.[1] ?? null;
  return { verdict, commit: oid ?? written, findings: headingCounts(lines, verdict) };
}

function isRound(review) {
  const state = String(review?.state || "").toUpperCase();
  if (state === "PENDING") return false;
  return state === "APPROVED" || state === "CHANGES_REQUESTED" || Boolean(String(review?.body || "").trim());
}

export function reviewRounds(pr) {
  return (Array.isArray(pr?.reviews) ? pr.reviews : [])
    .filter(isRound)
    .sort((a, b) => (Date.parse(a.submittedAt) || 0) - (Date.parse(b.submittedAt) || 0))
    .map((review, i) => ({ round: i + 1, ...parseReview(review) }));
}
