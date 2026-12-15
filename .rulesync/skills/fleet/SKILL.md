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
| Plan before any code (see "Plan first") | `planner` | Read-only on code; writes a plan file the human approves. |
| Implement a story, bug, refactor, or task through to a PR; "work on #N", "next story", "keep going"; follow up on a PR's CI and review comments | `developer` | Uses pstack playbooks (`feature`, `bug-fix`, `refactoring`, `investigation`) and principles inside the dotagents SDLC shell: runs `e2e` when `.claude/fleet.md` has an E2E section, verifies acceptance criteria and checks, asks before pushing, opens the PR, and runs the single reviewer gate. |
| Review a PR or branch, or re-review after fixes | `reviewer` | Single verifier gate to move a story to Done. Runs the fleet's own review workflow in every project, verified by `review-verifier`. Posts to the PR only after the human confirms; read-only (never approves or merges itself). Passing unlocks auto-merge in personal projects; in non-personal projects, Done = PR to `develop` created and merging stays with the human. |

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
product-owner and tech-lead), `e2e` (by developer) and `review-verifier` (by
`reviewer`).

## Plan first, or straight to developer

Features, cross-module changes and bugs with an unknown cause go to `planner` first;
small or mechanical work goes straight to `developer` (or `light`). Spawn it on a
`plan/<slug>` branch (the branch outlives it, so `developer` needs another). Once the
human approves, it reports `Plan: approved, <path>`: hand `developer` a short task plus
that line, and it implements without planning or a plan gate.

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

Subagents and new sessions don't see this conversation. Keep the task portion under
2,500 characters and include the essentials below as concise decisions and pointers, not
deliberation or pasted logs:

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

Scrub real PII from traces; mark any essential facts as never-commit. If the task is vague,
ask only the questions that change the plan before handing it off.

## Running the work in workmux workers

workmux is where the fleet works: each worker is a git worktree and branch next to the
repo (`<repo>__worktrees/<name>`) with the agent running in its own tmux window. When
`workmux` is installed and you are inside tmux, send implementation and review work to
workers instead of running the agent in this session or in a subagent of it (an
implementation subagent here runs on this session's model and grows its context). Run it here only when workmux isn't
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
  worktree and branch, so several `developer` workers can run at once, one per story. First
  clear stale claims (`~/.aiglobal/bin/board stale [--release]`) and list ready stories
  (`board ready`). Fan out in one repo only when stories have no unresolved `dependsOn`
  between them, disjoint file/module ownership, and no competing migrations, lockfile churn
  or shared core edits; otherwise land the prerequisite first or stack with `--base`. Every
  parallel worker prompt carries the same **Coordination contract** block. Never skip
  verification, push confirmation, or reviewer gates for parallel speed. Steps and the
  block template: `references/worker-ops.md`.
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
  The workmux dashboard shows each worker as `<agent> · <model>/<effort>` (when workmux supports `--label`).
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
  `workmux capture <worker> -n 60` before acting; raise `-n` only when the report is cut), 2 waiting for the human (relay the question;
  never answer a plan or approval gate on their behalf), 4 usage limit, 5 timeout,
  6 agent gone, 7 transient rate limit (`--retry-rate-limit [--backoff 90s] [--max-retries 5]`
  backs off, sends `"Continue where you left off."`, and keeps waiting). A worker that asks in
  plain text still shows done (and agy reports no waiting status), so `fleet-route` checks
  completed output for a final question and reports waiting only for an active prompt at the
  bottom of the pane; a running footer overrides older question text. An open permission
  dialog (agy's "Allow access to this file?", Copilot's "Do you want to allow this?") is also
  waiting (2), even while the status says working.
  Workmux `check` status is never treated as finished work: its `detail` (or capture) splits
  transient rate limits (7) from quota limits (4). For several workers at once,
  `workmux wait <a> <b> --status done --any`, then `fleet-route wait <that worker> --any`.
  Watch all of them with `workmux dashboard` or `workmux sidebar`.
- **Orchestrator token budget:** every turn re-reads this whole session, so turns are the
  cost. Make one blocking `wait` per check-in (no short-wait loops), never drive a worker's
  pane or click its permission or trust dialogs (tell the human), capture only the final
  report, and run one feature per orchestrator session. Details:
  `references/worker-ops.md`.
- **Search output caps (you and every worker):** search output stays in context and is
  re-read on every later turn, so cap it where it's produced. Find files with `rg -l`
  before reading matches; cap matches with `rg -n -m 5 -C 2 --max-columns 200`; scope by
  path, `-g` or `-t` instead of searching the whole repo; pipe open-ended `rg`, `find`
  or `git grep` through `| head -50`; read line ranges, not whole files. Widen a search
  only when the capped result is cut and you need the rest. Put this rule in every
  worker handoff prompt.
- A `done` worker waiting on its subagent isn't stalled: it wakes with the result. `wait`
  keeps waiting (exit 5) and nudges it once after 15 minutes.
- **Merge policy (by profile).** Workers end at Done (local checks, evidence in the PR,
  reviewer gate); nobody polls CI, including you.
  - **Personal projects (`origin` owner `KKogaa`):** once a PR passes the reviewer gate
    (`Ready to merge`, 0 unresolved Blocker/Important), `fleet-route merge <pr|worker>`
    merges it when CI is green (never `gh pr merge` or a CI wait; if a fork only runs
    dispatched CI and GitHub doesn't link check-runs to the PR, the watcher falls back to
    `--admin` once every required check succeeds on the reviewed head and notes it in the
    ledger). Workers run it
    themselves; to control merge order across parallel PRs, say so in each handoff and run
    it yourself one at a time, confirming a merge (`gh pr view <n> --json state`) before the
    next dependent one. Red CI, conflicts or a timeout go to the worker, or to your ledger
    with the respawn command.
  - **Non-personal projects (e.g. `CIX-SOFTWARE-LABS`):** Done = PR into `develop`
    created and reviewer gate passed; CI shows on the PR. **Never merge** (human merges).
    The worker moves the story to Done and ends with a short final report; you run
    `fleet-route cleanup --kill` right away (no idle wait). Resume later for teammate
    comments with `fleet-route spawn developer --pr <n> --repo <repo> --prompt "<what to address>"`.
- **Worker cleanup:** workers prune themselves (`cleanup --self` as their last step) and
  `wait` removes merged and never-started ones, reporting it. For the rest, when a story is
  Done or abandoned, run `fleet-route cleanup --kill` (`fleet-route cleanup --json` is the
  dry run). It never removes working workers, workers waiting on the human under the idle
  threshold, open PRs (except armed personal and ready non-personal ones) or unpushed
  commits, and saves a dirty worktree as a patch first. What it removes when, the safety
  checks and the 10-minute timer: `references/worker-ops.md`.
- `developer` runs the single verification gate before moving a story to Done
  (the `reviewer` subagent, in every project), so don't spawn a duplicate reviewer worker after every worker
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
  can differ between harnesses; fleet agy workers also get `--dangerously-skip-permissions`
  (from `fleet-models.json`; the human's agy settings are untouched). A denied tool call
  stays denied: ask the human; never retry it another way or loosen a permission to get
  around it.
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
order; `~/.aiglobal/bin/fleet-route` picks the first one that is installed, signed in,
under its `max_concurrent` live-worker cap and has quota left (read from toktop). Once its
projected end-of-window usage (including a live-worker reservation) reaches
`quota.balance.soft_projected_pct` (80%), the later candidate with the lowest projected
usage wins when it has a clear advantage (2x if it has an unknown window; ties break toward
the soonest reset; details: `references/worker-ops.md`):

Top-level roles use flagship models tiered by effort. Core agents inherit the session
model; mechanical/read-only subagents (`comment-sicko`, `e2e`, `review-verifier`,
`product-explorer`) use lighter models set in their agent frontmatter (agy `flash_lite`,
Claude Code `sonnet`, OpenCode `zai-coding-plan/glm-5.3-flash`):

| Role | Agents | First choice | Then |
|---|---|---|---|
| `plan` | product-owner, tech-lead, planner | agy `gemini-4-neon-high` | Claude Code `opus` (high), agy `claude-opus-5-5-high`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.4` |
| `review` | reviewer | agy `gemini-4-neon-medium` | Claude Code `opus` (high), agy `claude-opus-5-5-high`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.4` |
| `implement` | developer | agy `gemini-4-neon-medium` | Claude Code `sonnet` (medium), Claude Code `opus` (medium), agy `claude-opus-5-5-medium`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.4` |
| `light` | developer, picked per task | agy `gemini-4-neon-low` | Claude Code `sonnet` (medium), Copilot `auto`, OpenCode `zai-coding-plan/glm-5.3-flash` |
| `scout` | product-explorer, review-verifier, comment-sicko, e2e | agy `gemini-4-neon-low` | Claude Code `sonnet` (low), agy `claude-opus-5-5-low`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.3-flash` |

`light` is opt-in: spawn `developer` with `fleet-route spawn light ...` (not
`spawn developer`) only for mechanical, low-risk tasks such as `no-comments` cleanup,
docs, renames, formatting or dependency bumps. Anything with real logic, debugging or
cross-repo changes stays on `implement`. Every gate (verification, push, reviewer)
still applies.

Don't respawn a task in a fresh session when its session stops or hits a limit, and
don't run the same review on several harnesses at once: every new session re-reads the
repo and instructions from scratch. Continue it with `fleet-route handoff <worker>`.

Each harness entry in the file names its CLI and its model and effort flags, which
become the worker's command (`copilot-fleet --model auto`, `claude --model opus --effort high`,
`agy --model gemini-4-neon-medium`). The file is the source of truth; the table above
mirrors its candidate order (a test keeps them in sync).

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
  until it resets; a pick past the 70% threshold or with an unknown (`used_pct: null`)
  window carries a `note:` (`warnings` in `--json`). Never route around that reserve by
  marking a harness `ok` or picking a model by hand. Mention that note to
  the human when you start long work on it. To answer "how much is left", run
  `fleet-route usage` or `toktop quota` and quote it, with the reset time. If it says
  quota wasn't read (toktop missing or failing), say so; don't fill in a number.
- `fleet-route usage` also shows tokens per model over the last 5h and 7d, workers
  included.
- Quota marks: `fleet-route pick` runs `fleet-route sync` first, which marks exhausted
  harnesses from quota errors in live workers' output and agy's logs (how it reads them,
  the circuit breaker and what clears a mark: `references/worker-ops.md`). When a harness
  reports a quota error `sync` can't read, mark it yourself:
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
