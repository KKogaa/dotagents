import { UI_LINE } from "./panes.mjs";

const ROW = /^ {0,2}([●⏺○⎿└✗✘×⚠┃])\s*/;
const TOOL_CALL = /^ {0,2}[●⏺]\s*[\w.:-]+\(/;
const OPENCODE_BOX = /^\s*┃/;
const OPENCODE_BOX_END = /^\s*╹/;
const OPENCODE_TURN_END = /^\s*▣/;
const ERROR_ROWS = new Set(["✗", "✘", "×", "⚠", "┃"]);
const CLAUDE_ROWS = new Set(["●", "⏺", "⎿"]);
const CLAUDE_ERROR = /^(?:API Error: |You['’]ve hit your [\w -]{0,20}limit\s*(?:[·∙]|$))/i;
const ERROR_START = /^(?:(?:\w+ )?\w*error\b|execution failed|http\b|status\b|429\b|resource.?exhausted|rate.?limit|too many |concurrency|high concurrency|exceeded|you(?:['’]ve| have) hit your|(?:individual |third-party |your )?(?:quota|usage|weekly|daily|monthly|plan)\b|out of credits)/i;

const isBlank = (line) => !line.trim();

function aboveOpencodeBox(lines) {
  const bottom = lines.findLastIndex((l) => OPENCODE_BOX_END.test(l));
  if (bottom < 0) return lines;
  return lines.slice(0, lines.slice(0, bottom).findLastIndex((l) => !OPENCODE_BOX.test(l)) + 1);
}

function withoutFooter(lines) {
  const isFooter = (l) => isBlank(l) || OPENCODE_TURN_END.test(l) || UI_LINE.some((re) => re.test(l.trim()));
  return lines.slice(0, lines.findLastIndex((l) => !isFooter(l)) + 1);
}

function lastBlockStart(lines) {
  if (OPENCODE_BOX.test(lines.at(-1) ?? "")) return lines.findLastIndex((l) => !OPENCODE_BOX.test(l)) + 1;
  return lines.findLastIndex((l, i) => ROW.test(l) || isBlank(lines[i - 1] ?? ""));
}

function isToolOutput(lines, start) {
  const above = lines.slice(0, start).findLast((l) => ROW.test(l));
  return ROW.exec(lines[start])?.[1] === "⎿" && TOOL_CALL.test(above ?? "");
}

function printedByHarness(head, harness) {
  const row = ROW.exec(head)?.[1];
  const text = head.replace(ROW, "").trimEnd();
  if (!row || ERROR_ROWS.has(row)) return ERROR_START.test(text);
  return harness === "claude-code" && CLAUDE_ROWS.has(row) && CLAUDE_ERROR.test(text);
}

export function closingError(turnLines, harness) {
  const lines = withoutFooter(aboveOpencodeBox(turnLines));
  const start = lastBlockStart(lines);
  if (start < 0 || isToolOutput(lines, start)) return "";
  const block = lines.slice(start).filter((l) => l.replace(ROW, "").trim());
  if (!block.length || !printedByHarness(block[0], harness)) return "";
  return block.map((l) => l.replace(ROW, "").trim()).join(" ");
}
