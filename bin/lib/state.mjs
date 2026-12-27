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

export const targetOf = (w) => w.address ?? `${w.project}:${w.name}`;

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

export function waitForLock(file, timeoutMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const attempts = Math.ceil(timeoutMs / TERMINAL.spawn_lock_poll_ms);
  const token = randomUUID();
  for (let attempt = 0; attempt < attempts; attempt++) {
    const release = tryAcquire(file, token);
    if (release) return release;
    sleep(TERMINAL.spawn_lock_poll_ms);
  }
  return null;
}

export function acquireSpawnLock() {
  const release = waitForLock(SPAWN_LOCK, TERMINAL.spawn_lock_timeout_seconds * 1000);
  if (release) return release;
  throw new FleetError(`timed out waiting for the spawn lock (${TERMINAL.spawn_lock_timeout_seconds}s)`, 3);
}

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

/** The branches its PR can come from: a replacement pushes to the branch it continues, or to its own. */
export const branchesOf = (w, branch = w.branch) => [w.pushTo, branch].filter(Boolean);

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

export function handedOffTo(target, state = readState()) {
  const entry = state.handoffs?.[target];
  if (!entry) return null;
  return entry.step === "closed" || state.workers?.[entry.to] ? entry.to : null;
}

export function unfinishedHandoff(target, state = readState()) {
  const entry = state.handoffs?.[target];
  return entry?.closes && entry.step !== "closed" && state.workers?.[entry.to] ? entry.to : null;
}

export const unconfirmedSource = (target, state = readState()) =>
  Object.entries(state.handoffs ?? {}).find(([, entry]) => entry.to === target && entry.step === "starting")?.[0] ?? null;

const newFinish = (head) => ({ head, turnId: null, step: null, tries: {}, actions: 0, parked: null });

/** What `finish` did for a worker. Its tries and its parking hold for one commit; only `actions` outlives it. */
export function readFinish(target, head, state = readState()) {
  const saved = state.finishes?.[target];
  return saved?.head === head ? saved : { ...newFinish(head), actions: saved?.actions ?? 0 };
}

export const quotaWait = (wait, turnId) => (wait && (turnId === null || turnId === wait.turnId) ? wait : null);

export const isAhead = (time) => Boolean(time) && Date.parse(time) > Date.now();

const DAY_MS = 86_400_000;

export function quotaWaitText({ until }) {
  if (!until) return "waiting for quota, reset time unknown";
  const [day, clock] = new Date(until).toISOString().slice(0, 16).split("T");
  return `waiting for quota until ${Date.parse(until) - Date.now() < DAY_MS ? "" : `${day} `}${clock}Z`;
}

export function saveFinish(target, head, change) {
  const releaseLock = acquireSpawnLock();
  try {
    const state = readState();
    if (!state.workers?.[target]) return null;
    const entry = change(readFinish(target, head, state));
    state.finishes = { ...state.finishes, [target]: entry ?? undefined };
    writeState(state);
    return entry;
  } finally {
    releaseLock();
  }
}

export const readLastLook = (target) => readState().looks?.[target] ?? null;

export function saveLastLook(target, look) {
  const releaseLock = acquireSpawnLock();
  try {
    const state = readState();
    if (!look && !state.looks?.[target]) return;
    state.looks = { ...state.looks, [target]: look ?? undefined };
    writeState(state);
  } finally {
    releaseLock();
  }
}

export function appendFinishLog(row) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(path.dirname(STATE), "finish.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
}

export function forgetWorker(w) {
  const state = readState();
  if (!state.workers?.[targetOf(w)]) return;
  delete state.workers[targetOf(w)];
  delete state.finishes?.[targetOf(w)];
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
