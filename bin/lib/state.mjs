import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TERMINAL } from "./config.mjs";

export const STATE = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
  "dotagents", "fleet-route.json");

const SPAWN_LOCK = `${STATE}.spawn-lock`;

const SPAWN_RESERVATIONS = `${STATE}.spawn-reservations`;

export function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE, "utf8"));
  } catch {
    return { marks: {} };
  }
}

export function writeState(state) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(STATE, 0o600);
}

export const targetOf = (w) => `${w.project}:${w.name}`;

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function lockIsStale(file) {
  let raw;
  let stat;
  try {
    raw = fs.readFileSync(file, "utf8");
    stat = fs.statSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  try {
    const owner = JSON.parse(raw);
    return !processAlive(owner.pid);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return Date.now() - stat.mtimeMs > TERMINAL.spawn_lock_timeout_seconds * 1000;
  }
}

function tryAcquire(file, token) {
  let fd;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (lockIsStale(file)) fs.rmSync(file, { force: true });
    return null;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
  } finally {
    fs.closeSync(fd);
  }
  return () => {
    let owner;
    try {
      owner = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (owner.token === token) fs.rmSync(file, { force: true });
  };
}

export function acquireSpawnLock() {
  fs.mkdirSync(path.dirname(STATE), { recursive: true, mode: 0o700 });
  const attempts = Math.ceil(TERMINAL.spawn_lock_timeout_seconds * 1000 / TERMINAL.spawn_lock_poll_ms);
  const token = randomUUID();
  for (let attempt = 0; attempt < attempts; attempt++) {
    const release = tryAcquire(SPAWN_LOCK, token);
    if (release) return release;
    sleep(TERMINAL.spawn_lock_poll_ms);
  }
  throw new FleetError(`timed out waiting for the spawn lock (${TERMINAL.spawn_lock_timeout_seconds}s)`, 3);
}

/** One worker's lock, held across a whole handoff or finish action; null when another process has it. */
export function workerLock(target) {
  const file = `${STATE}.worker-lock-${target.replace(/[^\w.-]/g, "_")}`;
  const token = randomUUID();
  const releaseSpawnLock = acquireSpawnLock();
  try {
    return tryAcquire(file, token) ?? tryAcquire(file, token);
  } finally {
    releaseSpawnLock();
  }
}

export function readSpawnReservations(state, agents, now) {
  let files;
  try {
    files = fs.readdirSync(SPAWN_RESERVATIONS);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const reservations = [];
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const reservationPath = path.join(SPAWN_RESERVATIONS, file);
    const reservation = JSON.parse(fs.readFileSync(reservationPath, "utf8"));
    if (reservation.expires_at <= now) {
      fs.rmSync(reservationPath, { force: true });
      continue;
    }
    if (reservation.target) {
      const agent = agents?.find((a) => a.target === targetOf(reservation.target));
      if (agent && agent.status !== "working" && agent.status !== "waiting") {
        fs.rmSync(reservationPath, { force: true });
        continue;
      }
      if (agent && state.workers?.[`${reservation.target.project}:${reservation.target.name}`]) {
        fs.rmSync(reservationPath, { force: true });
        continue;
      }
    }
    reservations.push(reservation);
  }
  return reservations;
}

export function createSpawnReservation(choice, story) {
  fs.mkdirSync(SPAWN_RESERVATIONS, { recursive: true, mode: 0o700 });
  const reservationPath = path.join(SPAWN_RESERVATIONS, `${randomUUID()}.json`);
  const temporary = `${reservationPath}.${randomUUID()}`;
  const expires_at = Date.now() + TERMINAL.add_timeout_seconds * 1000;
  fs.writeFileSync(temporary, JSON.stringify({
    harness: choice.harness, model: choice.model, target: null, expires_at, ...(story ? { story } : {}),
  }), { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, reservationPath);
  return { path: reservationPath, created: false };
}

export function markSpawnReservationCreated(reservation, worker) {
  if (!reservation) return;
  reservation.created = true;
  const current = JSON.parse(fs.readFileSync(reservation.path, "utf8"));
  const updated = { ...current, target: { name: worker.name, project: worker.project } };
  const temporary = `${reservation.path}.${randomUUID()}`;
  fs.writeFileSync(temporary, JSON.stringify(updated), { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, reservation.path);
}

export function releaseSpawnReservation(reservation) {
  if (reservation?.path) fs.rmSync(reservation.path, { force: true });
}

export function readWorkers() {
  return readState().workers || {};
}

export function saveWorker(w) {
  const releaseLock = acquireSpawnLock();
  try {
    const state = readState();
    (state.workers ||= {})[targetOf(w)] = w;
    writeState(state);
  } finally {
    releaseLock();
  }
}

/** Replaces a worker's handoff entry with what `change` makes of it; null removes it. */
export function saveHandoff(target, change) {
  const releaseLock = acquireSpawnLock();
  try {
    const state = readState();
    const before = state.handoffs?.[target];
    const after = change(before);
    if (!before && !after) return null;
    if (after) (state.handoffs ||= {})[target] = after;
    else delete state.handoffs[target];
    writeState(state);
    return after;
  } finally {
    releaseLock();
  }
}

/** The worker that took over from this one, or null; an entry whose replacement never got recorded counts as none. */
export function handedOffTo(target, state = readState()) {
  const entry = state.handoffs?.[target];
  if (!entry) return null;
  return entry.step === "confirmed" || entry.step === "closed" || state.workers?.[entry.to] ? entry.to : null;
}

export function forgetWorker(w) {
  const state = readState();
  if (!state.workers?.[targetOf(w)]) return;
  delete state.workers[targetOf(w)];
  writeState(state);
}

// ---------- quota signals ----------

export class FleetError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

export function sleep(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export const mergeKey = (slug, pr) => `${slug}#${pr}`;

export const watcherAlive = (m) => (m.pid ? processAlive(m.pid) : Date.now() - Date.parse(m.updatedAt) < 60e3);

export function mergeArmed(slug, pr) {
  if (pr.autoMergeRequest) return true;
  const m = readState().merges?.[mergeKey(slug, pr.number)];
  return Boolean(m?.status === "armed" && m.head === pr.headRefOid && watcherAlive(m));
}

export function appendLedger(repo, line) {
  const ledger = path.join(path.dirname(STATE), "orchestrators", `${path.basename(repo)}.md`);
  fs.mkdirSync(path.dirname(ledger), { recursive: true, mode: 0o700 });
  fs.appendFileSync(ledger, `- ${new Date().toISOString()} ${line}\n`);
}
