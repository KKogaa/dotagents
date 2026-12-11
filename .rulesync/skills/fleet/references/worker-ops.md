# Worker operations: parallel waves, cleanup, quota balancing and marks

Detail for the `fleet` skill's workmux section: how to plan a parallel wave, and how
`fleet-route cleanup` and `fleet-route sync` apply the rules in SKILL.md.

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
   notes for its owned boundaries and contracts.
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
   - Verification & review gate: every PR passes full checks, e2e (when configured), push gate, and its reviewer (`cix-pr-reviewer` in non-personal repos, `reviewer` in personal repos) before Done
   ```
   Never skip verification, push confirmation, or reviewer gates for parallel speed.

## Worker cleanup

Run `fleet-route cleanup --kill` when a story is Done (personal: merged; non-personal: PR
created, reviewer passed, CI green, clean) or abandoned.

- Dry run: `fleet-route cleanup [--repo <dir>] [--idle <dur>] [--json]` prints each
  candidate's reason and skip reasons.
- Immediate (no idle wait): merged/closed PRs, 0-commit dead spawns (agent gone and
  window closed), and non-personal open PRs that passed the reviewer gate with green CI,
  a clean tree, and nothing unpushed (prints the `fleet-route spawn --pr` to resume).
- Idle past `cleanup.idle_hours` (`fleet-models.json`, default 24h): finished 0-commit
  or pushed workers, reviewer workers, and superseded PRs.
- Commits ahead of base are safe when HEAD matches a merged PR's `headRefOid`, when
  changed files match base (squash merge), or when every commit is on `origin/*` via
  `git cherry`. Never removes working workers, workers waiting on the human under the
  threshold, owned open PRs (except ready non-personal PRs), or unpushed commits.
- Removing is `workmux remove <name> --force --keep-branch` (the local branch stays).
  Dirty worktrees: `--kill` writes uncommitted changes, untracked files included, to
  `~/.local/state/dotagents/handoffs/<project>-<name>-<date>.patch` first and skips them
  unless `--kill-dirty` is passed.
- Schedule: `dotagents setup` installs an hourly Linux systemd user timer
  (`dotagents-cleanup.timer`, logs to `~/.local/state/dotagents/cleanup.log`; checked
  by `dotagents doctor`). Opt out: `--no-timer`, `DOTAGENTS_NO_CLEANUP_TIMER=1`, or
  `systemctl --user disable --now dotagents-cleanup.timer`. (macOS `launchd`: follow-up.)

## Dashboard label

`spawn` and `handoff` pass `--label "<agent> · <model>/<effort>"` (e.g. `developer · sonnet/medium`; no `/effort` when there is none) to `workmux add`, so the dashboard shows who runs there. Support is detected once per run from `workmux add --help`; older workmux gets no flag.

## Balancing by quota left (`quota.balance`)

`pick`, `spawn` and `handoff` keep the candidate order until the first available
candidate is `soft_used_pct` (60) used. Then they take the first later candidate that is
at least `min_advantage_pct` (15) points less used, and each command says so (`balanced:`,
or `balanced.from` and `balanced.reason` in `--json`; `spawn` also records it on the
worker). "Used" is the fullest of a harness's
or pool's toktop windows (5h, weekly), shown by `fleet-route usage`.

Never taken this way: a candidate with no quota reading, or marked `"balance": false` in
`fleet-models.json` (the Copilot and OpenCode fallbacks, so a role never drops to a much
weaker model just to even out quota). Both are still used when everything above them is
blocked. `block_at_used_pct` always applies. Remove `quota.balance` to turn it off; it is
also off when either of its two settings is missing or not a number.

## Quota marks (`fleet-route sync`)

`fleet-route pick` runs `fleet-route sync` first, which marks exhausted harnesses from:

- quota errors in the last lines of live workers' output (`workmux capture`, matched
  against `workmux.quota_patterns` in `fleet-models.json`) when the error pins the reset
  down ("Resets in 2h10m", or OpenCode/z.ai's "Usage limit reached for 5 hour", marked
  until that window's end because its reset time names no zone);
- agy's own logs (`~/.gemini/antigravity-cli/log`), since agy can stall instead of
  ending its turn.

Quota-like errors with no reset from 2+ workers on one harness within an hour mark it
with the reset unknown (circuit breaker), so new workers stop landing on a dead plan. A
single unexplained quota-like error is only "suspected". Claude Code's limit message
gives a wall-clock reset with no date, so it is only "suspected" too: toktop's reading is
what blocks Claude Code. A later finished turn clears what `sync` marked; manual marks
are never touched. Marking by hand when `sync` can't read an error is in SKILL.md.
