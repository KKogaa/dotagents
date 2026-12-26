const BORDER_STRIP = /^[\s│┃|]+|[\s│┃|]+$/g;
const RULE_LINE = /^[─━╭╰╮╯═┄┅┈┉-]+$/;
const STATUS_LINE = /^(?:.*\bfor shortcuts\b.*|auto\s*·.*|esc to (?:interrupt|cancel)\b.*|⏵⏵.*|PR #\d+(?:\s*·[^?]*)?)$/i;
const MENU_TITLE = /^(?:[●⏺•✦⚠!]\s*)?Quota limit reached\b/i;
const NOT_NOW_OPTION = /^(?:[>❯●•*]\s*)?(?:\d+[.)]\s*)?Not now\b/i;
const MENU_FOOTER = /^Keyboard:.*\bNavigate\b/i;
const RESET_LINE = /\b(resets?\s+[^\n]*?)(?:\.(?=\s|$)|$)/i;
const RELATIVE_RESET = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i;
const ISO_RESET = /resets?\s+(?:at|by|on)?\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i;
const LOCAL_RESET = /resets?\s+(?:(today|tomorrow)\s+)?at\s+(\d{1,2}):(\d{2})(?:\s*([ap])\.?m\.?)?/i;
const MAX_MENU_LINES = 20;
const UNIT_MS = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 };

function durationMs(text) {
  let ms = 0;
  for (const m of String(text).matchAll(/(\d+)\s*([dhms])/g)) ms += Number(m[1]) * UNIT_MS[m[2]];
  return ms || null;
}

export function agyQuotaMenu(text) {
  const lines = String(text || "")
    .split("\n")
    .map((l) => l.replace(BORDER_STRIP, ""))
    .filter((l) => l && !RULE_LINE.test(l));
  const end = lines.findLastIndex((l) => !STATUS_LINE.test(l));
  if (end < 0 || !MENU_FOOTER.test(lines[end])) return null;
  const window = lines.slice(Math.max(0, end - MAX_MENU_LINES), end);
  const titleIdx = window.findLastIndex((l) => MENU_TITLE.test(l));
  if (titleIdx < 0) return null;
  const body = window.slice(titleIdx + 1);
  if (!body.some((l) => NOT_NOW_OPTION.test(l))) return null;
  const resetMatch = body.map((l) => RESET_LINE.exec(l)).find(Boolean);
  return { resetText: resetMatch ? resetMatch[1].trim() : null };
}

export function parseLocalReset(resetText, nowMs = Date.now()) {
  const t = String(resetText || "");
  if (!t) return null;
  const rel = t.match(RELATIVE_RESET);
  if (rel) {
    const ms = durationMs(rel[1]);
    return ms ? new Date(nowMs + ms).toISOString() : null;
  }
  const iso = t.match(ISO_RESET);
  if (iso) {
    const ms = Date.parse(iso[1].replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    return Number.isFinite(ms) && ms > nowMs ? new Date(ms).toISOString() : null;
  }
  const local = t.match(LOCAL_RESET);
  if (!local) return null;
  const dayWord = local[1]?.toLowerCase() || null;
  let hour = Number(local[2]);
  const minute = Number(local[3]);
  const meridiem = local[4]?.toLowerCase() || null;
  if (minute >= 60 || (meridiem ? hour < 1 || hour > 12 : hour > 23)) return null;
  if (meridiem === "p" && hour < 12) hour += 12;
  if (meridiem === "a" && hour === 12) hour = 0;
  const d = new Date(nowMs);
  d.setHours(hour, minute, 0, 0);
  if (dayWord === "tomorrow") d.setDate(d.getDate() + 1);
  else if (!dayWord && d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
  return d.getTime() > nowMs ? d.toISOString() : null;
}
