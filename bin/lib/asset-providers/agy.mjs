import { spawnSync as defaultSpawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readImageFileSize } from "../image-size.mjs";

export const name = "agy";

export const capabilities = Object.freeze({
  aspectRatios: Object.freeze(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]),
  referenceImages: true,
  outputSize: false,
  transparency: false,
});

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const DEFAULT_MAX_BUFFER_BYTES = 20 * 1024 * 1024;
const SAFE_CONVERSATION_ID = /^[a-zA-Z0-9_-]+$/;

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

export function generate({ prompt, aspectRatio, references = [], outputPath, config = {}, deps = {} }) {
  const spawnSync = deps.spawnSync || defaultSpawnSync;
  const brainDir = deps.brainDir || config.brain_dir || defaultBrainDir();
  const command = config.command || "agy";
  const imageName = path.basename(outputPath, path.extname(outputPath)).replace(/[^a-zA-Z0-9_-]/g, "_") || "asset";
  const resolvedRefs = references.map((ref) => path.resolve(ref));
  const fullPrompt = buildImagePrompt({ prompt, aspectRatio, references: resolvedRefs, imageName });

  const result = spawnSync(command, ["-p", fullPrompt, "--output-format", "stream-json"], {
    encoding: "utf8",
    maxBuffer: config.max_buffer_bytes || DEFAULT_MAX_BUFFER_BYTES,
  });

  if (result.error) {
    throw new Error(`agy provider failed to launch "${command}": ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim().slice(0, 400);
    throw new Error(`agy provider exited with status ${result.status}${detail ? `: ${detail}` : ""}`);
  }

  const conversationId = parseConversationId(result.stdout);
  if (!conversationId) {
    throw new Error("agy provider did not emit a conversation_id in the stream-json init event");
  }

  const conversationDir = path.join(brainDir, conversationId);
  const images = findGeneratedImages(conversationDir);
  if (!images.length) {
    throw new Error(`agy provider produced no image files in ${conversationDir}`);
  }

  const sourcePath = images[0].path;
  const size = readImageFileSize(sourcePath);
  if (!size) {
    throw new Error(`could not read image dimensions from ${sourcePath}`);
  }

  const targetPath = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(sourcePath, targetPath);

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
