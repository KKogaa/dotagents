// A hold is a recorded "don't merge yet": fleet-merge refuses the PR until it is released. It is keyed by
// PR number, or by branch for a PR that does not exist yet (`spawn --hold`). Holds have their own file,
// so no other writer of the fleet state can drop one, and an unreadable file fails rather than reads empty.
import fs from "node:fs";
import path from "node:path";
import { STATE, FleetError, acquireSpawnLock, appendLedger } from "./state.mjs";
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

export const HOLDS = path.join(path.dirname(STATE), "holds.json");

export function listHolds() {
  try {
    return JSON.parse(fs.readFileSync(HOLDS, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export const LOOK_REASON = "look not approved";
export const isLookHold = (h) => h.until === HUMAN && h.reason.toLowerCase().startsWith(LOOK_REASON);

const sameTarget = (a, b) => a.slug === b.slug && a.pr === b.pr && a.branch === b.branch && isLookHold(a) === isLookHold(b);

export const holdMatches = (h, { slug, pr, branches = [] }) =>
  h.slug === slug && (h.pr ? h.pr === pr || (Boolean(h.head) && branches.includes(h.head)) : branches.includes(h.branch));

function changeHolds(change) {
  const releaseLock = acquireSpawnLock();
  try {
    const holds = change(listHolds());
    fs.writeFileSync(`${HOLDS}.tmp`, JSON.stringify(holds, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(`${HOLDS}.tmp`, HOLDS);
  } finally {
    releaseLock();
  }
}

/** Records a hold, replacing the one on the same target; a human hold is never weakened that way. */
export function addHold({ slug, repo, pr = null, branch = null, head = null, reason, until }) {
  if (!String(reason || "").trim()) throw new FleetError("a hold needs --reason");
  if (pr && pr === until) throw new FleetError(`#${pr} can't wait for its own merge`);
  const hold = { slug, repo, pr, branch, ...(head ? { head } : {}), reason: String(reason).trim(), until, at: new Date().toISOString() };
  let replaced;
  changeHolds((holds) => {
    const old = holds.find((h) => sameTarget(h, hold));
    if (old?.until === HUMAN && until !== HUMAN) {
      throw new FleetError(`${describeHold(old)}. Only \`release --human\` lifts that`);
    }
    replaced = old;
    return [...holds.filter((h) => h !== old), hold];
  });
  appendLedger(repo, `hold: ${describeHold(hold)}`);
  return { hold, replaced };
}

/** Undoes an addHold whose spawn failed: the hold it replaced comes back. */
export function undoHold({ hold, replaced }) {
  changeHolds((holds) => holds.flatMap((h) => {
    if (!sameTarget(h, hold) || h.at !== hold.at) return [h];
    return replaced ? [replaced] : [];
  }));
  appendLedger(hold.repo, `hold undone (the spawn failed): ${describeHold(hold)}`);
}

/** Drops these exact holds, noting why in the ledger. */
export function removeHolds(gone, why) {
  if (!gone.length) return;
  const isGone = (h) => gone.some((g) => sameTarget(g, h) && g.at === h.at);
  changeHolds((holds) => holds.filter((h) => !isGone(h)));
  for (const h of gone) appendLedger(h.repo, `hold released (${why}): ${describeHold(h)}`);
}

export function holdsOn(gh, target, cwd) {
  const mine = listHolds().filter((h) => holdMatches(h, target));
  const merged = (h) => h.until !== HUMAN &&
    gh.json(["pr", "view", String(h.until), "-R", h.slug, "--json", "state"], h.slug, { cwd })?.state === "MERGED";
  const done = mine.filter(merged);
  return { active: mine.filter((h) => !done.includes(h)), done };
}

/** The holds still blocking a PR. One waiting for a PR that has merged is released here. */
export function activeHolds(gh, target, cwd) {
  const { active, done } = holdsOn(gh, target, cwd);
  for (const h of done) removeHolds([h], `#${h.until} merged`);
  return active;
}

/** Returns what went wrong, else null. */
export function disableAutoMerge(gh, slug, pr, cwd) {
  const r = ghCall(gh, ["pr", "merge", String(pr), "-R", slug, "--disable-auto"], slug, { cwd });
  return r.ok ? null : `could not turn auto-merge off on ${slug}#${pr} (${r.err.split("\n")[0]}): run \`gh pr merge ${pr} --disable-auto\``;
}

/** For a hold just placed on a PR that may already be armed. Returns what still needs doing, else null. */
export function stopAutoMerge(gh, slug, pr, cwd) {
  const view = gh.json(["pr", "view", String(pr), "-R", slug, "--json", "autoMergeRequest"], slug, { cwd });
  if (!view) return `could not read PR #${pr}: if auto-merge is on, run \`gh pr merge ${pr} --disable-auto\``;
  return view.autoMergeRequest ? disableAutoMerge(gh, slug, pr, cwd) : null;
}
