// What `dotagents doctor` says about finishing on this machine. Reads only: the owner turns finishing on
// in the fleet-models override file and in workmux's global config, and this never edits either.
import fs from "node:fs";
import path from "node:path";
import * as workmux from "./workmux.mjs";

const MODES = ["off", "dry-run", "on"];
const WORKMUX_CONFIG = "~/.config/workmux/config.yaml";
const HOOK = "fleet-worker finish --hook";
const HOOK_BLOCK = `on_turn_end:\n  command: "~/.aiglobal/bin/${HOOK}"`;
export const INSTALL_WORKMUX = "cargo install --git https://github.com/KKogaa/workmux --locked";

const result = (level, message) => ({ level, message });

/** What the installed dotagents and workmux can do, and whether finishing is configured. */
export function readFinishFacts({ installed, workmuxVersion }) {
  return {
    installed,
    dotagents: fs.existsSync(path.join(installed, "bin", "lib", "finish.mjs")),
    workmux: workmuxVersion && {
      version: workmuxVersion,
      turnEnd: workmux.turnEndStatus(),
      denyCheck: workmux.supportsDenyCheck(),
    },
  };
}

/** finish.mode and finish.rotate. Off is a choice, not a failure. */
function settingCheck(name, value, overlayPath, does) {
  if (!MODES.includes(value)) return result("fail", `finish.${name} "${value}" is not off, dry-run or on: fix it in ${overlayPath}`);
  if (value === "on") return result("ok", `finish.${name} is on: ${does}`);
  const state = value === "off" ? "off" : "dry-run (only logs)";
  return result("skip", `finish.${name} is ${state}. To turn it on, add {"finish": {"${name}": "on"}} to ${overlayPath}`);
}

function hookCheck({ command, enabled }, mode) {
  // with finishing off nothing is missing yet, so it is only said
  const level = mode === "off" ? "skip" : "warn";
  if (!command) return result(level, `workmux on_turn_end is not set, so no turn end runs finish. Add to ${WORKMUX_CONFIG}:\n${HOOK_BLOCK}`);
  if (!command.includes(HOOK)) return result(level, `workmux on_turn_end runs another command (${command}). Set it in ${WORKMUX_CONFIG}:\n${HOOK_BLOCK}`);
  if (!enabled) return result(level, `workmux on_turn_end is turned off: set on_turn_end.enabled: true in ${WORKMUX_CONFIG}`);
  return result("ok", `workmux on_turn_end runs ${command}`);
}

function workmuxChecks(wm, mode) {
  if (!wm) return [result(mode === "off" ? "skip" : "warn", `finishing needs workmux, which is not installed: ${INSTALL_WORKMUX}`)];
  const older = (command) => result("warn", `workmux ${wm.version} has no \`${command}\` command, which finishing needs: ${INSTALL_WORKMUX}`);
  return [
    wm.turnEnd ? hookCheck(wm.turnEnd, mode) : older("turn-end"),
    wm.denyCheck ? result("ok", "workmux can check a command against the deny rules (codemaxxing check)") : older("codemaxxing check"),
  ];
}

/** `finish` is that block of the merged fleet config. */
export function finishChecks(facts, finish, overlayPath) {
  return [
    facts.dotagents
      ? result("ok", `dotagents in ${facts.installed} has fleet-worker finish`)
      : result("warn", `dotagents in ${facts.installed} is too old to finish workers: git -C ${facts.installed} pull, then bin/dotagents setup`),
    settingCheck("mode", finish?.mode, overlayPath, "the turn-end hook and the sweep take steps"),
    settingCheck("rotate", finish?.rotate, overlayPath, "a worker at a usage limit is rotated or waits"),
    ...workmuxChecks(facts.workmux, finish?.mode),
  ];
}
