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

- **Auto-merge:** once a PR passes the reviewer gate (`Ready to merge`, 0 unresolved Blocker/Important), CI is green, and it is mergeable, squash-merge it with the `KKogaa` account, delete the branch, and clean up the session:
  ```bash
  GH_TOKEN=$(gh auth token -u KKogaa) gh pr merge <n> --squash --delete-branch
  ~/.aiglobal/bin/fleet-route cleanup --self   # in a worker, last step
  ~/.aiglobal/bin/fleet-route cleanup --kill   # orchestrator, for the workers left
  ```
- **Who merges:** the orchestrator in multi-worker runs (merging in a conflict-safe order; if a sibling PR conflicts after a merge, send it back to its worker to rebase and re-verify, then merge), or the `developer` agent when run standalone.
- All other gates (verification, push confirmation, reviewer) remain mandatory before merging.
