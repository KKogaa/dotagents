import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin");
const RUNS_WORKMUX = [/(?:spawn|exec|execFile)(?:Sync)?\(\s*["']workmux/, /["']workmux["']\s*,\s*\[/];

test("only bin/lib/workmux.mjs runs the workmux CLI", () => {
  const callers = fs.readdirSync(BIN, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((file) => RUNS_WORKMUX.some((re) => re.test(fs.readFileSync(file, "utf8"))))
    .map((file) => path.relative(BIN, file));
  assert.deepEqual(callers, [path.join("lib", "workmux.mjs")]);
});

const read = (name) => fs.readFileSync(path.join(BIN, name), "utf8");

test("the router says nothing about workmux", () => {
  for (const name of ["fleet-route", "lib/router.mjs"]) assert.doesNotMatch(read(name), /workmux/i, name);
});

test("routing and merging reach workers without importing the worker runtime or the workmux adapter", () => {
  for (const name of ["lib/router.mjs", "lib/merge.mjs"]) {
    assert.doesNotMatch(read(name), /from\s+["']\.\/(runtime|workmux)\.mjs["']/, name);
  }
});
