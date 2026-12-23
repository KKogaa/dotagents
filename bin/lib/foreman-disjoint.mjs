import fs from "node:fs";
import path from "node:path";

const EPIC_RE = /^\s*Part of\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)/im;
const BOUNDARIES_RE = /^\s*Boundaries:(.*(?:\n(?!\s*$|#).*)*)/im;

const isDirectory = (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

function namedPath(token, { repo, extensions }) {
  const word = token.replace(/^,+|[.,]+$/g, "");
  const [fixed, ...open] = word.replace(/^\.\//, "").split(/[*{]/);
  const [top, ...rest] = fixed.split("/");
  const isFile = extensions.includes(path.extname(word).slice(1).toLowerCase());
  const inRepo = rest.length > 0 && top !== "" && isDirectory(path.join(repo, top));
  if (word.includes("#") || !(isFile || word.endsWith("/") || inRepo)) return null;
  return { path: fixed.replace(/\/$/, "").toLowerCase(), open: open.length > 0 };
}

const boundariesOf = (text) => text.match(BOUNDARIES_RE)?.[1].split(/out of bounds/i)[0] || "";

const normalized = (body) => String(body || "").replace(/\r\n?/g, "\n");

export const boundariesText = (body) => boundariesOf(normalized(body)).split("\n").map((l) => l.trim()).filter(Boolean);

export function storyNotes(slug, body, config) {
  const text = normalized(body);
  const epic = text.match(EPIC_RE);
  return {
    epic: epic ? `${epic[1] || slug}#${epic[2]}`.toLowerCase() : null,
    paths: boundariesOf(text).split(/[\s`()[\]"';:]+/).map((token) => namedPath(token, config)).filter(Boolean),
  };
}

const covers = (a, b) =>
  a.path === b.path || b.path.endsWith(`/${a.path}`) || b.path.startsWith(`${a.path}/`) || b.path.includes(`/${a.path}/`) || (a.open && b.path.startsWith(a.path));

const touches = (paths, a) => paths.some((b) => covers(a, b) || covers(b, a));

const missing = ({ epic, paths }) => {
  if (!epic) return 'names no epic ("Part of #n")';
  return paths.length ? null : 'names no files under "Boundaries:"';
};

function clash(candidate, active) {
  const unknown = missing(active);
  if (unknown) return `${active.item} in flight ${unknown}`;
  if (candidate.epic === active.epic) return `same epic ${active.epic} as ${active.item}`;
  const shared = candidate.paths.find((a) => touches(active.paths, a));
  return shared ? `boundaries overlap with ${active.item} at ${shared.path}` : null;
}

export function overlapReason(candidate, active) {
  const own = missing(candidate);
  if (own) return own;
  return active.map((a) => clash(candidate, a)).find(Boolean) || null;
}

function skippedList(skipped, reasonsShown) {
  const shown = skipped.slice(0, reasonsShown).map(({ item, why }) => `${item}: ${why}`);
  const more = skipped.length - shown.length;
  return `(${shown.join("; ")}${more ? `; ${more} more` : ""})`;
}

export const emptySlotReason = (skipped, reasonsShown) =>
  `slot left empty, no item is disjoint from the work in flight ${skippedList(skipped, reasonsShown)}`;

export const noDesignReason = (skipped, reasonsShown) =>
  `interface stories held ${skippedList(skipped, reasonsShown)}`;
