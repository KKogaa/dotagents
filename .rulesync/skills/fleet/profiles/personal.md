# Fleet profile: personal

Applies to repos whose `origin` remote is owned by `KKogaa` (check with
`git remote get-url origin`). The folder a repo is cloned into doesn't matter.

## GitHub account

Personal repos belong to `KKogaa`. If the active `gh` account is a different (e.g. work) account, it can't push here. Don't switch accounts globally; prefix every `gh` command with the personal token:

```bash
GH_TOKEN=$(gh auth token -u KKogaa) gh pr create ...
```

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
- **Who runs it:** the `developer` agent. When the handoff says the orchestrator controls merge order across parallel PRs, the developer ends without running it and the orchestrator does, one at a time, confirming each merge (`gh pr view <n> --json state`) before the next dependent one (if a sibling PR conflicts after a merge, send it back to its worker to rebase and re-verify, then merge). An unattended (codemaxxing) orchestrator merges the PRs it controls itself.
- **Pushing to an armed PR:** first run `gh pr merge <n> --disable-auto`; then push, get the review again and re-run `fleet-merge`.
- **After the merge:** never run `workmux merge`, `git merge` or a push to the base branch.
- **Walking skeleton (`tech-lead`):** the human merges it, or the `tech-lead` does when the human says so.
- All other gates (verification, push confirmation, reviewer) remain mandatory before merging.
