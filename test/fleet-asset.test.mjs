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
    outputFormats: ["jpeg"],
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
    capabilities: { aspectRatios: ["1:1"], referenceImages: false, outputSize: true, transparency: false, outputFormats: ["png"] },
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
    capabilities: { aspectRatios: ["1:1"], referenceImages: false, outputSize: true, transparency: true, outputFormats: ["jpeg"] },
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

const reply = (text, status = "SUCCESS") =>
  [
    { event: "init", conversation_id: "no-image" },
    { event: "step_update", step_type: "agent_response", text_delta: text },
    { event: "result", result: { status, response: text } },
  ].map((event) => JSON.stringify(event)).join("\n");

const CAPACITY = "UNAVAILABLE (HTTP 503): No capacity available for model gemini-nano-banana-3 on the server";

function run(t, fakeOptions, { request = {}, config = {} } = {}) {
  const dir = tempDir(t);
  const brainDir = path.join(dir, "brain");
  const fake = makeFakeAgy({ brainDir, ...fakeOptions });
  const waits = [];
  const generate = () =>
    generateAsset(
      { prompt: "x", outputPath: path.join(dir, "a.jpg"), ...request },
      { config, deps: { spawnSync: fake.spawnSync, brainDir, sleep: (ms) => waits.push(ms) } },
    );
  return { dir, fake, waits, generate };
}

test("a capacity error is retried with a wait, then reported with agy's reason and the tries", (t) => {
  const { config } = loadFleetConfig({ root: ROOT, overlayPath: path.join(tempDir(t), "none.json") });
  const { fake, waits, generate } = run(t, { imageBuffer: null, stdout: reply(CAPACITY) }, { config });
  assert.throws(generate, /^Error: capacity error after 3 tries: .*No capacity available for model/);
  assert.equal(fake.calls.length, 3);
  assert.deepEqual(waits, [30000, 30000]);
});

test("capacity retry count and wait come from the assets config, also on a non-zero exit", (t) => {
  const config = { assets: { providers: { agy: { capacity_retries: 1, capacity_wait_seconds: 5 } } } };
  const { fake, waits, generate } = run(t, { status: 1, stderr: CAPACITY, stdout: "" }, { config });
  assert.throws(generate, /capacity error after 2 tries: agy provider exited with status 1: UNAVAILABLE/);
  assert.equal(fake.calls.length, 2);
  assert.deepEqual(waits, [5000]);
});

test("a retry that yields an image succeeds", (t) => {
  const dir = tempDir(t);
  const brainDir = path.join(dir, "brain");
  const busy = makeFakeAgy({ brainDir, imageBuffer: null, stdout: reply(CAPACITY) });
  const ok = makeFakeAgy({ brainDir });
  let calls = 0;
  const spawnSync = (cmd, args) => (calls++ ? ok : busy).spawnSync(cmd, args);
  const result = generateAsset(
    { prompt: "x", outputPath: path.join(dir, "a.jpg") },
    { config: { assets: { providers: { agy: { capacity_retries: 1 } } } }, deps: { spawnSync, brainDir, sleep: () => {} } },
  );
  assert.equal(result.format, "jpeg");
  assert.equal(calls, 2);
});

test("quota and other errors carry agy's reason and are not retried", (t) => {
  for (const reason of ["RESOURCE_EXHAUSTED (HTTP 429): quota exceeded", "The prompt was blocked by policy"]) {
    const { fake, waits, generate } = run(t, { imageBuffer: null, stdout: reply(reason) });
    assert.throws(generate, (err) => err.message.includes(reason) && !err.message.includes("capacity error"));
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(waits, []);
  }
});

test("the reason comes from the streamed text when there is no result line", (t) => {
  const stdout = reply("Blocked by policy").split("\n").slice(0, 2).join("\n");
  assert.throws(run(t, { imageBuffer: null, stdout }).generate, /no image files in .*: Blocked by policy/);
});

test("an image file wins over an error status in the result line", (t) => {
  const { generate } = run(t, { stdout: reply(CAPACITY, "ERROR").replace("no-image", "conv-123") });
  assert.equal(generate().format, "jpeg");
});

test("an extension the provider does not write fails before generating", (t) => {
  const outputPath = path.join(tempDir(t), "a.png");
  const { fake, generate } = run(t, {}, { request: { outputPath } });
  assert.throws(generate, /writes jpeg: --output ".*a\.png" must end in \.jpg or \.jpeg/);
  assert.equal(fake.calls.length, 0);
  assert.equal(fs.existsSync(outputPath), false);
});

test("image bytes that do not match the extension are not copied", (t) => {
  const { dir, generate } = run(t, { imageBuffer: makePng(8, 8) });
  assert.throws(generate, /agy returned png data/);
  assert.equal(fs.existsSync(path.join(dir, "a.jpg")), false);
});

test("an existing destination is kept unless overwrite is asked for", (t) => {
  const dir = tempDir(t);
  const outputPath = path.join(dir, "hero.jpg");
  fs.writeFileSync(outputPath, "mine");

  const refused = run(t, {}, { request: { outputPath } });
  assert.throws(refused.generate, /already exists: pass --overwrite/);
  assert.equal(refused.fake.calls.length, 0);
  assert.equal(fs.readFileSync(outputPath, "utf8"), "mine");

  run(t, {}, { request: { outputPath, overwrite: true } }).generate();
  assert.equal(readImageSize(fs.readFileSync(outputPath)).format, "jpeg");
});

test("a 503 on stderr is seen even when stdout has a reply", (t) => {
  const config = { assets: { providers: { agy: { capacity_retries: 1 } } } };
  const { fake, generate } = run(t, { status: 1, stdout: reply("Starting up"), stderr: CAPACITY }, { config });
  assert.throws(generate, /capacity error after 2 tries: .*Starting up.*No capacity available/);
  assert.equal(fake.calls.length, 2);
});
