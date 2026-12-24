// Keeps integration tests out. isolate.mjs refuses processes and real waits while tests run, so every
// test file has to load it first; timers and threads, which it cannot see, are refused here.
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const files = fs.readdirSync(import.meta.dirname).filter((f) => f.endsWith(".test.mjs"));
// fakes.mjs and fake-fleet.mjs load isolate.mjs themselves
const GUARD = /^import [^;]*?"\.\/(isolate|fakes|fake-fleet)\.mjs";/;
const REAL_TIME = [/\bsetTimeout\(/, /\bsetInterval\(/, /["'](node:)?timers(\/promises)?["']/, /new Worker\(/];

test("every test file loads the guard before anything else", () => {
  assert.deepEqual(files.filter((f) => !GUARD.test(fs.readFileSync(`${import.meta.dirname}/${f}`, "utf8").match(/^import .*$/m)?.[0])), []);
});

test("no test file uses a timer or a thread", () => {
  const bad = files.filter((f) => f !== "guard.test.mjs")
    .filter((f) => REAL_TIME.some((re) => re.test(fs.readFileSync(`${import.meta.dirname}/${f}`, "utf8"))));
  assert.deepEqual(bad, []);
});
