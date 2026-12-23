import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FleetError } from "./state.mjs";
import { die, program } from "./cli.mjs";
import { CONFIG } from "./config.mjs";

const BYTES_PER_GB = 1e9;
const SYSTEM_TMP = "/tmp";

export function workerTmpRoot(setting = CONFIG.workers?.tmp_dir) {
  if (!setting) return null;
  const dir = typeof setting === "string" ? setting.replace(/^~(?=\/|$)/, os.homedir()) : "";
  if (!path.isAbsolute(dir)) die("workers.tmp_dir must be an absolute path or start with ~/");
  return dir;
}

const nearestExisting = (dir) => (fs.existsSync(dir) || dir === path.dirname(dir) ? dir : nearestExisting(path.dirname(dir)));

function lowSpace(dir, minGb, statfs) {
  try {
    const { bavail, bsize } = statfs(nearestExisting(dir));
    const freeGb = (bavail * bsize) / BYTES_PER_GB;
    return freeGb < minGb ? `low disk space: ${dir} has ${freeGb.toFixed(1)} GB free (minimum ${minGb} GB)` : null;
  } catch (e) {
    console.error(`${program}: warning: cannot read the free space of ${dir} (${e.code || e.message}); continuing`);
    return null;
  }
}

export function diskShortage({ minGb = CONFIG.workers?.min_free_gb ?? 0, tmpDir = CONFIG.workers?.tmp_dir, statfs = fs.statfsSync } = {}) {
  if (typeof minGb !== "number" || !(minGb >= 0)) die("workers.min_free_gb must be a number, 0 or more");
  const dirs = [...new Set([SYSTEM_TMP, workerTmpRoot(tmpDir)].filter(Boolean))];
  return dirs.map((dir) => lowSpace(dir, minGb, statfs)).filter(Boolean).join("; ") || null;
}

export function makeWorkerTmp() {
  const root = workerTmpRoot();
  if (!root) return null;
  try {
    fs.mkdirSync(root, { recursive: true });
    // short: tests put unix sockets under TMPDIR, and their paths stop near 107 characters
    return fs.mkdtempSync(path.join(root, "w-"));
  } catch (e) {
    throw new FleetError(`cannot create a worker temp folder in ${root}: ${e.message}`);
  }
}

export function removeWorkerTmp(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    console.error(`${program}: warning: could not remove the worker temp folder ${dir}: ${e.message}`);
  }
}
