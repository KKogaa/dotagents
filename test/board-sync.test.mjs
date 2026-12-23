import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin");
const SLUG = "KKogaa/proj";
const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const FAKE_WORKMUX = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_FIXTURE, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_WM_LOG, JSON.stringify(a) + "\\n");
const fail = (m) => { process.stderr.write(m + "\\n"); process.exit(1); };
const print = (v) => process.stdout.write(JSON.stringify(v));
if (a[0] === "status") { print({ agents: fx.agents }); process.exit(0); }
if (a[0] === "list") { print([]); process.exit(0); }
if (a[0] !== "board" || !fx.hasBoard) fail("error: unrecognized subcommand '" + a[0] + "'");
if (process.env.BOARD_WORKMUX) {
  const r = spawnSync(process.env.BOARD_WORKMUX, a, { stdio: "inherit" });
  process.exit(r.status);
}
if (a[1] === "schema") { print({ v: 1 }); process.exit(0); }

const dir = path.join(process.env.XDG_STATE_HOME, "workmux", "board", ...a[a.indexOf("--repo") + 1].toLowerCase().split("/"));
const file = path.join(dir, "board.json");
const log = path.join(dir, "log.jsonl");
const at = (secs = 0) => new Date(Date.now() + secs * 1000).toISOString().slice(0, 19) + "Z";
const empty = () => ({ v: 1, repo: a[a.indexOf("--repo") + 1], rev: 0, project: null,
  sync: { imported_at: null, etags: {}, failures: 0, retry_at: null, lease: null }, items: {}, outbox: [] });
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const FRESH = { state: "todo", state_by: "import", claim: null, pr: null, attempts: 0, parked: null, conflict: null };

const handlers = {
  import(b, op) {
    for (const { item, ...issue } of op.items) b.items[item] = { ...(b.items[item] || { ...FRESH, state_at: at() }), ...issue };
    if (op.project) b.project = op.project;
    if (op.etags) b.sync.etags = op.etags;
    Object.assign(b.sync, { imported_at: at(), failures: 0, retry_at: null });
  },
  transition(b, op) {
    const item = b.items[op.item];
    if (!item) return "not_found";
    if (!op.from.includes(item.state)) return "conflict";
    if (op.to === "claimed" && !op.claim) fail("claimed needs a claim");
    if (op.to === "todo" && (op.claim || op.pr)) fail("todo can't carry a claim or a pr");
    const kept = op.to === "todo" ? { claim: null, pr: null } : { claim: op.claim ? { ...op.claim, at: at() } : item.claim, pr: op.pr || item.pr };
    Object.assign(item, { state: op.to, state_by: op.by, state_at: at(), ...kept });
    for (const w of op.queue || []) b.outbox.push({ id: "w" + (b.rev + 1) + "-" + b.outbox.length, item: op.item, tries: 0, next_at: null, ...w });
  },
  note(b, { op, item, ...rest }) {
    if (!b.items[item]) return "not_found";
    Object.assign(b.items[item], rest);
  },
  ack(b, op) {
    const w = b.outbox.find((x) => x.id === op.id);
    if (!w) return "not_found";
    if (w.op === "status") b.items[w.item].gh_status = w.value;
    b.outbox = b.outbox.filter((x) => x !== w);
  },
  retry(b, op) { b.sync.failures += 1; b.sync.retry_at = at(op.delay_secs); },
  lease(b, op) {
    const held = b.sync.lease;
    if (held && held.holder !== op.holder && Date.parse(held.until) > Date.now()) return "conflict";
    b.sync.lease = op.ttl_secs ? { holder: op.holder, until: at(op.ttl_secs) } : null;
  },
};

const rows = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").map(parse).filter(Boolean) : []);
function load() {
  let b = fs.existsSync(file) ? parse(fs.readFileSync(file, "utf8")) : null;
  if (!b) {
    if (fs.existsSync(file)) fs.renameSync(file, file + ".aside-" + Date.now());
    b = empty();
  }
  for (const r of rows().filter((x) => x.rev > b.rev)) Object.assign(b, { rev: r.rev, items: { ...b.items, ...r.items }, outbox: r.outbox });
  return b;
}

if (a[1] === "show") print(load());
else if (a[1] === "rebuild") {
  if (!rows().length) fail("no log to rebuild from");
  fs.rmSync(file, { force: true });
  const b = load();
  fs.writeFileSync(file, JSON.stringify(b));
  print(b);
} else if (a[1] === "apply") {
  const b = load();
  const results = JSON.parse(fs.readFileSync(0, "utf8")).ops.map((op) => ({ status: handlers[op.op](b, op) || "ok" }));
  b.rev += 1;
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(log, "\\n" + JSON.stringify({ rev: b.rev, items: b.items, outbox: b.outbox }) + "\\n");
  fs.writeFileSync(file + ".tmp", JSON.stringify(b));
  fs.renameSync(file + ".tmp", file);
  print({ v: 1, rev: b.rev, results });
} else fail("unknown board action");
`;

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const crypto = require("crypto");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_FIXTURE, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + "\\n");
const fail = (m) => { process.stderr.write(m + "\\n"); process.exit(1); };
const print = (v) => process.stdout.write(JSON.stringify(v));
if (a[0] === "auth") { process.stdout.write("token\\n"); process.exit(0); }
if (fx.down) fail(fx.down);
const url = a.slice(1).find((x) => /^(users|orgs|repos|https:)/.test(x)) || a[1];
if (a[0] !== "api") fail("unexpected gh " + a.join(" "));
if (url === "graphql") print({ data: { repository: { projectsV2: { nodes: fx.projects } } } });
else if (/^users\\/[^/]+$/.test(url)) print({ type: fx.ownerType });
else if (/\\/fields\\?/.test(url)) print(fx.fields);
else if (/\\/items\\?/.test(url)) {
  const start = Number((url.match(/after=(\\d+)/) || [])[1] || 0);
  const body = JSON.stringify(fx.items.slice(start, start + fx.pageSize));
  const etag = 'W/"' + crypto.createHash("sha256").update(body).digest("hex") + '"';
  if (a.includes("If-None-Match: " + etag)) { process.stdout.write("HTTP/2.0 304 Not Modified\\r\\n\\r\\n"); fail("gh: HTTP 304"); }
  const next = start + fx.pageSize;
  const link = next < fx.items.length ? 'Link: <https://api.github.com/user/1/projectsV2/1/items?per_page=100&after=' + next + '>; rel="next"\\r\\n' : "";
  process.stdout.write("HTTP/2.0 200 OK\\r\\nEtag: " + etag + "\\r\\n" + link + "\\r\\n" + body);
} else if (/\\/pulls\\?/.test(url)) print(fx.pulls.filter((p) => p.state === url.match(/state=(\\w+)/)[1]));
else if (/\\/issues\\/\\d+$/.test(url)) {
  const issue = fx.issues[url.split("/").pop()];
  if (!issue) fail("gh: Not Found (HTTP 404)");
  print(issue);
} else fail("unexpected gh " + a.join(" "));
`;

const COLUMNS = ["Todo", "In Progress", "In review", "Done", "On hold"];
const single = (id, name, options) => ({ id, name, options: options.map((o) => ({ name: { raw: o } })) });
const card = (number, { status = "Todo", priority = "P1", size = "M", labels = [], body = "", state = "open", repo = SLUG } = {}) => ({
  id: number, content_type: "Issue", archived_at: null, updated_at: "2026-12-20T10:00:00Z",
  content: { number, title: `Story ${number}`, html_url: `https://github.com/${repo}/issues/${number}`,
    repository_url: `https://api.github.com/repos/${repo}`, state, labels: labels.map((name) => ({ name })), body },
  fields: Object.entries({ Status: status, Priority: priority, Size: size }).map(([name, v]) => ({ name, value: v && { name: { raw: v } } })),
});
const pull = (number, ref, extra = {}) => ({ number, state: "open", merged_at: null, head: { ref }, body: "", ...extra });

function setup({ mode = "shadow", ...fixture } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-sync-test-"));
  tempDirs.push(dir);
  const at = (...p) => path.join(dir, ...p);
  const put = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  put(at("bin", "workmux"), FAKE_WORKMUX);
  put(at("bin", "gh"), FAKE_GH);
  fs.chmodSync(at("bin", "workmux"), 0o755);
  fs.chmodSync(at("bin", "gh"), 0o755);
  put(at("config", "dotagents", "fleet-models.local.json"), { board_store: mode });
  let fx = {
    hasBoard: true, agents: [], items: [], pulls: [], issues: {}, ownerType: "User", pageSize: 100, down: null,
    projects: [{ number: 1, closed: false, owner: { login: "KKogaa" } }],
    fields: [single(1, "Status", COLUMNS), single(2, "Priority", ["P0", "P1"]), single(3, "Size", ["S", "M"])], ...fixture,
  };
  const github = (changes) => { fx = { ...fx, ...changes }; put(at("fixture.json"), fx); };
  github({});
  const env = {
    PATH: `${at("bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: at("home"), XDG_CONFIG_HOME: at("config"), XDG_STATE_HOME: at("state"),
    FAKE_FIXTURE: at("fixture.json"), FAKE_WM_LOG: at("workmux.log"), FAKE_GH_LOG: at("gh.log"),
    ...(process.env.BOARD_WORKMUX ? { BOARD_WORKMUX: process.env.BOARD_WORKMUX } : {}),
  };
  const run = (script, ...args) => {
    const r = spawnSync(process.execPath, [path.join(BIN, script), ...args], { env, encoding: "utf8", cwd: dir });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const store = at("state", "workmux", "board", "kkogaa", "proj");
  const workmux = (args, input) => JSON.parse(execFileSync(at("bin", "workmux"), args, { env, input, encoding: "utf8" }));
  const board = () => workmux(["board", "show", "--repo", SLUG]);
  const t = {
    dir, at, put, store, github, run, board,
    sync: (...args) => run("board", "sync", "--repo", SLUG, "--json", ...args),
    synced: (...args) => {
      const r = t.sync(...args);
      assert.equal(r.code, 0, r.err);
      return JSON.parse(r.out);
    },
    item: (n) => board().items[n],
    apply: (...ops) => {
      const { results } = workmux(["board", "apply", "--repo", SLUG], JSON.stringify({ v: 1, ops }));
      assert.deepEqual(results.map((r) => r.status), ops.map(() => "ok"));
    },
    age: ({ imported = 11, full = 11 }) => {
      const b = JSON.parse(fs.readFileSync(path.join(store, "board.json"), "utf8"));
      const ago = (minutes) => `${new Date(Date.now() - minutes * 60e3).toISOString().slice(0, 19)}Z`;
      Object.assign(b.sync, { imported_at: ago(imported), retry_at: null });
      b.sync.etags.full_import_at = ago(full);
      fs.writeFileSync(path.join(store, "board.json"), JSON.stringify(b));
    },
    ghCalls: () => lines(at("gh.log")).filter((c) => c[0] !== "auth"),
    boardCalls: () => lines(at("workmux.log")).filter((c) => c[0] === "board").map((c) => c[1]),
    rows: (type) => lines(at("state", "dotagents", "board-sync.jsonl")).filter((r) => r.type === type),
    worker: (n, { live = true, pr = null } = {}) => {
      const repo = at("repo");
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", ["-C", repo, "config", "remote.origin.url", `https://github.com/${SLUG}.git`]);
      const name = `feat-${n}-x`;
      put(at("state", "dotagents", "fleet-route.json"), { marks: {}, workers: { [`proj:${name}`]: {
        name, project: "proj", repo, path: repo, branch: `feat/${n}-x`, role: "implement", runId: "run-1", pr, spawnedAt: new Date().toISOString(),
      } } });
      github({ agents: live ? [{ worktree: name, project: "proj", status: "working" }] : [] });
    },
    claimed: (n, extra = {}) => t.apply({ op: "transition", item: n, from: ["todo"], to: "claimed", by: "foreman",
      claim: { by: "foreman", branch: `feat/${n}-x` }, ...extra }),
    move: (n, from, to, extra = {}) => t.apply({ op: "transition", item: n, from: [from], to, by: "worker", ...extra }),
  };
  return t;
}

function imported(items, prepare = () => {}) {
  const t = setup({ items });
  t.synced();
  prepare(t);
  t.reimport = (changed) => {
    t.github({ items: changed });
    t.age({});
    return t.synced();
  };
  return t;
}

test("the first import fills the store from the Project and local evidence", () => {
  const t = setup({
    items: [
      card(1, { priority: "P0", size: "S", body: "Boundaries: src/a.mjs\n\n### Depends on\n- #2\n" }), card(2, { status: "Done", state: "closed" }),
      card(3, { status: "In Progress" }), card(4, { status: "In Progress" }), card(5, { status: null }), card(6, { status: "On hold" }),
      card(7), card(8, { status: "Done" }), card(9, { repo: "KKogaa/other" }), card(10, { status: "Done", state: "closed" }), card(11, { status: "In review" }),
    ],
    pulls: [pull(40, "feat/4-x"), pull(41, "fix/b", { state: "closed", merged_at: "2026-12-01T00:00:00Z", body: "Closes #10" })],
  });
  t.worker(3);
  t.put(t.at("state", "workmux", "foreman", "proj-1", "record.json"), { repo: "/x", in_flight: [{ item: `${SLUG}#7`, window: "w", started_at: 1 }] });
  assert.equal(t.synced().items, 10);
  const { items, project } = t.board();
  assert.deepEqual(Object.fromEntries(Object.entries(items).map(([n, i]) => [n, i.state])), {
    1: "todo", 2: "closed", 3: "in_progress", 4: "in_review", 5: "todo", 6: "parked", 7: "claimed", 8: "closed", 10: "merged", 11: "in_review",
  });
  assert.deepEqual([items[1].priority, items[1].size, items[1].depends_on, items[1].gh_status], ["P0", "S", [2], "Todo"]);
  assert.match(JSON.stringify(items[1].boundaries), /src\/a\.mjs/);
  assert.equal(items[3].claim.branch, "feat/3-x");
  assert.equal(items[4].pr, 40);
  assert.deepEqual(project, { owner: "KKogaa", number: 1 });
});

test("sync only reads GitHub, and with a known Project it makes no GraphQL call", () => {
  const t = imported([card(1), card(2, { status: "In Progress" })], (x) => x.claimed(1));
  t.reimport([card(1, { status: "Done" }), card(2, { labels: ["blocked"] })]);
  const calls = t.ghCalls();
  for (const c of calls) {
    assert.equal(c[0], "api", c.join(" "));
    assert.ok(!c.some((a) => /^(-X|--method|--input|--field|-F|mutation)/.test(a) || /mutation/.test(a)), c.join(" "));
    if (c[1] !== "graphql") assert.ok(!c.includes("-f"), c.join(" "));
  }
  assert.equal(calls.filter((c) => c[1] === "graphql").length, 1);
  assert.deepEqual(t.board().outbox, []);
});

test("an organization's Project is read page by page through its own path", () => {
  const t = setup({ items: [card(1), card(2), card(3)], pageSize: 2, ownerType: "Organization" });
  assert.equal(t.synced("--project", "acme/7").items, 3);
  assert.ok(t.ghCalls().some((c) => c.some((a) => a.startsWith("orgs/acme/projectsV2/7/items?"))));
});

test("a dependency off the board blocks only while its issue is open", () => {
  const t = setup({ items: [card(1, { body: "Depends on #90" }), card(2, { body: "Depends on #91" }), card(3, { body: "Blocked by #92" })],
    issues: { 90: { state: "open" }, 91: { state: "closed" } } });
  t.synced("--github-ready", "2,3");
  assert.deepEqual(t.rows("compare").map((r) => [r.same, r.store]), [[true, [2, 3]]]);
  t.github({ issues: { 90: { state: "closed" }, 91: { state: "closed" } } });
  t.age({});
  t.synced("--github-ready", "1,2,3");
  assert.equal(t.rows("compare").at(-1).same, true);
});

test("a Project with more pages than the limit fails instead of importing part of it", () => {
  const t = setup({ items: Array.from({ length: 4 }, (_, i) => card(i + 1)), pageSize: 1 });
  t.put(t.at("config", "dotagents", "fleet-models.local.json"), { board_store: "shadow", board_sync: { max_pages: 3 } });
  assert.match(t.sync().err, /more than 3 pages/);
  assert.deepEqual(t.board().items, {});
});

test("hand edit: an unchanged Status leaves the local state alone", () => {
  const t = imported([card(1)], (x) => x.claimed(1));
  t.reimport([card(1, { priority: "P0" })]);
  const item = t.item(1);
  assert.deepEqual([item.state, item.priority, item.conflict], ["claimed", "P0", null]);
});

test("hand edit: a changed Status with no live worker wins and drops the item's queued writes", () => {
  const t = imported([card(1), card(2)], (x) => {
    x.claimed(1, { queue: [{ op: "status", value: "In Progress" }] });
    x.claimed(2, { queue: [{ op: "status", value: "In Progress" }] });
  });
  t.reimport([card(1, { status: "On hold" }), card(2)]);
  const { items, outbox } = t.board();
  assert.deepEqual([items[1].state, items[1].state_by, items[1].gh_status], ["parked", "human", "On hold"]);
  assert.deepEqual(outbox.map((w) => w.item), [2]);
  t.reimport([card(1), card(2)]);
  assert.deepEqual([t.item(1).state, t.item(1).claim], ["todo", null]);
});

test("hand edit: a changed Status under a live worker is a conflict until it is settled", () => {
  const t = imported([card(1, { status: "In Progress" })], (x) => {
    x.worker(1);
    x.move(1, "in_progress", "in_review", { queue: [{ op: "status", value: "In review" }] });
  });
  t.reimport([card(1, { status: "Todo" })]);
  assert.equal(t.item(1).state, "in_review");
  assert.match(t.item(1).conflict, /moved by hand to "Todo"/);
  assert.deepEqual(t.board().outbox, []);
  t.reimport([card(1, { status: "Todo" })]);
  assert.match(t.item(1).conflict, /moved by hand to "Todo"/);
  t.reimport([card(1, { status: "In review" })]);
  assert.deepEqual([t.item(1).state, t.item(1).conflict], ["in_review", null]);
});

test("hand edit: the human's Status wins once the worker is gone", () => {
  const t = imported([card(1, { status: "In Progress" })], (x) => x.worker(1));
  t.reimport([card(1)]);
  assert.match(t.item(1).conflict, /moved by hand/);
  t.worker(1, { live: false });
  t.reimport([card(1)]);
  assert.deepEqual([t.item(1).state, t.item(1).state_by, t.item(1).conflict], ["todo", "human", null]);
});

test("hand edit: a live worker's own move forward is taken over, not a conflict", () => {
  const t = imported([card(1)], (x) => { x.claimed(1); x.worker(1); });
  t.reimport([card(1, { status: "In Progress" })]);
  assert.deepEqual([t.item(1).state, t.item(1).conflict], ["claimed", null]);
  t.reimport([card(1, { status: "In review" })]);
  assert.deepEqual([t.item(1).state, t.item(1).state_by, t.item(1).conflict], ["in_review", "worker", null]);
});

test("hand edit: a closed issue or a blocking label is never ready, and a live worker on it is reported", () => {
  const t = imported([card(1), card(2), card(3), card(4)], (x) => { x.claimed(3); x.worker(3); });
  t.github({ items: [card(1, { state: "closed" }), card(2, { labels: ["blocked"] }), card(3, { labels: ["needs-decision"] }), card(4)] });
  t.age({});
  t.synced("--github-ready", "4");
  assert.deepEqual(t.rows("compare").at(-1).store, [4]);
  assert.equal(t.item(1).state, "closed");
  assert.deepEqual([t.item(3).state, t.item(3).conflict], ["claimed", "labelled needs-decision while a worker is live"]);
  assert.deepEqual(t.rows("compare").at(-1).conflicts.map((c) => c.item), [3]);
  t.reimport([card(1, { state: "closed" }), card(2), card(3), card(4)]);
  assert.equal(t.item(3).conflict, null);
});

for (const [what, gone] of [["removed", () => []], ["archived", () => [{ ...card(1), archived_at: "2026-12-21T00:00:00Z" }]]]) {
  test(`hand edit: a card ${what} from the Project is not ready, and is again once it is back`, () => {
    const t = imported([card(1), card(2)]);
    t.github({ items: [...gone(), card(2)] });
    t.age({});
    t.synced("--github-ready", "2");
    assert.deepEqual(t.rows("compare").at(-1).store, [2]);
    assert.equal(t.item(1).state, "parked");
    t.reimport([card(1, { status: null }), card(2)]);
    assert.deepEqual([t.item(1).state, t.item(1).parked], ["todo", null]);
  });
}

test("hand edit: removing the card of a live worker is a conflict, and parks it once the worker is gone", () => {
  const t = imported([card(1), card(2)], (x) => { x.claimed(1); x.worker(1); });
  t.reimport([card(2)]);
  assert.deepEqual([t.item(1).state, t.item(1).conflict], ["claimed", "removed from the Project while a worker is live"]);
  t.worker(1, { live: false });
  t.reimport([card(2)]);
  assert.deepEqual([t.item(1).state, t.item(1).conflict], ["parked", null]);
});

test("hand edit: a new body or dependency list is used from the next import", () => {
  const t = imported([card(1), card(2)]);
  t.github({ items: [card(1, { body: "Boundaries: src/new.mjs\n\nDepends on #2" }), card(2)] });
  t.age({});
  t.synced("--github-ready", "2");
  assert.match(JSON.stringify(t.item(1).boundaries), /src\/new\.mjs/);
  assert.deepEqual(t.rows("compare").at(-1).store, [2]);
});

test("a merged PR settles a story as merged, and only a hand move takes it back", () => {
  const t = imported([card(1)], (x) => x.claimed(1));
  t.github({ pulls: [pull(50, "feat/1-x", { state: "closed", merged_at: "2026-12-20T00:00:00Z" })] });
  t.reimport([card(1, { status: "Done", state: "closed" })]);
  assert.deepEqual([t.item(1).state, t.item(1).state_by, t.item(1).pr], ["merged", "merge", 50]);
  t.reimport([card(1)]);
  assert.equal(t.item(1).state, "todo");
});

const STATES = { 1: "claimed", 2: "in_review", 3: "merged", 4: "todo" };
const states = (t) => Object.fromEntries(Object.entries(t.board().items).map(([n, i]) => [n, i.state]));

function inFlight() {
  const cards = [card(1, { status: "In Progress" }), card(2, { status: "In review" }), card(3, { status: "Done", state: "closed" }), card(4)];
  const t = imported([card(1), card(2), card(3), card(4)], (x) => {
    x.claimed(1);
    x.claimed(2);
    x.move(2, "claimed", "in_review", { pr: 60 });
    x.claimed(3);
    x.move(3, "claimed", "merged", { pr: 61 });
    x.github({ items: cards, pulls: [pull(60, "feat/2-x"), pull(61, "feat/3-x", { state: "closed", merged_at: "2026-12-20T00:00:00Z" })] });
  });
  assert.deepEqual(states(t), STATES);
  return t;
}

test("recovery: a write killed before its rename leaves the last good board", () => {
  const t = inFlight();
  fs.writeFileSync(path.join(t.store, "board.json.tmp"), '{"v":1,"items":{"1":');
  assert.deepEqual(states(t), STATES);
  t.age({});
  t.synced();
  assert.deepEqual(states(t), STATES);
});

test("recovery: a half-written last log line is ignored and the next import still saves", () => {
  const t = inFlight();
  fs.appendFileSync(path.join(t.store, "log.jsonl"), '{"rev":99,"items":{"1"');
  t.age({});
  t.synced();
  fs.rmSync(path.join(t.store, "board.json"));
  assert.deepEqual(states(t), STATES);
});

for (const [what, damage] of [
  ["deleted", (file) => fs.rmSync(file)],
  ["unreadable", (file) => fs.writeFileSync(file, '{"v":1,"items"')],
]) {
  test(`recovery: a ${what} board.json comes back from the log, then imports`, () => {
    const t = inFlight();
    damage(path.join(t.store, "board.json"));
    assert.deepEqual(states(t), STATES);
    assert.equal(t.synced().imported, true);
    assert.deepEqual(states(t), STATES);
  });
}

test("recovery: --rebuild restores the store from its log and imports", () => {
  const t = inFlight();
  assert.equal(t.synced("--rebuild").imported, true);
  assert.deepEqual(states(t), STATES);
});

test("recovery: a deleted store repeats the first import and loses no claimed, in-review or merged item", () => {
  const t = inFlight();
  fs.rmSync(t.store, { recursive: true });
  t.worker(1);
  t.synced();
  assert.deepEqual(states(t), { ...STATES, 1: "in_progress" });
  assert.equal(t.item(1).claim.branch, "feat/1-x");
});

test("recovery: a first import keeps a live worker's story in progress when an earlier PR for it merged", () => {
  const t = setup({ items: [card(1, { status: "In Progress" }), card(2, { body: "Depends on #1" })],
    pulls: [pull(70, "feat/1-part-one", { state: "closed", merged_at: "2026-12-01T00:00:00Z" })] });
  t.worker(1);
  t.synced("--github-ready", "");
  assert.equal(t.item(1).state, "in_progress");
  assert.deepEqual(t.rows("compare").at(-1).store, []);
});

test("a sync killed while importing leaves a lease that expires, and no half import", () => {
  const t = imported([card(1)]);
  t.apply({ op: "lease", holder: "dotagents-killed", ttl_secs: 300 });
  t.age({});
  const before = t.ghCalls().length;
  assert.equal(t.synced().skipped, "another sync is running");
  assert.equal(t.ghCalls().length, before);
  const file = path.join(t.store, "board.json");
  const b = JSON.parse(fs.readFileSync(file, "utf8"));
  b.sync.lease.until = "2026-01-01T00:00:00Z";
  fs.writeFileSync(file, JSON.stringify(b));
  assert.equal(t.synced().imported, true);
  assert.equal(t.board().sync.lease, null);
});

test("an import runs at most every ten minutes, and an unchanged board costs one conditional request", () => {
  const t = imported([card(1)]);
  const calls = () => t.ghCalls().length;
  let before = calls();
  assert.equal(t.synced().skipped, "not due yet");
  assert.equal(calls(), before);
  t.age({});
  before = calls();
  assert.equal(t.synced().unchanged, true);
  assert.equal(calls(), before + 1);
  assert.equal(t.synced().skipped, "not due yet");
});

test("once an hour the import ignores ETags", () => {
  const t = imported([card(1)]);
  t.age({ full: 61 });
  assert.equal(t.synced().unchanged, undefined);
  assert.ok(!t.ghCalls().some((c) => c.some((a) => a.startsWith("If-None-Match"))));
});

test("a failed import keeps the board, backs off and recovers", () => {
  const t = imported([card(1)]);
  t.github({ down: "gh: API rate limit exceeded (HTTP 403)" });
  t.age({});
  const r = t.sync();
  assert.equal(r.code, 1);
  assert.match(r.err, /rate limit/);
  const { sync, items } = t.board();
  assert.equal(sync.failures, 1);
  const wait = Date.parse(sync.retry_at) - Date.now();
  assert.ok(wait > 50e3 && wait <= 61e3, String(wait));
  assert.equal(sync.lease, null);
  assert.equal(items[1].state, "todo");
  assert.equal(t.rows("failed").length, 1);
  assert.equal(t.synced().skipped, "not due yet");
  t.github({ down: null });
  t.age({});
  t.synced();
  assert.equal(t.board().sync.failures, 0);
});

test("a repo with several open Projects needs --project, and remembers it", () => {
  const two = [1, 2].map((number) => ({ number, closed: false, owner: { login: "KKogaa" } }));
  const t = setup({ items: [card(1)], projects: two });
  assert.match(t.sync().err, /2 open linked projects; pass --project/);
  fs.rmSync(t.store, { recursive: true });
  t.synced("--project", "KKogaa/1");
  t.age({ full: 61 });
  assert.equal(t.synced().items, 1);
});

test("a difference from GitHub's ready list is logged with what the store held before the import", () => {
  const t = imported([card(1), card(2, { priority: "P0" })]);
  t.synced("--github-ready", "2,1");
  t.synced("--github-ready", "1");
  t.github({ items: [card(1), card(2, { status: "On hold" })] });
  t.age({});
  t.synced("--github-ready", "1");
  assert.deepEqual(t.rows("compare").map((r) => [r.same, r.store, r.store_before_import]),
    [[true, [2, 1], null], [false, [2, 1], null], [true, [1], [2, 1]]]);
});

test("board_store off, or a workmux without the board command, does nothing", () => {
  const off = setup({ mode: "off", items: [card(1)] });
  assert.match(off.synced().skipped, /board store is off/);
  assert.deepEqual([off.ghCalls(), off.boardCalls()], [[], []]);
  const older = setup({ hasBoard: false, items: [card(1)] });
  assert.match(older.synced().skipped, /no board command/);
  assert.deepEqual([older.ghCalls(), older.boardCalls()], [[], ["schema"]]);
  assert.equal(fs.existsSync(older.store), false);
});

test("the cleanup timer syncs only repos with a recent foreman cycle", () => {
  const t = setup({ items: [card(1)] });
  const cycle = (repo, hours) => JSON.stringify({ type: "cycle", repo, at: new Date(Date.now() - hours * 3600e3).toISOString() });
  assert.equal(t.run("fleet-worker", "cleanup", "--kill").code, 0);
  assert.deepEqual(t.boardCalls(), []);
  t.put(t.at("state", "dotagents", "foreman-decisions.jsonl"), `${cycle(SLUG, 1)}\n${cycle("KKogaa/old", 30)}\n`);
  const r = t.run("fleet-worker", "cleanup", "--kill");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(t.board().items), ["1"]);
  assert.equal(fs.existsSync(path.join(path.dirname(t.store), "old")), false);
});
