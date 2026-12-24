// Only processes whose working directory is inside a removed worktree are ever stopped.
import { fake, folder } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { listProcesses, stopProcesses } from "../bin/lib/worktree-procs.mjs";

/** A fake /proc: { pid: { cwd, comm, tty } }. */
function procs(t, table) {
  const real = { readdirSync: fs.readdirSync, readFileSync: fs.readFileSync, readlinkSync: fs.readlinkSync, existsSync: fs.existsSync };
  const stat = (p) => `${p.pid} (${p.comm}) S 1 1 1 ${p.tty ?? 0} ${"0 ".repeat(14)}900 0`;
  const entry = (file) => {
    const [, pid, leaf] = /^\/proc\/(\d+)\/(\w+)$/.exec(String(file)) ?? [];
    return pid ? { p: table[pid] && { pid, comm: "node", ...table[pid] }, leaf } : null;
  };
  const gone = () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
  t.mock.method(fs, "existsSync", (p) => p === "/proc" || real.existsSync(p));
  t.mock.method(fs, "readdirSync", (p, ...a) => (p === "/proc" ? Object.keys(table) : real.readdirSync(p, ...a)));
  t.mock.method(fs, "readlinkSync", (p, ...a) => {
    const e = entry(p);
    return e ? e.p?.cwd ?? gone() : real.readlinkSync(p, ...a);
  });
  t.mock.method(fs, "readFileSync", (p, ...a) => {
    const e = entry(p);
    if (!e) return real.readFileSync(p, ...a);
    if (!e.p) return gone();
    return e.leaf === "comm" ? e.p.comm : stat(e.p);
  });
}

test("lists only what runs inside the worktree, without the spared names", (t) => {
  fake(t);
  const main = folder(t, "repo-");
  const wt = folder(t);
  procs(t, {
    101: { cwd: wt }, 102: { cwd: path.join(wt, "sub") }, 103: { cwd: `${wt}-other` }, 104: { cwd: main },
    105: { cwd: wt, comm: "shared-db" }, 106: { cwd: path.dirname(wt) },
  });
  assert.deepEqual(listProcesses(wt, main, ["shared-"]), ["101:900", "102:900"]);
});

test("a worktree that holds the main checkout is never swept", (t) => {
  fake(t);
  const wt = folder(t);
  procs(t, { 101: { cwd: wt } });
  assert.deepEqual(listProcesses(wt, wt), []);
});

test("stops the listed processes, never a reused pid or one with a terminal", (t) => {
  fake(t);
  procs(t, { 101: { cwd: "/x" }, 102: { cwd: "/x" }, 103: { cwd: "/x", tty: 5 } });
  const signals = [];
  t.mock.method(process, "kill", (pid, name) => signals.push(`${pid} ${name}`));
  stopProcesses(["101:900", "102:111", "103:900"]);
  assert.deepEqual(signals, ["101 SIGTERM", "101 SIGKILL"]);
});
