import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG } from "./config.mjs";

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""));
  } catch {
    return undefined;
  }
}

/** Permission modes and rule counts per harness. Never prints rule contents or secrets. */
export function permissions(opts) {
  const out = {
    harnesses: {},
    limits: [
      "workmux starts each harness with its own permission settings (below), plus the flags in worker_args for fleet workers; fleet-route never edits a harness's settings.",
      "A permission prompt shows as waiting in workmux status; agy has no waiting status, so fleet-worker wait reads its output instead.",
      "A denied tool call is final: re-run it only after the human allows it.",
    ],
  };
  const home = os.homedir();
  const claude = readJson(path.join(home, ".claude", "settings.json"))?.permissions;
  out.harnesses["claude-code"] = claude === undefined ? { rules: "none in ~/.claude/settings.json" } : {
    defaultMode: claude.defaultMode ?? "default",
    allow: (claude.allow || []).length, ask: (claude.ask || []).length, deny: (claude.deny || []).length,
  };
  const copilot = readJson(path.join(process.env.COPILOT_HOME || path.join(home, ".copilot"), "permissions-config.json"));
  const locations = Object.values(copilot?.locations || {});
  out.harnesses.copilot = copilot === undefined ? { config: "none" } : {
    locationsWithApprovals: locations.length,
    toolApprovals: locations.reduce((n, l) => n + (l.tool_approvals || []).length, 0),
  };
  const oc = ["opencode.json", "opencode.jsonc"].map((f) => readJson(path.join(home, ".config", "opencode", f))).find(Boolean);
  const ocPerm = oc?.permission;
  out.harnesses.opencode = {
    permission: ocPerm === undefined ? "unset (opencode defaults)" : typeof ocPerm === "string" ? ocPerm
      : Object.fromEntries(Object.entries(ocPerm).map(([k, v]) => [k, typeof v === "string" ? v : "rules"])),
  };
  out.harnesses.agy = {
    permission: "not read (agy keeps no permission config fleet-route can read)",
    worker_args: CONFIG.harnesses.agy?.extra_args || [],
  };
  if (opts.json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  for (const [h, v] of Object.entries(out.harnesses)) console.log(`${h}: ${JSON.stringify(v)}`);
  console.log("limits:");
  for (const l of out.limits) console.log(`  - ${l}`);
}
