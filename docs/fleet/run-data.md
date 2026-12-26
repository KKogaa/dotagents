# Run data contract

Three files record what each worker run was, what happened to it and what it cost.
They are joined by `run_id`. This document is the contract for every writer and
reader in dotagents, workmux and toktop.

| File | Written by | Written how | Holds |
|---|---|---|---|
| `~/.local/state/workmux/runs.jsonl` | workmux | rewritten whole under a lock | one header per run |
| `~/.local/state/workmux/run-events.jsonl` | workmux | append-only | one row per status change |
| `~/.local/state/dotagents/run-facts.jsonl` | dotagents (`bin/fleet-worker`, `bin/fleet-route`) | append-only | start, handoff, intervention, outcome, cost, sessions, review, rework, proposal |

All three are JSON Lines: one JSON object per line. toktop writes none of them; it
answers cost and session queries by directory and time range.

## `run_id`

- Format: unix seconds in hex, a dash, 16 hex characters, all lowercase
  (`^[0-9a-f]+-[0-9a-f]{16}$`), for example `6b1f0a00-9f2c4e1ab37d5c80`. This is the
  id workmux generates today.
- `bin/fleet-worker` generates it for fleet runs and passes it with
  `workmux add --meta run_id=<id>` when `workmux add --help` lists `run_id` under
  `--meta`. With any other workmux, including one whose `--meta` rejects unknown
  keys, `fleet-worker` passes no `run_id` and reads workmux's id back from
  `runs.jsonl` by worktree path.
- workmux generates it for every other run, and exports it to the worker as
  `WORKMUX_RUN_ID`.
- Every row in every file carries it. In `runs.jsonl` the field is named `id`; in
  the other two files it is `run_id`.
- Readers compare it as an opaque string. `runs.jsonl` also holds older ids that
  don't match the format (`fleet:<project>:<handle>:<number>`).

## What may be recorded

Ids, paths, counts, enums, timestamps and version strings only (flags, names of
repos, branches, agents and models count as ids).

Never: prompt text, pane output, the text of a send, environment values, tokens,
auth headers or URLs with credentials. No finding text, commit messages, PR titles
or free-text reasons either.

## Writing and reading the append-only files

This applies to `run-events.jsonl` and `run-facts.jsonl`.

- One row is one line, ending in a newline, written with a single append write of at
  most 4096 bytes. The file is never rewritten or truncated.
- Every row has these four fields:

  | Field | Type | Meaning |
  |---|---|---|
  | `schema_version` | integer | `1` |
  | `run_id` | string | the run |
  | `at` | string | when the row was written, UTC, RFC 3339 (`2026-01-15T10:00:00Z`) |
  | `type` | string | the row type |

- Readers skip unknown row types, unknown fields and lines that are not valid JSON.
- When a later row of the same type exists for a run (a refreshed outcome, for
  example), the latest row wins. "Latest" is file order. Some types repeat within a
  run; their key is listed with them, and the latest row per key wins.

| Type | Latest row wins per |
|---|---|
| `status`, `intervention` | never replaced; every row counts |
| `review` | `run_id`, `round` (null `findings` keeps the earlier counts of the same `commit`) |
| `proposal` | `run_id`, `pr` |
| all others | `run_id` |

## Enums

| Enum | Values |
|---|---|
| status (workmux) | `working`, `waiting`, `check`, `done` |
| stop reason | `handoff`, `merged`, `closed`, `report-saved`, `quota`, `dead-spawn`, `abandoned`, `unknown` |
| handoff reason | `quota`, `stuck`, `wrong-model`, `other`, `unspecified` |
| intervention kind | `send`, `continue`, `gate` |
| gate type | `approval`, `permission`, `question`, `plan` |
| intervention actor | `orchestrator`, `auto` |
| PR state | `open`, `merged`, `closed` |
| CI result | `pass`, `fail`, `pending`, `none` |
| review decision | `approved`, `changes_requested`, `review_required` |
| review verdict | `ready`, `blockers`, `discussion` |
| cost scope | `run`, `worktree` |

### Stop reason rules

The rule order is fixed. The first rule that matches, in this order, is the run's
`stop_reason` (an outcome row is always written, falling back to `unknown`):

| Order | Value | Matches when |
|---|---|---|
| 1 | `handoff` | the run was handed to another worker |
| 2 | `merged` | its PR was merged |
| 3 | `closed` | its PR was closed without merging |
| 4 | `report-saved` | it is a report run (`kind: "report"`) and its report was saved |
| 5 | `quota` | a quota mark was active for its pool at the last activity, or the final capture shows quota text, even if the status is `done` |
| 6 | `dead-spawn` | status events in `run-events.jsonl` exist and it never reached `working` with zero tokens (without status events: zero tokens and no PR; when cost is missing, falls back to cleanup's `dead-spawn` detection) |
| 7 | `abandoned` | it has no PR |
| 8 | `unknown` | anything else |

## `runs.jsonl`: run header

workmux owns this file and rewrites it whole under a lock, so it has no `type`,
`schema_version` or `at`, and holds exactly one row per run. No row is deleted.
Optional fields are omitted when unset.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | the `run_id` |
| `parent_run_id` | string, optional | the run this one was handed off from |
| `project` | string | project name |
| `repo` | string, optional | repository path |
| `worktree_path` | string | worktree path |
| `branch` | string | branch |
| `handle` | string, optional | workmux worktree handle |
| `label` | string, optional | dashboard label |
| `agent_command` | string, optional | configured agent command |
| `harness` | string, optional | harness |
| `model` | string, optional | model |
| `effort` | string, optional | effort |
| `agent` | string, optional | fleet agent |
| `workmux_version` | string, optional | workmux build that created the run |
| `started_at` | integer | unix seconds |
| `ended_at` | integer, optional | unix seconds |
| `end_source` | string, optional | `reconciled` when the end was filled in afterwards |
| `last_status` | string, optional | last status |

```json
{"id":"6b1f0a00-9f2c4e1ab37d5c80","project":"demo","repo":"/home/dev/demo","worktree_path":"/home/dev/demo__worktrees/feat-x","branch":"feat/x","handle":"feat-x","label":"developer · sonnet","agent_command":"claude --model sonnet","harness":"claude-code","model":"sonnet","agent":"developer","workmux_version":"0.1.286-11-gb15180ec","started_at":1797176576,"ended_at":1797180176,"last_status":"done"}
```

## `run-events.jsonl`: status events

No row is written for a worktree with no run header. For runs with a header,
`last_status` in `runs.jsonl` is still updated as well.

### `status`

| Field | Type | Meaning |
|---|---|---|
| `from` | status or null | previous status; null on the first one |
| `to` | status | new status |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-15T10:05:00Z","type":"status","from":"working","to":"waiting"}
```

## `run-facts.jsonl`: run facts

The tables list what each type adds to the four common fields. "or null" means the
field is present and null when the value could not be read.

`missing` is an array of strings naming what could not be read (`pr`, `cost`,
`sessions`, or a field name); it is omitted when nothing is missing.

`source` is the string `backfill` on rows written by `fleet-route runs backfill`,
and omitted otherwise.

### `start`

Written once `workmux add` succeeds. No row if it fails.

| Field | Type | Meaning |
|---|---|---|
| `agent` | string or null | fleet agent |
| `role` | string or null | fleet role |
| `harness` | string or null | harness |
| `model` | string or null | model |
| `effort` | string or null | effort |
| `kind` | string, optional | job kind, when the worker record has one |
| `repo` | string or null | repository path |
| `branch` | string or null | branch |
| `base` | string or null | base ref |
| `worktree_path` | string or null | worktree path |
| `prompt_path` | string or null | prompt file path |
| `prompt_bytes` | integer or null | prompt file size |
| `spawn_cwd` | string or null | directory `spawn` was called from (the orchestrator's) |
| `config` | object or null | config version; null means unknown (backfill) |
| `config.commit` | string | dotagents commit |
| `config.dirty` | boolean | uncommitted changes in `.rulesync/skills/fleet/`, `fleet-models.json` or the worker rules |
| `config.models_sha256` | string | sha256 of the loaded `fleet-models.json` |
| `config.workmux_version` | string | what `workmux --version` prints |
| `parent_run_id` | string, optional | handoff child only: the run it replaces |
| `root_run_id` | string, optional | handoff child only: first run of the chain |
| `source` | string, optional | see above |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-15T10:00:00Z","type":"start","agent":"developer","role":"developer","harness":"claude-code","model":"sonnet","effort":"medium","repo":"/home/dev/demo","branch":"feat/x","base":"origin/main","worktree_path":"/home/dev/demo__worktrees/feat-x","prompt_path":"/home/dev/.local/state/dotagents/prompts/demo-feat-x.md","prompt_bytes":4210,"spawn_cwd":"/home/dev/demo","config":{"commit":"0bb21b7","dirty":false,"models_sha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","workmux_version":"workmux 0.1.286-11-gb15180ec"}}
```

### `handoff`

Written on the parent run once the replacement's first turn is confirmed. No row when the handoff is
skipped or for a replacement that failed.

| Field | Type | Meaning |
|---|---|---|
| `from_harness` | string or null | parent's harness |
| `from_model` | string or null | parent's model |
| `to_harness` | string | child's harness |
| `to_model` | string | child's model |
| `why` | handoff reason | from `--why`; without it `quota` if a quota mark exists, else `unspecified` |
| `patch_path` | string or null | patch file path; null when there is none |
| `files_carried` | integer | files carried over |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-15T10:30:00Z","type":"handoff","from_harness":"claude-code","from_model":"sonnet","to_harness":"copilot","to_model":"auto","why":"quota","patch_path":"/home/dev/.local/state/dotagents/handoffs/demo-feat-x.patch","files_carried":3}
```

### `intervention`

One row each time a run needed a push. A `gate` is written once per gate, not once
per poll.

| Field | Type | Meaning |
|---|---|---|
| `kind` | intervention kind | `send`, `continue` or `gate` |
| `actor` | intervention actor, optional | `orchestrator` on `send`, `auto` on `continue`, omitted on `gate` |
| `text_bytes` | integer, optional | `send` only: size of the text in bytes |
| `gate` | gate type, optional | `gate` only |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-15T10:10:00Z","type":"intervention","kind":"send","actor":"orchestrator","text_bytes":42}
```

### `outcome`

Written by `cleanup` before it forgets the worker, and appended again once a PR
that was open or missing is merged or closed. No row for a worker with no run id,
or on a dry run.

| Field | Type | Meaning |
|---|---|---|
| `stop_reason` | stop reason | see the rules above |
| `pr` | integer or null | PR number |
| `pr_state` | PR state or null | |
| `pr_created_at` | string or null | RFC 3339 |
| `merged_at` | string or null | RFC 3339 |
| `closed_at` | string or null | RFC 3339 |
| `spawn_to_merge_seconds` | integer or null | seconds from spawn to merge |
| `ci` | CI result or null | on the last commit |
| `review_decision` | review decision or null | |
| `merge_commit` | string or null | merge commit sha |
| `commits` | integer or null | |
| `changed_files` | integer or null | |
| `additions` | integer or null | |
| `deletions` | integer or null | |
| `ended_at` | string or null | when the run ended, RFC 3339 |
| `missing` | array of strings, optional | see above |
| `source` | string, optional | see above |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-15T11:05:00Z","type":"outcome","stop_reason":"merged","pr":12,"pr_state":"merged","pr_created_at":"2026-01-15T10:40:00Z","merged_at":"2026-01-15T11:00:00Z","closed_at":"2026-01-15T11:00:00Z","spawn_to_merge_seconds":3600,"ci":"pass","review_decision":null,"merge_commit":"d8bc241","commits":2,"changed_files":3,"additions":120,"deletions":8,"ended_at":"2026-01-15T11:02:00Z"}
```

### `cost`

Written with the outcome row. Numbers come from
`toktop cost --cwd <worktree> --json --offline`.

| Field | Type | Meaning |
|---|---|---|
| `scope` | cost scope, optional | `run`: spawn to end (`--since`/`--until`). `worktree`: all time for the path (`--window all`), approximate if the path was reused |
| `entries` | array or null | one object per harness, model and subagent |
| `entries[].harness` | string | harness |
| `entries[].model` | string | model |
| `entries[].subagent` | string or null | subagent; null for the main agent |
| `entries[].input` | integer | input tokens |
| `entries[].output` | integer | output tokens |
| `entries[].cache_read` | integer | cache-read tokens |
| `entries[].cache_write` | integer | cache-write tokens |
| `entries[].cost_usd` | number or null | cost in USD |
| `entries[].sessions` | integer | session count |
| `truncated` | boolean, optional | see below |
| `missing` | array of strings, optional | `["cost"]` when toktop is absent, fails or takes over 10 seconds; `entries` is then null and `scope` omitted |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-15T11:05:00Z","type":"cost","scope":"run","entries":[{"harness":"claude-code","model":"sonnet","subagent":null,"input":1200,"output":5300,"cache_read":238000,"cache_write":82000,"cost_usd":0.28,"sessions":1}]}
```

### `sessions`

Written with the outcome row. Holds only the sessions of the run's own harness and
time range. Values come from `toktop sessions --cwd <worktree> --json`.

| Field | Type | Meaning |
|---|---|---|
| `entries` | array or null | one object per session |
| `entries[].harness` | string | harness |
| `entries[].session_id` | string | the harness's session id |
| `entries[].transcript_path` | string or null | null when the harness has no transcript file; the file may be deleted later |
| `entries[].first_at` | string | first activity, RFC 3339 |
| `entries[].last_at` | string | last activity, RFC 3339 |
| `truncated` | boolean, optional | see below |
| `missing` | array of strings, optional | `["sessions"]` when they could not be listed; `entries` is then null |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-15T11:05:00Z","type":"sessions","entries":[{"harness":"claude-code","session_id":"0b7e0c1a-1111-4222-8333-944445555666","transcript_path":"/home/dev/.claude/projects/demo/0b7e0c1a-1111-4222-8333-944445555666.jsonl","first_at":"2026-01-15T10:00:30Z","last_at":"2026-01-15T11:01:00Z"}]}
```

A `cost` or `sessions` row whose `entries` would push it over 4096 bytes keeps as
many as fit and sets `truncated` to true. `cost` keeps the highest `cost_usd`
first (null last), `sessions` the latest `last_at` first. Sums over a truncated
row are lower bounds.

A refreshed outcome never appends a `cost` or `sessions` row with `missing` over
an earlier one that has `entries`.

### `review`

One row per review round on the run's PR, written with every outcome row (and by
`runs backfill`) from the PR's reviews, and the reviewer's reports posted as PR
comments, in the order they were posted. Pending reviews and empty-bodied comment
reviews (thread replies) are not rounds.

A reviewer review is by the repo owner, a collaborator or the signed-in `gh`
account, and ends in the dotagents reviewer's signature, or has a known
verdict and `Reviewed commit:` on the line under `## Verdict` or on a
`**Verdict:**` line. It is read from its hidden `<!-- dotagents-review ... -->`
line (format in the fleet skill's `references/review-workflow.md`). Without that
line, `verdict` comes from the verdict line and the counts from the
`### [Severity]` or `**[Severity]` headings of its body and inline comments, outside
code fences and `## Previous findings`, a finding listed in both counting once.
`findings` is null when the inline comments could not be read, or with neither
headings nor a verdict. Any other review has a null `verdict` and `findings`. No
finding text is stored.

`fleet-route runs` shows the rounds and the known blockers per run (`-` when
unknown); a `reviewer` run is credited with none. `runs --by` shows their means over the runs that have them.

| Field | Type | Meaning |
|---|---|---|
| `round` | integer | 1 for the first review |
| `verdict` | review verdict or null | `ready`: Ready to merge; `blockers`: Ready once the blockers are fixed; `discussion`: Needs discussion |
| `commit` | string or null | reviewed commit sha |
| `findings` | object or null | counts; null for another reviewer or a review that can't be parsed |
| `findings.blocker` | integer | |
| `findings.important` | integer | |
| `findings.suggestion` | integer | |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-15T11:05:00Z","type":"review","round":1,"verdict":"ready","commit":"0bb21b7","findings":{"blocker":0,"important":1,"suggestion":2}}
```

### `rework`

Human rework after merge, written by `fleet-route runs --refresh` for runs whose
latest outcome is `merged`. No row when `gh` fails; the command says how many runs
it could not check. Each refresh appends a new row until one has `complete: true`.
Only work merged within the window after the PR's merge counts. A revert is a commit
on the PR's base branch, or the body of a PR merged into it, saying
`This reverts commit <merge sha>` or `Reverts #<pr>`. The window and the merged-PR
list limit are `rework` in `fleet-models.json`; a list that reaches the limit counts
as could not check.
A `fix` PR is one whose title is a Conventional Commit of type `fix`.

`runs --by` shows `rework_rate` (column `REWORK`): reverted or fixed runs over runs
with a complete row, with the same exclusions as `success_rate`, which it does not
change.

| Field | Type | Meaning |
|---|---|---|
| `reverted` | boolean | the merge commit was reverted |
| `fix_prs` | array of integers | merged `fix` PRs within the window that touch at least one of the same files |
| `window_days` | integer | `14` |
| `complete` | boolean | false until the window has passed |

```json
{"schema_version":1,"run_id":"6b1f0a00-9f2c4e1ab37d5c80","at":"2026-01-30T09:00:00Z","type":"rework","reverted":false,"fix_prs":[15],"window_days":14,"complete":true}
```

### `proposal`

One row per improvement proposal opened as a PR, written by `fleet-route propose --open`.
Its `run_id` is that of the run that opened it (`WORKMUX_RUN_ID`); outside a worker,
`propose` generates one. `config_commit` is the short commit of KKogaa/dotagents the
proposal branch started from, so runs before and after can be compared.

| Field | Type | Meaning |
|---|---|---|
| `config_commit` | string | dotagents commit the proposal was based on |
| `pr` | integer | proposal PR number in KKogaa/dotagents |

```json
{"schema_version":1,"run_id":"6b200000-1a2b3c4d5e6f7081","at":"2026-02-01T09:00:00Z","type":"proposal","config_commit":"0bb21b7","pr":31}
```

## `foreman-decisions.jsonl`: foreman decision log

`~/.local/state/dotagents/foreman-decisions.jsonl` is a fourth, append-only file (same
line and size rules as above, ids, counts and enums only). It is not joined by `run_id`:
`fleet-route foreman-cycle` appends one `cycle` row per call, and
`fleet-route foreman-digest` reads the rows of the last 7 days to send the weekly ntfy push.
Readers skip unknown types and invalid lines. A failed write only warns.

| Field | Type | Meaning |
|---|---|---|
| `schema_version`, `at`, `type` | | `1`, write time, `"cycle"` |
| `repo` | string | `owner/name` of the loop's repo |
| `loop_id`, `cycle` | string, integer or null | from the loop input |
| `action` | string | `dispatch`, `idle` or `pause_until` |
| `item`, `source` | string | the dispatched item and its source (`board`, `ci`, `alerts`); only on `dispatch` |
| `reason` | string | why foreman did not dispatch (at most 200 characters); not on `dispatch` |
| `outcomes` | array | `{item, result, source, pr?}` for each outcome the cycle reported; `result` is `merged`, `failed` or `gated`; `source` is `board`, `ci`, `alerts`, or `proposals` for a merged PR listed in a `proposal` fact |
| `parked` | integer | items parked when the cycle ran |
| `proposals_filed` | integer | `needs-decision` issues the proposer filed this cycle; only when above 0 |
| `proposer_limited` | boolean | `true` when the backlog was empty and the proposer's weekly limit was reached; only then |
| `quota` | object | `"<harness[:pool]>:<window>"` to used percent, from the quota windows the cycle computed |

```json
{"schema_version":1,"at":"2026-02-01T09:10:00Z","type":"cycle","repo":"KKogaa/proj","loop_id":null,"cycle":12,"action":"idle","reason":"backlog empty","outcomes":[{"item":"KKogaa/proj#6","result":"merged","source":"board","pr":9}],"parked":1,"quota":{"claude-code:weekly":35}}
```

The digest's set of rules: one push per run; merged PRs counted once per item and PR; an empty
week (no dispatch and no outcome) says nothing ran, and why (no cycles logged, or the idle and
pause reasons). The push goes to `$NTFY_URL` (`$NTFY_TOKEN` as a bearer token when set).
