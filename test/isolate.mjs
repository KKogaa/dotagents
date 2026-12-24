// Import this first: the code under test then sees a throwaway HOME and config dir, never this machine's,
// and a test that launches a process or waits in real time fails (fakes.mjs stands in for both).
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-test-home-"));
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
});
delete process.env.TMUX;
delete process.env.TMUX_PANE;
delete process.env.FLEET_ROUTE_TOKTOP;

const refuse = (what) => (...args) => {
  // fails the file even when the code under test swallows the error
  process.exitCode = 1;
  throw new Error(`a test must not ${what}: ${String(args[0])}`);
};
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = refuse("launch a process");
}
// a wait of 0 ms, or on a value that already changed, returns at once: that one is allowed
const atomicsWait = Atomics.wait;
Atomics.wait = (array, index, value, ms) =>
  ms === 0 || Atomics.load(array, index) !== value ? atomicsWait(array, index, value, ms) : refuse("wait in real time")(ms);
syncBuiltinESMExports();
