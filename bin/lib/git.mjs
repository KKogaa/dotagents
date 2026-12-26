import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { die } from "./cli.mjs";
import { markOwnPosts } from "./reviews.mjs";

export function gitTry(cwd, args, env = {}) {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", env: { ...process.env, ...env }, timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
  });
  return r.status === 0 ? r.stdout : null;
}

export function git(cwd, args, env = {}, { throwOnError = false } = {}) {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0) {
    const msg = `git ${args[0]} failed in ${cwd}: ${(r.stderr || "").trim().split("\n")[0]}`;
    if (throwOnError) throw new Error(msg);
    die(msg);
  }
  return r.stdout;
}

/**
 * Changed and untracked paths a removal would lose, plus the untracked symlinks named
 * node_modules (made to reuse dependencies) that it wouldn't: a `node_modules/` ignore
 * pattern only matches real directories.
 */
export function uncommittedPaths(worktree, opts = {}) {
  // "all", or a symlink inside an otherwise untracked folder is reported as just the folder
  const entries = git(worktree, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], {}, opts)
    .split("\0").filter(Boolean);
  const isDependencyLink = (entry) => entry.startsWith("?? ") && path.basename(entry.slice(3)) === "node_modules"
    && fs.lstatSync(path.join(worktree, entry.slice(3))).isSymbolicLink();
  const workmuxPath = workmuxManagedMatcher(worktree);
  // a tracked file a pattern happens to match is real work; only the codemaxxing toggle is ignored there
  const workmuxFile = (entry) => entry.startsWith("?? ") ? workmuxPath(entry.slice(3))
    : entry.slice(3) === WORKMUX_CONFIG && onlyCodemaxxingChanged(worktree);
  const ignorable = (e) => isDependencyLink(e) || workmuxFile(e);
  const files = entries.filter((e) => !ignorable(e));
  return {
    files: files.map((e) => e.slice(3)),
    untracked: files.filter((e) => e.startsWith("?? ")).map((e) => e.slice(3)),
    links: entries.filter((e) => ignorable(e) && e.startsWith("?? ")).map((e) => e.slice(3)),
    tracked: entries.filter((e) => ignorable(e) && !e.startsWith("?? ")).map((e) => e.slice(3)),
  };
}

const WORKMUX_CONFIG = ".workmux.yaml";

/** The `files.symlink` and `files.copy` entries of the committed .workmux.yaml: what workmux puts in a worktree. */
function workmuxManagedMatcher(worktree) {
  const text = gitTry(worktree, ["show", `HEAD:${WORKMUX_CONFIG}`]) || "";
  const patterns = [];
  let inFiles = false;
  let inList = false;
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) { inFiles = /^files:\s*$/.test(line); inList = false; continue; }
    if (!inFiles) continue;
    const key = line.trim().match(/^(symlink|copy):\s*(.*)$/);
    if (key && indent > 0) {
      inList = true;
      const inline = key[2].match(/^\[(.*)\]$/);
      if (inline) { patterns.push(...inline[1].split(",")); inList = false; }
      continue;
    }
    const item = line.trim().match(/^-\s+(.+)$/);
    if (item && inList) patterns.push(item[1]);
    else inList = false;
  }
  const regexes = patterns.map((p) => p.trim().replace(/^["']|["']$/g, "").replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean)
    .map((p) => new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}(?:/|$)`));
  return (file) => regexes.some((re) => re.test(file));
}

/** True when .workmux.yaml differs from HEAD only by a top-level `codemaxxing:` line, which workmux's toggle writes. */
function onlyCodemaxxingChanged(worktree) {
  const strip = (s) => s.split("\n").filter((l) => !/^codemaxxing:/.test(l)).join("\n").trimEnd();
  const head = gitTry(worktree, ["show", `HEAD:${WORKMUX_CONFIG}`]);
  let now;
  try { now = fs.readFileSync(path.join(worktree, WORKMUX_CONFIG), "utf8"); } catch { return false; }
  return head !== null && head !== undefined && strip(head) === strip(now);
}

function hasUncommittedChanges(worktree) {
  try {
    return uncommittedPaths(worktree, { throwOnError: true }).files.length > 0;
  } catch {
    return true;
  }
}

export const PERSONAL_OWNER = "KKogaa";

export const DEFAULT_BASE_BRANCHES = new Set(["main", "master", "develop"]);

const PR_STATE_ORDER = { OPEN: 0, MERGED: 1, CLOSED: 2 };

export function isPersonalSlug(slug) {
  const owner = slug?.split("/")[0];
  return Boolean(owner && owner.toLowerCase() === PERSONAL_OWNER.toLowerCase());
}

export function parseRepoSlug(url) {
  const m = String(url || "").trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

export const branchIssue = (branch) => Number(String(branch || "").match(/^(?:[a-z]+[/-])?(\d+)(?:-|$)/)?.[1]) || null;

export const branchHasIssue = (branch, number) => new RegExp(`^(?:[a-z]+[/-])?${number}(?:-|$)`).test(String(branch || ""));

export function makeGhHelper() {
  const tokenCache = new Map();
  let failedCount = 0;
  const envFor = (slug) => {
    if (!isPersonalSlug(slug)) return process.env;
    if (!tokenCache.has(PERSONAL_OWNER)) {
      const r = spawnSync("gh", ["auth", "token", "-u", PERSONAL_OWNER], {
        encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"],
      });
      tokenCache.set(PERSONAL_OWNER, r.status === 0 ? r.stdout.trim() || null : null);
    }
    const token = tokenCache.get(PERSONAL_OWNER);
    return token ? { ...process.env, GH_TOKEN: token } : process.env;
  };
  const json = (args, slug, opts = {}) => {
    const r = spawnSync("gh", args, {
      encoding: "utf8", env: envFor(slug), timeout: opts.timeout ?? 20000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
    try {
      if (!r.error && r.status === 0) return JSON.parse(r.stdout);
    } catch {
      /* counted as a failed lookup */
    }
    failedCount += 1;
    return null;
  };
  return { envFor, json, failed: () => failedCount > 0, failedCount: () => failedCount };
}

export function inspectWorktree(worktree, baseBranch) {
  if (!worktree || !fs.existsSync(path.join(worktree, ".git"))) {
    return { exists: false, branch: null, headOid: null, dirty: false, commitsAhead: null, baseRef: null };
  }
  const rawBranch = gitTry(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;
  const headOid = gitTry(worktree, ["rev-parse", "HEAD"])?.trim() || null;
  const dirty = hasUncommittedChanges(worktree);
  let commitsAhead = null;
  let baseRef = null;
  for (const ref of [`origin/${baseBranch}`, baseBranch, "origin/HEAD"]) {
    if (gitTry(worktree, ["rev-parse", "--verify", "-q", ref]) !== null) {
      const n = gitTry(worktree, ["rev-list", "--count", `${ref}..HEAD`])?.trim();
      if (n !== undefined && /^\d+$/.test(n)) {
        commitsAhead = Number(n);
        baseRef = ref;
        break;
      }
    }
  }
  return { exists: true, branch, headOid, dirty, commitsAhead, baseRef };
}

export const isInPr = (pr, oid) => Boolean(oid) && (pr?.headRefOid === oid || (pr?.commits ?? []).some((c) => c.oid === oid));

const PR_VIEW_FIELDS = "number,state,isDraft,isCrossRepository,mergeable,headRefOid,headRefName,baseRefName,url,mergeCommit,statusCheckRollup,reviews,comments,reviewDecision,autoMergeRequest,createdAt,mergedAt,closedAt,commits,files";

export function resolvePrForWorker(gh, slug, w, wtBranch) {
  if (!slug) return null;
  const viewPr = (num) => markOwnPosts(gh, slug, gh.json(["pr", "view", String(num), "-R", slug, "--json", PR_VIEW_FIELDS], slug));
  if (w.pr) {
    const pr = viewPr(w.pr);
    if (pr?.number) return pr;
  }
  const branches = [...new Set([w.pushTo, wtBranch, w.branch].filter((b) => b && !DEFAULT_BASE_BRANCHES.has(b)))];
  for (const b of branches) {
    const list = gh.json(["pr", "list", "-R", slug, "--head", b, "--state", "all",
      "--json", "number,state,headRefOid,headRefName,isCrossRepository,url", "--limit", "20"], slug);
    const ours = (Array.isArray(list) ? list : []).filter((pr) => !pr.isCrossRepository);
    if (ours.length) {
      const picked = ours.sort((a, b2) => (PR_STATE_ORDER[a.state] ?? 9) - (PR_STATE_ORDER[b2.state] ?? 9))[0];
      const detailed = viewPr(picked.number);
      return detailed?.number ? detailed : picked;
    }
  }
  return null;
}

const PASSED = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

const PENDING = new Set(["", "PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"]);

export function checkResults(rollup) {
  const checks = (rollup || []).map((c) => {
    const done = !c.status || String(c.status).toUpperCase() === "COMPLETED";
    const outcome = done ? String(c.conclusion || c.state || "").toUpperCase() : "";
    return { name: c.name || c.context || "check", outcome };
  });
  const superseded = (c) => c.outcome === "CANCELLED" && checks.some((o) => o.name === c.name && o.outcome !== "CANCELLED");
  const live = checks.filter((c) => !superseded(c));
  const names = (test) => [...new Set(live.filter((c) => test(c.outcome)).map((c) => c.name))];
  return {
    passed: names((o) => PASSED.has(o)),
    succeeded: names((o) => o === "SUCCESS"),
    pending: names((o) => PENDING.has(o)),
    failed: names((o) => !PASSED.has(o) && !PENDING.has(o)),
  };
}

export const GH_UNAVAILABLE_EXIT = 3;

// gh prints "unknown owner type" when a rate limit hides the owner lookup of a `gh project` command.
const UNAVAILABLE = new RegExp([
  "rate limit", "abuse detection", "unknown owner type", "HTTP (?:429|5\\d\\d)", "status code: (?:429|5\\d\\d)",
  "something went wrong while executing your query", "error connecting to", "dial tcp", "no such host", "could not resolve host",
  "connection (?:refused|reset|timed out)", "network is unreachable", "TLS handshake", "i/o timeout",
  "deadline exceeded", "unexpected EOF", "\": EOF", "stream error", "GOAWAY", "client connection lost",
  "Client\\.Timeout", "timeout awaiting response headers",
].join("|"), "i");

/** True when a failed gh run says GitHub can't answer now, judged from that call alone: `gh api rate_limit` can disagree with it. */
export const isGhUnavailable = (r) => r.error?.code === "ETIMEDOUT" || UNAVAILABLE.test(r.stderr || "");

export class GhUnavailable extends Error {}

/** Ends a failed read: an outage is thrown for the caller to wait out, anything else is fatal. */
export function ghFail(r, what) {
  const why = `${what}: ${r.err.split("\n")[0]}`;
  if (r.unavailable) throw new GhUnavailable(`GitHub unavailable: ${why}`);
  die(why);
}

export function ghCall(gh, args, slug, opts = {}) {
  const r = spawnSync("gh", args, {
    encoding: "utf8", env: gh.envFor(slug), timeout: 30000, maxBuffer: Infinity, stdio: ["ignore", "pipe", "pipe"],
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  const ok = !r.error && r.status === 0;
  return { ok, unavailable: !ok && isGhUnavailable(r), out: r.stdout || "", err: (r.stderr || r.error?.message || "").trim() };
}
