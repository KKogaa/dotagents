import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultOverlayPath, loadFleetConfig } from "../bin/lib/config-loader.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE_BYTES = fs.readFileSync(path.join(ROOT, "fleet-models.json"));
const BASE_SHA = createHash("sha256").update(BASE_BYTES).digest("hex");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-overlay-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeOverlay(dir, data, { useHome = false } = {}) {
  const base = useHome ? path.join(dir, "home", ".config") : path.join(dir, "xdg");
  const file = path.join(base, "dotagents", "fleet-models.local.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  return { file, base };
}

test("no overlay returns base config and sha256 unchanged", (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, "missing", "dotagents", "fleet-models.local.json");
  const loaded = loadFleetConfig({ root: ROOT, overlayPath: missing });
  assert.deepEqual(loaded.config, JSON.parse(BASE_BYTES.toString("utf8")));
  assert.equal(loaded.sha256, BASE_SHA);
  assert.equal(loaded.baseSha256, BASE_SHA);
  assert.deepEqual(loaded.overlay, { applied: false, path: missing, keys: [] });

});

test("deep merge merges objects, replaces arrays, allows null, and updates sha256", (t) => {
  const dir = tempDir(t);
  const overlay = {
    harnesses: {
      agy: { max_concurrent: 9 },
    },
    roles: {
      plan: {
        candidates: [{ harness: "claude-code", model: "sonnet", effort: "high" }],
      },
    },
    quota: {
      balance: null,
    },
  };
  const { file } = writeOverlay(dir, overlay);
  const loaded = loadFleetConfig({ root: ROOT, overlayPath: file });

  assert.equal(loaded.overlay.applied, true);
  assert.equal(loaded.overlay.path, file);
  assert.deepEqual(loaded.overlay.keys, ["harnesses", "quota", "roles"]);
  assert.equal(loaded.config.harnesses.agy.max_concurrent, 9);
  assert.equal(loaded.config.harnesses.agy.command, "agy");
  assert.deepEqual(loaded.config.roles.plan.candidates, overlay.roles.plan.candidates);
  assert.equal(loaded.config.quota.balance, null);
  assert.notEqual(loaded.sha256, BASE_SHA);
  assert.equal(loaded.baseSha256, BASE_SHA);
});

test("defaultOverlayPath uses XDG_CONFIG_HOME when set and falls back to ~/.config", () => {
  const prev = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = "/tmp/custom-xdg";
    assert.equal(defaultOverlayPath(), "/tmp/custom-xdg/dotagents/fleet-models.local.json");

    process.env.XDG_CONFIG_HOME = "   ";
    assert.equal(defaultOverlayPath(), path.join(os.homedir(), ".config", "dotagents", "fleet-models.local.json"));

    delete process.env.XDG_CONFIG_HOME;
    assert.equal(defaultOverlayPath(), path.join(os.homedir(), ".config", "dotagents", "fleet-models.local.json"));
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
  }
});

test("invalid overlays throw clear errors naming the file path", (t) => {
  const dir = tempDir(t);
  const cases = [
    ["invalid JSON", "{bad json", /invalid JSON/],
    ["non-object root", "[]", /top-level value must be a JSON object/],
    ["type mismatch", { workmux: { quota_patterns: {} } }, /workmux\.quota_patterns/],
    ["primitive type mismatch", { workmux: { command_timeout_seconds: "fast" } }, /invalid type at "workmux\.command_timeout_seconds" \(expected number, got string\)/],
    ["top-level __proto__", '{"__proto__": {}}', /forbidden key "__proto__"/],
    ["nested constructor", '{"workmux":{"constructor":{}}}', /forbidden key "workmux\.constructor"/],
  ];

  for (const [label, payload, pattern] of cases) {
    const sub = path.join(dir, label.replace(/\W+/g, "-"));
    const { file } = writeOverlay(sub, payload);
    assert.throws(
      () => loadFleetConfig({ root: ROOT, overlayPath: file }),
      (err) => err.message.includes(file) && pattern.test(err.message),
      label,
    );
  }

  const dirOverlay = path.join(dir, "is-dir", "dotagents", "fleet-models.local.json");
  fs.mkdirSync(dirOverlay, { recursive: true });
  assert.throws(
    () => loadFleetConfig({ root: ROOT, overlayPath: dirOverlay }),
    (err) => err.message.includes(dirOverlay) && /failed to read overlay/.test(err.message),
  );

});
