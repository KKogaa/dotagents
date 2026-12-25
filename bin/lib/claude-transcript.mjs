import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TERMINAL } from "./config.mjs";

const PROJECTS = path.join(os.homedir(), ".claude", "projects");

const fileOf = (cwd, sessionId) => path.join(PROJECTS, cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);

function readTail(file) {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - TERMINAL.transcript_tail_bytes);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    return (start ? lines.slice(1) : lines).filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

const isTurn = (row) => (row?.type === "user" || row?.type === "assistant") && !row.isSidechain;

export function lastAssistantMessage(cwd, sessionId) {
  if (!cwd || !/^[\w-]+$/.test(sessionId || "")) return null;
  let turns;
  try {
    turns = readTail(fileOf(cwd, sessionId)).map((line) => JSON.parse(line)).filter(isTurn);
  } catch (e) {
    if (!(e instanceof SyntaxError) && !e.code) throw e;
    return null;
  }
  const last = turns.at(-1);
  if (last?.type !== "assistant" || !last.message?.id) return null;
  const from = turns.findLastIndex((t) => t.type !== "assistant" || t.message?.id !== last.message.id) + 1;
  return turns.slice(from).flatMap((t) => (Array.isArray(t.message.content) ? t.message.content : []))
    .filter((block) => block?.type === "text").map((block) => block.text).join("\n");
}
