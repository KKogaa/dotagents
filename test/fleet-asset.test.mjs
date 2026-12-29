import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateAsset, listProviders } from "../bin/lib/assets.mjs";
import { capabilities as agyCapabilities, generate as agyGenerate } from "../bin/lib/asset-providers/agy.mjs";
import { readImageSize } from "../bin/lib/image-size.mjs";
import { loadFleetConfig } from "../bin/lib/config-loader.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-asset-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeJpeg(width, height) {
  const buf = Buffer.alloc(20);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4);
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3; // components
  buf[18] = 0xff;
  buf[19] = 0xd9;
  return buf;
}

function makePng(width, height) {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeFakeAgy({ brainDir, conversationId = "conv-123", imageBuffer = makeJpeg(1344, 756), filename = "hero.jpg", status = 0, stderr = "", stdout }) {
  const calls = [];
  const spawnSync = (cmd, args) => {
    calls.push({ cmd, args });
    if (status === 0 && conversationId && imageBuffer) {
      const convDir = path.join(brainDir, conversationId);
      fs.mkdirSync(convDir, { recursive: true });
      fs.writeFileSync(path.join(convDir, filename), imageBuffer);
    }
    const defaultStdout = conversationId
      ? `${JSON.stringify({ event: "init", conversation_id: conversationId })}\n`
      : "";
    return { status, stdout: stdout ?? defaultStdout, stderr };
  };
  return { spawnSync, calls };
}

test("readImageSize reads JPEG and PNG dimensions and returns null on unknown data", () => {
  assert.deepEqual(readImageSize(makeJpeg(1344, 756)), { width: 1344, height: 756, format: "jpeg" });
  assert.deepEqual(readImageSize(makePng(512, 512)), { width: 512, height: 512, format: "png" });
  assert.equal(readImageSize(Buffer.from("not an image")), null);
});

test("listProviders returns agy as default with declared capabilities", () => {
  const list = listProviders();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "agy");
  assert.equal(list[0].default, true);
  assert.deepEqual(list[0].capabilities, {
    aspectRatios: ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"],
    referenceImages: true,
    outputSize: false,
    transparency: false,
  });
});

test("provider comes from config.assets.provider and is overridable by local overlay", (t) => {
  const dir = tempDir(t);
  const overlay = path.join(dir, "fleet-models.local.json");
  fs.writeFileSync(overlay, JSON.stringify({ assets: { provider: "custom" } }));

  const loaded = loadFleetConfig({ root: ROOT, overlayPath: overlay });
  assert.equal(loaded.config.assets.provider, "custom");

  const fakeCustom = {
    name: "custom",
    capabilities: { aspectRatios: ["1:1"], referenceImages: false, outputSize: true, transparency: false },
    generate: (req) => ({ provider: "custom", path: req.outputPath, width: 100, height: 100, format: "png", prompt: req.prompt }),
  };

  const providers = { agy: { name: "agy", capabilities: agyCapabilities, generate: agyGenerate }, custom: fakeCustom };
  const list = listProviders({ config: loaded.config, providers });
  assert.equal(list.find((p) => p.name === "custom").default, true);
  assert.equal(list.find((p) => p.name === "agy").default, false);

  const res = generateAsset({ prompt: "icon", outputPath: path.join(dir, "out.png"), aspectRatio: "1:1" }, { config: loaded.config, providers });
  assert.equal(res.provider, "custom");
});

test("unknown provider fails clearly and never falls back", () => {
  let called = false;
  const fallback = {
    name: "agy",
    capabilities: agyCapabilities,
    generate: () => {
      called = true;
      throw new Error("should not be called");
    },
  };
  assert.throws(
    () => generateAsset(
      { prompt: "hero", outputPath: "/tmp/out.jpg", provider: "missing-provider" },
      { providers: { agy: fallback } },
    ),
    /unknown asset provider "missing-provider"/,
  );
  assert.equal(called, false);
});

test("unsupported options fail clearly and never fall back", () => {
  const other = {
    name: "other",
    capabilities: { aspectRatios: ["1:1"], referenceImages: false, outputSize: true, transparency: true },
    generate: () => {
      throw new Error("fallback must never be called");
    },
  };
  const providers = { agy: { name: "agy", capabilities: agyCapabilities, generate: () => { throw new Error("should not run"); } }, other };

  assert.throws(
    () => generateAsset({ prompt: "hero", outputPath: "/tmp/out.jpg", size: "1024x1024" }, { providers }),
    /does not support explicit output size/,
  );
  assert.throws(
    () => generateAsset({ prompt: "hero", outputPath: "/tmp/out.jpg", transparent: true }, { providers }),
    /does not support transparency/,
  );
  assert.throws(
    () => generateAsset({ prompt: "hero", outputPath: "/tmp/out.jpg", aspectRatio: "21:9" }, { providers }),
    /does not support aspect ratio "21:9"/,
  );
  assert.throws(
    () => generateAsset({ prompt: "hero", outputPath: "/tmp/out.jpg", provider: "other", references: ["/tmp/ref.png"] }, { providers }),
    /does not support reference images/,
  );
});

test("agy adapter invokes agy stream-json without skip-permissions, copies image, reads real size, omits model", (t) => {
  const dir = tempDir(t);
  const brainDir = path.join(dir, "brain");
  const outputPath = path.join(dir, "nested", "hero.jpg");
  const refPath = path.join(dir, "ref.png");
  fs.writeFileSync(refPath, makePng(64, 64));

  const fake = makeFakeAgy({ brainDir, conversationId: "abc-999", imageBuffer: makeJpeg(1344, 756) });
  const result = generateAsset(
    { prompt: "minimal mountain sunrise", aspectRatio: "16:9", references: [refPath], outputPath },
    { deps: { spawnSync: fake.spawnSync, brainDir } },
  );

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].cmd, "agy");
  assert.ok(fake.calls[0].args.includes("--output-format"));
  assert.ok(fake.calls[0].args.includes("stream-json"));
  assert.ok(!fake.calls[0].args.includes("--dangerously-skip-permissions"));
  assert.match(fake.calls[0].args[1], /AspectRatio: 16:9/);
  assert.match(fake.calls[0].args[1], /ImagePaths:/);
  assert.match(fake.calls[0].args[1], /minimal mountain sunrise/);

  assert.equal(result.provider, "agy");
  assert.equal(result.path, outputPath);
  assert.equal(result.width, 1344);
  assert.equal(result.height, 756);
  assert.equal(result.format, "jpeg");
  assert.equal(result.prompt, "minimal mountain sunrise");
  assert.equal(result.conversationId, "abc-999");
  assert.equal("model" in result, false);
  assert.ok(fs.existsSync(outputPath));
});

test("agy adapter fails cleanly on non-zero exit, missing conversation_id, or no generated image", (t) => {
  const dir = tempDir(t);
  const brainDir = path.join(dir, "brain");

  const failExit = makeFakeAgy({ brainDir, status: 2, stderr: "not signed in" });
  assert.throws(
    () => generateAsset({ prompt: "x", outputPath: path.join(dir, "a.jpg") }, { deps: { spawnSync: failExit.spawnSync, brainDir } }),
    /exited with status 2: not signed in/,
  );

  const noInit = makeFakeAgy({ brainDir, stdout: '{"event":"result","result":{"status":"SUCCESS"}}\n' });
  assert.throws(
    () => generateAsset({ prompt: "x", outputPath: path.join(dir, "b.jpg") }, { deps: { spawnSync: noInit.spawnSync, brainDir } }),
    /conversation_id/,
  );

  const noImg = makeFakeAgy({ brainDir, conversationId: "empty-conv", imageBuffer: null });
  assert.throws(
    () => generateAsset({ prompt: "x", outputPath: path.join(dir, "c.jpg") }, { deps: { spawnSync: noImg.spawnSync, brainDir } }),
    /produced no image files/,
  );

  const traversal = makeFakeAgy({ brainDir, stdout: '{"event":"init","conversation_id":"../../etc"}\n' });
  assert.throws(
    () => generateAsset({ prompt: "x", outputPath: path.join(dir, "d.jpg") }, { deps: { spawnSync: traversal.spawnSync, brainDir } }),
    /conversation_id/,
  );
});

test("asset-maker agent names no provider-specific commands", () => {
  const text = fs.readFileSync(path.join(ROOT, ".rulesync", "subagents", "asset-maker.md"), "utf8");
  assert.match(text, /bin\/fleet-asset/);
  assert.doesNotMatch(text, /\bagy\b/i);
  assert.doesNotMatch(text, /\bhiggsfield\b/i);
});
