import path from "node:path";
import { die, parseArgs, printHelp, setProgram } from "./cli.mjs";
import { syncRecentBoards } from "./board-sync.mjs";
import { ROOT } from "./config.mjs";
import { finishCmd } from "./finish.mjs";
import {
  answerCmd, autonomyCmd, cleanup, holdCmd, listCmd, releaseCmd, notifyCmd, sendCmd, spawnCmd, waitFor,
} from "./runtime.mjs";
import { noticesCmd } from "./notices-deliver.mjs";
import { handoff } from "./rotate.mjs";

setProgram("fleet-worker");
const { pos, opts } = parseArgs(process.argv.slice(2));
const cmd = pos.shift();
const commands = {
  spawn: () => spawnCmd(pos[0] || die("spawn needs a role or agent name"), pos[1], opts),
  wait: () => waitFor(pos[0] || die("wait needs a worker name"), opts),
  send: () => sendCmd(pos[0] || die("send needs a worker name"), pos[1], opts),
  approve: () => answerCmd("approve", pos[0] || die("approve needs a worker name"), opts),
  deny: () => answerCmd("deny", pos[0] || die("deny needs a worker name"), opts),
  autonomy: () => autonomyCmd(opts),
  handoff: () => handoff(pos[0] || die("handoff needs a worker name"), opts),
  finish: () => finishCmd(pos[0], opts),
  cleanup: () => {
    cleanup(opts);
    if (opts.kill && !opts.self) syncRecentBoards();
  },
  notify: () => notifyCmd(pos[0] || die("notify needs a worker name"), pos[1] || die("notify needs a text")),
  notices: () => noticesCmd(opts),
  list: () => listCmd(pos[0]),
  hold: () => holdCmd(pos[0] || die("hold needs a PR number"), opts),
  release: () => releaseCmd(pos[0] || die("release needs a PR number or a branch"), opts),
};
if (!commands[cmd] || opts.help) {
  printHelp(path.join(ROOT, "bin", "fleet-worker"));
  process.exit(cmd && !opts.help ? 1 : 0);
}
commands[cmd]();
