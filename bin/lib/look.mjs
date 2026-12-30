import { createHash } from "node:crypto";
import { TERMINAL } from "./config.mjs";
import { UI_LINE, asksHuman, copilotQuestionForm, openAnyDialog, permissionDialog, screenLines } from "./panes.mjs";

const BULLET = String.raw`^(?:(?:[-*•●⏺✦]|#+)\s+)*`;
const MARKER = new RegExp(`${BULLET}(?:\\*\\*)?(?:Final report:(?:\\*\\*)?\\s*(?:\\*\\*)?)?NEEDS DIRECTION\\b(?!\\W*(?:none|no|n/a)\\W*$)`);
const FINAL_REPORT = new RegExp(`${BULLET}(?:\\*\\*)?Final report:`);
const PROMPT = /^[>❯]\s+(?!\d+[.)]\s)\S/;
const REPLY = /^[●⏺✦]\s/;
const TOOL_OUTPUT = /^(?:[⎿└·]|[●⏺]\s*(?:Asked user|User answered)\b)/;

const LOOK = new RegExp([
  String.raw`\bmock-?ups?\b`,
  String.raw`\b(?:which|these|those|three|two|2|3|pick an?|prefer\w*|approve\w*) (?:\w+ )?mocks?\b`,
  String.raw`\bmocks? [a-d1-9]\b`,
  String.raw`\bwireframes?\b`,
  String.raw`(?<!\b(?:api|schema|database|system|technical|software|class|module|data|by) )\bdesigns?\b(?! docs?\b)`,
  String.raw`\b(?:visual|art|style) directions?\b`,
  String.raw`\bdirections? [a-d1-9]\b`,
  String.raw`\b(?:which|what|pick an?|approve the|this|these) directions?\b`,
  String.raw`\blook and feel\b`,
  String.raw`\b(?:the|this|its|new|final|overall|visual) look\b(?! (?:at|into|for|up|through|over)\b)`,
  String.raw`\b(?:page|screen|ui|site|app|dashboard|homepage) looks?\b`,
  String.raw`\bui (?:design|look|style|options?|variants?)\b`,
  String.raw`\bcolou?rs?\b`,
  String.raw`\b(?:palettes?|typograph\w*|typefaces?|fonts?|logos?|icons?|aesthetics?|branding|themes?|styling|dark mode|light mode)\b`,
  String.raw`(?<!\b(?:folder|file|directory|repo|project|memory|code|test) )\blayouts?\b`,
  String.raw`\bvisual(?:s|ly)?\b`,
].join("|"), "i");
const LOOK_CONTEXT = /\bmock-?ups?\b|\bmocks? [a-d1-9]\b|\bwireframes?\b|\bdirections? [a-d1-9]\b|\bvisual directions?\b|\bpalettes?\b|\bdesigns\//i;
const DELIVERY = /\b(?:push|commit|merge|rebase|deploy|pull request|pr|tests?)\b/i;
const WAITS = /\b(?:wait(?:s|ing)?|awaits?|awaiting|needs?|pending)\b.*\b(?:human|you|your|their|user|approv\w+|pick|choice|decision)\b/i;
const WAITS_NOT = /\b(?:no longer|doesn['’]t|don['’]t|does not|do not|no|not|nothing|without)\s+(?:\w+\s+)?(?:needs?|wait\w*|await\w*|pending)\b|\bneeds? no\b(?=.*\bapprov)/i;

const FILE_QUESTION = /^Do you want to (?:create|overwrite|make this edit to) \S+\?$/;

const trimmed = (text) => String(text || "").split("\n").map((l) => l.trim());

function turnLines(text) {
  const lines = screenLines(text);
  const prompt = lines.findLastIndex((l) => PROMPT.test(l));
  if (prompt < 0) return lines;
  const turn = lines.slice(prompt + 1);
  return turn.slice(Math.max(0, turn.findIndex((l) => REPLY.test(l))));
}

function paragraphs(lines) {
  const found = [[]];
  for (const line of lines) {
    if (line) found.at(-1).push(line);
    else if (found.at(-1).length) found.push([]);
  }
  return found.filter((p) => p.length).map((p) => p.join(" "));
}

const questionsIn = (paragraph) => paragraph.split(/(?<=[.!?])\s+/).filter((s) => /\?["')*_`]*$/.test(s));

const ONLY_ASKS = new Set(["planner", "product-owner"]);

function askedIn(lines, agent) {
  const shown = lines.filter((l) => !TOOL_OUTPUT.test(l) && !UI_LINE.some((re) => l && re.test(l)));
  const at = shown.findLastIndex((l) => MARKER.test(l));
  if (at >= 0) {
    const later = paragraphs(shown.slice(at + 1)).flatMap(questionsIn).at(-1);
    return later ? `${shown[at]} ${later}` : shown[at];
  }
  const marker = lines.findLast((l) => MARKER.test(l));
  if (marker) return marker;
  const report = shown.findLastIndex((l) => FINAL_REPORT.test(l));
  const waits = report < 0 || ONLY_ASKS.has(agent) ? null : paragraphs(shown.slice(report)).flatMap((p) => p.split(/(?<=[.!?])\s+/))
    .find((s) => WAITS.test(s) && !WAITS_NOT.test(s) && LOOK.test(s));
  if (waits) return waits;
  const from = shown.map((l, i) => (l ? i : -1)).filter((i) => i >= 0).at(-TERMINAL.gate_lines) ?? 0;
  const tail = shown.slice(from);
  const asking = report < 0 ? paragraphs(tail) : paragraphs(tail).slice(-1);
  const questions = asking.flatMap(questionsIn);
  const context = LOOK_CONTEXT.test(tail.join(" "));
  return questions.findLast((q) => LOOK.test(q) || (context && !DELIVERY.test(q))) ?? null;
}

export const lookInMessage = (message, agent) => (message ? askedIn(trimmed(message), agent) : null);

export function lookOnScreen(text, harness, agent) {
  const dialog = openAnyDialog(text, harness);
  if (dialog) return lookInDialog(dialog, harness);
  if (permissionDialog(text)) return null;
  const form = harness === "copilot" ? copilotQuestionForm(text) : null;
  if (form && (LOOK.test(form.question) || LOOK_CONTEXT.test(trimmed(text).slice(-2 * TERMINAL.gate_lines).join(" ")))) return form.question;
  return askedIn(turnLines(text), agent);
}

export const lookInDialog = (dialog, harness) =>
  (harness === "claude-code" && dialog.command === null && dialog.file === null && LOOK.test(dialog.question) && !FILE_QUESTION.test(dialog.question)
    ? dialog.question : null);

export const asksSomething = (text, harness) => asksHuman(text) || (harness === "copilot" && Boolean(copilotQuestionForm(text)));

export const lookKey = (w, question) => createHash("sha256").update(`${w.runId ?? ""}\n${question}`).digest("hex").slice(0, 16);
