import { folder, STATE_DIR } from "./fakes.mjs";
import { fleet } from "./fake-fleet.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "../bin/lib/config.mjs";
import { cleanup, spawnCmd } from "../bin/lib/runtime.mjs";
import { handoff } from "../bin/lib/rotate.mjs";
import { handedOffTo, readState, workerLock, writeState } from "../bin/lib/state.mjs";

process.env.FLEET_ROUTE_TOKTOP = "off";

const OLD_HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const LIMIT = "You've hit your weekly limit · resets 2030-01-02T03:04:05Z";
const WORKING = { status: "working", screen: "✻ Working (esc to interrupt)" };
const GONE = { status: null, screen: "" };
const AT_LIMIT = { status: "done", screen: LIMIT };

function world(t, { turns = [WORKING], old = {}, dirty = "", missing = false, sendFails = false, onAdd = () => {}, addFails = false, installed = ["claude"] } = {}) {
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
  const f = fleet(t, { respond: (name, args) => {
    const line = args.join(" ");
    if (name === "sh") return { status: installed.includes(args.at(-1)) ? 0 : 1 };
    if (name === "gh") return args[1] === "list" ? "[]" : { status: 1 };
    if (name === "workmux") {
      const target = args[1]?.split(":").at(-1);
      settle();
      if (args[0] === "status") {
        return JSON.stringify({ agents: Object.keys(w.statuses).filter((n) => w.statuses[n]).map((n) =>
          ({ worktree: n, project: path.basename(f.repo), status: w.statuses[n], updated_ts: 1, pane_id: `%${n}` })) });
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
      if (line === "add --help") return "  --label <text>\n  --meta <k=v>\n";
    }
    if (name === "git") {
      const at = nameAt(args[1]);
      if (line.endsWith("rev-parse HEAD")) return w.heads[at] ?? OLD_HEAD;
      if (line.includes("^{commit}")) return OLD_HEAD;
      if (line.includes("--is-ancestor")) return { status: w.missing ? 1 : 0 };
      if (line.includes("--abbrev-ref")) return "feat";
      if (line.includes(" status --porcelain")) return w.dirty[at] ?? "";
      if (line.includes("rev-list --count")) return "1";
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
  const h = world(t, { turns: [{ status: "done", screen: "Should I push the branch?" }] });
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

test("a worker whose screen still runs a command is not handed off", (t) => {
  const h = world(t);
  h.w.screens.old = "● Running command...\n\nesc to cancel                      some-model";
  assert.equal(h.run(), 1);
  assert.match(h.text(), /still working/);
  assert.deepEqual(h.added(), []);
});

test("spawn --from refuses a worker that already has a replacement", (t) => {
  const h = world(t);
  h.run({ "keep-old": true });
  const spawn = () => spawnCmd("developer", "feat-2", { prompt: "go on", repo: h.repo, from: h.target, "no-sync": true, json: true });
  assert.equal(h.exit(spawn), 1);
  assert.match(h.text(), /was already handed off to/);
  assert.equal(h.added().length, 1);
});
