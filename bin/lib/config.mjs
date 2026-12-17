import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const models = fs.readFileSync(path.join(ROOT, "fleet-models.json"));

export const CONFIG = JSON.parse(models.toString("utf8"));

export const CONFIG_SHA256 = createHash("sha256").update(models).digest("hex");

export const TERMINAL = { capture_lines: 80, gate_lines: 12, ...(CONFIG.workmux || {}) };
