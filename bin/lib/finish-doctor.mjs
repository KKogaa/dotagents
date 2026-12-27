import fs from "node:fs";
import path from "node:path";
import * as workmux from "./workmux.mjs";

const MODES = ["off", "dry-run", "on"];
const WORKMUX_CONFIG = "~/.config/workmux/config.yaml";
export const HOOK = "fleet-worker finish --hook";
const HOOK_BLOCK = `on_turn_end:\n  command: "~/.aiglobal/bin/${HOOK}"`;
export const INSTALL_WORKMUX = "cargo install --git https://github.com/KKogaa/workmux --locked";

const result = (level, message) => ({ level, message });

const missingPieceLevel = (mode) => (mode === "off" ? "skip" : "warn");

export function readFinishFacts({ installed, workmuxVersion }) {
  return {
    installed,
    dotagents: fs.existsSync(path.join(installed, "bin", "lib", "finish.mjs")),
    workmux: workmuxVersion && {
      version: workmuxVersion,
      turnEnd: workmux.turnEndStatus(),
      denyCheck: workmux.supportsDenyCheck(),
      sendIfIdle: workmux.sendSupports("if-idle"),
    },
  };
}

function settingCheck(name, value, overlayPath, does) {
  if (!MODES.includes(value)) return result("fail", `finish.${name} "${value}" is not off, dry-run or on: fix it in ${overlayPath}`);
  if (value === "on") return result("ok", `finish.${name} is on: ${does}`);
  const state = value === "off" ? "off" : "dry-run (only logs)";
  return result("skip", `finish.${name} is ${state}. To turn it on, add {"finish": {"${name}": "on"}} to ${overlayPath}`);
}

function rotateCheck({ mode, rotate } = {}, overlayPath) {
  if (rotate === "on" && mode !== "on" && MODES.includes(mode)) {
    return result("warn", `finish.rotate is on but finish.mode is not, so nothing is rotated: set finish.mode to "on" in ${overlayPath}`);
  }
  return settingCheck("rotate", rotate, overlayPath, "a worker at a usage limit is rotated or waits");
}

function hookCheck({ command, enabled }, mode) {
  const level = missingPieceLevel(mode);
  if (!command) return result(level, `workmux on_turn_end is not set, so no turn end runs finish. Add to ${WORKMUX_CONFIG}:\n${HOOK_BLOCK}`);
  if (!command.includes(HOOK)) return result(level, `workmux on_turn_end runs another command (${command}). Set it in ${WORKMUX_CONFIG}:\n${HOOK_BLOCK}`);
  if (!enabled) return result(level, `workmux on_turn_end is turned off: set on_turn_end.enabled: true in ${WORKMUX_CONFIG}`);
  return result("ok", `workmux on_turn_end runs ${command}`);
}

function workmuxChecks(wm, mode) {
  if (!wm) return [result(missingPieceLevel(mode), `finishing needs workmux, which is not installed: ${INSTALL_WORKMUX}`)];
  const older = (command) => result("warn", `workmux ${wm.version} did not answer \`${command}\`, which finishing needs: run it to see why, or update with ${INSTALL_WORKMUX}`);
  return [
    wm.turnEnd ? hookCheck(wm.turnEnd, mode) : older("turn-end"),
    wm.denyCheck ? result("ok", "workmux can check a command against the deny rules (codemaxxing check)") : older("codemaxxing check"),
  ];
}

function notifyChecks({ mode, notify } = {}, wm, overlayPath) {
  if (notify === "on" && mode !== "on" && MODES.includes(mode)) {
    return [result("warn", `finish.notify is on but finish.mode is not, so a stopped worker gets no step to report: set finish.mode to "on" in ${overlayPath}`)];
  }
  const setting = settingCheck("notify", notify, overlayPath, "an orchestrator is told when a worker needs it or finishes");
  if (notify !== "on" || !wm) return [setting];
  return [
    setting,
    ...(wm.sendIfIdle ? [] : [result("warn", `workmux ${wm.version} has no \`send --if-idle\`, so no notice is sent: update with ${INSTALL_WORKMUX}`)]),
    ...(wm.turnEnd && !wm.turnEnd.orchestrators ? [result("warn", `a busy orchestrator gets its notices only from the 10-minute sweep: set on_turn_end.orchestrators: true in ${WORKMUX_CONFIG}`)] : []),
  ];
}

export function finishChecks(facts, finish, overlayPath) {
  return [
    facts.dotagents
      ? result("ok", `dotagents in ${facts.installed} has fleet-worker finish`)
      : result("warn", `dotagents in ${facts.installed} is too old to finish workers: git -C ${facts.installed} pull, then bin/dotagents setup`),
    settingCheck("mode", finish?.mode, overlayPath, "the turn-end hook and the sweep take steps"),
    rotateCheck(finish, overlayPath),
    ...workmuxChecks(facts.workmux, finish?.mode),
    ...notifyChecks(finish, facts.workmux, overlayPath),
  ];
}
