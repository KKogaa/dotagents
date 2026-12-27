import { folder, STATE_DIR } from "./fakes.mjs";
import { fleet } from "./fake-fleet.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "../bin/lib/config.mjs";
import { finishCmd } from "../bin/lib/finish.mjs";
import { noticesIn } from "../bin/lib/notices.mjs";
import { cleanup, listCmd, spawnCmd } from "../bin/lib/runtime.mjs";
import { handoff } from "../bin/lib/rotate.mjs";
import { handedOffTo, readState, sleep, workerLock, writeState } from "../bin/lib/state.mjs";

process.env.FLEET_ROUTE_TOKTOP = "off";

const OLD_HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const LIMIT = "You've hit your weekly limit · resets 2030-01-02T03:04:05Z";
const WORKING = { status: "working", screen: "✻ Working (esc to interrupt)" };
const GONE = { status: null, screen: "" };
const AT_LIMIT = { status: "done", screen: LIMIT };
const ASKS = { status: "done", screen: "Should I push the branch?" };
const RULE = "─".repeat(60);
const QUOTA_MENU = ["● Working on demo-task", RULE, "Quota limit reached", "Resets tomorrow at 12:50 AM.", "", "> Upgrade to Acme Pro", "  Not now", "",
  "Keyboard: ↑/↓ Navigate · Enter Select · Esc Cancel", RULE, "? for shortcuts            auto · Some Model · high"].join("\n");

function world(t, { turns = [WORKING], old = {}, dirty = "", missing = false, sendFails = false, onAdd = () => {}, addFails = false, installed = ["claude"], slug, pr = null, freeGb, codemaxxing, session } = {}) {
  const w = { screens: { old: "Stopped here." }, statuses: { old: "done" }, heads: { old: OLD_HEAD }, dirty: { old: dirty },
    patch: "first patch", missing, paths: { old: folder(t) }, open: new Set(["old"]), sent: [], events: [], later: {} };
  const settle = () => {
    for (const [name, { at, status, screen }] of Object.entries(w.later)) {
      if (f.now() < at) continue;
      w.statuses[name] = status;
      w.screens[name] = screen;
      delete w.later[name];
    }
  };
  const nameAt = (dir) => Object.keys(w.paths).find((name) => w.paths[name] === dir);
  const f = fleet(t, { freeGb, codemaxxing, respond: (name, args) => {
    const line = args.join(" ");
    if (name === "tmux" && args.includes("#{session_name}")) return session;
    if (name === "sh") return { status: installed.includes(args.at(-1)) ? 0 : 1 };
    if (name === "gh" && args[0] === "auth") return "token";
    if (name === "gh") return w.ghFails ? { status: 1 } : args[1] === "list" ? "[]" : pr ? JSON.stringify(pr) : { status: 1 };
    if (name === "workmux") {
      const target = args[1]?.split(":").at(-1);
      settle();
      if (args[0] === "status") {
        if (w.unreadable) return { status: 1 };
        return JSON.stringify({ agents: Object.keys(w.statuses).filter((n) => w.statuses[n]).map((n) =>
          ({ worktree: n, project: path.basename(f.repo), project_path: f.repo, workdir: w.paths[n], branch: "feat", status: w.statuses[n], updated_ts: 1, pane_id: `%${n}` })) });
      }
      if (args[0] === "list") return JSON.stringify([...w.open].map((handle) => ({ handle, is_open: true })));
      if (args[0] === "capture") return w.screens[target] ?? "";
      if (args[0] === "path") return w.paths[target];
      if (args[0] === "send") {
        w.events.push("send");
        w.sent.push(args.at(-1));
        return { status: sendFails ? 1 : 0 };
      }
      if (args[0] === "remove") {
        w.events.push(`remove ${args[1]}`);
        w.open.delete(args[1]);
        w.statuses[args[1]] = null;
        fs.rmSync(w.paths[args[1]], { recursive: true, force: true });
        return "";
      }
      if (args.includes("--dry-run")) return "Worktree: /work/next\n";
      if (args[0] === "add" && !args.includes("--help")) {
        const added = args[args.indexOf("--name") + 1];
        const turn = turns[f.added().length - 1] ?? WORKING;
        w.events.push("add");
        onAdd(added);
        if (addFails) return { status: 1, stderr: "no space" };
        w.paths[added] = folder(t);
        w.open.add(added);
        w.statuses[added] = turn.status;
        w.screens[added] = turn.screen;
        if (turn.later) w.later[added] = { ...turn.later, at: f.now() + 10_000 };
        w.heads[added] = turn.head ?? OLD_HEAD;
        w.dirty[added] = turn.dirty ?? "";
        return "";
      }
      if (line === "add --help") return "  --label <text>\n  --meta <k=v>\n  --parent-session <name>\n";
    }
    if (name === "git") {
      const at = nameAt(args[1]);
      if (line.endsWith("rev-parse HEAD")) return w.heads[at] ?? OLD_HEAD;
      if (line.includes("^{commit}")) return OLD_HEAD;
      if (line.includes("--is-ancestor")) return { status: [true, args.at(-2)].includes(w.missing) ? 1 : 0 };
      if (line.includes("get-url")) return slug && `https://github.com/${slug}.git`;
      if (line.includes("--abbrev-ref")) return "feat";
      if (line.includes(" status --porcelain")) return w.dirty[at] ?? "";
      if (line.includes("rev-list --count")) return w.uncountable ? { status: 1 } : "1";
      if (line.includes("rev-list")) return "c0";
      if (line.includes("diff --cached --binary")) return w.patch;
    }
  } });
  const project = path.basename(f.repo);
  const target = `${project}:old`;
  const record = { name: "old", project, repo: f.repo, path: w.paths.old, branch: "feat", base: "origin/main", harness: "opencode",
    model: "m", agent: "developer", role: "implement", runId: "run-old", spawnedAt: new Date(f.now()).toISOString(), ...old };
  writeState({ workers: { [target]: record } });
  const run = (opts = {}) => f.exit(() => handoff(target, { spawn: true, why: "quota", json: true, interval: "5s", ...opts }));
  const result = () => JSON.parse(f.output.findLast((o) => o.startsWith("{")));
  return { ...f, w, project, target, record, run, result, entry: () => readState().handoffs?.[target],
    replacement: () => Object.values(readState().workers).find((x) => x.continues),
    oldThere: () => fs.existsSync(record.path),
    ledger: () => fs.readFileSync(path.join(STATE_DIR, "orchestrators", `${project}.md`), "utf8") };
}

test("a handoff saves the work, starts the replacement, confirms it and only then removes the old worker", (t) => {
  let atAdd;
  const h = world(t, { dirty: " M src/a.js\0", onAdd: () => { atAdd = h.entry(); } });
  assert.equal(h.run(), 0, h.text());
  assert.equal(atAdd.step, "starting");
  assert.equal(fs.readFileSync(atAdd.patch, "utf8"), "first patch");
  assert.equal(fs.readFileSync(atAdd.log, "utf8"), "Stopped here.");
  assert.deepEqual(h.w.events, ["add", "remove old"]);
  assert.match(h.ran(/^workmux remove/)[0].line, /--keep-branch/);
  assert.equal(h.entry().step, "closed");
  assert.equal(h.result().old.removed, true);
  assert.ok(readState().workers[h.target].pruned);
  assert.deepEqual(h.ran(/branch -[dD]|push .*--delete/), []);
});

test("a second handoff while the first runs starts nothing and names the replacement", (t) => {
  let second;
  const h = world(t, { onAdd: () => { second = h.run(); } });
  assert.equal(h.run(), 0, h.text());
  assert.equal(second, 1);
  assert.equal(h.added().length, 1);
  assert.match(h.text(), new RegExp(`already being handed off to ${h.entry().to}`));
});

for (const [what, again] of [["with --spawn", {}], ["without --spawn", { spawn: false }]]) {
  test(`a later handoff ${what} names the same replacement`, (t) => {
    const h = world(t);
    h.run();
    assert.equal(h.run(again), 0, h.text());
    assert.equal(h.result().spawned, h.entry().to);
    assert.equal(h.added().length, 1);
  });
}

test("a worker lock is held by one command at a time", () => {
  const release = workerLock("proj:x");
  assert.equal(workerLock("proj:x"), null);
  workerLock("proj:y")();
  release();
  workerLock("proj:x")();
});

test("the old worker stays with --keep-old", (t) => {
  const h = world(t);
  assert.equal(h.run({ "keep-old": true }), 0, h.text());
  assert.ok(h.oldThere());
  assert.equal(h.entry().step, "confirmed");
  assert.equal(h.result().old.removed, false);
});

for (const [what, options, change, why] of [
  ["its commits are not in the replacement's branch", { missing: true }, () => {}, /commits are not all in/],
  ["it works again", {}, (w) => { w.screens.old = "● Running command...\nesc to cancel"; }, /working again/],
  ["its changed work can't be sent", { sendFails: true }, (w) => { w.dirty.old = " M src/a.js\0"; }, /could not be told/],
]) {
  test(`the old worker stays when ${what}`, (t) => {
    const h = world(t, { ...options, onAdd: () => change(h.w) });
    assert.equal(h.run(), 0, h.text());
    assert.ok(h.oldThere());
    assert.match(h.result().old.kept, why);
    assert.equal(h.entry().step, "confirmed");
    assert.match(h.ledger(), /old worker kept/);
  });
}

for (const [what, change, why] of [
  ["workmux status can't be read", (h) => { h.w.unreadable = true; }, /status could not be read/],
  ["the commits it had at the handoff are not in the replacement's branch",
    (h) => Object.assign(h.w, { missing: OLD_HEAD, heads: { ...h.w.heads, old: NEW_HEAD } }), /commits are not all in/],
  ["it committed again", (h) => Object.assign(h.w, { missing: NEW_HEAD, heads: { ...h.w.heads, old: NEW_HEAD } }), /commits are not all in/],
  ["it changed files and its replacement is gone", (h) => {
    h.w.dirty.old = " M src/a.js\0";
    const state = readState();
    state.workers[h.entry().to].pruned = { at: new Date().toISOString() };
    writeState(state);
  }, /files changed after the handoff and .* is gone/],
]) {
  test(`a rerun keeps the old worker when ${what}`, (t) => {
    const h = world(t);
    h.run({ "keep-old": true });
    change(h);
    assert.equal(h.run(), 0, h.text());
    assert.ok(h.oldThere());
    assert.match(h.result().old.kept, why);
    assert.equal(h.entry().step, "confirmed");
  });
}

test("an old worker fleet-worker did not start is replaced but never removed", (t) => {
  const h = world(t);
  writeState({ workers: {} });
  assert.equal(h.run(), 0, h.text());
  assert.equal(h.added().length, 1);
  assert.ok(h.oldThere());
  assert.match(h.result().old.kept, /did not start it/);
});

for (const [what, options, change] of [
  ["it waits for an answer", {}, (w) => { w.statuses.old = "waiting"; }],
  ["GitHub can't be read", { slug: "KKogaa/proj" }, (w) => { w.ghFails = true; }],
  ["its commits can't be counted against the base", {}, (w) => { w.uncountable = true; }],
  ["agy's quota menu is open and workmux says working", { old: { harness: "agy" } },
    (w) => { w.statuses.old = "working"; w.screens.old = QUOTA_MENU; }],
]) {
  test(`the old worker is removed even when ${what}`, (t) => {
    const h = world(t, options);
    change(h.w);
    assert.equal(h.run(), 0, h.text());
    assert.equal(h.result().old.removed, true, h.text());
    assert.ok(!h.oldThere());
  });
}

test("the output saved at the handoff is not overwritten when the old window has lost it", (t) => {
  const h = world(t, { onAdd: () => { h.w.screens.old = ""; } });
  assert.equal(h.run(), 0, h.text());
  assert.ok(!h.oldThere());
  assert.equal(fs.readFileSync(h.entry().log, "utf8"), "Stopped here.");
});

test("work the old worker changed after the patch reaches the replacement before the removal", (t) => {
  const h = world(t, { dirty: " M src/a.js\0", onAdd: () => { h.w.patch = "second patch"; } });
  assert.equal(h.run(), 0, h.text());
  assert.deepEqual(h.w.events, ["add", "send", "remove old"]);
  assert.ok(h.w.sent[0].includes(h.entry().patch));
  assert.equal(fs.readFileSync(h.entry().patch, "utf8"), "second patch");
});

for (const [what, turn, removed] of [
  ["never starts", GONE, true],
  ["shows a limit", AT_LIMIT, true],
  ["starts, then shows a limit seconds later", { ...WORKING, later: AT_LIMIT }, true],
  ["shows a limit while workmux still says working", { ...AT_LIMIT, status: "working" }, true],
  ["shows a limit after it committed", { ...AT_LIMIT, head: NEW_HEAD }, false],
  ["shows a limit after it changed files", { ...AT_LIMIT, dirty: " M src/a.js\0" }, false],
]) {
  test(`a replacement that ${what} is ${removed ? "removed" : "left as it is"} and the next harness is tried`, (t) => {
    const h = world(t, { turns: [turn, WORKING], installed: ["agy", "claude"] });
    assert.equal(h.run(), 0, h.text());
    const [failed] = h.result().failed;
    assert.equal(failed.removed, removed, h.text());
    assert.equal(h.added().length, 2);
    assert.notEqual(h.result().to.harness, failed.harness);
    assert.deepEqual(h.w.events.at(-1), "remove old");
    assert.match(h.ledger(), /failed \(/);
  });
}

test("an agy replacement stopped at its quota menu is removed", (t) => {
  const h = world(t, { turns: [{ status: "done", screen: QUOTA_MENU }, WORKING], installed: ["agy"] });
  assert.equal(h.run(), 0, h.text());
  assert.equal(h.result().failed[0].removed, true, h.text());
  assert.equal(h.added().length, 2);
});

test("an agy replacement at its quota menu is removed even when its output reads like a question", (t) => {
  const screen = QUOTA_MENU.replace("● Working on demo-task", "● No open pull request yet; I will confirm the branch first.");
  const h = world(t, { turns: [{ status: "done", screen }, WORKING], installed: ["agy"] });
  assert.equal(h.run(), 0, h.text());
  assert.equal(h.result().failed[0].removed, true, h.text());
});

test("a failed replacement is removed although it continues an open PR", (t) => {
  const pr = { number: 7, state: "OPEN", headRefOid: OLD_HEAD, headRefName: "feat" };
  const h = world(t, { turns: [AT_LIMIT, WORKING], installed: ["agy", "claude"], slug: "KKogaa/proj", pr, old: { pr: 7 } });
  assert.equal(h.run(), 0, h.text());
  assert.equal(h.result().failed[0].removed, true, h.text());
});

test("a replacement that fails on a rerun counts as a try", (t) => {
  const h = world(t, { turns: [ASKS, AT_LIMIT, WORKING], installed: ["agy", "claude", "copilot"] });
  assert.equal(h.run(), 2, h.text());
  const name = h.entry().to.split(":")[1];
  h.w.screens[name] = LIMIT;
  assert.notEqual(h.run(), 0);
  assert.equal(h.added().length, 2);
  assert.match(h.ledger(), /handoff parked/);
});

test("low disk space stops a handoff before anything is saved or started", (t) => {
  const h = world(t, { freeGb: 2, dirty: " M src/a.js\0" });
  assert.equal(h.run(), 3);
  assert.match(h.text(), /low disk space/);
  assert.deepEqual(h.added(), []);
  assert.ok(!fs.existsSync(path.join(STATE_DIR, "handoffs")));
});

test("a replacement whose window opened before its start failed is not started twice", (t) => {
  const h = world(t, { addFails: true, onAdd: (name) => h.w.open.add(name) });
  assert.equal(h.run(), 1);
  assert.equal(h.entry().step, "starting");
  assert.equal(h.run(), 1);
  assert.match(h.text(), /which may be open/);
  assert.equal(h.added().length, 1);
});

test("a rerun closes the old worker of a replacement that already finished and was cleaned up", (t) => {
  const h = world(t, { turns: [ASKS] });
  assert.equal(h.run(), 2, h.text());
  const state = readState();
  state.workers[h.entry().to].pruned = { at: new Date().toISOString() };
  writeState(state);
  assert.equal(h.run(), 0, h.text());
  assert.equal(h.added().length, 1);
  assert.ok(!h.oldThere());
});

test("a new worker that reuses the name is not taken for the one handed off", (t) => {
  const h = world(t);
  h.run();
  assert.ok(handedOffTo(h.target));
  assert.equal(h.exit(() => spawnCmd("developer", "feat-2", { prompt: "go on", repo: h.repo, name: "old", "no-sync": true, json: true })), 0, h.text());
  assert.equal(handedOffTo(h.target), null);
});

test("after two failed replacements the old worker stays and the handoff is parked", (t) => {
  const h = world(t, { turns: [GONE, AT_LIMIT], installed: ["agy", "claude"] });
  assert.notEqual(h.run(), 0);
  assert.equal(h.added().length, 2);
  assert.ok(h.oldThere());
  assert.equal(h.entry(), undefined);
  assert.match(h.ledger(), /handoff parked/);
});

test("a worktree that can't be added leaves the old worker free for another handoff", (t) => {
  const h = world(t, { addFails: true });
  assert.equal(h.run(), 1);
  assert.equal(h.entry(), undefined);
  assert.equal(handedOffTo(h.target), null);
  assert.ok(h.oldThere());
});

test("a replacement that asks the human first is kept with the old one, and a rerun finishes the handoff", (t) => {
  const h = world(t, { turns: [ASKS] });
  assert.equal(h.run(), 2, h.text());
  assert.equal(h.entry().step, "starting");
  assert.ok(h.oldThere());
  h.exit(() => cleanup({ kill: true, idle: "0s", json: true }));
  assert.ok(h.oldThere());
  const name = h.entry().to.split(":")[1];
  Object.assign(h.w.statuses, { [name]: "working" });
  h.w.screens[name] = WORKING.screen;
  assert.equal(h.run(), 0, h.text());
  assert.equal(h.added().length, 1);
  assert.equal(h.entry().step, "closed");
  assert.ok(!h.oldThere());
});

test("a handoff whose confirmed replacement is gone keeps the old worker until a new one is confirmed", (t) => {
  const h = world(t);
  h.run({ "keep-old": true });
  const gone = h.entry().to;
  const state = readState();
  delete state.workers[gone];
  writeState(state);
  assert.equal(handedOffTo(h.target), null);
  h.w.events.length = 0;
  assert.equal(h.run(), 0, h.text());
  assert.deepEqual(h.w.events, ["add", "remove old"]);
  assert.ok(readState().workers[h.entry().to]);
});

test("a worker is not handed off when workmux status can't be read", (t) => {
  const h = world(t);
  h.w.unreadable = true;
  assert.equal(h.run(), 1);
  assert.match(h.text(), /status could not be read/);
  assert.deepEqual(h.added(), []);
});

test("a worker whose agent died while a command ran can be handed off", (t) => {
  const h = world(t);
  h.w.screens.old = "● Running command...\n\nesc to cancel                      some-model";
  h.w.statuses.old = null;
  assert.equal(h.run(), 0, h.text());
  assert.equal(h.added().length, 1);
});

test("the saved last output outlives the old window, but not an earlier worker's", (t) => {
  const h = world(t, { addFails: true, old: { spawnedAt: new Date(Date.now() - 3600e3).toISOString() } });
  h.run();
  h.w.screens.old = "";
  h.run();
  const log = path.join(STATE_DIR, "handoffs", `${h.project}-old-final.txt`);
  assert.equal(fs.readFileSync(log, "utf8"), "Stopped here.");
  fs.utimesSync(log, 1, 1);
  h.run();
  assert.ok(!fs.existsSync(log));
});

test("a handoff that died before its replacement existed starts over", (t) => {
  const h = world(t);
  const state = readState();
  writeState({ ...state, handoffs: { [h.target]: { to: `${h.project}:old-handoff-x`, step: "starting" } } });
  assert.equal(h.run(), 0, h.text());
  assert.equal(h.added().length, 1);
});

test("a handoff that died with an unrecorded replacement open starts no second one", (t) => {
  const h = world(t);
  h.w.open.add("old-handoff-x");
  writeState({ ...readState(), handoffs: { [h.target]: { to: `${h.project}:old-handoff-x`, step: "starting" } } });
  assert.equal(h.run(), 1);
  assert.match(h.text(), /old-handoff-x, which may be open/);
  assert.deepEqual(h.added(), []);
});

test("the replacement keeps the branch, base, PR and orchestrator, and says what it continues and why", (t) => {
  const parent = { pane: "%9", orchestrator: "id-1" };
  const h = world(t, { old: { pr: 7, parent, base: "origin/develop", rotations: 1 } });
  assert.equal(h.run({ "keep-old": true }), 0, h.text());
  const { pushTo, base, pr, parent: kept, continues, why, startHead, rotations } = h.replacement();
  assert.deepEqual({ pushTo, base, pr, kept, continues, why, startHead, rotations },
    { pushTo: "feat", base: "origin/develop", pr: 7, kept: parent, continues: h.target, why: "quota", startHead: OLD_HEAD, rotations: 2 });
  const { args } = h.added()[0];
  assert.match(args[args.indexOf("--label") + 1], / · continues old \(quota\)$/);
  assert.equal(args[args.indexOf("--base") + 1], "feat");
  const prompt = fs.readFileSync(h.replacement().prompt, "utf8");
  assert.ok(prompt.includes(`continue the work of worker ${h.target}`));
  assert.ok(prompt.includes(h.entry().log));
});

test("the handoff after the last one allowed in a row is parked", (t) => {
  const h = world(t, { old: { rotations: CONFIG.handoff.max_rotations } });
  assert.equal(h.run(), 1);
  assert.deepEqual(h.added(), []);
  assert.match(h.ledger(), /handoff parked/);
});

for (const [what, screen] of [
  ["runs a command", "● Running command...\n\nesc to cancel                      some-model"],
  ["has a background task", "● [10:15] tests running\n? for shortcuts            auto · Some Model · high"],
  ["waits for a subagent", "● Agent(reviewer: PR Reviewer) · Some Model\n? for shortcuts            auto · Some Model · high"],
]) {
  test(`an agy worker whose screen still ${what} is not handed off`, (t) => {
    const h = world(t, { old: { harness: "agy" } });
    h.w.screens.old = screen;
    assert.equal(h.run(), 1);
    assert.match(h.text(), /still working/);
    assert.deepEqual(h.added(), []);
  });
}

test("spawn --from refuses a worker that already has a replacement", (t) => {
  const h = world(t);
  h.run({ "keep-old": true });
  const spawn = () => spawnCmd("developer", "feat-2", { prompt: "go on", repo: h.repo, from: h.target, "no-sync": true, json: true });
  assert.equal(h.exit(spawn), 1);
  assert.match(h.text(), /was already handed off to/);
  assert.equal(h.added().length, 1);
});

const ON = "⚡ Codemaxxing is ON for this project (/repo/.workmux.yaml)\n";
const HOUR = 3_600_000;

function limited(t, { marked = false, old = {}, ...options } = {}) {
  const h = world(t, { codemaxxing: ON, old: { autonomy: "codemaxxing", ...old }, ...options });
  const until = new Date(h.now() + 3 * HOUR).toISOString();
  h.w.screens.old = `You've hit your weekly limit · resets ${until}`;
  if (marked) writeState({ ...readState(), marks: { [h.record.harness]: { until, reason: "weekly limit", at: new Date(h.now()).toISOString(), source: "capture", session: h.target } } });
  const saved = { ...CONFIG.finish };
  t.after(() => {
    Object.assign(CONFIG.finish, saved);
    delete process.env.WORKMUX_WORKTREE;
  });
  const finish = ({ mode = "on", rotate = "on", ...opts } = {}) => {
    Object.assign(CONFIG.finish, { mode, rotate });
    process.env.WORKMUX_WORKTREE = h.record.path;
    h.output.length = 0;
    const code = h.exit(() => finishCmd(undefined, { all: !opts.hook, json: true, ...opts }));
    return { code, ...(code === 1 && !h.output[0]?.startsWith("[") ? {} : JSON.parse(h.output[0]).find((r) => r.worker === h.target)) };
  };
  const listed = () => {
    h.output.length = 0;
    h.exit(() => listCmd());
    return JSON.parse(h.output[0]).find((w) => w.target === h.target);
  };
  const lines = () => (fs.existsSync(path.join(STATE_DIR, "orchestrators")) ? h.ledger().split("\n").filter((l) => l.includes(h.target)) : []);
  return { ...h, until, finish, listed, lines, saved: () => readState().finishes?.[h.target] };
}

const noneFree = { marked: true, installed: ["claude"], old: { harness: "claude-code", model: "opus" } };

test("finish.rotate is dry-run unless the config says otherwise", () => assert.equal(CONFIG.finish.rotate, "dry-run"));

for (const opts of [{ hook: true }, { all: true }]) {
  test(`finish --${Object.keys(opts)[0]} hands a worker at its limit off in the old worker's session and closes it`, (t) => {
    const h = limited(t, { session: "team" });
    const r = h.finish(opts);
    assert.deepEqual([r.code, r.state, r.step, r.taken], [0, "usage limit", "rotate", true], JSON.stringify(r));
    assert.equal(h.entry().step, "closed");
    assert.deepEqual(h.w.events, ["add", "remove old"]);
    const { args } = h.added()[0];
    assert.equal(args[args.indexOf("--parent-session") + 1], "team");
    assert.equal(h.replacement().why, "quota");
    assert.equal(h.replacement().rotations, 1);
  });
}

test("a handoff typed inside tmux opens in the caller's session", (t) => {
  const h = limited(t, { session: "team" });
  process.env.TMUX_PANE = "%9";
  t.after(() => { delete process.env.TMUX_PANE; });
  assert.equal(h.run(), 0, h.text());
  assert.ok(!h.added()[0].args.includes("--parent-session"));
});

for (const [mode, rotate, step] of [["on", "dry-run", "rotate"], ["on", "off", "none"], ["dry-run", "on", "rotate"], ["dry-run", "off", "none"], ["off", "on", undefined]]) {
  test(`finish.mode ${mode} with finish.rotate ${rotate} rotates nothing`, (t) => {
    const h = limited(t);
    const before = readState();
    const r = h.finish({ mode, rotate });
    assert.deepEqual([r.code, r.step, Boolean(r.taken)], [0, step, false]);
    assert.deepEqual([h.w.events, h.lines(), readState()], [[], [], before]);
  });
}

test("an unknown finish.rotate is refused", (t) => {
  const h = limited(t);
  assert.equal(h.finish({ rotate: "On" }).code, 1);
  assert.deepEqual(h.w.events, []);
});

test("an attended worker and a transient rate limit are not rotated", (t) => {
  const attended = limited(t, { codemaxxing: "Codemaxxing is OFF for this project (not set)\n" });
  assert.equal(attended.finish().step, undefined);
  assert.deepEqual(attended.w.events, []);
  const transient = limited(t);
  transient.w.screens.old = "HTTP 429 too many requests";
  assert.equal(transient.finish().step, "continue");
  assert.deepEqual(transient.w.events, ["send"]);
});

test("with nothing available it says so once, waits for the reset and then starts a new worker", (t) => {
  const h = limited(t, { ...noneFree, dirty: " M src/a.js\0", old: { ...noneFree.old, parent: { pane: "%9", orchestrator: "orch-1" }, runId: "r-lim" } });
  const clock = `${h.until.slice(11, 16)}Z`;
  const savedNotify = CONFIG.finish.notify;
  CONFIG.finish.notify = "on";
  t.after(() => { CONFIG.finish.notify = savedNotify; });
  const r = h.finish();
  assert.deepEqual([r.code, r.step, r.taken], [0, "rotate", false], JSON.stringify(r));
  assert.deepEqual([h.saved().wait.until, h.saved().tries.rotate, h.saved().actions], [h.until, 0, 0]);
  assert.equal(h.lines().length, 1);
  assert.match(h.lines()[0], new RegExp(`waiting for quota until ${clock}: no harness available.*claude-code`));
  assert.equal(h.listed().waiting, `waiting for quota until ${clock}`);
  assert.deepEqual(fs.readdirSync(path.join(STATE_DIR, "handoffs")).filter((f) => f.endsWith(".patch")), []);
  assert.deepEqual(noticesIn("pending").map((n) => [n.kind, n.orchestrator]), [["limit", "orch-1"]]);

  const again = h.finish();
  assert.deepEqual([again.step, again.why], ["none", `waiting for quota until ${clock}`]);
  assert.deepEqual([h.lines().length, h.added().length], [1, 0]);
  assert.equal(noticesIn("pending").length, 1);

  sleep(3 * HOUR);
  assert.equal(h.listed().waiting, undefined);
  assert.equal(h.finish().taken, true, h.text());
  assert.deepEqual(h.w.events, ["add", "remove old"]);
  assert.equal(h.replacement().harness, "claude-code");
  assert.equal(h.replacement().parent.orchestrator, "orch-1");
  assert.equal(noticesIn("pending").filter((n) => n.kind === "finished").length, 0);
});

test("with no known reset it tries again on every sweep and logs it once", (t) => {
  const h = limited(t, { installed: [] });
  for (let i = 0; i < 4; i++) assert.equal(h.finish().step, "rotate");
  assert.deepEqual([h.lines().length, h.saved().wait.until, h.saved().parked], [1, null, null]);
  assert.match(h.listed().waiting, /reset time unknown/);
});

test("a worker that works again no longer waits for quota", (t) => {
  const h = limited(t, noneFree);
  h.finish();
  Object.assign(h.w.statuses, { old: "working" });
  h.w.screens.old = WORKING.screen;
  assert.equal(h.finish().state, "working");
});

test("after its last handoff in a row a limited worker is parked with one ledger line", (t) => {
  const h = limited(t, { old: { rotations: CONFIG.handoff.max_rotations } });
  const r = h.finish();
  assert.deepEqual([r.step, r.taken, h.w.events], ["park", true, []]);
  assert.equal(h.finish().state, "parked");
  assert.equal(h.lines().length, 1);
  assert.match(h.lines()[0], /parked: .*4 handoffs in a row/);
});

test("a failed replacement that is kept is parked, not rotated into a third worker", (t) => {
  const h = limited(t, { turns: [{ ...WORKING, dirty: " M src/a.js\0", later: AT_LIMIT }, WORKING], installed: ["agy", "claude"] });
  assert.equal(h.finish().taken, true, h.text());
  assert.equal(h.added().length, 2);
  h.finish();
  const rows = JSON.parse(h.output[0]);
  assert.deepEqual(rows.map((r) => r.state).sort(), ["parked", "working"], h.text());
  assert.equal(h.added().length, 2);
});

test("a replacement at its limit is not rotated before its handoff is confirmed", (t) => {
  const h = interrupted(t, { step: "starting" });
  Object.assign(h.w.statuses, { next: "done", old: "working" });
  h.w.screens.next = LIMIT;
  process.env.WORKMUX_WORKTREE = h.w.paths.next;
  Object.assign(CONFIG.finish, { mode: "on", rotate: "on" });
  h.output.length = 0;
  h.exit(() => finishCmd(undefined, { hook: true, json: true }));
  const [r] = JSON.parse(h.output[0]);
  assert.deepEqual([r.worker, r.step, r.why], [`${h.project}:next`, "none", "the handoff that started it is not confirmed yet"]);
  assert.deepEqual(h.w.events, []);
});

function unconfirmedAtLimit(t, handoffAs) {
  const h = interrupted(t, { step: "starting", installed: ["claude", "agy"], ...handoffAs });
  Object.assign(h.w.statuses, { next: "done", old: "working" });
  h.w.screens.next = LIMIT;
  Object.assign(CONFIG.finish, { mode: "on", rotate: "on" });
  const next = `${h.project}:next`;
  const hook = () => {
    process.env.WORKMUX_WORKTREE = h.w.paths.next;
    h.output.length = 0;
    h.exit(() => finishCmd(undefined, { hook: true, json: true }));
    return JSON.parse(h.output[0]).find((r) => r.worker === next);
  };
  const heldLines = () => (fs.existsSync(path.join(STATE_DIR, "orchestrators")) ? h.ledger().split("\n").filter((l) => l.includes(`${next} held: `)) : []);
  return { ...h, next, hook, heldLines };
}

test("an unconfirmed replacement that nothing reruns is rotated at its limit and the kept old worker stays", (t) => {
  const h = unconfirmedAtLimit(t, { closes: false });
  const r = h.hook();
  assert.deepEqual([r.step, r.taken], ["rotate", true], JSON.stringify(r));
  assert.equal(h.added().length, 1);
  assert.ok(!h.w.events.includes("remove old"));
  assert.ok(h.oldThere());
  assert.deepEqual([h.entry().step, h.entry().closes, h.entry().to], ["confirmed", false, h.next]);
  assert.equal(h.run({ "keep-old": true }), 0, h.text());
  assert.equal(h.added().length, 1);
});

test("a replacement is not rotated while its handoff is being confirmed, and the ledger says so once", (t) => {
  const h = unconfirmedAtLimit(t, { closes: false });
  const confirming = workerLock(h.target);
  for (let i = 0; i < 3; i++) assert.deepEqual([h.hook().step, h.entry().step], ["none", "starting"]);
  assert.deepEqual([h.w.events, h.heldLines().length], [[], 1]);
  assert.match(h.heldLines()[0], /handoff that started it is not confirmed yet/);
  confirming();
  assert.equal(h.hook().taken, true, h.text());
  assert.equal(h.added().length, 1);
});

test("a replacement left to the sweep of its old worker is held with one ledger line", (t) => {
  const h = unconfirmedAtLimit(t, { closes: true });
  for (let i = 0; i < 3; i++) assert.equal(h.hook().step, "none");
  assert.deepEqual([h.w.events, h.heldLines().length, h.entry().step], [[], 1, "starting"]);
  workerLock(h.target)();
});

test("a worker whose agent is gone after the reset is continued in the session it was in", (t) => {
  const h = limited(t, { ...noneFree, session: "team" });
  h.finish();
  h.w.statuses.old = null;
  sleep(3 * HOUR);
  assert.equal(h.finish().taken, true, h.text());
  const { args } = h.added()[0];
  assert.equal(args[args.indexOf("--parent-session") + 1], "team");
});

test("when every replacement fails the worker is parked with one ledger line", (t) => {
  const h = limited(t, { turns: [GONE, GONE], installed: ["claude", "agy", "copilot", "codex"] });
  assert.equal(h.finish().step, "park", h.text());
  assert.equal(h.added().length, 2);
  assert.equal(h.lines().length, 1);
});

function interrupted(t, { closes = true, step = "confirmed", ...options } = {}) {
  const h = limited(t, options);
  const to = `${h.project}:next`;
  h.w.paths.next = folder(t);
  h.w.statuses.next = "working";
  h.w.screens.next = WORKING.screen;
  h.w.heads.next = OLD_HEAD;
  h.w.open.add("next");
  const state = readState();
  writeState({ ...state,
    workers: { ...state.workers, [to]: { ...h.record, name: "next", path: h.w.paths.next, branch: "feat-next", harness: "claude-code", continues: h.target } },
    handoffs: { [h.target]: { to, step, closes, at: new Date(h.now()).toISOString(), harness: "claude-code", model: "opus", why: "quota", patch: null, patchSha: null, files: 0, oldHead: OLD_HEAD, branch: "feat-next" } } });
  return h;
}

for (const step of ["starting", "confirmed"]) {
  test(`the sweep finishes a handoff that stopped at ${step}`, (t) => {
    const h = interrupted(t, { step });
    const r = h.finish();
    assert.deepEqual([r.state, r.step, r.taken], ["handoff not finished", "resume", true], JSON.stringify(r));
    assert.deepEqual(h.w.events, ["remove old"]);
    assert.equal(h.entry().step, "closed");
  });
}

test("an unfinished handoff stays as it is in dry-run, and when the old worker was to be kept", (t) => {
  const h = interrupted(t);
  assert.deepEqual([h.finish({ rotate: "dry-run" }).step, h.w.events], ["resume", []]);
  const kept = interrupted(t, { closes: false });
  assert.equal(kept.finish().step, undefined);
  assert.deepEqual(kept.w.events, []);
});
