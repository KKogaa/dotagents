import fs from "node:fs";
import { INTERRUPTED, claudeDialog } from "./claude-dialog.mjs";

export * from "./claude-dialog.mjs";

const CONFIG = JSON.parse(fs.readFileSync(new URL("../../fleet-models.json", import.meta.url), "utf8"));
const WORKMUX = { gate_lines: 12, ...(CONFIG.workmux || {}) };

export const GATE = (WORKMUX.gate_patterns || []).map((p) => new RegExp(p, "i"));
export const UI_LINE = (WORKMUX.ignore_lines || []).map((p) => new RegExp(p, "i"));
const INPUT_BOX = WORKMUX.input_box
  ? { rule: new RegExp(WORKMUX.input_box.rule), prompt: new RegExp(WORKMUX.input_box.prompt) }
  : null;

// Claude Code shows suggested replies inside and under its input box.
export function aboveInputBox(lines) {
  if (!INPUT_BOX) return lines;
  const top = lines.findLastIndex((l, i) => INPUT_BOX.rule.test(l) && INPUT_BOX.prompt.test(lines[i + 1] ?? ""));
  return top < 0 ? lines : lines.slice(0, top);
}

export function outputTail(text) {
  return aboveInputBox(String(text || "").split("\n").map((l) => l.trim()))
    .filter((l) => l && !UI_LINE.some((re) => re.test(l)) &&
      !/^(?:●\s*Asked user\b|└\s*)/i.test(l)).slice(-WORKMUX.gate_lines);
}

const SUBAGENT_WAIT = (WORKMUX.subagent_wait?.patterns || []).map((p) => new RegExp(p, "i"));

export function awaitsSubagent(text) {
  const last = outputTail(text).join(" ").split(/(?<=[.!?])\s+/).at(-1) || "";
  return SUBAGENT_WAIT.some((re) => re.test(last));
}

// A question in plain text ends a turn as "done", and agy has no waiting status.
export function asksHuman(text) {
  const last = outputTail(text).at(-1) || "";
  return /\?\s*$/.test(last) && GATE.some((re) => re.test(last));
}

export function isRunningFooter(text) {
  const tail = String(text || "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-5);
  return tail.some((l) => /(?:[✻✽✶✳✢◉⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏*]\s*)?(?:running|working)\b.*(?:ctrl\+c interrupt|esc to interrupt)/i.test(l) ||
    /^(?:[✻✽✶✳✢◉⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏*]\s*)?(?:running|working)$/i.test(l));
}

// agy's permission dialogs have no "enter to select" hint.
export function openAgyDialog(text) {
  const lines = String(text || "").split("\n").map((l) => l.replace(/^[\s│┃|]+|[\s│┃|]+$/g, ""))
    .filter((l) => l && !/^[─━╭╰╮╯]+$/.test(l));
  const question = lines.findLastIndex((l) =>
    /^(?:allow access to this (?:file|url)|allow calling this tool|run this command)\?$/i.test(l));
  if (question < 0) return false;
  const options = lines.slice(question + 1);
  const last = options.findLastIndex((l) => /^(?:[>❯]\s*)?\d+[.)]\s+\S/.test(l));
  return options.some((l) => /^[>❯]\s*\d+[.)]\s+(?:yes|no|allow|deny)\b/i.test(l)) &&
    options.length - 1 - last <= 3 && !options.some((l) => /for shortcuts/i.test(l));
}

const FINAL_REPORT = /^(?:[●⏺•✦]\s*)?(?:\*\*)?Final report:/;
const NEXT_TURN = /^(?:[●⏺]|[>❯]\s)/;
const AGY_BG_LINE = /^[●⏺•]\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s+.*\brunning\s*$/i;
const AGY_BG_FOOTER = /\b[1-9]\d*\s+task(?:\(s\)|s)?\b/i;

// agy's input box can hold a "> Auto mode: ..." placeholder, which would read as a new turn.
function aboveAgyBox(lines) {
  const top = lines.findLastIndex((l, i) => l.startsWith("───") && lines[i + 1]?.startsWith(">") && lines[i + 2]?.startsWith("───"));
  return top < 0 ? lines : lines.slice(0, top);
}

function agyFooterLines(lines) {
  const top = lines.findLastIndex((l, i) => l.startsWith("───") && lines[i + 1]?.startsWith(">") && lines[i + 2]?.startsWith("───"));
  if (top >= 0) return lines.slice(top + 3).filter(Boolean);
  return lines.filter(Boolean).slice(-5);
}

export function agyBackgroundTask(text, harness) {
  if (harness !== "agy") return false;
  const lines = String(text || "").split("\n").map((l) => l.trim());
  const body = aboveAgyBox(lines);
  const report = body.findLastIndex((l) => FINAL_REPORT.test(l));
  if (body.slice(report + 1).some((l) => AGY_BG_LINE.test(l))) return true;
  return agyFooterLines(lines).some((l) => AGY_BG_FOOTER.test(l));
}

export function finalReport(text) {
  const lines = aboveInputBox(aboveAgyBox(String(text || "").split("\n").map((l) => l.trim())));
  const report = lines.findLastIndex((l) => FINAL_REPORT.test(l));
  return report >= 0 && !lines.slice(report + 1).some((l) => NEXT_TURN.test(l));
}

const QUESTION_FORM = /copilot needs information/i;
const PERMISSION_DIALOG = /do you want to allow this|allow .+ access (?:to )?(?:this )?path|permission (?:request|required)/i;

export function permissionDialog(text) {
  const tail = aboveInputBox(String(text || "").split("\n").map((l) => l.trim()))
    .filter((l) => l && !UI_LINE.some((re) => re.test(l))).slice(-WORKMUX.gate_lines);
  return tail.some((l) => PERMISSION_DIALOG.test(l));
}

export const openClaudeDialog = (text, harness) => (harness === "claude-code" ? claudeDialog(text) : null);

// Claude Code ends a turn without a status report when a dialog is denied, so the worker still shows working.
export function interrupted(text, harness) {
  return harness === "claude-code" && outputTail(text).slice(-3).some((l) => INTERRUPTED.test(l));
}

export function openHumanPrompt(text, harness) {
  if (openClaudeDialog(text, harness) || interrupted(text, harness)) return true;
  if (isRunningFooter(text)) return false;
  if (harness === "agy" && openAgyDialog(text)) return true;
  const tail = aboveInputBox(String(text || "").split("\n").map((l) => l.trim()))
    .filter((l) => l && !UI_LINE.some((re) => re.test(l))).slice(-WORKMUX.gate_lines);
  const dialog = tail.some((l) => PERMISSION_DIALOG.test(l) || QUESTION_FORM.test(l));
  const prompt = tail.some((l) => GATE.some((re) => re.test(l)));
  const interactive = tail.some((l) => /\benter\b.*\b(?:accept|select|choose|confirm)\b|\b(?:y\/n|yes\/no)\b/i.test(l));
  const choices = tail.some((l) => /^(?:[>❯●•*]\s*)?(?:\d+[.)]\s*)?(?:allow|deny|yes|no|once|always|approve|cancel|skip|continue)\b/i.test(l));
  return interactive && (dialog || (prompt && choices));
}
