import { spawnSync as defaultSpawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatExtensions, readImageFileSize } from "../image-size.mjs";

export const name = "agy";

export const capabilities = Object.freeze({
  aspectRatios: Object.freeze(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]),
  referenceImages: true,
  outputSize: false,
  transparency: false,
  outputFormats: Object.freeze(["jpeg"]),
});

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const DEFAULT_MAX_BUFFER_BYTES = 20 * 1024 * 1024;
const SAFE_CONVERSATION_ID = /^[a-zA-Z0-9_-]+$/;

const DEFAULT_CAPACITY_RETRIES = 2;
const DEFAULT_CAPACITY_WAIT_SECONDS = 30;
const MAX_REASON_CHARS = 400;
const QUOTA_ERROR = /RESOURCE_EXHAUSTED|\b429\b|quota/i;
const CAPACITY_ERROR = /HTTP 503|UNAVAILABLE \(|no capacity available|MODEL_CAPACITY_EXHAUSTED/i;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultBrainDir() {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
}

function buildImagePrompt({ prompt, aspectRatio, references, imageName }) {
  const lines = [
    "Use the image-generator subagent to generate exactly one image and return the saved file path.",
    `ImageName: ${imageName}`,
  ];
  if (aspectRatio) lines.push(`AspectRatio: ${aspectRatio}`);
  if (references.length) {
    lines.push("ImagePaths:");
    for (const ref of references) lines.push(`- ${ref}`);
  }
  lines.push(`Prompt: ${prompt}`);
  return lines.join("\n");
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function parseConversationId(stdout) {
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const event = parseJsonLine(trimmed);
    if (event?.event === "init" && typeof event.conversation_id === "string" && SAFE_CONVERSATION_ID.test(event.conversation_id)) {
      return event.conversation_id;
    }
  }
  return null;
}

// agy can exit 0 with no image and say why only in its final text
function parseReply(stdout) {
  let response = "";
  let streamed = "";
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const event = parseJsonLine(line.trim());
    if (event?.event === "result") {
      response = [event.result?.error, event.result?.response].filter((part) => typeof part === "string").join(" ");
    } else if (event?.event === "step_update") {
      const step = event.step_update || event;
      if (step.step_type === "agent_response" && typeof step.text_delta === "string") streamed += step.text_delta;
    }
  }
  return (response.trim() || streamed).replace(/\s+/g, " ").trim();
}

// keeps the part that names the error when the reply is long
function excerpt(reason) {
  const at = Math.max(reason.search(QUOTA_ERROR), reason.search(CAPACITY_ERROR));
  const start = Math.max(0, Math.min(at - 100, reason.length - MAX_REASON_CHARS));
  return reason.slice(start, start + MAX_REASON_CHARS);
}

function isCapacityError(reason) {
  return !QUOTA_ERROR.test(reason) && CAPACITY_ERROR.test(reason);
}

function findGeneratedImages(conversationDir) {
  if (!fs.existsSync(conversationDir)) return [];
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        found.push({ path: full, mtimeMs: fs.statSync(full).mtimeMs });
      }
    }
  };
  walk(conversationDir);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

// one agy run: { sourcePath, conversationId }, or { failure, reason } when it gave no image
function runAgy({ spawnSync, command, args, maxBuffer, brainDir }) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer });

  if (result.error) {
    throw new Error(`agy provider failed to launch "${command}": ${result.error.message}`);
  }
  if (result.status !== 0) {
    const reason = parseReply(result.stdout) || String(result.stderr || result.stdout || "").trim();
    return { failure: `agy provider exited with status ${result.status}`, reason };
  }

  const conversationId = parseConversationId(result.stdout);
  if (!conversationId) {
    throw new Error("agy provider did not emit a conversation_id in the stream-json init event");
  }

  const conversationDir = path.join(brainDir, conversationId);
  const images = findGeneratedImages(conversationDir);
  if (!images.length) {
    return { failure: `agy provider produced no image files in ${conversationDir}`, reason: parseReply(result.stdout) };
  }
  return { sourcePath: images[0].path, conversationId };
}

function runWithCapacityRetries(run, { retries, waitSeconds, sleep }) {
  for (let attempt = 1; ; attempt++) {
    const outcome = run();
    if (!outcome.failure) return outcome;
    const capacity = isCapacityError(outcome.reason);
    if (capacity && attempt <= retries) {
      sleep(waitSeconds * 1000);
      continue;
    }
    const prefix = capacity ? `capacity error after ${attempt} tries: ` : "";
    const detail = outcome.reason ? `: ${excerpt(outcome.reason)}` : "";
    throw new Error(`${prefix}${outcome.failure}${detail}`);
  }
}

export function generate({ prompt, aspectRatio, references = [], outputPath, overwrite = false, config = {}, deps = {} }) {
  const spawnSync = deps.spawnSync || defaultSpawnSync;
  const brainDir = deps.brainDir || config.brain_dir || defaultBrainDir();
  const command = config.command || "agy";
  const imageName = path.basename(outputPath, path.extname(outputPath)).replace(/[^a-zA-Z0-9_-]/g, "_") || "asset";
  const resolvedRefs = references.map((ref) => path.resolve(ref));
  const fullPrompt = buildImagePrompt({ prompt, aspectRatio, references: resolvedRefs, imageName });

  const run = () =>
    runAgy({
      spawnSync,
      command,
      args: ["-p", fullPrompt, "--output-format", "stream-json"],
      maxBuffer: config.max_buffer_bytes || DEFAULT_MAX_BUFFER_BYTES,
      brainDir,
    });
  const { sourcePath, conversationId } = runWithCapacityRetries(run, {
    retries: config.capacity_retries ?? DEFAULT_CAPACITY_RETRIES,
    waitSeconds: config.capacity_wait_seconds ?? DEFAULT_CAPACITY_WAIT_SECONDS,
    sleep: deps.sleep || sleepSync,
  });

  const size = readImageFileSize(sourcePath);
  if (!size) {
    throw new Error(`could not read image dimensions from ${sourcePath}`);
  }

  if (!formatExtensions(size.format).includes(path.extname(outputPath).toLowerCase())) {
    throw new Error(`agy returned ${size.format} data, which "${outputPath}" does not name; the image is at ${sourcePath}`);
  }

  const targetPath = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(sourcePath, targetPath, overwrite ? 0 : fs.constants.COPYFILE_EXCL);

  return {
    provider: name,
    path: targetPath,
    sourcePath,
    width: size.width,
    height: size.height,
    format: size.format,
    prompt,
    aspectRatio: aspectRatio || null,
    references: resolvedRefs,
    conversationId,
  };
}
