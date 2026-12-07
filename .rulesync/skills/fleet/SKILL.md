---
name: fleet
description: >-
  Route software work to the dotagents agent fleet (the software factory)
  instead of choosing an approach yourself: product-owner for ideas and
  backlogs, tech-lead for project setup and technical decisions, developer
  (using pstack playbooks and skills inside the dotagents SDLC shell) to
  implement a story or task through to a PR, reviewer to review it. Also covers
  running that work in Agent Orchestrator (ao) sessions — including parallel
  sessions in isolated worktrees across repos or within a single repo when safe —
  with a prompt that names the agent. Use whenever the user asks to plan, build,
  implement, change, fix or review software, to "use my agents / fleet /
  factory", or to run a task "in ao".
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
  choice is the same in any clone, ao worktree or machine. No `origin`: ask which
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
  find on its own (see AO below);
- safety limits: what must not run locally, which environments are off limits, and
  whether anything may send real messages or touch production data.

If the request is still vague, ask the human the one or two questions that change the
plan before handing off. Don't make them write the prompt.

## Running the work in Agent Orchestrator (ao)

ao is the default place the fleet works. When `ao status` reports `ready`, send
implementation and review work to ao sessions instead of running the agent in this
session. Run it here only when ao isn't installed or running, when the human asks for
it, or for read-only questions and discovery you need before writing the handoff. If
you are already inside an ao worker (the prompt or rules say so), do the work here with
the agent you were given; don't spawn yourself again.

- Setup: `~/.aiglobal/bin/ao-setup check <repo-or-workspace>` shows whether the repos
  are registered with the fleet rules; `ao-setup apply <repo-or-workspace>` registers
  them, sets the base branch (develop when the repo has one), stores the worker's
  harness and model from the `implement` role and the orchestrator's from `orchestrate`
  (so restarted sessions keep them; without a stored model agy falls back to Neon High),
  and writes the rules. It is local and idempotent: run `apply` yourself when a repo
  isn't set up or `check` reports a model change, and say so.
- **Parallel sessions (across repos and within a single repo):** `ao project ls` lists
  registered projects. Every `ao spawn` runs in its own isolated git worktree and
  branch, so the fleet can run multiple `developer` sessions in parallel both across
  repos **and within the same repo** when stories are safely independent:
  1. **Clear stale claims and identify ready independent stories:** before planning a
     wave, run `~/.aiglobal/bin/board stale` (or `--release`) to find In Progress
     stories left behind by dead spawns (no open PR, no remote branch matching the
     issue number, and no live ao session) and release them. Then run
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
     core refactor, or evolving contract, land the prerequisite/contract PR first. Use
     `ao spawn --base <upstream-branch>` to stack a dependent session only when the
     upstream branch's contract is already stable.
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
- Pick the harness and model with `fleet-route` (see "Choosing the model" below), then
  spawn so the worker acts **directly** as the assigned agent (avoiding a nested
  wrapper subagent):

  ```bash
  ao spawn --project <project-id> --mode chat \
    $(~/.aiglobal/bin/fleet-route pick developer --ao-flags) \
    --name "<repo>: <short task>" \
    --prompt "Act directly as the developer agent (read its agent instructions and execute them in this session; do not spawn a nested developer subagent). <handoff>"
  ```

  Write long prompts to a file and pass `--prompt "$(cat <file>)"`.
- **Spawn check (required after every `ao spawn`):** run
  `fleet-route wait <id> --first-turn [--timeout 3m]` to confirm the worker actually
  took its first turn. If it exits non-zero (dead spawn or quota error; quota errors
  automatically run `fleet-route` mark/sync), release any board claim
  (`board release <issue>`) and move the task with `fleet-route handoff <id>`.
- **Merge policy (by profile):**
  - **Personal projects (`origin` owner `KKogaa`):** auto-merge. Once a PR passes the
    reviewer gate (`Ready to merge`, 0 unresolved Blocker/Important), CI is green, and
    it is mergeable, squash-merge it with the `KKogaa` account
    (`GH_TOKEN=$(gh auth token -u KKogaa) gh pr merge <n> --squash --delete-branch`)
    and clean up the session. In multi-worker runs the orchestrator merges in a
    conflict-safe order (if a sibling PR then conflicts, send it back to its worker to
    rebase and re-verify, then merge); when run standalone, `developer` merges it.
  - **Non-personal projects (e.g. `CIX-SOFTWARE-LABS`):** Done = PR into `develop`
    created, reviewer gate passed, CI green. **Never merge** (human merges). The worker
    moves the story to Done, posts a short final report, and runs `ao report --done`;
    the orchestrator runs `fleet-route cleanup --kill` right away (no idle wait). Resume
    later for teammate comments with `ao spawn --claim-pr <n>`.
- **Session cleanup:** when a story is Done (personal: merged; non-personal: PR created,
  reviewer passed, CI green, clean) or abandoned, the worker reports done and the
  orchestrator runs `fleet-route cleanup --kill`.
  - Dry run: `fleet-route cleanup [--project <id>] [--idle <dur>] [--json]` prints each
    candidate's reason and skip reasons.
  - Immediate (no idle wait): merged/closed PRs, 0-commit dead spawns, and non-personal
    open PRs that passed the reviewer gate with green CI, a clean tree, and nothing
    unpushed (prints `ao spawn --claim-pr <n>`).
  - Idle past `cleanup.idle_hours` (`fleet-models.json`, default 24h): finished 0-commit
    or pushed sessions, reviewer sessions, superseded PRs, and standalone sessions
    (clean workspace if git-backed).
  - Commits ahead of base are safe when HEAD matches a merged PR's `headRefOid`, when
    changed files match base (squash merge), or when every commit is on `origin/*` via
    `git cherry`. Never kills active/working sessions, human-gate sessions under the
    threshold, owned open PRs (except ready non-personal PRs), or unpushed commits.
  - Dirty worktrees: `--kill` writes uncommitted tracked diffs to
    `~/.local/state/dotagents/handoffs/<session>-<date>.patch` first and skips killing
    unless `--kill-dirty` is passed.
  - Schedule: `dotagents setup` installs an hourly Linux systemd user timer
    (`dotagents-cleanup.timer`, logs to `~/.local/state/dotagents/cleanup.log`; checked
    by `dotagents doctor`). Opt out: `--no-timer`, `DOTAGENTS_NO_CLEANUP_TIMER=1`, or
    `systemctl --user disable --now dotagents-cleanup.timer`. (macOS `launchd`: follow-up.)
- ao worktrees live outside the workspace folder (under `~/.ao/data/worktrees/`), so
  workspace-level config isn't found by walking parent directories. `ao-setup` writes
  the workspace path into each project's rules; still name any file the task depends on
  in the prompt.
- `--base` defaults to the project's configured base branch; pass it only to override.
- `developer` runs the single verification gate before moving a story to Done
  (invoking CIX's `cix-pr-reviewer` directly in non-personal projects, or `reviewer`
  in personal projects), so the orchestrator doesn't need to spawn a duplicate reviewer
  session after every worker PR. Spawn a standalone reviewer session only for an
  external PR or an on-demand review:
  `ao spawn --project <project-id> --claim-pr <pr> --review $(~/.aiglobal/bin/fleet-route pick reviewer --ao-flags) --name "<repo>: review #<pr>" --prompt "Act directly as the reviewer agent to review PR #<pr> (do not spawn a nested reviewer subagent)."`
- Follow up with `ao session ls`, `ao session history <id>` and `ao send --session <id> --message "..."`.
  Relay the worker's questions to the human; never answer a plan or approval gate on
  their behalf.
- A worker idle with a pending background subagent is stalled: `ao send` it to collect
  the result in the foreground.
- Waiting: workers' `ao report` checkpoints reach the orchestrator without polling, so
  prefer them. When you must block on a session (right after `ao send`), use
  `fleet-route wait <id> [--timeout 10m]` (bounded at 30m, checks every 15s) instead of
  a sleep loop. Exit 0 means its turn ended: read it, since it may be asking a gate
  question. Exit 4 means a usage limit (see below), 5 a timeout. ao 0.15.4 has no
  event stream or wait command for session status.
- Permissions: `fleet-route permissions [--project <id>]` shows the ao project mode and
  each harness's own rule counts (never rule contents or env values). ao applies one
  mode per project and doesn't say how each harness maps it, so behavior can differ
  between harnesses. A denied tool call stays denied: ask the human; never retry it
  another way or loosen a permission to get around it.
- Credentials: never print, echo or pass token values in prompts, handoffs, reports or
  command arguments. Inspect config by key names, counts or `jq 'keys'`; `GH_TOKEN=$(gh
  auth token -u <login>) <cmd>` is fine because the value only reaches the child's
  environment. Don't revoke, rotate or edit tokens; tell the human what needs rotating.
- To see which agents are running inside each session (Claude Code and Antigravity),
  the human can run `ao-agents` (`~/.aiglobal/bin/ao-agents`, linked into `~/.local/bin`
  by `dotagents setup`) in a terminal or an ao terminal tab. Mention it when you start
  workers.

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
| `implement` | developer | agy `gemini-4-neon-medium` | Claude Code `opus` (medium), agy `claude-opus-5-5-medium` |
| `orchestrate` | the ao orchestrator session | Claude Code `sonnet` (low) | agy `gemini-4-neon-low`, Copilot `auto`, OpenCode flash, agy `claude-opus-5-5-low` |
| `light` | developer, picked per task | agy `gemini-4-neon-low` | Claude Code `sonnet` (medium) |
| `scout` | product-explorer, review-verifier, comment-sicko, e2e | agy `gemini-4-neon-low` | Claude Code `sonnet` (low), agy `claude-opus-5-5-low` |

`light` is opt-in: spawn `developer` with `fleet-route pick light --ao-flags` (not
`pick developer`) only for mechanical, low-risk tasks such as `no-comments` cleanup,
docs, renames, formatting or dependency bumps. Anything with real logic, debugging or
cross-repo changes stays on `implement`. Every gate (verification, push, reviewer)
still applies.

Don't respawn a task in a fresh session when its session stops or hits a limit, and
don't run the same review on several harnesses at once: every new session re-reads the
repo and instructions from scratch. Continue it with `fleet-route handoff <id>`.

GitHub Copilot follows those candidates with Copilot Fusion Auto (`auto`) for every
role. AO accepts `--model auto` as a per-session override, but Copilot effort flags are
not supported by AO. The Copilot Auto routing profile (such as `balance`) can be
forwarded through AO project environment settings, but that applies to all sessions in
the project rather than only fleet-routed sessions; this routing does not set it. The
file is the source of truth; this table is a summary.

- `fleet-route pick <role|agent> --ao-flags` prints the `--harness`, `--model` and
  `--effort` flags for `ao spawn`; `--json` gives the choice and why others were skipped.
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
- `fleet-route usage` also shows tokens per model over the last 5h and 7d, ao workers
  included.
- Quota: `fleet-route pick` runs `fleet-route sync` first, which marks exhausted
  harnesses from: the usage limit ao records on Claude Code (and Codex) turns; quota
  errors on other harnesses' failed turns when the error pins the reset down ("Resets in
  2h10m", or OpenCode/z.ai's "Usage limit reached for 5 hour", marked until that window's
  end because its reset time names no zone); and agy's own logs
  (`~/.gemini/antigravity-acp/log`), since agy stalls ("no ACP output for 15m") instead
  of failing the turn. Quota-like errors with no reset from 2+ sessions on one harness
  within an hour mark it with the reset unknown (circuit breaker), so new workers stop
  landing on a dead plan. A later completed turn clears what `sync` marked; manual marks
  are never touched. A single unexplained quota-like error is only "suspected". When a
  harness reports a quota error `sync` can't read, mark it yourself:
  `fleet-route mark <harness> exhausted --until <reset as ISO with zone> --reason "<short summary, no secrets>"`
  (or `--for <duration>` when the error gives a duration). If the error states no reset,
  or no time zone for it, leave `--until`/`--for` off: the harness then stays
  unavailable until `fleet-route mark <harness> ok`. Never guess a reset time.
- agy quota pools: agy's Gemini and Claude models have separate quotas, so mark the
  pool of the model that hit the error (`agy:gemini` or `agy:claude`), not all of
  `agy`. The other pool stays routable. `fleet-route usage` shows agy quota and tokens per pool.
- A session can't change harness, and a model is never switched inside a running
  session. To move a stopped session's work, run `fleet-route handoff <id>` (after its
  turn ended): it saves the old worktree's uncommitted changes as a patch without
  touching that worktree, writes a handoff prompt naming the new harness and model,
  and prints the `ao spawn` (based on the old branch) for the next available candidate.
  ao doesn't record a session's model, so for agy pass `--from-model <model>` (or mark
  the pool first) and the handoff can move from Gemini to agy Claude; without either it
  skips all of agy.
  Show the human the plan, then run it or pass `--spawn`. Leave the old session alone;
  the human decides whether to kill it.
- The orchestrator runs out too. ao-setup gives each project's orchestrator the light
  `orchestrate` role, whose first choice is a different quota from the developers'
  first choice, and the orchestrator keeps a ledger at
  `~/.local/state/dotagents/orchestrators/<project-id>.md` (goal, workers, the human's
  decisions, pending gates, next step). When it stops, `fleet-route failover [--project
  <id>]` finds orchestrators whose harness or pool is exhausted (or whose last turn hit
  a limit) and plans one replacement each: a new `--kind orchestrator` session on the
  next `orchestrate` candidate, whose prompt lists the project's live workers and points
  at the ledger. `--spawn` starts it and sets the project's orchestrator harness to the
  new one; `fleet-route handoff <orchestrator-id>` does the same for one session. Exit 3
  means nowhere to go. Pending gates are never carried over as approved.
