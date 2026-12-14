// Unit tests for the worker cleanup systemd user timer in bin/dotagents doctor.
// Uses a fake `workmux` and fake `systemctl` on PATH with throwaway HOME/XDG dirs.
//   node --test test/dotagents-timer.test.mjs
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "dotagents");

function fakeEnv({ showOutput = "", extraEnv = {}, agyHooks = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-timer-test-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  const xdgCfg = path.join(dir, "config");
  const xdgState = path.join(dir, "state");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(xdgCfg, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });

  const cargo = path.join(dir, "cargo", "bin");
  const tmuxDir = path.join(dir, "tmux", "bin");
  fs.mkdirSync(cargo, { recursive: true });
  fs.mkdirSync(tmuxDir, { recursive: true });
  fs.writeFileSync(path.join(cargo, "workmux"), "#!/bin/sh\necho \"workmux 0.1.286\"\n", { mode: 0o755 });
  fs.symlinkSync(path.join(cargo, "workmux"), path.join(bin, "workmux"));
  fs.writeFileSync(path.join(tmuxDir, "tmux"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const systemctlLog = path.join(dir, "systemctl.log");
  fs.writeFileSync(path.join(bin, "systemctl"), `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(systemctlLog)}, process.argv.slice(2).join(" ") + "\\n");
process.stdout.write(${JSON.stringify(showOutput + "\n")});
`, { mode: 0o755 });

  fs.writeFileSync(path.join(bin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  if (agyHooks !== null) {
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(path.join(home, ".gemini", "config", "hooks.json"), agyHooks);
  }

  const env = {
    ...process.env,
    PATH: `${bin}:${tmuxDir}:${process.env.PATH}`,
    HOME: home,
    XDG_CONFIG_HOME: xdgCfg,
    XDG_STATE_HOME: xdgState,
    FLEET_ROUTE_TOKTOP: "off",
    GH_TOKEN: "test-token",
    ...extraEnv,
  };
  return { env, cargo, tmuxDir, systemctlLog, unitDir: path.join(xdgCfg, "systemd", "user") };
}

function doctor(env) {
  const r = spawnSync(process.execPath, [SCRIPT, "doctor", "--json"], { encoding: "utf8", env });
  return JSON.parse(r.stdout);
}

function installTimer(env) {
  const code = `import { installCleanupTimer } from ${JSON.stringify(SCRIPT)}; installCleanupTimer({});`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function runDoctorWithFakeSystemctl({ timerExists = false, ...opts } = {}) {
  const fake = fakeEnv(opts);
  if (timerExists) installTimer(fake.env);
  return doctor(fake.env);
}

const timerResult = (res) => res.results.find((r) => r.message.includes("worker cleanup timer"));

test("dotagents doctor reports missing, opted-out, and active worker cleanup timer on Linux", { skip: process.platform !== "linux" }, () => {
  const missing = runDoctorWithFakeSystemctl({ timerExists: false });
  const missMsg = missing.results.find((r) => r.message.includes("worker cleanup timer"));
  assert.equal(missMsg?.level, "warn");
  assert.match(missMsg?.message, /not installed/);

  const optedOut = runDoctorWithFakeSystemctl({ timerExists: false, extraEnv: { DOTAGENTS_NO_CLEANUP_TIMER: "1" } });
  const skipMsg = optedOut.results.find((r) => r.message.includes("worker cleanup timer"));
  assert.equal(skipMsg?.level, "skip");
  assert.match(skipMsg?.message, /disabled/);

  const active = runDoctorWithFakeSystemctl({
    timerExists: true,
    showOutput: "active\nenabled\nSun 2026-12-06 23:00:00 -05",
  });
  const okMsg = active.results.find((r) => r.message.includes("worker cleanup timer"));
  assert.equal(okMsg?.level, "ok");
  assert.match(okMsg?.message, /installed \(active, last ran Sun 2026-12-06 23:00:00 -05\)/);
});

test("dotagents doctor reports worker compaction configuration for every harness", () => {
  const { env } = fakeEnv();
  const result = doctor(env);
  const entries = result.results.filter((entry) => entry.message.startsWith("worker compaction "));
  assert.deepEqual(entries.map((entry) => entry.message.match(/^worker compaction ([^:]+):/)?.[1]),
    ["claude-code", "agy", "copilot", "opencode"]);
  assert.ok(entries.every((entry) => entry.level === "ok"));
  assert.match(entries.find((entry) => entry.message.includes("claude-code")).message, /200k/);
  assert.match(entries.find((entry) => entry.message.includes("opencode")).message, /150k/);
});

test("dotagents doctor checks workmux, tmux and workmux's status hooks per installed harness", () => {
  const without = runDoctorWithFakeSystemctl();
  const find = (res, text) => res.results.find((r) => r.message.includes(text));
  assert.equal(find(without, "workmux 0.1.286")?.level, "ok");
  assert.ok(find(without, "tmux"));
  const missing = find(without, "workmux status hooks for agy");
  assert.equal(missing?.level, "warn");
  assert.match(missing.message, /workmux setup --hooks/);
  const withHooks = runDoctorWithFakeSystemctl({ agyHooks: JSON.stringify({ Stop: [{ command: "workmux set-window-status done" }] }) });
  assert.equal(find(withHooks, "workmux status hooks for agy")?.level, "ok");
});

const AO_UNIT = [
  "[Unit]",
  "Description=Clean up finished Agent Orchestrator (ao) sessions",
  "",
  "[Service]",
  "Type=oneshot",
  'Environment="PATH=/usr/local/bin:/usr/bin:/bin"',
  "ExecStart=/bin/true",
  "",
].join("\n");

test("setup rewrites a stale cleanup unit with workmux's and tmux's dirs on PATH, and doctor flags it until then", { skip: process.platform !== "linux" }, () => {
  const fake = fakeEnv({ showOutput: "active\nenabled\nn/a" });
  const service = path.join(fake.unitDir, "dotagents-cleanup.service");
  fs.mkdirSync(fake.unitDir, { recursive: true });
  fs.writeFileSync(service, AO_UNIT);
  fs.writeFileSync(path.join(fake.unitDir, "dotagents-cleanup.timer"), "[Timer]\nOnCalendar=hourly\n");

  const before = timerResult(doctor(fake.env));
  assert.equal(before?.level, "warn");
  assert.match(before.message, /stale \(dotagents-cleanup\.service, dotagents-cleanup\.timer differs/);

  assert.match(installTimer(fake.env), /wrote dotagents-cleanup\.service, dotagents-cleanup\.timer/);
  assert.match(fs.readFileSync(path.join(fake.unitDir, "dotagents-cleanup.timer"), "utf8"), /^OnCalendar=\*:0\/10$/m);
  const unit = fs.readFileSync(service, "utf8");
  assert.match(unit, /Description=Clean up finished dotagents workmux workers/);
  const unitPath = unit.match(/Environment="PATH=([^"]+)"/)[1].split(":");
  assert.ok(unitPath.includes(fake.cargo), unitPath.join(":"));
  assert.ok(unitPath.includes(fake.tmuxDir), unitPath.join(":"));
  assert.deepEqual(fs.readFileSync(fake.systemctlLog, "utf8").trim().split("\n"), [
    "--user daemon-reload",
    "--user enable --now dotagents-cleanup.timer",
  ]);
  assert.equal(timerResult(doctor(fake.env))?.level, "ok");

  fs.rmSync(fake.systemctlLog);
  assert.match(installTimer(fake.env), /units up to date/);
  assert.deepEqual(fs.readFileSync(fake.systemctlLog, "utf8").trim().split("\n"), [
    "--user enable --now dotagents-cleanup.timer",
  ]);
});
