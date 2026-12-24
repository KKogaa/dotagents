// Import this first: the code under test then sees a throwaway HOME and config dir, never this machine's.
import fs from "node:fs";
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
