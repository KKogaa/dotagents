# Fleet profile: personal

Applies to repos whose `origin` remote is owned by `KKogaa` (check with
`git remote get-url origin`). The folder a repo is cloned into doesn't matter.

## GitHub account

Personal repos belong to `KKogaa`. Scripts and workmux set the GitHub identity for `KKogaa` repos automatically; don't switch accounts globally or prefix commands with a token.

If `git push` over HTTPS fails with a 403, run `gh auth setup-git` once. A repo with no `origin` remote has nowhere to open a PR: stop at the commit and tell the user.

## Base branch

The remote's default branch (`master` or `main`). Personal repos often deploy on push to it, so never push it directly.

## PR

- Base: the default branch. Normal (not draft) PRs.
- Body sections: **Summary**, **Changes**, **Verification** (verifier table), **Review** (verdict and nits), **Deployment notes**.
- When working from an issue: branch `<type>/<issue-number>-<slug>`, and `Closes #<n>` at the end of **Summary**. Personal PRs target the default branch, so the issue closes automatically on merge.

## Merge policy

- **Auto-merge:** once a PR passes the reviewer gate (`Ready to merge`, 0 unresolved Blocker/Important) and any E2E run is reported, run `fleet-merge` and end; never wait for CI or run `gh pr merge` to merge it yourself:
  ```bash
  ~/.aiglobal/bin/fleet-merge <n>
  ```
  It returns at once: GitHub auto-merge or a background watcher squash-merges with the `KKogaa` account once CI is green and deletes the branch. Red CI comes back to the worker (if still running) or to the orchestrator.
- **Who runs it:** the `developer` agent. Merge order across parallel PRs is a hold, not an instruction in the prompt: the orchestrator spawns the later worker with `--hold "merge order" --until <earlier pr>` (or runs `fleet-worker hold`). A worker whose `fleet-merge` is refused ends naming the hold; once the earlier PR merged, the orchestrator runs `fleet-merge` (if the sibling PR conflicts, send it back to its worker to merge the base in and re-verify first).
- **Pushing to an armed PR:** first run `gh pr merge <n> --disable-auto`; then push, get the review again and re-run `fleet-merge`.
- **After the merge:** never run `workmux merge`, `git merge` or a push to the base branch.
- **Walking skeleton (`tech-lead`):** the human merges it, or the `tech-lead` does when the human says so.
- All other gates (verification, push confirmation, reviewer) remain mandatory before merging.
