import fs from "node:fs";
import path from "node:path";
import { program } from "./cli.mjs";
import { CONFIG } from "./config.mjs";
import { PERSONAL_OWNER } from "./git.mjs";
import { STATE } from "./state.mjs";

export const DECISIONS = path.join(path.dirname(STATE), "foreman-decisions.jsonl");
const { max_row_bytes: MAX_ROW_BYTES, max_reason_chars: MAX_REASON } = CONFIG.foreman.digest;

function proposalPrs(readFacts) {
  try {
    return new Set([...readFacts().values()].map((f) => f.pr).filter(Number.isInteger));
  } catch (e) {
    console.error(`${program}: warning: proposal facts not read: ${e.message.replaceAll("\n", " ")}`);
    return new Set();
  }
}

export function sourceOf(item) {
  if (item.startsWith("ci:")) return "ci";
  if (item.startsWith("alert:")) return "alerts";
  return "board";
}

function isFlat(windows) {
  return Object.values(windows).some((v) => v && typeof v === "object" && typeof v.baseline_pct === "number");
}

/** { "claude-code:five_hour": 41, ... } from the quota windows the cycle already computed. */
export function quotaUsed(windows) {
  if (!windows) return {};
  const byKey = isFlat(windows) ? { quota: windows } : windows;
  return Object.fromEntries(Object.entries(byKey)
    .flatMap(([key, wins]) => Object.entries(wins || {}).map(([name, w]) => [`${key}:${name}`, w?.used_pct]))
    .filter(([, pct]) => typeof pct === "number")
    .map(([k, pct]) => [k, Math.round(pct)]));
}

function outcomeRow(o, { repoSlug, proposals }) {
  const pr = Number(o.detail?.match(/^PR #(\d+) merged$/)?.[1]) || undefined;
  const prRepo = o.item.includes("#") ? o.item.split("#")[0] : repoSlug;
  const proposal = o.result === "merged" && pr && proposals.has(pr) && prRepo === `${PERSONAL_OWNER}/dotagents`;
  return { item: o.item, result: o.result, source: proposal ? "proposals" : sourceOf(o.item), ...(pr ? { pr } : {}) };
}

/**
 * One row per foreman cycle, appended to the decision log the weekly digest reads. Ids, counts and enums only.
 * A failed write warns and never changes the cycle's answer.
 */
export function appendCycle({ input, slug, answer, outcomes, parked, quota, proposed, readProposals }) {
  const proposals = proposalPrs(readProposals);
  const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const row = {
    schema_version: 1, at, type: "cycle", repo: slug, loop_id: input.loop_id ?? null, cycle: input.cycle ?? null,
    action: answer.action,
    ...(answer.item ? { item: answer.item, source: sourceOf(answer.item) } : {}),
    ...(answer.action !== "dispatch" && answer.reason ? { reason: String(answer.reason).slice(0, MAX_REASON) } : {}),
    outcomes: outcomes.map((o) => outcomeRow(o, { repoSlug: slug, proposals })),
    parked,
    ...(proposed?.filed ? { proposals_filed: proposed.filed } : {}),
    ...(proposed?.limited ? { proposer_limited: true } : {}),
    quota: quotaUsed(quota),
  };
  const line = Buffer.from(`${JSON.stringify(row)}\n`);
  try {
    if (line.length > MAX_ROW_BYTES) throw new Error(`row is ${line.length} bytes, over ${MAX_ROW_BYTES}`);
    fs.mkdirSync(path.dirname(DECISIONS), { recursive: true, mode: 0o700 });
    fs.writeFileSync(DECISIONS, line, { flag: "a", mode: 0o600 });
  } catch (e) {
    console.error(`${program}: warning: foreman decision not logged: ${e.message.replaceAll("\n", " ")}`);
  }
}

function parseRow(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function readCycles(since, until) {
  let text;
  try {
    text = fs.readFileSync(DECISIONS, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  return text.split("\n").map(parseRow).filter((row) => row?.type === "cycle" && Date.parse(row.at) >= since && Date.parse(row.at) < until);
}
