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

- **Auto-merge:** once a PR passes the reviewer gate (`Ready to merge`, 0 unresolved Blocker/Important), hand it to `fleet-route merge` and clean up the session. It squash-merges with the `KKogaa` account and deletes the branch once CI is green; never wait for CI or run `gh pr merge` yourself:
  ```bash
  ~/.aiglobal/bin/fleet-route merge <n>
  ~/.aiglobal/bin/fleet-route cleanup --self   # in a worker, last step
  ~/.aiglobal/bin/fleet-route cleanup --kill   # orchestrator, for the workers left
  ```
- **Who runs it:** the `developer` agent, or the orchestrator when it controls merge order across parallel PRs (if a sibling PR conflicts after a merge, send it back to its worker to rebase and re-verify, then merge).
- All other gates (verification, push confirmation, reviewer) remain mandatory before merging.
