import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const BASE_CONFIG_PATH = path.join(ROOT, "fleet-models.json");

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const valueType = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function defaultOverlayPath() {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg || path.join(os.homedir(), ".config");
  return path.join(base, "dotagents", "fleet-models.local.json");
}

function deepMerge(base, overlay, overlayFile, prefix = "") {
  const out = { ...base };
  for (const key of Object.keys(overlay)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${overlayFile}: forbidden key "${keyPath}"`);
    }
    const overlayVal = overlay[key];
    const hasBase = Object.hasOwn(base, key);
    const baseVal = base[key];
    if (!hasBase || baseVal === null || baseVal === undefined || overlayVal === null) {
      out[key] = isPlainObject(overlayVal) ? deepMerge({}, overlayVal, overlayFile, keyPath) : overlayVal;
      continue;
    }
    const baseIsObj = isPlainObject(baseVal);
    const overlayIsObj = isPlainObject(overlayVal);
    if (baseIsObj && overlayIsObj) {
      out[key] = deepMerge(baseVal, overlayVal, overlayFile, keyPath);
      continue;
    }
    const baseIsArr = Array.isArray(baseVal);
    const overlayIsArr = Array.isArray(overlayVal);
    if (baseIsArr && overlayIsArr) {
      out[key] = overlayVal;
      continue;
    }
    if (baseIsObj !== overlayIsObj || baseIsArr !== overlayIsArr) {
      throw new Error(`${overlayFile}: invalid type at "${keyPath}" (expected ${valueType(baseVal)}, got ${valueType(overlayVal)})`);
    }
    out[key] = overlayVal;
  }
  return out;
}

export function loadFleetConfig({ root = ROOT, overlayPath = defaultOverlayPath() } = {}) {
  const basePath = path.join(root, "fleet-models.json");
  const baseBytes = fs.readFileSync(basePath);
  const base = JSON.parse(baseBytes.toString("utf8"));
  const baseSha256 = sha256(baseBytes);

  let overlayBytes;
  try {
    overlayBytes = fs.readFileSync(overlayPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        config: base,
        overlay: { applied: false, path: overlayPath, keys: [] },
        sha256: baseSha256,
        baseSha256,
      };
    }
    throw new Error(`${overlayPath}: failed to read overlay: ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(overlayBytes.toString("utf8"));
  } catch (err) {
    throw new Error(`${overlayPath}: invalid JSON: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${overlayPath}: top-level value must be a JSON object`);
  }

  return {
    config: deepMerge(base, parsed, overlayPath),
    overlay: { applied: true, path: overlayPath, keys: Object.keys(parsed).sort() },
    sha256: sha256(Buffer.concat([baseBytes, Buffer.from("\n"), overlayBytes])),
    baseSha256,
  };
}
