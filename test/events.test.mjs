import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPacer, frame, frameReader, lastSeqs, listen, openWaiter, waiterOn } from "../bin/lib/events.mjs";
import { pacerFor, pacing } from "../bin/lib/runtime.mjs";
import * as workmux from "../bin/lib/workmux.mjs";

const MIN = 60e3;
const WAIT = { instance: "/tmp/tmux-1/default", worktree: "/repo__worktrees/a", paneId: "%7" };

const statusEvent = (workdir, instance = WAIT.instance) => ({
  op: "event", event: { topic: "agent-status", payload: { workdir, pane_key: { instance } } },
});
const paneEvent = (paneId) => ({ op: "event", event: { topic: "pane-lifecycle", payload: { pane_id: paneId } } });

function fakeBroker(since = {}) {
  const conn = new EventEmitter();
  const sent = [];
  conn.write = (data) => sent.push(data);
  conn.destroy = () => {};
  const cells = new Int32Array(new SharedArrayBuffer(8));
  listen({ socket: "/nowhere", since, filter: WAIT, cells }, () => conn);
  conn.emit("connect");
  return { conn, sent, waiter: waiterOn(cells, () => {}), publish: (m) => conn.emit("data", frame(m)) };
}

function fakeTime({ events = [], lostAt = Infinity } = {}) {
  let at = 0;
  const checks = [0];
  const pending = [...events];
  const waiter = {
    lost: () => at >= lostAt,
    close() {},
    sleep(ms) {
      const next = Math.min(pending[0] ?? Infinity, lostAt);
      if (next > at + ms) {
        at += ms;
        return "timeout";
      }
      at = Math.max(at, next);
      if (next === lostAt) return "lost";
      pending.shift();
      return "event";
    },
  };
  const run = (opts) => {
    const pace = createPacer({
      timeout: 9 * MIN, interval: 5e3, safety: MIN, subscribe: () => waiter,
      sleep: (ms) => { at += ms; }, now: () => at, ...opts,
    });
    const drive = () => (pace.next() ? (checks.push(at), drive()) : checks);
    return drive();
  };
  return { run };
}

test("a quiet 9 minute wait checks once a minute with a broker and every 5s without", () => {
  assert.equal(fakeTime().run().length, 10);
  assert.equal(fakeTime().run({ subscribe: null }).length, 109);
  assert.equal(fakeTime().run({ subscribe: () => null }).length, 109);
});

test("a status change wakes the wait at once, with one follow-up check 5s later", () => {
  const checks = fakeTime({ events: [90e3] }).run({ timeout: 3 * MIN });
  assert.deepEqual(checks, [0, 60e3, 90e3, 95e3, 155e3, 180e3]);
});

test("a broker lost mid-wait goes back to the 5s check until the same time limit", () => {
  const checks = fakeTime({ lostAt: 70e3 }).run({ timeout: 2 * MIN });
  assert.deepEqual(checks.slice(0, 5), [0, 60e3, 70e3, 75e3, 80e3]);
  assert.equal(checks.at(-1), 120e3);
});

test("a subscriber that cannot tell yet is asked again", () => {
  let asked = 0;
  const pace = createPacer({
    timeout: 10e3, interval: 5e3, safety: MIN, sleep() {}, now: () => 0,
    subscribe: () => { asked++; return asked > 1 ? null : undefined; },
  });
  pace.next();
  pace.next();
  pace.next();
  assert.equal(asked, 2);
});

test("the subscription starts after the last logged event, so nothing published since is missed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "events-log-"));
  fs.writeFileSync(path.join(dir, "agent-status.1.jsonl"), '{"seq":4}\n');
  fs.writeFileSync(path.join(dir, "agent-status.jsonl"), '{"seq":5}\n{"seq":0}\n{"se');
  const since = lastSeqs(dir);
  assert.deepEqual(since, { "agent-status": 5, "pane-lifecycle": 0 });
  const { sent } = fakeBroker(since);
  const messages = [];
  frameReader((m) => messages.push(m))(Buffer.concat(sent));
  assert.deepEqual(messages, [{ op: "subscribe", topics: ["agent-status", "pane-lifecycle"], since }]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("only this worker's events wake it, including one that arrived before it slept", () => {
  const { waiter, publish } = fakeBroker();
  publish(statusEvent("/repo__worktrees/ab"));
  publish(statusEvent(WAIT.worktree, "/tmp/tmux-1/other"));
  publish(paneEvent("%8"));
  assert.equal(waiter.sleep(0), "timeout");
  publish(statusEvent(`${WAIT.worktree}/sub`));
  assert.equal(waiter.sleep(MIN), "event");
  publish(paneEvent("%7"));
  assert.equal(waiter.sleep(MIN), "event");
  assert.equal(waiter.sleep(0), "timeout");
});

test("messages split across chunks are read whole", () => {
  const seen = [];
  const read = frameReader((m) => seen.push(m));
  const bytes = Buffer.concat([frame({ n: 1 }), frame({ n: 2 })]);
  read(bytes.subarray(0, 3));
  read(bytes.subarray(3));
  assert.deepEqual(seen, [{ n: 1 }, { n: 2 }]);
});

for (const [name, lose] of [
  ["a closed connection", ({ conn }) => conn.emit("close")],
  ["a resync request", ({ publish }) => publish({ op: "resync-required", topic: "agent-status", earliest_seq: 9 })],
  ["an unreadable message", ({ conn }) => conn.emit("data", Buffer.from([0, 0, 0, 1, 0x7b]))],
]) {
  test(`${name} reports the broker as lost`, (t) => {
    t.mock.method(fs, "writeSync", () => 0);
    const broker = fakeBroker();
    lose(broker);
    assert.equal(broker.waiter.sleep(MIN), "lost");
    assert.equal(broker.waiter.lost(), true);
  });
}

test("no socket means no waiter", () => {
  assert.equal(openWaiter({ ...WAIT, worktree: os.tmpdir(), since: {}, connectTimeoutMs: 1 }), null);
});

test("--interval never subscribes, otherwise the worker's broker is opened", () => {
  const opened = [];
  const fakes = { open: (args) => { opened.push(args); return null; }, instanceOf: () => "i", pause() {} };
  const next = (opts) => pacerFor({ path: "/w" }, { timeout: 10e3, ...pacing(opts) }, fakes).next({ paneId: "%7" });
  next({ interval: "5s" });
  assert.equal(opened.length, 0);
  next({});
  assert.deepEqual(opened.map((a) => [a.instance, a.worktree, a.paneId]), [["i", "/w", "%7"]]);
});

test("reading the status records the instance that names the event socket", () => {
  workmux.status(() => ({ context: { instance: WAIT.instance }, agents: [] }));
  assert.equal(workmux.instance(), WAIT.instance);
});
