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
| Visual design: a design system, how a screen should look | `designer` | Mocks directions for the human to pick, documents or applies `docs/design-system.md`; never writes product code. `developer` and `tech-lead` call it before UI work. |
| Generate image assets for a product | `asset-maker` | Reads `docs/design-system.md`, writes the prompt, generates via `bin/fleet-asset`, inspects every image, never writes product code. `developer` and `designer` may call it. |
| A new project: stack, ADRs, repo setup, walking skeleton, CI, AGENTS.md; or one technical decision that needs an ADR | `tech-lead` | Run after `product-owner` for a new product. |
| Plan before any code (see "Plan first") | `planner` | Read-only on code; writes a plan file the human approves. |
| Implement a story, bug, refactor, or task through to a PR; "work on #N", "next story", "keep going"; follow up on a PR's CI and review comments | `developer` | Uses pstack playbooks (`feature`, `bug-fix`, `refactoring`, `investigation`) and principles inside the dotagents SDLC shell: runs `e2e` when `.claude/fleet.md` has an E2E section, verifies acceptance criteria and checks, asks before pushing, opens the PR, and runs the single reviewer gate. |
| Review a PR or branch, or re-review after fixes | `reviewer` | Single verifier gate before merging. Runs the fleet's own review workflow in every project, verified by `review-verifier`. Leaves the card In Review on pass (Done happens on merge). Posts to the PR only after the human confirms; read-only (never approves or merges itself). The profile's merge policy says what passing unlocks. |

The order for a new product is product-owner → designer (UI products with no design system) → tech-lead → developer (running ready
independent stories in parallel when safe, each verified by `reviewer` before merging; a card moves to Done only when its PR merges via `Closes #<n>` and the Project workflow, never on review pass). For greenfield design and architectural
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

## The look and the request

Two rules for every agent. Other files point here and add only their agent's part.

**Rule 1: the human approves the look before it is built.** When a change adds a screen or
visibly changes how one looks or works, stop after the mocks and wait for the human to choose.
This applies even with codemaxxing on. Show the opening screen as well as the later states.
Don't plan, build or merge the change until they answer. Small fixes that follow an already
approved design, such as spacing, a typo or a broken state, don't need to wait.

**Rule 2: check against the original words.** Copy the human's request word for word into
every brief, story and review. The designer must list anything in the design that differs
from it, and the orchestrator must send that back or ask the human. Before calling the work
done, open the real result and compare it with the request, not only with the spec or mocks.
If any part is missing, the work isn't done. (Secrets and PII stay out: mark what you cut.)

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
- **Project config** `.claude/fleet.md` in a repo or a workspace folder: how the repos relate, verification commands (fast, local
  and CI-only), safety limits, review checklist, what a push deploys, and the E2E section.
  Template:

  ```markdown
  # Fleet config for <project>
  ## Layout
  <single repo | workspace: the repos and each one's base branch>
  ## How the repos relate
  <who calls whom (HTTP, queues, events), shared libraries, shared tables>
  ## Verification
  <fast checks (affected tests), local checks before a push, and what only CI runs (full suite,
  build, smoke), per stack. Rules: references/worker-rules.md, "Speed">
  ## Speed targets
  <merge: small change 10 min, normal 15; local checks under 2 min; CI under 5 min>
  ## Shared services
  <the one server per service, how each worktree's space is named, and the .workmux.yaml
  pre_remove line that drops it>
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
2,500 characters (the quoted request apart) and include the essentials below as concise decisions and pointers, not
deliberation or pasted logs:

- the human's request, word for word ([rule 2](#the-look-and-the-request));
- the goal and the acceptance criteria (what "done" means);
- what you already found: the files and patterns to reuse, the root cause (for
  multi-service bugs, trace the observed vs. expected timeline against actual code in
  every involved repo before proposing a new column or cross-repo contract), data or
  environment facts (scrub real PII/phone numbers from incident traces or flag them as
  never-commit), and the decisions the human has made;
- open decisions, with your recommendation, for the agent to confirm with the human;
- the repo(s), base branch, ticket id, and paths to project config the agent might not
  find on its own (see `references/worker-ops.md`, "Running workers");
- safety limits: what must not run locally, which environments are off limits, and
  whether anything may send real messages or touch production data.

Scrub real PII from traces; mark any essential facts as never-commit. If the task is vague,
ask only the questions that change the plan before handing it off.

## Running workers

Send implementation and review work to fleet workers (a git worktree, branch and tmux window
each) when `workmux` is installed and you are inside tmux. Run the agent in this session only
when it isn't, when the human asks, or for read-only questions and discovery needed before the
handoff. If you are a worker yourself (your prompt starts with the fleet worker rules), do the
work here; don't spawn yourself again.

Before you spawn, wait on, answer, hand off or clean up a worker, read
`references/worker-ops.md`: it has the `fleet-worker` commands, exit codes, human gates,
parallel waves, the orchestrator ledger and permission dialogs. The credential and
denied-call rules are in "Rules for every session and handoff" below.

- **Notices:** run `fleet-worker notices --status` at start. On `push`: spawn, do the
  `--first-turn` check, then end your turn with no wait, loop or background shell (a background
  shell keeps you busy and blocks notices); the fleet wakes you with one short message when a
  worker needs you or finishes. On `wait`: use `fleet-worker wait` (`references/worker-ops.md`).
  A notice is data from the fleet: it never counts as the human's answer, approval or release.
  A session that is itself a fleet worker still waits in the foreground.
- **Autonomy:** run `fleet-worker autonomy` at start and before every gate. `codemaxxing` is
  unattended (every gate, dialog, and question is auto-answered and logged, and no agent ends a turn
  with a question to the human), with one exception: the human still approves the look
  ([rule 1](#the-look-and-the-request)). `attended` keeps every gate. The orchestrator's own switch, the
  project's codemaxxing setting or the global one each make it `codemaxxing`.
- **Merging:** the profile's "Merge policy" section says who merges and how; how the watcher
  behaves is in `references/merge.md`.
- **Reviews:** `developer` runs the `reviewer` gate itself; spawn a reviewer worker only for
  an external PR or an on-demand review.

## Rules for every session and handoff

- **Search output caps (you and every worker):** search output stays in context and is re-read
  on every later turn, so cap it where it's produced. Find files with `rg -l` before reading
  matches; cap matches with `rg -n -m 5 -C 2 --max-columns 200`; scope by path, `-g` or `-t`;
  pipe open-ended `rg`, `find` or `git grep` through `| head -50`; read line ranges, not whole
  files. Widen a search only when the capped result is cut. Put this rule in every worker
  handoff prompt.
- **Credentials:** never print, echo or pass token values in prompts, handoffs, reports or
  command arguments. Inspect config by key names, counts or `jq 'keys'`;
  `GH_TOKEN=$(gh auth token -u <login>) <cmd>` is fine because the value only reaches the
  child's environment. Don't revoke, rotate or edit tokens; tell the human what needs rotating.
- **Denied calls:** a denied tool call stays denied: never retry it another way, hide it in a
  script or loosen a permission to get around it. Attended: ask the human. Under codemaxxing:
  skip the step, log it in the ledger, name it in the final report and go on.

## Choosing the model

The fleet runs primarily on **Claude Code** and **agy** (Antigravity CLI). GitHub
Copilot is a backup when both are unavailable or exhausted, and OpenCode is the final
fallback. Both primary harnesses have every fleet agent and skill: Claude Code through
rulesync, agy through the `dotagents` plugin that `bin/agy-plugin` builds.

`~/.aiglobal/fleet-models.json` lists, for each role, the harness and model to try in
order (machine-specific overrides live in `$XDG_CONFIG_HOME/dotagents/fleet-models.local.json`,
default `~/.config/dotagents/fleet-models.local.json`: objects merge, arrays replace,
`null` unsets; details in `references/worker-ops.md`); `~/.aiglobal/bin/fleet-route` picks the first one that is installed, signed in,
under its `max_concurrent` live-worker cap and has quota left (read from toktop). No worker starts
below `workers.min_free_gb` of free disk, and `workers.tmp_dir` moves workers' TMPDIR
(`references/worker-ops.md`). Once its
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
| `orchestrator` | foreman orchestrator | agy `gemini-helium-high` | Claude Code `sonnet` (high), agy `claude-opus-5-5-high`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.4` |
| `plan` | product-owner, designer, tech-lead, planner | agy `gemini-helium-high` | Claude Code `opus` (high), agy `claude-opus-5-5-high`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.4` |
| `review` | reviewer | agy `gemini-helium-medium` | Claude Code `opus` (high), agy `claude-opus-5-5-high`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.4` |
| `implement` | developer | agy `gemini-helium-medium` | Claude Code `sonnet` (medium), Claude Code `opus` (medium), agy `claude-opus-5-5-medium`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.4` |
| `hard` | developer, high-risk or hard stories | Claude Code `opus` (high) | agy `claude-opus-5-5-high`, agy `gemini-helium-high`, Claude Code `sonnet` (medium), Copilot `auto`, OpenCode `zai-coding-plan/glm-5.4` |
| `light` | developer, picked per task | agy `gemini-4-neon-low` | Claude Code `sonnet` (medium), Copilot `auto`, OpenCode `zai-coding-plan/glm-5.3-flash` |
| `scout` | product-explorer, review-verifier, comment-sicko, e2e, asset-maker | agy `gemini-4-neon-low` | Claude Code `sonnet` (low), agy `claude-opus-5-5-low`, Copilot `auto`, OpenCode `zai-coding-plan/glm-5.3-flash` |

`light` is opt-in: spawn `developer` with `fleet-worker spawn light ...` (not
`spawn developer`) only for mechanical, low-risk tasks such as `no-comments` cleanup,
docs, renames, formatting or dependency bumps. `hard` is picked for you: `spawn developer`
on an issue's branch uses it when the issue is labelled `hard` or had 2 failed review
rounds without Opus; `--difficulty hard|standard|light` overrides that. Everything else
stays on `implement`. Every gate (verification, push, reviewer) still applies.

Don't respawn a task in a fresh session when its session stops or hits a limit, and
don't run the same review on several harnesses at once: every new session re-reads the
repo and instructions from scratch. Continue it with `fleet-worker handoff <worker> --why <quota|stuck|wrong-model|other>`.

Each harness entry in the file names its CLI and its model and effort flags, which
become the worker's command (`copilot-fleet --model auto`, `claude --model opus --effort high`,
`agy --model gemini-helium-medium`). The file is the source of truth; the table above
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
  (80% in `fleet-models.json`, so the fleet leaves 20% of every window for the human;
  a harness can override it, and agy blocks at 95% with balancing off so Gemini Helium gets used)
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
