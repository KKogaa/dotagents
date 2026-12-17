// Appends rows to run-facts.jsonl; the contract is docs/fleet/run-data.md.
import fs from "node:fs";
import path from "node:path";
import { program } from "./cli.mjs";
import { STATE } from "./state.mjs";

const FACTS = path.join(path.dirname(STATE), "run-facts.jsonl");
const MAX_ROW_BYTES = 4096;

/** One row in a single append write. A row that can't be written is warned about, never thrown. */
export function appendFact(type, runId, fields) {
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
