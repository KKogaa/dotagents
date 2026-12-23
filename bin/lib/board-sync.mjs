import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dependsOn, isOffBoard, itemOps, readyNumbers, removedOps } from "./board-store.mjs";
import { program } from "./cli.mjs";
import { CONFIG, ROOT } from "./config.mjs";
import { boundariesText } from "./foreman-disjoint.mjs";
import { readCycles } from "./foreman-log.mjs";
import { branchHasIssue, ghCall, gitTry, makeGhHelper, parseRepoSlug } from "./git.mjs";
import { agentFor } from "./runtime.mjs";
import { STATE, readState, readWorkers, targetOf } from "./state.mjs";
import * as workmux from "./workmux.mjs";

const SYNC = CONFIG.board_sync;
const SYNC_LOG = path.join(path.dirname(STATE), "board-sync.jsonl");
const FIELDS = ["Status", "Priority", "Size"];
const LINKED_PROJECTS = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  projectsV2(first:20){nodes{number closed owner{... on User{login} ... on Organization{login}}}}}}`;

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const firstLine = (text) => String(text).split("\n")[0];

function storeEnabled() {
  const mode = CONFIG.board_store;
  if (mode === "off") return false;
  if (mode === "shadow" || mode === "on") return workmux.supportsBoard();
  console.error(`${program}: warning: board_store "${mode}" is not off, shadow or on; the board store stays off`);
  return false;
}

function appendRow(row) {
  try {
    fs.mkdirSync(path.dirname(SYNC_LOG), { recursive: true, mode: 0o700 });
    fs.appendFileSync(SYNC_LOG, `${JSON.stringify({ schema_version: 1, at: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
  } catch (e) {
    console.error(`${program}: warning: board sync not logged: ${firstLine(e.message)}`);
  }
}

function read(gh, slug, args) {
  const r = ghCall(gh, args, slug);
  if (!r.ok) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${firstLine(r.err)}`);
  return JSON.parse(r.out);
}

/** gh exits 1 on a 304, so the status line decides. */
function readPage(gh, slug, url, etag) {
  const r = ghCall(gh, ["api", "-i", url, ...(etag ? ["-H", `If-None-Match: ${etag}`] : [])], slug);
  const end = r.out.search(/\r?\n\r?\n/);
  const head = r.out.slice(0, end);
  if (/^HTTP\/\S+ 304\b/.test(head)) return { unchanged: true };
  if (!r.ok) throw new Error(`gh api ${url} failed: ${firstLine(r.err)}`);
  return {
    rows: JSON.parse(r.out.slice(end)),
    etag: head.match(/^etag:\s*(.+?)\r?$/im)?.[1] ?? null,
    next: head.match(/^link:.*<([^>]+)>;\s*rel="next"/im)?.[1] ?? null,
  };
}

function readItems(gh, slug, first) {
  const rows = [];
  const pages = {};
  let url = first;
  for (let n = 0; url && n < SYNC.max_pages; n++) {
    const page = readPage(gh, slug, url);
    rows.push(...page.rows);
    if (page.etag) pages[url] = page.etag;
    url = page.next;
  }
  if (url) throw new Error(`the Project has more than ${SYNC.max_pages} pages of items (board_sync.max_pages)`);
  return { rows, pages };
}

function linkedProject(gh, slug) {
  const [owner, name] = slug.split("/");
  const found = read(gh, slug, ["api", "graphql", "-f", `query=${LINKED_PROJECTS}`, "-f", `owner=${owner}`, "-f", `name=${name}`]);
  const open = (found.data?.repository?.projectsV2?.nodes || []).filter((p) => !p.closed);
  if (open.length !== 1) throw new Error(`${slug} has ${open.length} open linked projects; pass --project owner/number`);
  return { owner: open[0].owner.login, number: open[0].number };
}

function parseProject(text) {
  const [, owner, number] = String(text).match(/^([^/\s]+)\/(\d+)$/) || [];
  if (!owner) throw new Error(`--project needs owner/number (got "${text}")`);
  return { owner, number: Number(number) };
}

const fieldValue = (row, name) => (row.fields || []).find((f) => f.name === name)?.value?.name?.raw ?? null;

const isIssueOf = (slug) => (row) =>
  row.content_type === "Issue" && !row.archived_at && same(row.content.repository_url?.split("/repos/")[1], slug);

const toIssue = (row) => ({
  item: row.content.number,
  title: row.content.title,
  url: row.content.html_url,
  open: row.content.state === "open",
  labels: row.content.labels.map((l) => l.name),
  depends_on: dependsOn(row.content.body || ""),
  priority: fieldValue(row, "Priority"),
  size: fieldValue(row, "Size"),
  boundaries: boundariesText(row.content.body),
  gh_status: fieldValue(row, "Status"),
  gh_updated_at: row.updated_at,
});

function blocksOffBoard(gh, slug, number) {
  const r = ghCall(gh, ["api", `repos/${slug}/issues/${number}`], slug);
  if (r.ok) return JSON.parse(r.out).state === "open";
  if (/HTTP (404|410)/.test(r.err)) return false;
  throw new Error(`gh api issue ${number} failed: ${firstLine(r.err)}`);
}

function withoutSettledDependencies(gh, slug, issues) {
  const onBoard = new Set(issues.map((i) => i.item));
  const elsewhere = [...new Set(issues.filter((i) => i.open).flatMap((i) => i.depends_on))].filter((n) => !onBoard.has(n));
  const blocking = new Set(elsewhere.filter((n) => blocksOffBoard(gh, slug, n)));
  return issues.map((i) => ({ ...i, depends_on: i.depends_on.filter((n) => onBoard.has(n) || blocking.has(n)) }));
}

function readProject(gh, slug, project) {
  const { type } = read(gh, slug, ["api", `users/${project.owner}`]);
  const base = `${type === "Organization" ? "orgs" : "users"}/${project.owner}/projectsV2/${project.number}`;
  const fields = read(gh, slug, ["api", `${base}/fields?per_page=${SYNC.page_size}`]);
  const wanted = FIELDS.map((name) => fields.find((f) => f.name === name)).filter(Boolean);
  const status = wanted.find((f) => f.name === "Status");
  if (!status) throw new Error(`project ${project.owner}/${project.number} has no Status field`);
  const { rows, pages } = readItems(gh, slug, `${base}/items?per_page=${SYNC.page_size}&fields=${wanted.map((f) => f.id).join(",")}`);
  return {
    issues: withoutSettledDependencies(gh, slug, rows.filter(isIssueOf(slug)).map(toIssue)),
    columns: status.options.map((o) => ({ name: o.name.raw })),
    pages,
  };
}

const repoOf = (dir) => parseRepoSlug(gitTry(dir, ["remote", "get-url", "origin"]));

function liveWorkers(slug) {
  const agents = workmux.status();
  const live = (w) => !w.pruned && w.path && fs.existsSync(w.path) && (agents === null || agentFor(w, agents));
  return Object.values(readWorkers()).filter((w) => w.role !== "review" && live(w) && same(repoOf(w.repo), slug));
}

const closesIssue = (pr, number) => branchHasIssue(pr.head.ref, number) ||
  new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+#${number}\\b`, "i").test(pr.body || "");

function evidenceReader(gh, slug) {
  const prs = ["open", "closed"].flatMap((state) => read(gh, slug, ["api", `repos/${slug}/pulls?state=${state}&per_page=${SYNC.page_size}`]));
  const workers = liveWorkers(slug);
  const inFlight = workmux.foremanInFlight();
  const { merges = {}, workers: known = {} } = readState();
  const merged = Object.values(merges).filter((m) => m.status === "merged" && same(m.slug, slug));
  return (number) => {
    const mine = prs.filter((p) => closesIssue(p, number));
    const openPr = mine.find((p) => p.state === "open")?.number ?? null;
    const mergedPr = mine.find((p) => p.merged_at)?.number
      ?? merged.find((m) => branchHasIssue(known[m.worker]?.branch, number))?.pr ?? null;
    const worker = workers.find((w) => branchHasIssue(w.branch, number) || (openPr && w.pr === openPr));
    const dispatched = inFlight.find((i) => same(i.item, `${slug}#${number}`));
    const claim = worker ? { by: targetOf(worker), branch: worker.branch, run_id: worker.runId ?? null }
      : dispatched && { by: dispatched.orchestrator_id || "foreman" };
    return { openPr, mergedPr, worker: Boolean(worker), claim: claim || null };
  };
}

const olderThan = (at, seconds) => !at || Date.now() - Date.parse(at) >= seconds * 1000;

const isDue = ({ sync }) => olderThan(sync.imported_at, SYNC.import_interval_seconds) &&
  (!sync.retry_at || Date.parse(sync.retry_at) <= Date.now());

const retryDelay = (failures) => Math.min(SYNC.retry_base_seconds * 2 ** failures, SYNC.retry_max_seconds);

const conflictMayHaveEnded = (items) => Object.values(items).some((i) => i.conflict);

const waitsOffBoard = (items) => Object.values(items).some((i) => i.open && i.depends_on.some((n) => isOffBoard(items[n])));

function unchangedSince(gh, slug, { sync, project: known, items }, project) {
  const pages = Object.entries(sync.etags.pages || {});
  if (conflictMayHaveEnded(items) || waitsOffBoard(items)) return false;
  if (!pages.length || olderThan(sync.etags.full_import_at, SYNC.full_import_interval_seconds)) return false;
  if (known?.number !== project.number || !same(known.owner, project.owner)) return false;
  return pages.every(([url, etag]) => readPage(gh, slug, url, etag).unchanged);
}

function importOps(slug, board, wantedProject) {
  const gh = makeGhHelper();
  const project = wantedProject ? parseProject(wantedProject) : board.project ?? linkedProject(gh, slug);
  if (unchangedSince(gh, slug, board, project)) return { ops: [{ op: "import", items: [] }], unchanged: true };
  const { issues, columns, pages } = readProject(gh, slug, project);
  const evidenceFor = evidenceReader(gh, slug);
  const onProject = new Set(issues.map((i) => i.item));
  const removed = Object.keys(board.items).map(Number).filter((n) => !onProject.has(n));
  const changes = [
    ...issues.map(({ item, ...issue }) => itemOps(item, issue, { board, evidence: evidenceFor(item), columns })),
    ...removed.map((n) => removedOps(n, { board, evidence: evidenceFor(n) })),
  ];
  const etags = { full_import_at: new Date().toISOString(), pages };
  return {
    ops: [...changes.flatMap((c) => c.before), { op: "import", items: issues, project, etags }, ...changes.flatMap((c) => c.after)],
    items: issues.length,
  };
}

function importBoard(slug, project) {
  const holder = `dotagents-${process.pid}`;
  const release = { op: "lease", holder, ttl_secs: 0 };
  const [lease] = workmux.boardApply(slug, [{ op: "lease", holder, ttl_secs: SYNC.lease_seconds }]);
  if (lease.status === "conflict") return { skipped: "another sync is running" };
  const boardUnderLease = workmux.boardShow(slug);
  if (!isDue(boardUnderLease)) {
    workmux.boardApply(slug, [release]);
    return { skipped: "already imported" };
  }
  try {
    const { ops, ...summary } = importOps(slug, boardUnderLease, project);
    const results = workmux.boardApply(slug, [...ops, release]);
    return { imported: true, ...summary, rejected: results.filter((r) => r.status !== "ok").length };
  } catch (e) {
    workmux.boardApply(slug, [{ op: "retry", delay_secs: retryDelay(boardUnderLease.sync.failures) }, release]);
    throw e;
  }
}

function compareReady(slug, github, before, result) {
  const board = workmux.boardShow(slug);
  if (!board.sync.imported_at) return;
  const store = readyNumbers(board);
  appendRow({
    type: "compare", repo: slug, same: String(store) === String(github), github, store,
    store_before_import: before.sync.imported_at && result.imported ? readyNumbers(before) : null,
    imported_at: board.sync.imported_at,
    conflicts: Object.entries(board.items).filter(([, i]) => i.conflict).map(([n, i]) => ({ item: Number(n), conflict: i.conflict })),
  });
}

export function syncBoard(slug, { project, githubReady, rebuild = false } = {}) {
  if (!storeEnabled()) return { skipped: "the board store is off or this workmux has no board command" };
  try {
    if (rebuild) workmux.boardRebuild(slug);
    const before = workmux.boardShow(slug);
    const result = isDue(before) ? importBoard(slug, project) : { skipped: "not due yet" };
    if (result.imported) appendRow({ type: "import", repo: slug, ...result });
    if (githubReady) compareReady(slug, githubReady, before, result);
    return result;
  } catch (e) {
    appendRow({ type: "failed", repo: slug, error: firstLine(e.message) });
    return { error: firstLine(e.message) };
  }
}

export function startBoardSync(slug, { project, ready }) {
  if (!storeEnabled()) return;
  const child = spawn(process.execPath, [path.join(ROOT, "bin", "board"), "sync", "--repo", slug,
    ...(project ? ["--project", project] : []),
    ...(ready ? ["--github-ready", ready.map((r) => r.number).join(",")] : [])], { detached: true, stdio: "ignore" });
  child.on("error", (e) => console.error(`${program}: warning: board sync not started: ${firstLine(e.message)}`));
  child.unref();
}

export function syncRecentBoards() {
  const now = Date.now();
  const repos = [...new Set(readCycles(now - SYNC.recent_hours * 3600e3, now).map((row) => row.repo))];
  if (!repos.length || !storeEnabled()) return;
  for (const slug of repos) {
    const { error } = syncBoard(slug);
    if (error) console.error(`${program}: board sync of ${slug} failed: ${error}`);
  }
}
