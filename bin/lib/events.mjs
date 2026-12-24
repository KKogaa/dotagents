import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Worker, isMainThread, workerData } from "node:worker_threads";

// Socket path, framing and messages follow workmux src/events.
const TOPICS = ["agent-status", "pane-lifecycle"];
const HITS = 0;
const LINK = 1;
const Link = Object.freeze({ connecting: 0, up: 1, lost: 2 });

const stateDir = () => path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "workmux");
const shortHash = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

export const socketPath = (instance) =>
  path.join(`/tmp/workmux-${process.getuid()}-${shortHash(stateDir())}`, `workmux-events-${shortHash(instance)}.sock`);

function seqsIn(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").map((line) => Number(/"seq":(\d+)/.exec(line)?.[1] ?? 0));
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

export function lastSeqs(dir = path.join(stateDir(), "events")) {
  const last = (topic) => [`${topic}.1.jsonl`, `${topic}.jsonl`]
    .flatMap((name) => seqsIn(path.join(dir, name))).reduce((max, seq) => Math.max(max, seq), 0);
  return Object.fromEntries(TOPICS.map((topic) => [topic, last(topic)]));
}

export function frame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

export function frameReader(onMessage) {
  let pending = Buffer.alloc(0);
  const takeOne = () => {
    if (pending.length < 4 || pending.length < 4 + pending.readUInt32BE(0)) return false;
    const end = 4 + pending.readUInt32BE(0);
    onMessage(JSON.parse(pending.subarray(4, end).toString("utf8")));
    pending = pending.subarray(end);
    return true;
  };
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    for (let left = Math.floor(pending.length / 4); left > 0 && takeOne(); left--);
  };
}

const inside = (dir, root) => dir === root || dir.startsWith(`${root}${path.sep}`);

export function concerns(event, { instance, worktree, paneId }) {
  const payload = event.payload || {};
  if (event.topic === "agent-status") {
    return payload.pane_key?.instance === instance && inside(payload.workdir || "", worktree);
  }
  return !payload.pane_id || payload.pane_id === paneId;
}

export function listen({ socket, since, filter, cells }, connect = net.createConnection) {
  const wake = () => {
    Atomics.add(cells, HITS, 1);
    Atomics.notify(cells, HITS);
  };
  const lose = () => {
    if (Atomics.exchange(cells, LINK, Link.lost) === Link.lost) return;
    Atomics.notify(cells, LINK);
    wake();
  };
  const conn = connect(socket);
  const read = frameReader(({ op, event }) => {
    if (op === "resync-required") lose();
    if (op === "event" && concerns(event, filter)) wake();
  });
  conn.on("connect", () => {
    conn.write(frame({ op: "subscribe", topics: TOPICS, since }));
    Atomics.store(cells, LINK, Link.up);
    Atomics.notify(cells, LINK);
  });
  conn.on("data", (chunk) => {
    try {
      read(chunk);
    } catch (e) {
      fs.writeSync(2, `warning: unreadable workmux event, polling instead: ${e.message}\n`);
      conn.destroy();
      lose();
    }
  });
  conn.on("error", lose);
  conn.on("close", lose);
}

export function waiterOn(cells, close) {
  let seen = 0;
  const lost = () => Atomics.load(cells, LINK) === Link.lost;
  return {
    lost,
    close,
    sleep(ms) {
      Atomics.wait(cells, HITS, seen, ms);
      const hits = Atomics.load(cells, HITS);
      const woke = hits !== seen;
      seen = hits;
      if (lost()) return "lost";
      return woke ? "event" : "timeout";
    },
  };
}

export function openWaiter({ instance, worktree, paneId, since, connectTimeoutMs }) {
  const socket = socketPath(instance);
  if (!fs.existsSync(socket) || !fs.existsSync(worktree)) return null;
  const cells = new Int32Array(new SharedArrayBuffer(8));
  const filter = { instance, worktree: fs.realpathSync(worktree), paneId };
  const thread = new Worker(new URL(import.meta.url), { workerData: { fleetEvents: { socket, since, filter, cells } } });
  thread.on("error", (e) => console.error(`warning: workmux event listener failed: ${e.message}`));
  thread.unref();
  const close = () => thread.terminate();
  Atomics.wait(cells, LINK, Link.connecting, connectTimeoutMs);
  if (Atomics.load(cells, LINK) === Link.up) return waiterOn(cells, close);
  close();
  return null;
}

export function createPacer({ timeout, interval, safety, subscribe, sleep, now }) {
  let left = timeout;
  let mark = now();
  let waiter;
  let woken = false;
  return {
    next({ paneId, hurry = false } = {}) {
      if (left <= 0) return false;
      if (waiter === undefined) waiter = subscribe ? subscribe(paneId) : null;
      if (!waiter || waiter.lost()) {
        sleep(interval);
        left -= interval;
      } else {
        const screenMayLag = woken;
        woken = waiter.sleep(Math.min(hurry || screenMayLag ? interval : safety, left)) !== "timeout";
        left -= now() - mark;
      }
      mark = now();
      return true;
    },
    close: () => waiter?.close(),
  };
}

if (!isMainThread && workerData?.fleetEvents) listen(workerData.fleetEvents);
