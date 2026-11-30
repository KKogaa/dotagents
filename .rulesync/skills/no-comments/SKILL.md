---
name: no-comments
description: >-
  Remove comments from a branch's diff: runs the comment-sicko subagent, checks
  its edits, fixes the code it flags so the comments are not needed, and keeps
  only the Javadoc the repo's checkstyle requires (one summary sentence each).
  Use before opening or updating a PR, or when asked to strip comments or
  Javadoc from a change.
targets:
  - '*'
---
# No comments

Adapted from pstack's `no-comments` (cursor/plugins, commit `b1fbf4b`, MIT) for
Java services with checkstyle-required Javadoc.

## Scope

Use the files or diff the caller names. Otherwise use the current branch's diff
against its base branch, including the working tree: `develop` if `origin/develop`
exists, otherwise `main`. Never edit lines outside the scope.

## Steps

0. **Fast pre-check (skip subagent when empty).** Run a quick grep over added non-Markdown
   lines in the branch diff:
   `git diff <base>...HEAD -- ':(exclude)*.md' | grep -E '^\+[[:space:]]*(//|/\*|\*|#|<!--)' || true`
   - **0 matches**: report "no added comments in diff" and stop (do not spawn `comment-sicko`).
   - **1–2 obvious narration comments** (and no checkstyle Javadoc changes): remove them
     directly yourself and skip spawning `comment-sicko`.
   - **Otherwise**: proceed to step 1.
1. **Baseline.** Record the checkstyle warning count for the scope before any edit
   (in a Maven repo: `mvn -q checkstyle:check`, pointing at `checkstyle.xml` if the
   `pom.xml` does not; the project's `.claude/fleet.md` has the exact command).
2. **Spawn `comment-sicko`** as a subagent with the scope and the base branch. Do
   not restate its rules.
3. **Check its report and diff.** Reject and revert:
   - any edit to application code;
   - edits outside the scope;
   - deleted Javadoc that checkstyle requires (step 6 catches these);
   - a `MUST KILL` with a wrong reason, or a flag on code that is correct as is.

   Before accepting a deletion or keep of an `IMPORTANT` or `do not remove`
   comment, trace its symbol or run the `why` skill on it. If a keep is refuted or
   still unclear, delete the comment. If one report is rejected, rerun
   comment-sicko once with the failure named. If the rerun is rejected too, stop
   and report the skill as failed.
4. **Fix accepted `MUST KILL` flags.** Make trivial fixes directly: rename, extract
   a method, delete a dead path, drop a parameter, use the real API. If a fix needs
   a new shape, run the `architect` skill once for the whole accepted set and
   implement the smallest in-scope version of its sketch. Fix the root cause, not
   a symptom guard. If the root cause is outside the scope, land the smallest
   in-scope fix and report the rest as open. Do not widen the change.
5. **Constraints.** For each deleted constraint comment ("do not remove", "talk to
   X first"), offer the cheapest in-scope encoding: a test, a type, an assertion,
   or a lint rule. Wait for the human's approval; when unattended, encode only
   what the caller pre-approved. Otherwise leave it deleted and report it open.
6. **Verify.** Run the project's fast checks for what changed (tests that cover
   the touched code, plus checkstyle). The checkstyle warning count must not rise
   above the baseline; restore the one-sentence Javadoc for any new
   `MissingJavadocType` or `MissingJavadocMethod` warning.
7. **Report:** comment lines deleted per file, Javadoc kept for checkstyle, reruns,
   `MUST KILL` fixes made, the architect sketch if any, encoding offers and what
   was encoded, constraints left unenforced, and other open work.

Do not commit or push; the caller does that under its own rules.
