import { program } from "./cli.mjs";
import { readLatestFacts, tryAppendFact } from "./facts.mjs";
import { gitTry, makeGhHelper, parseRepoSlug } from "./git.mjs";

const WINDOW_DAYS = 14;
const WINDOW_MS = WINDOW_DAYS * 86400e3;
const PR_LIMIT = 500;
const FILE_LIST_CAP = 100;
const FIX_TITLE = /^fix(\([^)]*\))?!?:/i;

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

function filesOf(gh, slug, pr) {
  const listed = (pr.files || []).map((f) => f.path);
  if (listed.length < FILE_LIST_CAP) return listed;
  const pages = gh.json(["api", "--paginate", "--slurp", `repos/${slug}/pulls/${pr.number}/files?per_page=100`], slug);
  return Array.isArray(pages) ? pages.flat().map((f) => f.filename) : null;
}

function revertPattern(slug, number, sha) {
  return new RegExp(`This reverts commit ${sha}|Reverts (${slug.replace(/[.]/g, "\\.")})?#${number}(?!\\d)`, "i");
}

function wasReverted(gh, slug, pr, endMs) {
  const query = new URLSearchParams({
    sha: pr.baseRefName, since: pr.mergedAt, until: iso(endMs), per_page: "100",
  });
  const pages = gh.json(["api", "--paginate", "--slurp", `repos/${slug}/commits?${query}`], slug);
  if (!Array.isArray(pages)) return null;
  const pattern = revertPattern(slug, pr.number, pr.mergeCommit.oid);
  return pages.flat().some((c) => pattern.test(c.commit?.message || ""));
}

function laterFixPrs(gh, slug, pr, files, endMs) {
  const list = gh.json(["pr", "list", "-R", slug, "--state", "merged",
    "--search", `merged:${pr.mergedAt}..${iso(endMs)}`,
    "--json", "number,title,mergedAt,files", "--limit", String(PR_LIMIT)], slug);
  if (!Array.isArray(list) || list.length >= PR_LIMIT) return null;
  const mergedMs = Date.parse(pr.mergedAt);
  const candidates = list.filter((p) => {
    const at = Date.parse(p.mergedAt);
    return p.number !== pr.number && FIX_TITLE.test(p.title) && at >= mergedMs && at <= endMs;
  });
  const touched = new Set(files);
  const found = [];
  for (const candidate of candidates) {
    const theirs = filesOf(gh, slug, candidate);
    if (!theirs) return null;
    if (theirs.some((f) => touched.has(f))) found.push(candidate.number);
  }
  return found.sort((a, b) => a - b);
}

/** Null when any lookup failed: a partial answer would read as "no rework". */
function checkRework(gh, slug, number, now) {
  const pr = gh.json(["pr", "view", String(number), "-R", slug,
    "--json", "number,mergedAt,mergeCommit,baseRefName,files"], slug);
  if (!pr?.mergedAt || !pr.mergeCommit?.oid) return null;
  const endMs = Date.parse(pr.mergedAt) + WINDOW_MS;
  const files = filesOf(gh, slug, pr);
  if (!files) return null;
  const reverted = wasReverted(gh, slug, pr, endMs);
  if (reverted === null) return null;
  const fixPrs = laterFixPrs(gh, slug, pr, files, endMs);
  if (!fixPrs) return null;
  return { reverted, fix_prs: fixPrs, window_days: WINDOW_DAYS, complete: now >= endMs };
}

export function refreshRework() {
  const starts = readLatestFacts("start");
  const reworks = readLatestFacts("rework");
  const due = [...readLatestFacts("outcome")]
    .filter(([runId, o]) => o.pr_state === "merged" && o.pr && reworks.get(runId)?.complete !== true);
  const gh = makeGhHelper();
  let unchecked = 0;
  for (const [runId, outcome] of due) {
    const repo = starts.get(runId)?.repo;
    const slug = repo ? parseRepoSlug(gitTry(repo, ["remote", "get-url", "origin"])) : null;
    const fields = slug ? checkRework(gh, slug, outcome.pr, Date.now()) : null;
    if (fields) tryAppendFact("rework", runId, fields);
    else unchecked += 1;
  }
  console.error(`${program}: rework: checked ${due.length - unchecked} run(s), could not check ${unchecked}`);
}
