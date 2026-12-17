# Merging reviewed PRs

Who merges and when is in the profile's "Merge policy" section. This is how `fleet-merge` and
its watcher behave.

## Merging without waiting for CI

When the profile's merge policy calls for it, `fleet-merge` (`KKogaa` repos only; arguments
`<pr|worker> [--repo <dir>]`) returns at once:

- It enables GitHub auto-merge when the repo allows it **and** the base branch has required
  checks (without any, GitHub would merge with CI still pending). Otherwise its watcher
  squash-merges once every check passed.
- The watcher (`tmux run-shell -b`, log in `handoffs/merge-*.log`) starts `pull_request`
  workflows that have no run after `merge.grace_seconds` when they also have
  `workflow_dispatch` with no required inputs, so deploys and releases are never started.
- It reads required check results from both `statusCheckRollup` and commit `check-runs` on
  the reviewed head. When a `KKogaa` fork only runs CI via `workflow_dispatch` (so GitHub
  never links the check suite to the PR), `fleet-merge` prints a one-time warning to enable fork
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
  The profile's merge policy says what to do before pushing to an armed PR.
- A reboot or tmux server exit kills the watcher: run `fleet-merge` again.
