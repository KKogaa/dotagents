import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { shq } from "./cli.mjs";
import { CONFIG } from "./config.mjs";
import { STATE, FleetError, appendLedger, targetOf, waitForLock } from "./state.mjs";

export const MODES = ["off", "dry-run", "on"];

const FILE = path.join(path.dirname(STATE), "notices.json");
const HOUR_MS = 3_600_000;

const NEXT = {
  parked: ({ worker }) => `workmux capture ${shq(dataLine(worker))} -n 60, fix the cause, then fleet-worker finish ${shq(dataLine(worker))} --retry`,
  look: () => "ask the human; release the look only after their answer",
  held: () => "ask the human whether to release it",
  limit: () => "nothing; it goes on after the reset",
  finished: ({ log }) => (log ? `read the report at ${dataLine(log)}` : "its report was not saved: check its branch"),
  ready: () => "tell the human it is ready to merge",
  died: () => "fleet-worker spawn it again if still needed",
  merged: () => "go on with work that depended on it",
  closed: () => "ask the human what they want instead",
  unmerged: () => "read the reason; fix it or ask the human",
};

export const nextFor = (notice) => NEXT[notice.kind](notice);

export function notifyMode() {
  const { notify } = CONFIG.finish;
  if (!MODES.includes(notify)) throw new FleetError(`finish.notify "${notify}" is not off, dry-run or on: nothing done`);
  return notify;
}

export function dataLine(text, max = Infinity) {
  const flat = stripVTControlCharacters(String(text)).replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").replaceAll('"', "'").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const stamp = () => new Date(Date.now()).toISOString();
const ageOf = (time) => Date.now() - Date.parse(time);

function readNotices() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8")).notices;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return {};
  }
}

function writeNotices(all) {
  const keepMs = CONFIG.finish.notify_keep_days * 24 * HOUR_MS;
  const notices = Object.fromEntries(Object.entries(all).filter(([, n]) => n.status === "pending" || ageOf(n.statusAt) < keepMs));
  const temporary = `${FILE}.${randomUUID()}`;
  fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, notices }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, FILE);
}

function updateNotices(change) {
  const release = waitForLock(`${FILE}.lock`, CONFIG.finish.notify_store_lock_seconds * 1000);
  if (!release) throw new FleetError("timed out waiting for the notices lock", 3);
  try {
    const notices = readNotices();
    const changed = change(notices);
    writeNotices(notices);
    return changed;
  } finally {
    release();
  }
}

function storeNotice(w, { kind, pr = null, reason = "", log = null, key }) {
  const mode = notifyMode();
  const { orchestrator, pane } = w.parent ?? {};
  if (mode === "off" || !orchestrator) return;
  if (!Object.hasOwn(NEXT, kind)) throw new FleetError(`unknown notice kind "${kind}"`);
  const id = `${kind}:${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
  const at = stamp();
  updateNotices((notices) => {
    notices[id] ??= {
      orchestrator, pane, worker: targetOf(w), runId: w.runId ?? null, repo: w.repo, pr, kind, reason: dataLine(reason, CONFIG.finish.notify_reason_chars), log,
      at, status: mode === "on" ? "pending" : "dry-run", statusAt: at,
    };
  });
}

export function addNotice(w, notice) {
  try {
    storeNotice(w, notice);
  } catch (e) {
    console.error(`warning: notice "${notice.kind}" for ${targetOf(w)} not recorded: ${e.message}`);
  }
}

export const noticesIn = (status) => Object.entries(readNotices()).map(([key, n]) => ({ key, ...n }))
  .filter((n) => n.status === status).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

export const moveNotices = (matches, from, to, each = () => {}) => updateNotices((notices) => {
  const moved = Object.entries(notices).map(([key, n]) => ({ key, ...n })).filter((n) => n.status === from && matches(n));
  moved.forEach(({ key, ...n }) => {
    each(n);
    notices[key] = { ...n, status: to, statusAt: stamp() };
  });
  return moved;
});

export const headline = ({ worker, kind, pr }) => [dataLine(worker), kind, ...(pr ? [`PR #${pr.number}`] : [])].join(" | ");

export const moveToLedger = (matches, from, to, why) => moveNotices(matches, from, to, (n) =>
  appendLedger(n.repo, `notice for orchestrator ${n.orchestrator}, ${why}: ${headline(n)}${n.reason ? `: "${n.reason}"` : ""}`));

export function expireNotices() {
  const hours = CONFIG.finish.notify_expire_hours;
  const isOld = (n) => ageOf(n.at) > hours * HOUR_MS;
  if (noticesIn("pending").some(isOld)) moveToLedger(isOld, "pending", "ledger", `not delivered in ${hours} h`);
}
