import { die } from "./cli.mjs";
import { CONFIG } from "./config.mjs";
import { readCycles } from "./foreman-log.mjs";

const DIGEST = CONFIG.foreman.digest;
const SOURCES = ["board", "ci", "alerts", "proposals"];
const DAY_MS = 86400e3;

function countBy(rows, key) {
  const counts = {};
  for (const r of rows) counts[r[key]] = (counts[r[key]] || 0) + 1;
  return counts;
}

function lastReasons(cycles) {
  const last = {};
  for (const c of cycles) if (c.action !== "dispatch") last[c.action] = c.reason || null;
  return last;
}

/** The week from the decision log: merged PRs by source, outcomes, parked and the quota peak. */
export function summarize(cycles, { since, until }) {
  const outcomes = cycles.flatMap((c) => c.outcomes || []);
  const seen = new Set();
  const merged = Object.fromEntries(SOURCES.map((s) => [s, []]));
  for (const o of outcomes.filter((x) => x.result === "merged")) {
    const ref = o.pr ? `${o.item} (PR #${o.pr})` : o.item;
    if (seen.has(ref)) continue;
    seen.add(ref);
    (merged[o.source] || merged.board).push(ref);
  }
  const quota = {};
  for (const [key, pct] of cycles.flatMap((c) => Object.entries(c.quota || {}))) quota[key] = Math.max(quota[key] ?? 0, pct);
  const parked = cycles.map((c) => c.parked || 0);
  return {
    since: new Date(since).toISOString(), until: new Date(until).toISOString(),
    cycles: cycles.length, actions: countBy(cycles, "action"), reasons: lastReasons(cycles),
    dispatched: cycles.filter((c) => c.action === "dispatch").length,
    merged, outcomes: { failed: outcomes.filter((o) => o.result === "failed").length, gated: outcomes.filter((o) => o.result === "gated").length },
    parked: { now: parked.at(-1) ?? 0, peak: Math.max(0, ...parked) }, quota,
    proposer: { filed: cycles.reduce((n, c) => n + (c.proposals_filed || 0), 0), limited: cycles.filter((c) => c.proposer_limited).length },
  };
}

const day = (iso) => iso.slice(0, 10);
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

function whyNothingRan(s) {
  if (!s.cycles) return "foreman logged no cycles, so it was not running (or its loop is stopped)";
  const parts = Object.entries(s.actions).map(([action, n]) => `${n} ${action}${s.reasons[action] ? ` (last: ${s.reasons[action]})` : ""}`);
  return `${plural(s.cycles, "cycle")} ran but dispatched nothing: ${parts.join(", ")}`;
}

function proposerLines({ filed, limited }) {
  return [
    ...(filed ? [`Proposals filed, waiting for your yes: ${filed}`] : []),
    ...(limited ? [`Proposer: weekly limit reached, foreman idled with an empty backlog (${plural(limited, "cycle")})`] : []),
  ];
}

export function format(s) {
  const span = `${day(s.since)} to ${day(s.until)}`;
  if (!s.dispatched && !Object.values(s.merged).flat().length && !s.outcomes.failed && !s.outcomes.gated) {
    return { title: "Foreman weekly digest: nothing ran", body: [span, `Nothing ran: ${whyNothingRan(s)}.`, ...proposerLines(s.proposer)].join("\n") };
  }
  const total = Object.values(s.merged).flat().length;
  const groups = SOURCES.map((src) => `${src} ${s.merged[src].length}`).join(", ");
  const lines = [
    `${span} (${plural(s.cycles, "cycle")})`,
    `Merged ${total}: ${groups}`,
    ...SOURCES.filter((src) => s.merged[src].length).map((src) => `  ${src}: ${s.merged[src].join(", ")}`),
    `Dispatched ${s.dispatched}, failed ${s.outcomes.failed}, gated ${s.outcomes.gated}`,
    `Parked: ${s.parked.now} now, peak ${s.parked.peak}`,
    ...proposerLines(s.proposer),
    `Quota used (peak): ${Object.entries(s.quota).map(([k, v]) => `${k} ${v}%`).join(", ") || "no reading"}`,
  ];
  return { title: `Foreman weekly digest: ${total} merged`, body: lines.join("\n") };
}

async function send(url, { title, body }) {
  const headers = { Title: title, Tags: "robot" };
  if (process.env.NTFY_TOKEN) headers.Authorization = `Bearer ${process.env.NTFY_TOKEN}`;
  let res;
  try {
    res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(DIGEST.ntfy_timeout_seconds * 1000) });
  } catch (e) {
    die(`ntfy push failed: ${e.name === "TimeoutError" ? "timed out" : e.message}`);
  }
  if (!res.ok) die(`ntfy push failed: HTTP ${res.status}`);
}

function window(opts) {
  const until = opts.until ? Date.parse(opts.until) : Date.now();
  const days = Number(opts.days ?? DIGEST.days);
  if (!Number.isFinite(until) || !(days > 0)) die("bad --until or --days (use an ISO time and a positive number of days)");
  return { since: until - days * DAY_MS, until };
}

export async function foremanDigest(opts) {
  const range = window(opts);
  const summary = summarize(readCycles(range.since, range.until), range);
  const message = format(summary);
  if (opts.json) console.log(JSON.stringify({ summary, ...message }));
  else console.log(`${message.title}\n${message.body}`);
  if (opts["dry-run"]) return;
  const url = process.env.NTFY_URL || die("set NTFY_URL to the ntfy topic URL (or use --dry-run)");
  await send(url, message);
}
