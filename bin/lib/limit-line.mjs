import { TERMINAL } from "./config.mjs";
import { UI_LINE } from "./panes.mjs";

const ROW = /^ {0,2}([●⏺○⎿└✗✘×⚠┃])\s*/;
const TOOL_CALL = /^ {0,2}[●⏺]\s*[\w.:-]+\(/;
const OPENCODE_BOX = /^\s*┃/;
const OPENCODE_BOX_END = /^\s*╹/;
const OPENCODE_TURN_END = /^\s*▣/;
const ERROR_ROWS = new Set(["✗", "✘", "×", "⚠", "┃"]);

const compile = (patterns) => (patterns || []).map((p) => new RegExp(p, "i"));
const LIMIT_WORDING = [...compile(TERMINAL.quota_patterns), ...compile(TERMINAL.rate_limit_patterns)];
const OPENINGS = compile(TERMINAL.limit_line?.openings);
const CLAUDE_FORMS = {
  "●": compile(TERMINAL.limit_line?.claude_message_row),
  "⏺": compile(TERMINAL.limit_line?.claude_message_row),
  "⎿": compile(TERMINAL.limit_line?.claude_output_row),
};

const startsWith = (text, patterns) => patterns.some((re) => re.exec(text)?.index === 0);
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
  if (!row || ERROR_ROWS.has(row)) return startsWith(text, [...LIMIT_WORDING, ...OPENINGS]);
  return harness === "claude-code" && startsWith(text, CLAUDE_FORMS[row] ?? []);
}

export function closingError(turnLines, harness) {
  const lines = withoutFooter(aboveOpencodeBox(turnLines));
  const start = lastBlockStart(lines);
  if (start < 0 || isToolOutput(lines, start)) return "";
  const block = lines.slice(start).filter((l) => l.replace(ROW, "").trim());
  if (!block.length || !printedByHarness(block[0], harness)) return "";
  return block.map((l) => l.replace(ROW, "").trim()).join(" ");
}
