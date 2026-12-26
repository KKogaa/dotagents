// A hold is a recorded "don't merge yet": fleet-merge refuses the PR until it is released. It is keyed by
// PR number, or by branch for a PR that does not exist yet (`spawn --hold`).
import { FleetError, acquireSpawnLock, readState, writeState, appendLedger } from "./state.mjs";
import { ghCall } from "./git.mjs";

const HUMAN = "human";

export function parseHoldUntil(value) {
  if (value === HUMAN) return HUMAN;
  const pr = String(value ?? "").match(/^#?(\d+)$/)?.[1];
  if (!pr) throw new FleetError(`--until needs a PR number (released once it is merged) or "human" (got "${value ?? ""}")`);
  return Number(pr);
}

const targetName = (h) => (h.pr ? `${h.slug}#${h.pr}` : `${h.slug} branch ${h.branch}`);
const untilName = (h) => (h.until === HUMAN ? "the human releases it" : `#${h.until} is merged`);
export const describeHold = (h) => `${targetName(h)} held until ${untilName(h)}: ${h.reason}`;

export const listHolds = () => readState().holds || [];

const sameTarget = (a, b) => a.slug === b.slug && a.pr === b.pr && a.branch === b.branch;

export const holdMatches = (h, { slug, pr, branches = [] }) =>
  h.slug === slug && (h.pr ? h.pr === pr : branches.includes(h.branch));

function changeHolds(change) {
  const releaseLock = acquireSpawnLock();
  try {
    const state = readState();
    const holds = change(state.holds || []);
    writeState({ ...state, holds });
  } finally {
    releaseLock();
  }
}

/** Records a hold, replacing the one on the same target; a human hold is never weakened that way. */
export function addHold({ slug, repo, pr = null, branch = null, reason, until }) {
  if (!String(reason || "").trim()) throw new FleetError("a hold needs --reason");
  if (pr && pr === until) throw new FleetError(`#${pr} can't wait for its own merge`);
  const hold = { slug, repo, pr, branch, reason: String(reason).trim(), until, at: new Date().toISOString() };
  changeHolds((holds) => {
    const old = holds.find((h) => sameTarget(h, hold));
    if (old?.until === HUMAN && until !== HUMAN) {
      throw new FleetError(`${describeHold(old)}. Only \`release --human\` lifts that`);
    }
    return [...holds.filter((h) => h !== old), hold];
  });
  appendLedger(repo, `hold: ${describeHold(hold)}`);
  return hold;
}

/** Drops these exact holds, noting why in the ledger. */
export function removeHolds(gone, why) {
  if (!gone.length) return;
  const isGone = (h) => gone.some((g) => sameTarget(g, h) && g.at === h.at);
  changeHolds((holds) => holds.filter((h) => !isGone(h)));
  for (const h of gone) appendLedger(h.repo, `hold released (${why}): ${describeHold(h)}`);
}

/** The holds still blocking a PR. One waiting for a PR that has merged is released here. */
export function activeHolds(gh, target, cwd) {
  const mine = listHolds().filter((h) => holdMatches(h, target));
  const merged = (h) => h.until !== HUMAN &&
    gh.json(["pr", "view", String(h.until), "-R", h.slug, "--json", "state"], h.slug, { cwd })?.state === "MERGED";
  const done = mine.filter(merged);
  for (const h of done) removeHolds([h], `#${h.until} merged`);
  return mine.filter((h) => !done.includes(h));
}

export function disableAutoMerge(gh, slug, pr, cwd) {
  const r = ghCall(gh, ["pr", "merge", String(pr), "-R", slug, "--disable-auto"], slug, { cwd });
  if (!r.ok) throw new FleetError(`could not turn auto-merge off on ${slug}#${pr}: ${r.err.split("\n")[0]}`);
}
