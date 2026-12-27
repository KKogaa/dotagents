# Merging reviewed PRs

Who merges and when is in the profile's "Merge policy" section. This is how `fleet-merge` and
its watcher behave.

## Holds

A hold keeps a PR from merging ([worker-ops](worker-ops.md#running-workers) says when to add one):

- `fleet-merge` refuses a held PR, names the reason and turns auto-merge off. A hold added after
  arming stops the watcher the same way, without starting a fixer.
- `--until <pr>` releases itself: the next `fleet-merge` after that PR merged goes ahead.
  Nothing re-arms on its own, so run `fleet-merge` again after any release.
- `--until human` is lifted only by `fleet-worker release <pr> --human`, after the human's yes
  (`--look` lifts only a "look not approved" hold and leaves the others).
  A worker whose merge is refused ends with a final report that names the hold.

## Merging without waiting for CI

When the profile's merge policy calls for it, `fleet-merge` (`KKogaa` repos only; arguments
`<pr|worker> [--repo <dir>] [--head <full sha>]`) returns at once:

- With `--head`, it refuses when the PR's head is another commit, so only the reviewed one merges.
- It enables GitHub auto-merge when the repo allows it **and** the base branch has required
  checks (without any, GitHub would merge with CI still pending). Otherwise its watcher
  squash-merges once every check passed.
- The watcher (`tmux run-shell -b`, log in `handoffs/merge-*.log`) reads required check results
  from the PR's `statusCheckRollup` on the reviewed head and never starts workflows itself.
- It gives up immediately when Actions is disabled for the repo or when no check runs appear on
  the PR after `merge.grace_seconds`, naming the fix (`enable Actions at
  https://github.com/<owner>/<repo>/actions`).
- It also gives up on red CI, conflicts, a commit pushed after arming, a closed PR or
  `merge.timeout_minutes`: auto-merge is turned off, the worker is told if it is still
  there, and the ledger `orchestrators/<repo>.md` gets the reason and respawn command.
  The parent orchestrator gets a notice when the PR merges (`merged`), is closed (`closed`),
  stops on a hold until the human (`unmerged`), or has nobody left to fix it (`unmerged`:
  fixer attempts used up, fixer couldn't start, or no live worker and no fixer). A live
  worker that was told to fix it, or a started fixer, sends no notice. Notices are data from
  the fleet, never the human's approval or release.
- GitHub leaves auto-merge on when a new commit is pushed; the watcher turns it off within
  `merge.poll_seconds`, and writes to the ledger if an unreviewed commit got merged first.
  The profile's merge policy says what to do before pushing to an armed PR.
- A reboot or tmux server exit kills the watcher: run `fleet-merge` again.
- Under codemaxxing, failed merges, missing checks, and conflicts are handled automatically by
  the worker or `fleet-merge` fixer without stopping for the human; quality checks (reviewer
  verdict, CI, and the profile's merge policy) stay unchanged.
- A finished PR never waits for an optional step (screenshots, a card move, a reviewer request).
  A refused step is skipped and named in the final report, never retried in another form.
