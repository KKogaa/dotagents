// Review finding kinds per merged PR, to spot the ones worth an automatic check.
import fs from "node:fs";
import path from "node:path";
import { CONFIG, ROOT } from "./config.mjs";
import { findingKinds, seriousRounds, markOwnPosts } from "./reviews.mjs";
import { STATE } from "./state.mjs";

export const STORE = path.join(path.dirname(STATE), "finding-kinds.jsonl");
const LIST = path.join(ROOT, ".rulesync", "skills", "fleet", "references", "finding-kinds.md");
const ENTRY_RE = /^- `([a-z0-9-]+)`:(.*)$/;
const GH_TIMEOUT_MS = CONFIG.merge?.lookup_timeout_ms;

function parseRow(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function readRows() {
  if (!fs.existsSync(STORE)) return [];
  return fs.readFileSync(STORE, "utf8").split("\n").filter(Boolean).map(parseRow).filter(Boolean);
}

/** Appends the kinds not yet saved for this PR and returns them. */
export function recordKinds(repo, pr, kinds) {
  const saved = new Set(readRows().filter((r) => r.repo === repo && r.pr === pr).map((r) => r.kind));
  const fresh = [...new Set(kinds)].filter((kind) => !saved.has(kind));
  if (!fresh.length) return fresh;
  fs.mkdirSync(path.dirname(STORE), { recursive: true, mode: 0o700 });
  fs.appendFileSync(STORE, fresh.map((kind) => "\n" + JSON.stringify({ repo, pr, kind })).join(""));
  return fresh;
}

const listFrom = (gh, repo, what, opts) =>
  gh.json(["api", "--paginate", "--slurp", `repos/${repo}/${what}?per_page=100`], repo, { ...opts, timeout: GH_TIMEOUT_MS })?.flat();

const authorOf = ({ user, author_association: authorAssociation }) => ({ author: { login: user?.login }, authorAssociation });

/** The PR's reviews, each with its inline comments (not replies); null when either list could not be read. */
function readReviews(gh, repo, pr, opts = {}) {
  const reviews = listFrom(gh, repo, `pulls/${pr}/reviews`, opts);
  const comments = reviews && listFrom(gh, repo, `pulls/${pr}/comments`, opts);
  if (!comments) return null;
  const findings = comments.filter((c) => !c.in_reply_to_id);
  return {
    reviews: reviews.map((r) => ({
      ...authorOf(r), body: r.body, state: r.state, commit: { oid: r.commit_id }, submittedAt: r.submitted_at,
      comments: findings.filter((c) => c.pull_request_review_id === r.id),
    })),
  };
}

/** The PR's reviews plus its own comments, where a review the API refused is posted; null when unreadable. */
function readRounds(gh, repo, pr, opts) {
  const view = readReviews(gh, repo, pr, opts);
  const comments = view && listFrom(gh, repo, `issues/${pr}/comments`, opts);
  if (!comments) return null;
  return markOwnPosts(gh, repo, { ...view, comments: comments.map((c) => ({ ...authorOf(c), body: c.body, createdAt: c.created_at })) });
}

/** A `gh pr view` result with each review's inline comments; unchanged when they could not be read. */
export function withInlineComments(gh, pr) {
  const repo = pr?.url?.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
  const view = repo && pr.reviews?.length ? readReviews(gh, repo, pr.number) : null;
  return view ? markOwnPosts(gh, repo, { ...pr, ...view }) : pr;
}

/** What the latest published review asks of the developer: kinds that came back, and three reviews not passed. */
export function stuck(pr) {
  const rounds = seriousRounds(pr);
  const earlier = new Set(rounds.slice(0, -1).flatMap((r) => r.kinds));
  const latest = rounds.at(-1);
  return {
    again: [...new Set(latest?.kinds.filter((kind) => earlier.has(kind)))],
    open: Boolean(latest?.open),
    escalate: rounds.length >= 3 && latest.left,
  };
}

/** The lines `finding-kinds again` prints; null when GitHub could not be read. */
export function againFromReviews(gh, repo, pr) {
  const view = readRounds(gh, repo, pr);
  if (!view) return null;
  const { again, open, escalate } = stuck(view);
  const lines = [
    ...(again.length ? [`came back: ${again.join(", ")}. Stop patching: find the cause and rethink the design before pushing.`] : []),
    ...(open ? ["still open after a fix. Stop patching: find the cause and rethink the design before pushing."] : []),
    ...(escalate ? ["3 reviews and Blocker or Important findings are left: move to a stronger model or split the PR."] : []),
  ];
  return lines.length ? lines : ["nothing came back"];
}

/** Reads the PR's reviews from GitHub and saves their kinds; null when GitHub could not be read. */
export function recordFromReviews(gh, repo, pr, opts = {}) {
  const view = readRounds(gh, repo, pr, opts);
  return view && recordKinds(repo, pr, findingKinds(view));
}

export function parseList(text) {
  return new Map(text.split("\n").map((line) => line.match(ENTRY_RE)).filter(Boolean).map(([, name, rest]) => [name, {
    firstSight: rest.includes("[first sight]"),
    checked: (rest.split("Check:")[1] || "").split(",").map((repo) => repo.trim().replace(/\.$/, "")).filter(Boolean),
  }]));
}

/** Kinds with no check yet, found in 2+ PRs of a repo (1 for a first-sight kind). */
export function repeated(rows, list) {
  const found = new Map();
  for (const { repo, pr, kind } of rows) {
    const key = `${repo} ${kind}`;
    if (!found.has(key)) found.set(key, { repo, kind, prs: new Set() });
    found.get(key).prs.add(pr);
  }
  return [...found.values()]
    .map((f) => ({ ...f, prs: [...f.prs].sort((a, b) => a - b), entry: list.get(f.kind) }))
    .filter((f) => !f.entry?.checked.includes(f.repo) && f.prs.length >= (f.entry?.firstSight ? 1 : 2))
    .sort((a, b) => a.repo.localeCompare(b.repo) || b.prs.length - a.prs.length || a.kind.localeCompare(b.kind));
}

function note(entry) {
  if (!entry) return "  (not in the list: add it)";
  return entry.firstSight ? "  (first sight)" : "";
}

export function report() {
  const found = repeated(readRows(), parseList(fs.readFileSync(LIST, "utf8")));
  if (!found.length) return console.log("no repeated finding kinds without a check");
  for (const { repo, kind, prs, entry } of found) {
    console.log(`${repo}  ${kind}  ${prs.length} PR(s): ${prs.map((pr) => `#${pr}`).join(" ")}${note(entry)}`);
  }
}
