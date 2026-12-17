# Worker operations: parallel waves, cleanup, quota balancing and marks

Detail for the `fleet` skill's workmux section: how to plan a parallel wave, and how
`fleet-route cleanup` and `fleet-route sync` apply the rules in SKILL.md.

## Token budget and compaction

Every prompt, response, tool call/result and loaded instruction consumes context; long
outputs and repeated file reads are especially expensive. Locate with grep/glob first, read
only needed line ranges, avoid rereads, run checks quietly, and keep only failures or a short
tail. Keep handoffs under 2,500 characters and delegate broad exploration for concise
summaries.

`fleet-route` applies only settings that can be scoped to its worker launch. Verified controls:

| Harness | Fleet worker context behavior |
|---|---|
| Claude Code 2.1.346 | `--autocompact 200k` sets the automatic compaction window. |
| agy 1.5.30 | No automatic-compaction threshold flag or setting was found in the CLI/settings docs. It auto-compacts near the model limit. `agy conversations compact` only compacts idle saved sessions. |
| Copilot CLI 1.0.125 | No threshold override is documented; auto-compaction starts at about 80% of the model window. Fleet workers lower `COPILOT_LARGE_OUTPUT_THRESHOLD_BYTES` to 8192 (the default is 20 KiB). |
| OpenCode 1.19.5 | Worker-only `OPENCODE_CONFIG_CONTENT` keeps auto-compaction and tool-output pruning enabled, with `compaction.reserved: 850000`. Both configured GLM models have 1M-token windows, so compaction starts near 150k tokens. |

Permissions: fleet agy workers start with `--dangerously-skip-permissions` (the agy
`extra_args` in `fleet-models.json`), so they don't stall on tool or file-access dialogs
nobody is watching; your own agy settings are untouched. Fleet Copilot workers run the
`copilot-fleet` wrapper (not in this repo; it passes `--allow-all`), so it must be on `PATH` or
Copilot counts as not installed. If a permission dialog still opens,
`fleet-route wait` reads it from the pane and exits `2`: see [Permission
dialogs](#permission-dialogs).

These settings do not edit global harness configs, so `dotagents setup` has no global
compaction setting to offer. `dotagents doctor` reports each configured worker strategy.

### Orchestrator session

Every orchestrator turn re-reads the whole session, so turns are the cost, not output: a long
session that polls workers costs far more than the workers themselves.

- Never drive a worker's pane: no `tmux send-keys`, `tmux capture-pane` or keypress-and-look
  loops, and never click through a trust dialog.
- One owner per gate, so the human is asked once and two answers can't conflict. A permission
  or trust dialog belongs to the worker's window: tell the human which worker and harness is at
  one and to answer it there, without asking its question yourself
  ([Permission dialogs](#permission-dialogs)); when the same prompt keeps coming back, suggest
  fixing the standing permissions once (`fleet-route permissions`). A plain-text gate (plan,
  push, a decision) belongs to you: ask it, then `fleet-route send` the answer.
- When a gate waits on the human, say so in your reply and end the turn. A ledger line alone
  reaches nobody.
- One blocking call per check-in: `fleet-route wait <worker> --timeout <T>` with `T` as long
  as your shell tool lets a command run (10m for Claude Code's Bash; up to 30m in Code Mode,
  giving the shell command a matching timeout), or `workmux wait ... --any` for several
  workers. Don't loop short waits, sleeps or `workmux status` checks.
- One feature per orchestrator session. When a worker's PR is merged or handed off, write the
  ledger and tell the human to start a fresh session (or `/clear`) for the next feature; a new
  session resumes from the ledger, not from this conversation.
- Keep worker output out of context: capture with `-n 60`, read only the final report, and
  don't re-capture output you already read.

## Parallel workers

Every worker has its own worktree and branch, so the fleet can run several `developer`
workers in parallel both across repos **and within the same repo** when stories are
safely independent:

1. **Clear stale claims and identify ready independent stories:** before planning a
   wave, run `~/.aiglobal/bin/board stale` (or `--release`) to find In Progress
   stories left behind by dead spawns (no open PR, no remote branch matching the
   issue number, and no live workmux worker) and release them. Then run
   `~/.aiglobal/bin/board ready` to list open, unassigned stories whose `dependsOn`
   prerequisites are already closed/merged (`backlog plan <file>` shows the same as
   parallel waves before issues exist). One worker per story; read each story's
   notes for its owned boundaries and contracts. A story that needs a plan (`fleet`
   skill) gets a `planner` first; its `developer` is spawned once the plan is approved.
2. **Check parallel safety before fanning out in one repo:** run stories in parallel
   only when they have no unresolved `dependsOn` between them, have disjoint
   file/module ownership (or at most agreed additive hooks), and do not compete on
   schema migrations, lockfile/dependency churn, or overlapping edits to shared core
   files.
3. **Serialize or stack when stories overlap:** if stories share a schema migration,
   core refactor, or evolving contract, land the prerequisite/contract PR first. Pass
   `--base <upstream-branch>` to stack a dependent worker only when the upstream
   branch's contract is already stable.
4. **Coordinate boundaries, contracts, branches, PRs, and merge order:** every
   parallel worker prompt (cross-repo or same-repo) carries the same **Coordination
   contract** block so workers don't collide or drift:
   ```markdown
   ## Coordination contract
   - Owned boundaries: <folders/modules/files this worker owns; sibling workers' areas not to edit>
   - Shared contract: <topic/queue/endpoint/schema/interface, payload fields, error/idempotency rules>
   - Board & branch: claim #<issue> before editing (`board claim <issue>`); one story per PR on its own branch
   - Merge order: 1. <repo/PR or story> -> 2. <repo/PR or story> (rebase downstream PRs on base after upstream merges)
   - Verification & review gate: every PR passes full checks, e2e (when configured), push gate, and the `reviewer` gate before Done
   ```
   Never skip verification, push confirmation, or reviewer gates for parallel speed.

## Merging without waiting for CI

`fleet-route merge <pr|worker> [--repo <dir>]` (`KKogaa` repos only) returns at once:

- It enables GitHub auto-merge when the repo allows it **and** the base branch has required
  checks (without any, GitHub would merge with CI still pending). Otherwise its watcher
  squash-merges once every check passed.
- The watcher (`tmux run-shell -b`, log in `handoffs/merge-*.log`) starts `pull_request`
  workflows that have no run after `merge.grace_seconds` when they also have
  `workflow_dispatch` with no required inputs, so deploys and releases are never started.
- It reads required check results from both `statusCheckRollup` and commit `check-runs` on
  the reviewed head. When a `KKogaa` fork only runs CI via `workflow_dispatch` (so GitHub
  never links the check suite to the PR), `merge` prints a one-time warning to enable fork
  workflows in the repo's Actions tab, and once every required check is `SUCCESS` on the
  reviewed head with no conflicts or blocking review/branch rules, the watcher falls back
  to `gh pr merge --squash --admin --delete-branch --match-head-commit <head>` after
  `merge.admin_grace_seconds` (auto mode) or normal-merge refusal (watch mode), logging
  the fallback in the ledger.
- It gives up on red CI, conflicts, a commit pushed after arming, a closed PR or
  `merge.timeout_minutes`: auto-merge is turned off, the worker is told if it is still
  there, and the ledger `orchestrators/<repo>.md` gets the reason and respawn command.
- GitHub leaves auto-merge on when a new commit is pushed; the watcher turns it off within
  `merge.poll_seconds`, and writes to the ledger if an unreviewed commit got merged first.
  To be sure, run `gh pr merge <n> --disable-auto` before pushing to an armed PR.
- A reboot or tmux server exit kills the watcher: run `merge` again.

## Reading `wait`

A worker that asks in plain text still shows done (and agy reports no waiting status), so
`fleet-route` checks completed output for a final question and reports waiting (2) only for an
active prompt at the bottom of the pane; a running footer overrides older question text. An
open permission dialog (Claude Code's "Do you want to proceed?", a subagent's included, agy's
"Allow access to this file?", Copilot's "Do you want to allow this?") is also waiting (2), even while the status says working. Workmux `check` status is
never treated as finished work: its `detail` (or capture) splits transient rate limits (7)
from quota limits (4).

`wait` and `send` record a plain-text question they report on the worker (turn time and a hash
of the question line). `send` then exits `2` and sends nothing if the worker took a new turn,
is working or asks something else: the human answered in its window. Read
`workmux capture <worker>`, and run `wait` if it asks something new; `--force` sends anyway.
Workers `fleet-route` didn't start have no record, so no such check.

## Permission dialogs

Claude Code can stop a worker or one of its subagents on a permission dialog even with
permissions skipped, while workmux still says working. `wait` and `send` exit `2` with the
command, who raised it, and what to do next; `send` types nothing into an open dialog.
**Attended,** the dialog is answered in the worker's window (`workmux dashboard`), agy and
Copilot ones included: tell the human where, and don't ask its question or offer to answer.
`approve` / `deny` below are for codemaxxing, or when the human asks you to answer one (with
`--human` and the dialog id `wait` printed, where the classifier rejects it).

- `fleet-route approve <worker>` / `deny <worker>` re-read the pane, send nothing unless a
  dialog is open right now, press `Yes` or `No` (never "don't ask again"), add a ledger line
  and then wait like `send`. After a deny the worker may sit interrupted: `wait` says so;
  tell it what to do with `send`.
- `approve` alone works only for creating or editing a file inside the worker's worktree or
  `/tmp` (`bin/lib/claude-dialog.mjs`). Every command goes to the human, as do secrets,
  `.git`, `.claude/`, `.mcp.json`, hook files and a pane showing more than one dialog header.
  A dialog whose top is out of the capture is never approved: the human opens the window.
- **Codemaxxing:** when `wait` says it writes a file inside the worktree or `/tmp`, approve
  it yourself.
- A dialog the classifier rejects needs `--human <id>` with the id `wait` printed. Use it
  only after the human has seen that command and said yes; a new dialog gets a new id.

## Codemaxxing (unattended runs)

`fleet-route autonomy [--json]` prints `codemaxxing` when your own pane's window has the
workmux orchestrator option (`workmux orchestrator --codemaxxing`, or Tab in the dashboard
picker), else `attended`. Run it at start and before any gate; attended changes nothing.
Under codemaxxing:

- The human's goal approval covers the whole run: start the next waves without asking.
- `spawn`/`handoff` record `autonomy: codemaxxing` on the worker, pass `--codemaxxing` to
  `workmux add` and add the line `Autonomy: codemaxxing` to its task; the worker then has no
  human gates (`worker-rules.md`).
- Answer worker gates (plan, push, decisions) with `fleet-route send`, using the worker's
  recommended option (permission dialogs: [Permission dialogs](#permission-dialogs)). **Hard stops** go to the human: production data or deploys, real
  messages to real people, secrets, irreversible destructive actions, money, scope beyond the
  approved goal, a denied permission. Non-personal repos never merge.
- Merge personal PRs yourself, in order (`fleet-route merge`), unless a handoff said otherwise.
- Fix errors yourself: exit 4 or 6 → `handoff <worker> --spawn`; 7 → `wait
  --retry-rate-limit`; 5 → nudge (`send`); red CI or conflicts → the worker, or a fixer
  (`spawn developer --pr <n> --codemaxxing`). When a codemaxxing merge fails and its worker is
  gone, `fleet-route` starts that fixer itself, up to `merge.max_fix_attempts` (default 2,
  `fixAttempts` in the merge entry), and notes it in the ledger.
- Escalate only after 2 failed attempts at the same fix, or at a hard stop.
- Log every decision you took for the human in the ledger, and give one final report.

## Worker cleanup

A worker whose status is done, that asks nothing and whose last message has a line starting
`Final report:` is removed by `wait`, `send` and the timer sweep, with no idle wait, under the
same rules as **Self** below; its last output is saved in `handoffs/`.

Workers are pruned automatically in three layers, all with the safety checks below. Run
`fleet-route cleanup --kill` for whatever is left when a story is Done (personal: merged or
armed by `merge`; non-personal: PR created, reviewer passed, clean) or abandoned.

- **Self:** a finished worker runs `fleet-route cleanup --self` inside its worktree. It
  removes itself when its PR is merged, closed or armed by `merge`, it has no PR, or a
  non-personal PR passed review with no failed check. Another open PR, unpushed commits, a failed PR lookup or a dirty worktree
  (`--kill-dirty` overrides) keep it. Changes workmux itself makes never count as dirty: paths under
  `files.symlink`/`files.copy` in the committed `.workmux.yaml`, a `.workmux.yaml` whose only diff is the
  top-level `codemaxxing:` line, and `node_modules` symlinks. A `planner` with only those is removed with no
  patch; with real changes it is kept and the skip reason lists the paths (it must not edit code).
  Dry runs and skipped workers write nothing: the patch in `handoffs/` is saved only when a removal goes ahead
  (`--kill-dirty`). Removal runs from `tmux run-shell -b` 60s later,
  after saving the pane to `~/.local/state/dotagents/handoffs/<project>-<name>-final.txt`, and is dropped if HEAD or any
  file that isn't ignored changed in the meantime;
  a later `wait` reports "pruned itself" with that path.
- **`wait`:** a done worker whose PR is merged is removed, and `wait --first-turn` exit 6
  removes the dead spawn (patch first if dirty; kept if it has commits, a PR, or its window
  shows a running turn or a question). The report says what was removed and prints the last
  output.
- **Timer:** every 10 minutes (below).

- Dry run: `fleet-route cleanup [--repo <dir>] [--idle <dur>] [--json]` prints each
  candidate's reason and skip reasons.
- Immediate (no idle wait): merged/closed PRs, 0-commit dead spawns (agent gone and
  window closed), and armed personal PRs, non-personal open PRs that passed the reviewer gate with no failed check,
  a clean tree, and nothing unpushed (prints the `fleet-route spawn --pr` to resume).
- Idle past `cleanup.idle_hours` (`fleet-models.json`, default 24h): finished 0-commit
  or pushed workers, reviewer workers, and superseded PRs.
- Commits ahead of base are safe when HEAD matches a merged PR's `headRefOid`, when
  changed files match base (squash merge), or when every commit is on `origin/*` via
  `git cherry`. Never removes working workers, workers waiting on the human under the
  threshold, owned open PRs (except armed personal and ready non-personal PRs), or unpushed commits.
- Removing is `workmux remove <name> --force --keep-branch` (the local branch stays).
  Dirty worktrees are skipped unless `--kill-dirty` is passed; then `--kill` writes the uncommitted
  changes, untracked files included, to
  `~/.local/state/dotagents/handoffs/<project>-<name>-<date>.patch` just before removing.
- Schedule: `dotagents setup` installs a 10-minute Linux systemd user timer
  (`dotagents-cleanup.timer`, logs to `~/.local/state/dotagents/cleanup.log`; checked
  by `dotagents doctor`). Opt out: `--no-timer`, `DOTAGENTS_NO_CLEANUP_TIMER=1`, or
  `systemctl --user disable --now dotagents-cleanup.timer`. (macOS `launchd`: follow-up.)

## Dashboard label

`spawn` and `handoff` pass `--label "<agent> · <model>/<effort>"` (e.g. `developer · sonnet/medium`; no `/effort` when there is none) to `workmux add`, so the dashboard shows who runs there. Support is detected once per run from `workmux add --help`; older workmux gets no flag.

## Balancing by pace and live workers (`quota.balance`)

`pick`, `spawn` and `handoff` project each toktop window to reset instead of comparing raw
percentages: with elapsed share `e = elapsed_pct / 100` (derived from `window_seconds` and
`resets_at` when toktop omits it), `projected_pct = used + (used / max(e, elapsed_floor)) * (1 - e)`,
where `quota.elapsed_floor` (default `0.15`) keeps early-window noise from exploding. Before
projecting, each live `working`/`waiting` fleet-route worker in workmux adds
`quota.reserve_pct_per_worker` (default `5`) to every window of its harness/pool so bursts
spread across harnesses; the hard `block_at_used_pct` (80%) still checks real readings only.

A candidate's pressure is the max `projected_pct` over its windows (pool + harness). The
preferred candidate stays unless its pressure reaches `quota.balance.soft_projected_pct`
(default `80`). Then `fleet-route` picks the later candidate with the lowest pressure that is
at least `min_advantage_pct` (default `15`) below the preferred one; among contenders within
`tie_within_pct` (default `5`) points of the lowest, it prefers the one whose driving window
resets soonest ("use it or lose it"). Each command prints the reason (`balanced:` with used,
reservation, % gone, pace and projected at reset; `balanced.from`, `balanced.to` and
`balanced.reason` in `--json`; `spawn` also records it on the worker). `fleet-route usage`
shows the same per-window breakdown.

Unknown windows (`used_pct: null`, not `disabled`) mark a candidate **partial**: it can still
be picked in order, balancing only moves *to* it when its advantage is at least
`2 × min_advantage_pct`, and picking it carries a warning naming the unknown window. Never
targeted by balancing: a candidate with no known window reading, or marked `"balance": false`
in `fleet-models.json` (the Copilot and OpenCode fallbacks). Both are still used when
everything above them is blocked. Remove `quota.balance` to turn balancing off; missing keys
inside `quota` or `quota.balance` fall back to defaults.

Each harness also sets `max_concurrent` (defaults: `claude-code` 4, `agy` 3, `copilot` 2,
`opencode` 2). Live `working`/`waiting` fleet-route workers and in-flight spawns count
against their harness's cap. `spawn` reserves a slot atomically with candidate selection
and releases it if `workmux add` fails; `pick`/`spawn` skips capped harnesses with
`at concurrency cap (n/n)` and exits 3 when none remain. `fleet-route usage` shows
`live/cap workers` per harness.

## Quota marks, rate limits and `check` status (`fleet-route sync`, `wait`)

`fleet-route pick` runs `fleet-route sync` first, which marks exhausted harnesses from:

- quota errors in live workers' terminal output (`workmux capture`) or workmux `check`
  status `detail` (matched against `workmux.quota_patterns` in `fleet-models.json`) when
  the error pins the reset down ("Resets in 2h10m", or OpenCode/z.ai's "Usage limit reached
  for 5 hour", marked until that window's end because its reset time names no zone);
- agy's own logs (`~/.gemini/antigravity-cli/log`), since agy can stall instead of
  ending its turn.

Transient request rate limits (`workmux.rate_limit_patterns`: `"Rate limit reached for
requests"`, HTTP 429, `"too many requests"`, concurrency errors) are **not** quota errors:
they never mark a harness and never count toward the circuit breaker. `fleet-route wait`
exits `7` for them, and `--retry-rate-limit [--backoff 90s] [--max-retries 5]` sleeps the
backoff, sends `"Continue where you left off."`, and keeps waiting.

Workmux's `check` status (stopped on a quota or rate limit, with optional `detail`) is never
treated as finished work by `wait`, `sync`, `cleanup` or `handoff`: its `detail` (falling
back to `workmux capture`) classifies transient rate limits (exit 7) vs. usage limits
(exit 4; unclassified `check` counts as suspected usage limit, never `done`).

Quota-like errors with no reset from 2+ workers on one harness within an hour mark it
with the reset unknown (circuit breaker), so new workers stop landing on a dead plan. A
single unexplained quota-like error is only "suspected". Claude Code's limit message
gives a wall-clock reset with no date, so it is only "suspected" too: toktop's reading is
what blocks Claude Code. A later finished turn clears what `sync` marked; manual marks
are never touched. Marking by hand when `sync` can't read an error is in SKILL.md.
