// The disk check before a spawn.
import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { diskShortage } from "../bin/lib/worker-disk.mjs";

test("the shipped minimum is 10 GB and worker temp folders are off", () => {
  const shipped = JSON.parse(fs.readFileSync(new URL("../fleet-models.json", import.meta.url), "utf8"));
  assert.deepEqual(shipped.workers, { tmp_dir: null, min_free_gb: 10 });
});

test("diskShortage checks /tmp and the temp folder's disk, and only warns when it cannot read them", (context) => {
  const gb = (free) => () => ({ bavail: free, bsize: 1e9 });
  assert.equal(diskShortage({ minGb: 10, statfs: gb(10) }), null);
  assert.equal(diskShortage({ minGb: 10, statfs: gb(3) }), "low disk space: /tmp has 3.0 GB free (minimum 10 GB)");
  assert.equal(diskShortage({ minGb: 0, statfs: gb(0) }), null);
  const asked = [];
  const statfs = (dir) => (asked.push(dir), { bavail: 1, bsize: 1e9 });
  const missing = path.join(os.tmpdir(), "fleet-absent", "deeper");
  assert.match(diskShortage({ minGb: 10, tmpDir: missing, statfs }), new RegExp(`${missing} has 1.0 GB free`));
  assert.deepEqual(asked, ["/tmp", os.tmpdir()]);
  const warned = context.mock.method(console, "error", () => {});
  assert.equal(diskShortage({ minGb: 10, statfs: () => { throw Object.assign(new Error("no"), { code: "EIO" }); } }), null);
  assert.match(warned.mock.calls[0].arguments[0], /cannot read the free space of \/tmp \(EIO\); continuing/);
});
