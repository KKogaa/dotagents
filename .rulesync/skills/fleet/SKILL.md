---
name: fleet
description: >-
  Route software work to the dotagents agent fleet (the software factory)
  instead of choosing an approach yourself: product-owner for ideas and
  backlogs, tech-lead for project setup and technical decisions, developer
  (using pstack playbooks and skills inside the dotagents SDLC shell) to
  implement a story or task through to a PR, reviewer to review it. Also covers
  running that work in workmux workers (a git worktree and tmux window each) —
  including parallel workers across repos or within a single repo when safe —
  with a prompt that names the agent. Use whenever the user asks to plan, build,
  implement, change, fix or review software, to "use my agents / fleet /
  factory", or to run a task "in workmux" or "in a worker".
targets:
  - '*'
---
# Fleet: route work to the software factory

The software factory is the set of agents installed from dotagents. Your job is to
pick the right one, hand it everything it needs, and keep the human in the loop.
Don't do the work yourself with ad-hoc tools when one of these agents owns it, and
don't substitute another workflow for it.

## Which agent

| The work | Agent | Notes |
|---|---|---|
| A rough idea, "explore this", a new epic, "create the backlog" | `product-owner` | Runs `product-explorer` subagents for discovery, then writes epics and stories on a GitHub Project after the human approves. |
| A new project: stack, ADRs, repo setup, walking skeleton, CI, AGENTS.md; or one technical decision that needs an ADR | `tech-lead` | Run after `product-owner` for a new product. |
| Implement a story, bug, refactor, or task through to a PR; "work on #N", "next story", "keep going"; follow up on a PR's CI and review comments | `developer` | Uses pstack playbooks (`feature`, `bug-fix`, `refactoring`, `investigation`) and principles inside the dotagents SDLC shell: runs `e2e` when `.claude/fleet.md` has an E2E section, verifies acceptance criteria and checks, asks before pushing, opens the PR, and runs the single reviewer gate. |
| Review a PR or branch, or re-review after fixes | `reviewer` | Single verifier gate to move a story to Done. Delegates to CIX's `inic-pr-review` (`cix-pr-reviewer` + `cix-pr-verifier`) for non-personal projects, and runs the built-in generic review (`review-verifier`) for personal projects (`origin` owned by `KKogaa`). Posts to the PR only after the human confirms; read-only (never approves or merges itself). Passing unlocks auto-merge in personal projects; in non-personal projects, Done = PR to `develop` created and merging stays with the human. |

The order for a new product is product-owner → tech-lead → developer (running ready
independent stories in parallel when safe, each verified by `reviewer` before Done). For greenfield design and architectural
health, use `grill-with-docs` (backed by `grilling` and `domain-modeling` for
`GLOSSARY.md` + ADRs), `codebase-design`, and `improve-codebase-architecture`. For
an existing repo, start at developer (or use the standalone pre-dev & craft skills
directly: `sharpen`, `reframe`, `how`, `why`, `architect`, `blast-radius`, `tdd`,
`correct`, `unslop`, plus the language best-practices skills `typescript-best-practices`,
`java-best-practices`, `quarkus-best-practices`, `python-best-practices`,
`go-best-practices`).

Agents meant to be called only by another agent: `product-explorer` (by
product-owner and tech-lead), `e2e` (by developer), `review-verifier` (by
`reviewer` in personal projects), and `cix-pr-verifier` (internally by
`cix-pr-reviewer` in non-personal projects).

## Profiles and project config

Two kinds of file tell the agents how a project works; they read them themselves,
but name them in a handoff when the work depends on them:

- **Profiles** in this skill's `profiles/` folder: one per GitHub owner (`personal.md`
  for `KKogaa`; local-only ones such as `cix.md` for `CIX-SOFTWARE-LABS`). Each sets the
  GitHub account, base branch, branch name and PR format. Pick by the owner of the
  repo's `origin` remote (`git remote get-url origin`), never by folder path, so the
  choice is the same in any clone, worktree or machine. No `origin`: ask which
  profile applies.
- **Project config** `.claude/fleet.md` in a repo or a workspace folder: how the repos relate, verification commands (full and
  fast), safety limits, review checklist, what a push deploys, and the E2E section.
  Template:

  ```markdown
  # Fleet config for <project>
  ## Layout
  <single repo | workspace: the repos and each one's base branch>
  ## How the repos relate
  <who calls whom (HTTP, queues, events), shared libraries, shared tables>
  ## Verification
  <full checks (whole suite, coverage, lint, static analysis) and fast checks (affected tests only) per stack>
  ## Review checklist
  <project rules the reviewer must check>
  ## Deployment
  <what a push or merge to each branch deploys>
  ## E2E
  <environment, allowed resources, secrets, trigger, observe, test data, limits>
  ```

  When a project has none and you had to guess something important (base branch,
  how to test), offer to write one.
- **Project context vs. fleet code standards (`references/code-standards.md`):**
  repo docs (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`,
  `.github/instructions/*`, `CONTRIBUTING.md`) are **project context only**
  (commands, layout names, domain terms, services, environments, DoD checks). Code
  style and practices always come from the fleet (repo package/folder names with
  fleet rules); enforced CI tooling still must pass (note genuine conflicts instead
  of disabling tools). `.claude/fleet.md` and profiles still govern workflow,
  checklists, and safety limits.

## Work without a GitHub issue

`developer` expects a story on the repo's GitHub Project. When the work is tracked
somewhere else (for example a Jira ticket) or is only a description, tell it so in
the prompt: there is no GitHub issue, skip the board moves, use the ticket id for the
branch name and PR title, and give it the acceptance criteria. If the human gave none,
write them from the request and confirm them before handing off.

## Before handing off

Subagents and new sessions don't see this conversation. A good handoff carries:

- the goal and the acceptance criteria (what "done" means);
- what you already found: the files and patterns to reuse, the root cause (for
  multi-service bugs, trace the observed vs. expected timeline against actual code in
  every involved repo before proposing a new column or cross-repo contract), data or
  environment facts (scrub real PII/phone numbers from incident traces or flag them as
  never-commit), and the decisions the human has made;
- open decisions, with your recommendation, for the agent to confirm with the human;
- the repo(s), base branch, ticket id, and paths to project config the agent might not
  find on its own (see workmux below);
- safety limits: what must not run locally, which environments are off limits, and
  whether anything may send real messages or touch production data.

If the request is still vague, ask the human the one or two questions that change the
plan before handing off. Don't make them write the prompt.

## Running the work in workmux workers

workmux is where the fleet works: each worker is a git worktree and branch next to the
repo (`<repo>__worktrees/<name>`) with the agent running in its own tmux window. When
`workmux` is installed and you are inside tmux, send implementation and review work to
workers instead of running the agent in this session. Run it here only when workmux isn't
installed, when the human asks for it, or for read-only questions and discovery you need
before writing the handoff. If you are a worker yourself (your prompt starts with the
fleet worker rules), do the work here with the agent you were given; don't spawn yourself
again.

You, in the human's own session, are the orchestrator: there is no orchestrator
session and no push event from workers. You learn what a worker did by blocking on
`fleet-route wait` or `fleet-route send` and reading its output.

- Setup: `~/.aiglobal/bin/dotagents doctor` checks workmux, tmux and workmux's status hooks
  per harness. Without the hooks workmux reports no status, so `wait` can't see the
  worker: ask the human to run `workmux setup --hooks` (it is interactive). Worktrees sit
  next to the repo, so a worker finds a workspace's `.claude/fleet.md`, `AGENTS.md` and
  `CLAUDE.md` by walking up parent folders. agy and Claude Code ask to trust a new folder
  before they start. For agy, `fleet-route spawn` adds the worker's exact worktree path to
  `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json` first (agy doesn't
  trust subfolders of a trusted folder), and `cleanup` removes it with the worker. A
  `spawn --pr` worker checks out someone else's code, so it is never trusted for you: tell
  the human to accept agy's trust dialog in its window (`workmux dashboard`) after reading
  what the PR changes, or `wait --first-turn` exits 6 there. For Claude Code, accept the dialog once in a parent
  folder of the repos (Claude Code does trust subfolders), or every Claude worker stops at it.
- **Parallel workers (across repos and within a single repo):** every worker has its own
  worktree and branch, so the fleet can run several `developer` workers in parallel both
  across repos **and within the same repo** when stories are safely independent:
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
- Start a worker with `fleet-route spawn`: it picks the harness and model (see "Choosing
  the model"), writes the prompt (the fleet worker rules from
  `references/worker-rules.md`, which make it act **directly** as the agent, followed by
  your handoff) and runs `workmux add` in the repo:

  ```bash
  cd <repo> && ~/.aiglobal/bin/fleet-route spawn developer feat/<issue>-<slug> --prompt-file <handoff.md>
  ```

  The base defaults to `origin/develop` when the repo has it, else origin's default
  branch; `--base <branch>` overrides it, `--pr <n>` checks out a PR instead, `--repo <dir>`
  targets another repo. It prints the worker as `<project>:<name>`; use that everywhere.
  Only workers started by `spawn` (or `handoff`) are recorded, so `cleanup` never touches
  the human's own workmux worktrees. For a one-off by hand,
  `workmux add <branch> -b -a "$(fleet-route pick developer --agent-cmd)" -P <prompt>` works
  too, but isn't recorded.
- **Spawn check (required after every spawn):** run
  `fleet-route wait <worker> --first-turn` to confirm the worker started. If it exits
  non-zero (6: never reported a status or its agent is gone; 4: quota error, already
  marked), release any board claim (`board release <issue>`) and move the task with
  `fleet-route handoff <worker>`.
- **Waiting and talking to a worker:** `fleet-route wait <worker> [--timeout 10m]` blocks
  until its turn ends; `fleet-route send <worker> "<text>"` (or `--file`) sends the human's
  answer and waits for the next turn. Exit codes: 0 done (read its output with
  `workmux capture <worker>` before acting), 2 waiting for the human (relay the question;
  never answer a plan or approval gate on their behalf), 4 usage limit, 5 timeout,
  6 agent gone. agy reports no waiting status: when an agy worker shows done (or still
  shows working at the timeout), `fleet-route` reads its output and returns 2 if it ends
  by asking the human something, so never treat an agy "done" as finished without that
  check. For several workers at once, `workmux wait <a> <b> --status done --any`, then
  `fleet-route wait <that worker> --any` for the checks. The human can watch all of them
  with `workmux dashboard` or `workmux sidebar`.
- A worker done with a pending background subagent is stalled: `fleet-route send` it to
  collect the result in the foreground.
- **Merge policy (by profile):**
  - **Personal projects (`origin` owner `KKogaa`):** auto-merge. Once a PR passes the
    reviewer gate (`Ready to merge`, 0 unresolved Blocker/Important), CI is green, and
    it is mergeable, squash-merge it with the `KKogaa` account
    (`GH_TOKEN=$(gh auth token -u KKogaa) gh pr merge <n> --squash --delete-branch`)
    and clean up the worker. In multi-worker runs you (the orchestrator) merge in a
    conflict-safe order (if a sibling PR then conflicts, send it back to its worker to
    rebase and re-verify, then merge); a standalone `developer` merges it itself.
  - **Non-personal projects (e.g. `CIX-SOFTWARE-LABS`):** Done = PR into `develop`
    created, reviewer gate passed, CI green. **Never merge** (human merges). The worker
    moves the story to Done and ends with a short final report; you run
    `fleet-route cleanup --kill` right away (no idle wait). Resume later for teammate
    comments with `fleet-route spawn developer --pr <n> --repo <repo> --prompt "<what to address>"`.
- **Worker cleanup:** when a story is Done (personal: merged; non-personal: PR created,
  reviewer passed, CI green, clean) or abandoned, run `fleet-route cleanup --kill`.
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
- `developer` runs the single verification gate before moving a story to Done
  (invoking CIX's `cix-pr-reviewer` directly in non-personal projects, or `reviewer`
  in personal projects), so don't spawn a duplicate reviewer worker after every worker
  PR. Spawn a reviewer worker only for an external PR or an on-demand review:
  `fleet-route spawn reviewer --pr <pr> --repo <repo> --prompt "Review PR #<pr>."`
- Keep a ledger at `~/.local/state/dotagents/orchestrators/<repo-or-workspace>.md`: the
  goal, each worker (`<project>:<name>`) with its task and state, the decisions the human
  made, the gates waiting on the human, and the next step. Update it after every spawn,
  decision and worker report, in a few lines, never with secrets. If this session runs
  out of quota, the human continues in another harness from that ledger; nothing it was
  waiting on counts as approved.
- Permissions: `fleet-route permissions` shows each harness's own rule counts (never rule
  contents or env values). workmux starts each harness with its own settings, so behavior
  can differ between harnesses. A denied tool call stays denied: ask the human; never retry
  it another way or loosen a permission to get around it.
- Credentials: never print, echo or pass token values in prompts, handoffs, reports or
  command arguments. Inspect config by key names, counts or `jq 'keys'`; `GH_TOKEN=$(gh
  auth token -u <login>) <cmd>` is fine because the value only reaches the child's
  environment. Don't revoke, rotate or edit tokens; tell the human what needs rotating.

## Choosing the model

The fleet runs primarily on **Claude Code** and **agy** (Antigravity CLI). GitHub
Copilot is a backup when both are unavailable or exhausted, and OpenCode is the final
fallback. Both primary harnesses have every fleet agent and skill: Claude Code through
rulesync, agy through the `dotagents` plugin that `bin/agy-plugin` builds.

`~/.aiglobal/fleet-models.json` lists, for each role, the harness and model to try in
order; `~/.aiglobal/bin/fleet-route` picks the first one that is installed, signed in
and has quota left (read from toktop, see below):

Top-level roles use flagship models tiered by effort (`plan` at `high`,
`developer`/`review` at `medium`, `scout` at `low`), while core agents inherit the
session model everywhere and mechanical/read-only subagents (`comment-sicko`, `e2e`,
`review-verifier`, `product-explorer`) use lighter models (`flash_lite` tier in agy,
which resolves to `gemini-3.5-flash-lite`; `sonnet` in Claude Code;
`zai-coding-plan/glm-5.3-flash` in OpenCode) defined in their agent frontmatter:

| Role | Agents | First choice | Then |
|---|---|---|---|
| `plan` | product-owner, tech-lead | agy `gemini-4-neon-high` | Claude Code `opus` (high), agy `claude-opus-5-5-high` |
| `review` | reviewer, cix-pr-reviewer | agy `gemini-4-neon-medium` | Claude Code `opus` (high), agy `claude-opus-5-5-high` |
| `implement` | developer | agy `gemini-4-neon-medium` | Claude Code `sonnet` (medium), Claude Code `opus` (medium), agy `claude-opus-5-5-medium` |
| `light` | developer, picked per task | agy `gemini-4-neon-low` | Claude Code `sonnet` (medium) |
| `scout` | product-explorer, review-verifier, comment-sicko, e2e | agy `gemini-4-neon-low` | Claude Code `sonnet` (low), agy `claude-opus-5-5-low` |

`light` is opt-in: spawn `developer` with `fleet-route spawn light ...` (not
`spawn developer`) only for mechanical, low-risk tasks such as `no-comments` cleanup,
docs, renames, formatting or dependency bumps. Anything with real logic, debugging or
cross-repo changes stays on `implement`. Every gate (verification, push, reviewer)
still applies.

Don't respawn a task in a fresh session when its session stops or hits a limit, and
don't run the same review on several harnesses at once: every new session re-reads the
repo and instructions from scratch. Continue it with `fleet-route handoff <worker>`.

GitHub Copilot follows those candidates with Copilot Fusion Auto (`--model auto`) for
every role. Each harness entry in the file names its CLI and its model and effort flags,
which become the worker's command (`copilot --model auto`, `claude --model opus --effort
high`, `agy --model gemini-4-neon-medium`). The file is the source of truth; this table is
a summary.

- `fleet-route pick <role|agent> --agent-cmd` prints the agent command for
  `workmux add -a`; `--json` gives the choice and why others were skipped. `spawn` picks
  the same way.
  Exit code 3 means nothing is available: tell the human rather than picking a model
  yourself.
- Quota left: never estimate it from token counts, from how much work was done, or from
  memory. `fleet-route pick` already reads it from toktop (`toktop quota --json`: %
  used and reset time per harness and window, agy split into its Gemini and Claude/GPT
  pools) and skips a harness or pool once a window reaches `quota.block_at_used_pct`
  (80% in `fleet-models.json`, so the fleet leaves 20% of every window for the human)
  until it resets; a pick past the 70% threshold carries a `note:` (`warnings` in
  `--json`). Never route around that reserve by marking a harness `ok` or picking a
  model by hand. Mention that note to
  the human when you start long work on it. To answer "how much is left", run
  `fleet-route usage` or `toktop quota` and quote it, with the reset time. If it says
  quota wasn't read (toktop missing or failing), say so; don't fill in a number.
- `fleet-route usage` also shows tokens per model over the last 5h and 7d, workers
  included.
- Quota: `fleet-route pick` runs `fleet-route sync` first, which marks exhausted
  harnesses from: quota errors in the last lines of live workers' output (`workmux
  capture`, matched against `workmux.quota_patterns` in `fleet-models.json`) when the
  error pins the reset down ("Resets in 2h10m", or OpenCode/z.ai's "Usage limit reached
  for 5 hour", marked until that window's end because its reset time names no zone); and
  agy's own logs (`~/.gemini/antigravity-cli/log`), since agy can stall instead of ending
  its turn. Quota-like errors with no reset from 2+ workers on one harness within an hour
  mark it with the reset unknown (circuit breaker), so new workers stop landing on a dead
  plan. A later finished turn clears what `sync` marked; manual marks are never touched.
  Claude Code's limit message gives a wall-clock reset with no date, so it is only
  "suspected": toktop's reading is what blocks Claude Code. A single unexplained quota-like error is only "suspected". When a
  harness reports a quota error `sync` can't read, mark it yourself:
  `fleet-route mark <harness> exhausted --until <reset as ISO with zone> --reason "<short summary, no secrets>"`
  (or `--for <duration>` when the error gives a duration). If the error states no reset,
  or no time zone for it, leave `--until`/`--for` off: the harness then stays
  unavailable until `fleet-route mark <harness> ok`. Never guess a reset time.
- agy quota pools: agy's Gemini and Claude models have separate quotas, so mark the
  pool of the model that hit the error (`agy:gemini` or `agy:claude`), not all of
  `agy`. The other pool stays routable. `fleet-route usage` shows agy quota and tokens per pool.
- A worker can't change harness, and a model is never switched inside a running
  worker. To move a stopped worker's work, run `fleet-route handoff <worker>` (after its
  turn ended): it saves the old worktree's uncommitted changes as a patch without
  touching that worktree, writes a handoff task naming the new harness and model, and
  prints the `fleet-route spawn` (a new branch from the old one; the new worker pushes to
  the old branch, where any PR lives) for the next available candidate. For agy it uses
  the model the worker was spawned with, so it can move from Gemini to agy Claude;
  `--from-model <model>` overrides it, and a worker `spawn` didn't start skips all of agy
  unless one pool is marked. Show the human the plan, then run it or pass `--spawn`.
  Leave the old worker alone; the human decides whether to remove it.
