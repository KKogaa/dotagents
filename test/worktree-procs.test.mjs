// node --test test/worktree-procs.test.mjs
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listProcesses, stopProcesses } from "../bin/lib/worktree-procs.mjs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "lib", "worktree-procs.mjs");

async function sleeper(t, cwd) {
  const child = spawn("sleep", ["30"], { cwd, detached: true, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await once(child, "spawn");
  return child;
}

test("stops what runs inside the worktree, and nothing in the main checkout", { skip: !fs.existsSync("/proc") }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wtp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, "repo");
  const worktree = path.join(root, "repo__worktrees", "w");
  for (const dir of [main, path.join(worktree, "sub")]) fs.mkdirSync(dir, { recursive: true });
  const inside = await sleeper(t, path.join(worktree, "sub"));
  const outside = await sleeper(t, main);
  assert.deepEqual(listProcesses(worktree, main, ["slee"]), [], "a spared name, such as a shared server, stays");

  assert.deepEqual(listProcesses(main, main), [], "the main checkout is never swept");
  assert.deepEqual(listProcesses(root, main), [], "nor a folder that holds it");
  const listed = spawnSync(process.execPath, [SCRIPT, "list", worktree, main], { cwd: worktree, encoding: "utf8" });
  const ids = listed.stdout.trim().split(" ");
  assert.deepEqual(ids.map((id) => Number(id.split(":")[0])), [inside.pid], "not the caller, though its cwd is inside");

  const gone = once(inside, "exit");
  fs.rmSync(worktree, { recursive: true });
  stopProcesses(ids);
  assert.equal((await gone)[1], "SIGTERM");
  assert.equal(outside.exitCode ?? outside.signalCode, null);
});
