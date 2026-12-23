const PRIORITY_ORDER = { P0: 0, P1: 1, P2: 2 };
const SIZE_ORDER = { XS: 0, S: 1, M: 2, L: 3, XL: 4 };
export const SKIP_LABELS = new Set(["epic", "blocked", "needs-decision"]);
const STATUS_ALIASES = {
  todo: ["ready", "todo", "to do", "backlog"],
  "in-progress": ["in progress", "doing", "in-progress"],
  "in-review": ["in review", "review", "in-review"],
  done: ["done", "closed", "complete"],
};
const COLUMN_STATES = { todo: "todo", "in-progress": "in_progress", "in-review": "in_review", done: "closed" };
const SAME_COLUMN = { claimed: "in_progress", merged: "closed" };
const PROGRESS = { todo: 0, in_progress: 1, in_review: 2 };
const STATUS_CONFLICT = "moved by hand to";
const REMOVED = "removed from the Project";
const SETTLED = new Set(["parked", "merged", "closed"]);

export function columnFor(options, wanted) {
  const key = wanted.toLowerCase();
  const names = STATUS_ALIASES[key] || [key];
  return names.map((n) => options.find((o) => o.name.toLowerCase() === n)).find(Boolean) || null;
}

export function dependsOn(body) {
  const section = body.match(/###\s*Depends on\s*\n([\s\S]*?)(\n###|\n\n[^-\s]|$)/i)?.[1] || "";
  const found = [...section.matchAll(/#(\d+)/g), ...body.matchAll(/(?:depends on|blocked by)\s+#(\d+)/gi)];
  return [...new Set(found.map((m) => Number(m[1])))];
}

export const byPriority = (a, b) =>
  (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9) ||
  (SIZE_ORDER[a.size] ?? 9) - (SIZE_ORDER[b.size] ?? 9) ||
  a.number - b.number;

export const isOffBoard = (item) => !item || item.parked === REMOVED;

export function readyNumbers(board) {
  const settled = (n) => {
    const item = board.items[n];
    return Boolean(item) && (!item.open || ["merged", "closed"].includes(item.state));
  };
  return Object.entries(board.items)
    .map(([number, item]) => ({ ...item, number: Number(number) }))
    .filter((i) => i.open && i.state === "todo" && !i.labels.some((l) => SKIP_LABELS.has(l)) && i.depends_on.every(settled))
    .sort(byPriority)
    .map((i) => i.number);
}

function stateOf(issue, columns) {
  if (!issue.open) return "closed";
  if (!issue.gh_status) return "todo";
  const key = Object.keys(COLUMN_STATES).find((k) => columnFor(columns, k)?.name === issue.gh_status);
  return COLUMN_STATES[key] ?? "parked";
}

function firstState(issue, evidence, columns) {
  const onGitHub = stateOf(issue, columns);
  if (!issue.open) return evidence.mergedPr ? "merged" : "closed";
  if (evidence.openPr) return "in_review";
  if (evidence.mergedPr && !evidence.worker && onGitHub !== "todo") return "merged";
  if (onGitHub === "closed" || onGitHub === "in_review") return onGitHub;
  if (evidence.worker) return "in_progress";
  return evidence.claim ? "claimed" : onGitHub;
}

const sameColumn = (state, wanted, columns) =>
  (SAME_COLUMN[state] ?? state) === (SAME_COLUMN[wanted] ?? wanted) ||
  (state === "in_review" && wanted === "in_progress" && !columnFor(columns, "in-review"));

const advances = (state, wanted) => wanted === "merged" || PROGRESS[wanted] > PROGRESS[SAME_COLUMN[state] ?? state];

function editOf(known, issue, evidence, columns) {
  const edited = known.gh_status !== issue.gh_status || known.open !== issue.open || isOffBoard(known);
  const disputed = known.conflict?.startsWith(STATUS_CONFLICT) && known.state !== "merged";
  if (!edited && !disputed) return {};
  const onGitHub = stateOf(issue, columns);
  const wanted = onGitHub === "closed" && evidence.mergedPr ? "merged" : onGitHub;
  if (sameColumn(known.state, wanted, columns)) return {};
  if (!evidence.worker) return { to: wanted, by: wanted === "merged" ? "merge" : "human" };
  if (advances(known.state, wanted)) return { to: wanted, by: wanted === "merged" ? "merge" : "worker" };
  return { conflict: `${STATUS_CONFLICT} "${issue.open ? issue.gh_status || "no status" : "closed"}" while a worker is live` };
}

function labelConflict(issue, evidence) {
  const label = evidence.worker && issue.labels.find((l) => SKIP_LABELS.has(l));
  return label ? `labelled ${label} while a worker is live` : null;
}

const transition = (item, from, { to, by }, evidence) => ({
  op: "transition", item, from: [from], to, by, queue: [],
  ...(to !== "todo" && evidence.claim ? { claim: evidence.claim } : {}),
  ...(to !== "todo" && (evidence.openPr || evidence.mergedPr) ? { pr: evidence.openPr || evidence.mergedPr } : {}),
});

function note(item, known, changes) {
  const changed = Object.entries(changes).filter(([key, value]) => known[key] !== value);
  return changed.length ? [{ op: "note", item, ...Object.fromEntries(changed) }] : [];
}

const dropWrites = (writes) => writes.map((w) => ({ op: "ack", id: w.id }));

export function removedOps(number, { board, evidence }) {
  const known = board.items[number];
  const active = known.open && !SETTLED.has(known.state);
  if (active && evidence.worker) return { before: [], after: note(number, known, { conflict: `${REMOVED} while a worker is live` }) };
  if (!active) return { before: [], after: note(number, known, { conflict: null }) };
  return {
    before: dropWrites(board.outbox.filter((w) => w.item === number)),
    after: [transition(number, known.state, { to: "parked", by: "human" }, evidence), ...note(number, known, { conflict: null, parked: REMOVED })],
  };
}

export function itemOps(number, issue, { board, evidence, columns }) {
  const known = board.items[number];
  if (!known) {
    const to = firstState(issue, evidence, columns);
    const conflict = labelConflict(issue, evidence);
    return {
      before: [],
      after: [...(to === "todo" ? [] : [transition(number, "todo", { to, by: "import" }, evidence)]),
        ...(conflict ? [{ op: "note", item: number, conflict }] : [])],
    };
  }
  const edit = editOf(known, issue, evidence, columns);
  const conflict = edit.conflict || labelConflict(issue, evidence);
  const replaced = board.outbox.filter((w) => w.item === number && (edit.to || (edit.conflict && w.op === "status")));
  return {
    before: dropWrites(replaced),
    after: [...(edit.to ? [transition(number, known.state, edit, evidence)] : []),
      ...note(number, known, { conflict, ...(isOffBoard(known) ? { parked: null } : {}) })],
  };
}
