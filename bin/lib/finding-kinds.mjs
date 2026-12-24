// Review finding kinds per merged PR, to spot the ones worth an automatic check.
import fs from "node:fs";
import path from "node:path";
import { CONFIG, ROOT } from "./config.mjs";
import { findingKinds } from "./reviews.mjs";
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

/** Reads the PR's reviews from GitHub and saves their kinds; null when GitHub could not be read. */
export function recordFromReviews(gh, repo, pr, opts = {}) {
  const view = gh.json(["pr", "view", String(pr), "-R", repo, "--json", "reviews"], repo, { ...opts, timeout: GH_TIMEOUT_MS });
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
