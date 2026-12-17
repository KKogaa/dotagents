import path from "node:path";
import { die, parseArgs, printHelp, setProgram } from "./cli.mjs";
import { ROOT } from "./config.mjs";
import { merge, mergeWatch } from "./merge.mjs";

setProgram("fleet-merge");
const { pos, opts } = parseArgs(process.argv.slice(2));
if (!pos.length || opts.help) {
  printHelp(path.join(ROOT, "bin", "fleet-merge"));
  process.exit(0);
}
if (pos[0] === "merge-watch") mergeWatch(pos[1], pos[2]);
else {
  if (pos[0] === "merge") pos.shift();
  merge(pos[0] || die("merge needs a PR number or a worker name"), opts);
}
