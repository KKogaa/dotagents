import { BASE_CONFIG_PATH, ROOT, defaultOverlayPath, loadFleetConfig } from "./config-loader.mjs";

export { BASE_CONFIG_PATH, ROOT, defaultOverlayPath, loadFleetConfig };

let loaded;
try {
  loaded = loadFleetConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

export const OVERLAY_PATH = loaded.overlay.path;
export const OVERLAY = loaded.overlay;
export const OVERLAY_APPLIED = loaded.overlay.applied;
export const CONFIG = loaded.config;
export const CONFIG_SHA256 = loaded.sha256;
export const TERMINAL = { capture_lines: 80, transcript_tail_bytes: 1048576, gate_lines: 12, ...(CONFIG.workmux || {}) };
