import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "fleet-models.json"), "utf8"));

export const TERMINAL = { capture_lines: 80, gate_lines: 12, ...(CONFIG.workmux || {}) };
