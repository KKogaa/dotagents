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
