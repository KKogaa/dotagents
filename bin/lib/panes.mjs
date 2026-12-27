import { createHash } from "node:crypto";
import { INTERRUPTED, claudeDialog } from "./claude-dialog.mjs";
import { CONFIG } from "./config.mjs";

export * from "./claude-dialog.mjs";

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
  return screenLines(text)
    .filter((l) => l && !UI_LINE.some((re) => re.test(l)) &&
      !/^(?:●\s*Asked user\b|└\s*)/i.test(l)).slice(-WORKMUX.gate_lines);
}

const SUBAGENT_WAIT = (WORKMUX.subagent_wait?.patterns || []).map((p) => new RegExp(p, "i"));

const AGY_SUBAGENT_ROW = /^●\s*Agent\(.+\)\s+·\s/;

export function awaitsSubagent(text) {
  const lines = String(text || "").split("\n").map((l) => l.trim());
  if (agyFooterLines(lines).some((l) => AGY_SUBAGENT_ROW.test(l))) return true;
  const last = outputTail(text).join(" ").split(/(?<=[.!?])\s+/).at(-1) || "";
  return SUBAGENT_WAIT.some((re) => re.test(last));
}

// A question in plain text ends a turn as "done", and agy has no waiting status.
export function asksHuman(text) {
  const last = outputTail(text).at(-1) || "";
  return /\?\s*$/.test(last) && GATE.some((re) => re.test(last));
}

const AGY_RUNNING = /^(?:[●⏺•✻✽✶✳✢◉⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏*]\s*)?running command\s*(?:\.{3}|…|$)|^esc to cancel(?:\s{2,}|$)/i;

export function isRunningFooter(text) {
  const tail = String(text || "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-5);
  if (tail.some((l) => AGY_RUNNING.test(l)) && !openAgyDialog(text) && !claudeDialog(text)) return true;
  return tail.some((l) => /(?:[✻✽✶✳✢◉⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏*]\s*)?(?:running|working)\b.*(?:ctrl\+c interrupt|esc to interrupt)/i.test(l) ||
    /^(?:[✻✽✶✳✢◉⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏*]\s*)?(?:running|working)$/i.test(l));
}

const shortHash = (parts) => createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 8);
const AGY_QUESTION = /^(?:allow access to this (?:file|url)|allow calling this tool|run this command)\?$/i;
const AGY_OPTION = /^([>❯]\s*)?(\d+)[.)]\s+(.+)$/;
const YES_OPTION = /^(?:yes|allow)\b/i;
const ALWAYS_OPTION = /\balways\b/i;
const NO_OPTION = /^(?:no|deny)\b/i;

export function agyDialog(text) {
  const raw = String(text || "").split("\n").map((l) => l.replace(/^[\s│┃|]+|[\s│┃|]+$/g, ""));
  const lines = raw.filter((l) => l && !/^[─━╭╰╮╯]+$/.test(l));
  const questionIdx = lines.findLastIndex((l) => AGY_QUESTION.test(l));
  if (questionIdx < 0) return null;
  const tail = lines.slice(questionIdx + 1);
  const options = tail.map((l) => AGY_OPTION.exec(l)).filter(Boolean);
  const lastOpt = tail.findLastIndex((l) => AGY_OPTION.test(l));
  if (!options.some((o) => o[1] && /^(?:yes|no|allow|deny)\b/i.test(o[3]))) return null;
  if (tail.length - 1 - lastOpt > 3 || tail.some((l) => /for shortcuts/i.test(l))) return null;

  const rawQuestionIdx = raw.findLastIndex((l) => AGY_QUESTION.test(l));
  const topRule = raw.slice(0, rawQuestionIdx).findLastIndex((l) => /^[─━╭╰╮╯]{3,}$/.test(l));
  const headerLines = (topRule >= 0 ? raw.slice(topRule + 1, rawQuestionIdx) : raw.slice(0, rawQuestionIdx))
    .filter((l) => l && !/^[─━╭╰╮╯]+$/.test(l))
    .slice(-4);
  const [tool = "agy tool", ...rest] = headerLines;
  const detail = rest.join(" ") || tool;
  const question = lines[questionIdx];
  const yesOpt = options.find((o) => YES_OPTION.test(o[3]) && !ALWAYS_OPTION.test(o[3]))
    ?? options.find((o) => YES_OPTION.test(o[3]));
  const noOpt = options.find((o) => NO_OPTION.test(o[3]));
  const cursorOpt = options.find((o) => o[1]);
  if (!yesOpt) return null;
  return {
    harness: "agy",
    tool,
    detail,
    question,
    yes: Number(yesOpt[2]),
    no: noOpt ? Number(noOpt[2]) : null,
    cursor: cursorOpt ? Number(cursorOpt[2]) : null,
    numbered: true,
    id: shortHash([tool, detail, question]),
  };
}

// agy's permission dialogs have no "enter to select" hint.
export function openAgyDialog(text) {
  return Boolean(agyDialog(text));
}

const FINAL_REPORT = /^(?:[●⏺•✦]\s*)?(?:\*\*)?Final report:/;
const NEXT_TURN = /^(?:[●⏺]|[>❯]\s)/;
const AGY_BG_LINE = /^[●⏺•]\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s+.*\brunning\s*$/i;
const AGY_BG_FOOTER = /\b[1-9]\d*\s+task(?:\(s\)|s)?\b/i;

// agy's input box can hold a "> Auto mode: ..." placeholder, which would read as a new turn.
function agyBoxTop(lines) {
  return lines.findLastIndex((l, i) => l.startsWith("───") && lines[i + 1]?.startsWith(">") && lines[i + 2]?.startsWith("───"));
}

function aboveAgyBox(lines) {
  const top = agyBoxTop(lines);
  return top < 0 ? lines : lines.slice(0, top);
}

function agyFooterLines(lines) {
  const top = agyBoxTop(lines);
  if (top >= 0) return lines.slice(top + 3).filter(Boolean);
  return lines.filter(Boolean).slice(-5).filter((l) => /for shortcuts|·/i.test(l));
}

export function agyBackgroundTask(text, harness) {
  if (harness !== "agy") return false;
  const lines = String(text || "").split("\n").map((l) => l.trim());
  const body = aboveAgyBox(lines);
  const report = body.findLastIndex((l) => FINAL_REPORT.test(l));
  if (body.slice(report + 1).some((l) => AGY_BG_LINE.test(l))) return true;
  return agyFooterLines(lines).some((l) => AGY_BG_FOOTER.test(l));
}

export const screenLines = (text) => aboveInputBox(aboveAgyBox(String(text || "").split("\n").map((l) => l.trim())));

export const showsReportLine = (text) => screenLines(text).some((l) => FINAL_REPORT.test(l));

export function messageReportsFinished(message) {
  const lines = String(message || "").split("\n").map((l) => l.trim().replace(/^#+\s*/, "").replace(/[*_]+$/, ""));
  return lines.some((l) => FINAL_REPORT.test(l)) && !lines.some((l) => asksHuman(l));
}

export function finalReport(text) {
  const lines = screenLines(text);
  const report = lines.findLastIndex((l) => FINAL_REPORT.test(l));
  return report >= 0 && !lines.slice(report + 1).some((l) => NEXT_TURN.test(l));
}

function reportLines(text) {
  const lines = screenLines(text);
  const report = lines.findLastIndex((l) => FINAL_REPORT.test(l.replace(/^#+\s*/, "")));
  return report < 0 ? null : lines.slice(report);
}

const BLOCKED = /^(?:[-*•]\s+)?(?:\*\*)?Blocked:(?:\*\*)?\s*(\S.*)$/;
const NOT_BLOCKED = /^(?:none|nothing|no|n\/a)\W*$/i;
const NON_BLOCKING = /\bdid(?:n['’]t|\s+not)\s+(?:stop|block)\s+(?:the\s+(?:work|task|pr|fix|implementation|story)|me\s+from\s+finishing|us\s+from\s+finishing)\b/i;
const USER_PROMPT = /^[>❯]\s/;
const BLOCK_BOUNDARY = /^(?:[-*•]\s+|#+\s|[>❯●⏺▸]\s|<!--|<sub\b|NEEDS DIRECTION:|Final report:|[*_`]*[A-Z][A-Za-z0-9 /-]{0,30}[*_`]*:\s)/;

function readBlockedLine(lines, start) {
  const first = lines[start].match(BLOCKED)?.[1];
  if (!first) return null;
  const parts = [first];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || BLOCK_BOUNDARY.test(line) || NEXT_TURN.test(line)) break;
    parts.push(line);
  }
  return parts.join(" ");
}

export function blockedReason(text) {
  const lines = reportLines(text) ?? [];
  const thisTurn = lines.slice(lines.findLastIndex((l) => USER_PROMPT.test(l)) + 1);
  const reasons = thisTurn.map((_, i) => readBlockedLine(thisTurn, i)).filter(Boolean);
  return reasons.find((why) => !NOT_BLOCKED.test(why) && !NON_BLOCKING.test(why)) ?? null;
}

const QUESTION_FORM = /copilot needs information/i;
const PERMISSION_DIALOG = /do you want to allow this|allow .+ access (?:to )?(?:this )?path|permission (?:request|required)/i;

export function permissionDialog(text) {
  const tail = aboveInputBox(String(text || "").split("\n").map((l) => l.trim()))
    .filter((l) => l && !UI_LINE.some((re) => re.test(l))).slice(-WORKMUX.gate_lines);
  return tail.some((l) => PERMISSION_DIALOG.test(l));
}

const COPILOT_OPTION = /^([>❯●•*]\s*)?(?:(\d+)[.)]\s+)?(.+)$/;
const COPILOT_FOOTER = /\benter\b.*\b(?:accept|select|choose|confirm)\b|\b(?:y\/n|yes\/no)\b/i;

function parseCopilotOptions(lines) {
  const options = [];
  for (const line of lines) {
    if (COPILOT_FOOTER.test(line)) break;
    const m = COPILOT_OPTION.exec(line);
    if (!m || !m[3]) continue;
    options.push({ cursor: Boolean(m[1]), num: m[2] ? Number(m[2]) : null, label: m[3].trim() });
  }
  return options;
}

export function copilotDialog(text) {
  const tail = aboveInputBox(String(text || "").split("\n").map((l) => l.trim()))
    .filter((l) => l && !UI_LINE.some((re) => re.test(l))).slice(-WORKMUX.gate_lines);
  if (!tail.some((l) => COPILOT_FOOTER.test(l))) return null;
  const qIdx = tail.findLastIndex((l) => PERMISSION_DIALOG.test(l));
  if (qIdx < 0) return null;
  const options = parseCopilotOptions(tail.slice(qIdx + 1));
  const yesIndex = options.findIndex((o) => YES_OPTION.test(o.label) && !ALWAYS_OPTION.test(o.label));
  const resolvedYesIndex = yesIndex >= 0 ? yesIndex : options.findIndex((o) => YES_OPTION.test(o.label));
  if (resolvedYesIndex < 0) return null;
  const noIndex = options.findIndex((o) => NO_OPTION.test(o.label));
  const cursorFound = options.findIndex((o) => o.cursor);
  const cursorIndex = cursorFound >= 0 ? cursorFound : 0;
  const yesOpt = options[resolvedYesIndex];
  const noOpt = noIndex >= 0 ? options[noIndex] : null;
  const question = tail[qIdx];
  const detailLines = tail.slice(Math.max(0, qIdx - 2), qIdx).filter((l) => !QUESTION_FORM.test(l));
  const detail = detailLines.join(" ") || question;
  return {
    harness: "copilot",
    tool: "copilot permission",
    detail,
    question,
    yesIndex: resolvedYesIndex,
    noIndex: noIndex >= 0 ? noIndex : null,
    cursorIndex,
    yes: yesOpt.num ?? resolvedYesIndex + 1,
    no: noOpt ? (noOpt.num ?? noIndex + 1) : null,
    numbered: options.every((o) => o.num !== null),
    id: shortHash([question, detail]),
  };
}

export function copilotQuestionForm(text) {
  const tail = aboveInputBox(String(text || "").split("\n").map((l) => l.trim()))
    .filter((l) => l && !UI_LINE.some((re) => re.test(l))).slice(-WORKMUX.gate_lines);
  if (tail.some((l) => PERMISSION_DIALOG.test(l))) return null;
  const formIdx = tail.findLastIndex((l) => QUESTION_FORM.test(l));
  if (formIdx < 0 || !tail.some((l) => COPILOT_FOOTER.test(l))) return null;
  const after = tail.slice(formIdx + 1);
  const footerIdx = after.findIndex((l) => COPILOT_FOOTER.test(l));
  const body = footerIdx >= 0 ? after.slice(0, footerIdx) : after;
  const firstOptIdx = body.findIndex((l) => /^(?:[>❯●•*]\s*)?\d+[.)]\s+\S/.test(l));
  if (firstOptIdx < 0) return null;
  const question = body.slice(0, firstOptIdx).join(" ").trim() || tail[formIdx];
  const options = parseCopilotOptions(body.slice(firstOptIdx));
  if (!options.length) return null;
  const cursorFound = options.findIndex((o) => o.cursor);
  const cursorIndex = cursorFound >= 0 ? cursorFound : 0;
  const optionIndex = cursorIndex;
  const choiceText = options[optionIndex].label;
  return { question, optionIndex, cursorIndex, choiceText, id: shortHash([question, choiceText]) };
}

export function openAnyDialog(text, harness) {
  if (harness === "claude-code") return claudeDialog(text);
  if (harness === "agy") return agyDialog(text);
  if (harness === "copilot") return copilotDialog(text);
  return null;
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
