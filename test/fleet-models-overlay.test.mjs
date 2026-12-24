import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultOverlayPath, loadFleetConfig } from "../bin/lib/config-loader.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE_BYTES = fs.readFileSync(path.join(ROOT, "fleet-models.json"));
const BASE_SHA = createHash("sha256").update(BASE_BYTES).digest("hex");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-overlay-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeOverlay(dir, data, { useHome = false } = {}) {
  const base = useHome ? path.join(dir, "home", ".config") : path.join(dir, "xdg");
  const file = path.join(base, "dotagents", "fleet-models.local.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  return { file, base };
}

function runNode(args, env) {
  return spawnSync(process.execPath, args, { env, encoding: "utf8", cwd: ROOT });
}

function baseEnv(dir, { xdg, home } = {}) {
  // `pick` needs an installed harness: a fake one, and none of this machine's tools
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home ?? path.join(dir, "home"),
    XDG_STATE_HOME: path.join(dir, "state"),
    FLEET_ROUTE_TOKTOP: "off",
  };
  if (xdg !== undefined) env.XDG_CONFIG_HOME = xdg;
  return env;
}

test("no overlay returns base config and sha256 unchanged", (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, "missing", "dotagents", "fleet-models.local.json");
  const loaded = loadFleetConfig({ root: ROOT, overlayPath: missing });
  assert.deepEqual(loaded.config, JSON.parse(BASE_BYTES.toString("utf8")));
  assert.equal(loaded.sha256, BASE_SHA);
  assert.equal(loaded.baseSha256, BASE_SHA);
  assert.deepEqual(loaded.overlay, { applied: false, path: missing, keys: [] });

  const env = baseEnv(dir, { xdg: path.join(dir, "missing") });
  const pick = runNode([path.join(ROOT, "bin", "fleet-route"), "pick", "plan", "--json", "--no-sync"], env);
  assert.equal(pick.status, 0, pick.stderr);
  assert.equal("overlay" in JSON.parse(pick.stdout), false);

  const usage = runNode([path.join(ROOT, "bin", "fleet-route"), "usage"], env);
  assert.equal(usage.status, 0, usage.stderr);
  assert.doesNotMatch(usage.stdout, /^overlay:/m);
});

test("deep merge merges objects, replaces arrays, allows null, and updates sha256", (t) => {
  const dir = tempDir(t);
  const overlay = {
    harnesses: {
      agy: { max_concurrent: 9 },
    },
    roles: {
      plan: {
        candidates: [{ harness: "claude-code", model: "sonnet", effort: "high" }],
      },
    },
    quota: {
      balance: null,
    },
  };
  const { file } = writeOverlay(dir, overlay);
  const loaded = loadFleetConfig({ root: ROOT, overlayPath: file });

  assert.equal(loaded.overlay.applied, true);
  assert.equal(loaded.overlay.path, file);
  assert.deepEqual(loaded.overlay.keys, ["harnesses", "quota", "roles"]);
  assert.equal(loaded.config.harnesses.agy.max_concurrent, 9);
  assert.equal(loaded.config.harnesses.agy.command, "agy");
  assert.deepEqual(loaded.config.roles.plan.candidates, overlay.roles.plan.candidates);
  assert.equal(loaded.config.quota.balance, null);
  assert.notEqual(loaded.sha256, BASE_SHA);
  assert.equal(loaded.baseSha256, BASE_SHA);
});

test("defaultOverlayPath uses XDG_CONFIG_HOME when set and falls back to ~/.config", () => {
  const prev = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = "/tmp/custom-xdg";
    assert.equal(defaultOverlayPath(), "/tmp/custom-xdg/dotagents/fleet-models.local.json");

    process.env.XDG_CONFIG_HOME = "   ";
    assert.equal(defaultOverlayPath(), path.join(os.homedir(), ".config", "dotagents", "fleet-models.local.json"));

    delete process.env.XDG_CONFIG_HOME;
    assert.equal(defaultOverlayPath(), path.join(os.homedir(), ".config", "dotagents", "fleet-models.local.json"));
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
  }
});

test("pick --json and usage report overlay when applied without altering agent-cmd or usage --json", (t) => {
  const dir = tempDir(t);
  const { file, base } = writeOverlay(dir, {
    roles: {
      plan: {
        candidates: [{ harness: "claude-code", model: "sonnet" }],
      },
    },
    workmux: {
      gate_patterns: ["custom-gate-token"],
      command_timeout_seconds: 123,
    },
  });
  const env = baseEnv(dir, { xdg: base });

  const pickJson = runNode([path.join(ROOT, "bin", "fleet-route"), "pick", "plan", "--json", "--no-sync"], env);
  assert.equal(pickJson.status, 0, pickJson.stderr);
  const picked = JSON.parse(pickJson.stdout);
  assert.deepEqual(picked.overlay, { applied: true, path: file, keys: ["roles", "workmux"] });

  const agentCmd = runNode([path.join(ROOT, "bin", "fleet-route"), "pick", "plan", "--agent-cmd", "--no-sync"], env);
  assert.equal(agentCmd.status, 0, agentCmd.stderr);
  assert.doesNotMatch(agentCmd.stdout, /overlay/);
  assert.match(agentCmd.stdout.trim(), /claude/);

  const usageText = runNode([path.join(ROOT, "bin", "fleet-route"), "usage"], env);
  assert.equal(usageText.status, 0, usageText.stderr);
  assert.equal(usageText.stdout.split("\n")[0], `overlay: ${file} (keys: roles, workmux)`);

  const usageJson = runNode([path.join(ROOT, "bin", "fleet-route"), "usage", "--json"], env);
  assert.equal(usageJson.status, 0, usageJson.stderr);
  const usageMap = JSON.parse(usageJson.stdout);
  assert.equal("overlay" in usageMap, false);
  assert.ok("agy" in usageMap);

  const panesCheck = runNode([
    "-e",
    `import("./bin/lib/panes.mjs").then((m) => console.log(JSON.stringify(m.GATE.map((r) => r.source))))`,
  ], env);
  assert.equal(panesCheck.status, 0, panesCheck.stderr);
  assert.deepEqual(JSON.parse(panesCheck.stdout), ["custom-gate-token"]);

  const workmuxCheck = runNode([
    "-e",
    `import("./bin/lib/workmux.mjs").then((m) => { const r = m.run(["--version"]); console.log(JSON.stringify({ code: r.code })); })`,
  ], env);
  assert.equal(workmuxCheck.status, 0, workmuxCheck.stderr);

  const homeDir = path.join(dir, "home");
  const homeOverlay = writeOverlay(dir, { workmux: { gate_patterns: ["from-home"] } }, { useHome: true });
  const homeEnv = baseEnv(dir, { home: homeDir });
  const homePanes = runNode([
    "-e",
    `import("./bin/lib/panes.mjs").then((m) => console.log(JSON.stringify(m.GATE.map((r) => r.source))))`,
  ], homeEnv);
  assert.equal(homePanes.status, 0, homePanes.stderr);
  assert.deepEqual(JSON.parse(homePanes.stdout), ["from-home"]);
  assert.ok(fs.existsSync(homeOverlay.file));
});

test("invalid overlays throw clear errors naming the file path and doctor reports fail", (t) => {
  const dir = tempDir(t);
  const cases = [
    ["invalid JSON", "{bad json", /invalid JSON/],
    ["non-object root", "[]", /top-level value must be a JSON object/],
    ["type mismatch", { workmux: { quota_patterns: {} } }, /workmux\.quota_patterns/],
    ["primitive type mismatch", { workmux: { command_timeout_seconds: "fast" } }, /invalid type at "workmux\.command_timeout_seconds" \(expected number, got string\)/],
    ["top-level __proto__", '{"__proto__": {}}', /forbidden key "__proto__"/],
    ["nested constructor", '{"workmux":{"constructor":{}}}', /forbidden key "workmux\.constructor"/],
  ];

  for (const [label, payload, pattern] of cases) {
    const sub = path.join(dir, label.replace(/\W+/g, "-"));
    const { file, base } = writeOverlay(sub, payload);
    assert.throws(
      () => loadFleetConfig({ root: ROOT, overlayPath: file }),
      (err) => err.message.includes(file) && pattern.test(err.message),
      label,
    );

    const route = runNode([path.join(ROOT, "bin", "fleet-route"), "pick", "plan", "--no-sync"], baseEnv(sub, { xdg: base }));
    assert.equal(route.status, 1, label);
    assert.ok(route.stderr.includes(file), `${label}: stderr should include ${file}`);
    assert.match(route.stderr, pattern, label);
  }

  const dirOverlay = path.join(dir, "is-dir", "dotagents", "fleet-models.local.json");
  fs.mkdirSync(dirOverlay, { recursive: true });
  assert.throws(
    () => loadFleetConfig({ root: ROOT, overlayPath: dirOverlay }),
    (err) => err.message.includes(dirOverlay) && /failed to read overlay/.test(err.message),
  );

  const doctor = runNode([path.join(ROOT, "bin", "dotagents"), "doctor", "--json"], baseEnv(dir, { xdg: path.join(dir, "is-dir") }));
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.results.some((r) => r.level === "fail" && r.message.includes(dirOverlay)),
    `doctor output should fail with ${dirOverlay}: ${doctor.stdout}`);
});
