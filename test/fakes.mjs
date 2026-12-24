// Stands in for every process, the clock, process.exit and the console for one test. Holds no state:
// each call starts from an empty state folder, so tests run alone and in any order.
import "./isolate.mjs";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

export const STATE_DIR = path.join(process.env.XDG_STATE_HOME, "dotagents");

class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/**
 * respond(name, args, opts) answers one child process: a string is its stdout, an object its
 * {status, stdout, stderr}, nothing means success with no output. A node script is named by its file.
 */
export function fake(t, respond = () => {}) {
  const calls = [];
  const output = [];
  const real = { spawnSync: childProcess.spawnSync, wait: Atomics.wait };
  let now = Date.now();
  childProcess.spawnSync = (cmd, args = [], opts = {}) => {
    const script = cmd === process.execPath;
    const name = path.basename(script ? args[0] : cmd, ".mjs");
    const rest = script ? args.slice(1) : args;
    calls.push({ name, args: rest, opts, line: [name, ...rest].join(" ") });
    const r = respond(name, rest, opts);
    return { status: 0, stdout: "", stderr: "", ...(typeof r === "string" ? { stdout: r } : r) };
  };
  Atomics.wait = (array, index, value, ms) => {
    now += ms;
    return "timed-out";
  };
  syncBuiltinESMExports();
  t.mock.method(Date, "now", () => now);
  t.mock.method(process, "exit", (code = 0) => { throw new Exit(code); });
  for (const method of ["log", "error"]) t.mock.method(console, method, (...a) => output.push(a.join(" ")));
  fs.rmSync(STATE_DIR, { recursive: true, force: true });
  t.after(() => {
    childProcess.spawnSync = real.spawnSync;
    Atomics.wait = real.wait;
    syncBuiltinESMExports();
  });
  return {
    calls,
    output,
    text: () => output.join("\n"),
    ran: (re) => calls.filter((c) => re.test(c.line)),
    now: () => now,
    /** The exit code the code under test asked for, 0 when it just returned. */
    exit(fn) {
      try {
        fn();
        return 0;
      } catch (e) {
        if (e instanceof Exit) return e.code;
        throw e;
      }
    },
  };
}

/** A throwaway worktree folder: enough on disk for the code to see a checkout. */
export function folder(t, prefix = "wt-") {
  const dir = fs.mkdtempSync(path.join(process.env.HOME, prefix));
  fs.mkdirSync(path.join(dir, ".git"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
