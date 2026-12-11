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

function runDoctorWithFakeSystemctl({ timerExists = false, showOutput = "", extraEnv = {}, agyHooks = null } = {}) {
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

  fs.writeFileSync(path.join(bin, "workmux"), "#!/bin/sh\necho \"workmux 0.1.286\"\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "systemctl"), `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(showOutput + "\n")});\n`, { mode: 0o755 });

  fs.writeFileSync(path.join(bin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  if (agyHooks !== null) {
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(path.join(home, ".gemini", "config", "hooks.json"), agyHooks);
  }

  if (timerExists) {
    const unitDir = path.join(xdgCfg, "systemd", "user");
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, "dotagents-cleanup.timer"), "[Timer]\nOnCalendar=hourly\n");
  }

  const r = spawnSync(process.execPath, [SCRIPT, "doctor", "--json"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      XDG_CONFIG_HOME: xdgCfg,
      XDG_STATE_HOME: xdgState,
      FLEET_ROUTE_TOKTOP: "off",
      ...extraEnv,
    },
  });
  return JSON.parse(r.stdout);
}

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
