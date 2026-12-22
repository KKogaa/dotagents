const EPIC_RE = /^\s*Part of\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)/im;
const BOUNDARIES_RE = /^\s*Boundaries:(.*(?:\n(?!\s*$|#).*)*)/im;
const FILE_RE = /\.(?:c|css|go|html|java|js|json|md|mjs|py|rs|service|sh|sql|timer|toml|ts|tsx|yaml|yml)$/i;
const REASONS_SHOWN = 3;

function namedPath(token) {
  const word = token.replace(/^[.,]+(?=\w)|[.,]+$/g, "");
  if (word.includes("#") || !(FILE_RE.test(word) || /[\w*}]\/|\/[\w*{]/.test(word))) return null;
  const [fixed, ...open] = word.replace(/^\.\//, "").split(/[*{]/);
  return { path: fixed.replace(/\/$/, "").toLowerCase(), open: open.length > 0 };
}

export function storyNotes(slug, body) {
  const epic = String(body || "").match(EPIC_RE);
  const line = String(body || "").match(BOUNDARIES_RE)?.[1].split(/out of bounds/i)[0] || "";
  return {
    epic: epic ? `${epic[1] || slug}#${epic[2]}`.toLowerCase() : null,
    paths: line.split(/[\s`()[\]"';:]+/).map(namedPath).filter(Boolean),
  };
}

const covers = (a, b) =>
  a.path === b.path || b.path.endsWith(`/${a.path}`) || b.path.startsWith(`${a.path}/`) || (a.open && b.path.startsWith(a.path));

const missing = ({ epic, paths }) => {
  if (!epic) return 'names no epic ("Part of #n")';
  return paths.length ? null : 'names no files under "Boundaries:"';
};

function clash(candidate, active) {
  const unknown = missing(active);
  if (unknown) return `${active.item} in flight ${unknown}`;
  if (candidate.epic === active.epic) return `same epic ${active.epic} as ${active.item}`;
  const shared = candidate.paths.find((a) => active.paths.some((b) => covers(a, b) || covers(b, a)));
  return shared ? `boundaries overlap with ${active.item} at ${shared.path}` : null;
}

export function overlapReason(candidate, active) {
  const own = missing(candidate);
  if (own) return own;
  return active.map((a) => clash(candidate, a)).find(Boolean) || null;
}

export function emptySlotReason(skipped) {
  const shown = skipped.slice(0, REASONS_SHOWN).map(({ item, why }) => `${item}: ${why}`);
  const more = skipped.length - shown.length;
  return `slot left empty, no item is disjoint from the work in flight (${shown.join("; ")}${more ? `; ${more} more` : ""})`;
}
