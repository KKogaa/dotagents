import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { program } from "./cli.mjs";
import { branchHasIssue } from "./git.mjs";
import { STATE } from "./state.mjs";

const FACTS = path.join(path.dirname(STATE), "run-facts.jsonl");
const RUN_EVENTS = path.join(path.dirname(path.dirname(STATE)), "workmux", "run-events.jsonl");
export const MAX_ROW_BYTES = 4096;

export const newRunId = () => `${Math.floor(Date.now() / 1000).toString(16)}-${randomBytes(8).toString("hex")}`;

export function tryAppendFact(type, runId, fields) {
  const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const row = Buffer.from(`${JSON.stringify({ schema_version: 1, run_id: runId, at, type, ...fields })}\n`);
  try {
    if (row.length > MAX_ROW_BYTES) throw new Error(`row is ${row.length} bytes, over ${MAX_ROW_BYTES}`);
    fs.mkdirSync(path.dirname(FACTS), { recursive: true, mode: 0o700 });
    fs.writeFileSync(FACTS, row, { flag: "a", mode: 0o600 });
  } catch (e) {
    console.error(`${program}: warning: run facts not written: ${e.message.replaceAll("\n", " ")}`);
  }
}

export function readLatestFacts(type) {
  const latest = new Map();
  let text;
  try {
    text = fs.readFileSync(FACTS, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return latest;
    throw e;
  }
  for (const line of text.split("\n")) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row && row.type === type && typeof row.run_id === "string") latest.set(row.run_id, row);
  }
  return latest;
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function readStatusEvents(runId) {
  const events = [];
  let text;
  try {
    text = fs.readFileSync(RUN_EVENTS, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return events;
    throw e;
  }
  for (const line of text.split("\n")) {
    if (!line) continue;
    const row = parseJsonLine(line);
    if (row && row.type === "status" && row.run_id === runId) events.push(row);
  }
  return events;
}

function readReviewFacts() {
  if (!fs.existsSync(FACTS)) return [];
  return fs.readFileSync(FACTS, "utf8").split("\n").map(parseJsonLine).filter((row) => row?.type === "review");
}

export function countFailedReviews(repo, issue, { isExempt, extraReviews }) {
  const starts = readLatestFacts("start");
  const counts = ({ run_id }) => {
    const start = starts.get(run_id);
    return start?.repo === repo && branchHasIssue(start.branch, issue) && !isExempt(start.model);
  };
  const failed = [...readReviewFacts(), ...extraReviews].filter((row) => row.verdict === "blockers" && counts(row));
  const distinctRounds = new Set(failed.map((row) => `${row.round}:${row.commit ?? row.run_id}`));
  return distinctRounds.size;
}

export function tokensForRun(runId) {
  const cost = readLatestFacts("cost").get(runId);
  if (!cost || !Array.isArray(cost.entries)) return null;
  let total = 0;
  for (const e of cost.entries) {
    total += (Number(e.input) || 0) + (Number(e.output) || 0) +
      (Number(e.cache_read) || 0) + (Number(e.cache_write) || 0);
  }
  return total;
}
