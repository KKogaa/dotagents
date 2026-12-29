# dotagents

My AI coding agents, skills and global rules, written once and installed into
**Claude Code**, **GitHub Copilot CLI** and **OpenCode** with
[rulesync](https://github.com/dyoshikawa/rulesync).

## What's in here

All sources live in `.rulesync/`:

| Folder | Contents |
|---|---|
| `subagents/` | `product-owner` and `product-explorer` (idea → discovery → GitHub backlog), `designer` (design directions the human picks, under codemaxxing too, `docs/design-system.md`, screen specs; no product code), `asset-maker` (generates and inspects image assets via `bin/fleet-asset`; no product code), `tech-lead` (decisions, repo, walking skeleton, CI), `planner` (story/bug → plan file the human approves, which `developer` builds from without planning again), `developer` with its `e2e` subagent (story/bug/refactor → PR using pstack playbooks and principles inside the dotagents SDLC shell: push gate, deployed e2e, CI and review follow-up), `comment-sicko` (deletes comments from a diff for `no-comments`), `reviewer` (single verifier gate to Done: the fleet's own review workflow in every project, verified by `review-verifier`) |
| `skills/` | `fleet` (routes work to the agents above and picks the harness and model, in this session or in workmux workers), `how` (read-only codebase walkthrough), `grilling` (frontier-round design-tree interview), language best-practices (`java-best-practices`, `quarkus-best-practices`, `python-best-practices`, `go-best-practices`), `dotagents` (drives the installer), `fleet-improve` (proposes fleet model changes as a PR from run data), `pr-to-develop`, `no-comments` (adapted from pstack for Java/checkstyle), plus curated external skills: cherry-picked `pstack` skills (`sharpen`, `reframe`, `why`, `architect`, `blast-radius`, `tdd`, `correct`, `unslop`, `typescript-best-practices`), `mattpocock/skills` design/architecture skills (`domain-modeling`, `grill-with-docs`, `codebase-design`, `improve-codebase-architecture`), and `design`/`design-system`. `fleet/profiles/` holds one profile per GitHub owner (account, base branch, branch name, PR format) |
| `rules/` | global instructions (kept local, see below) |

Every agent here is standalone: it works in any repo, with no framework or project
scripts required beyond `gh` and this repo's `bin/` tools.

## Requirements

This repo is only the source files; it does nothing without
[rulesync](https://github.com/dyoshikawa/rulesync), the CLI that turns `.rulesync/`
into each tool's own format and folders. You need:

- **Node.js 22.22 or newer** (rulesync's stated minimum) and npm. Any installer works;
  I use nvm.
- **rulesync**, installed globally:
  ```bash
  npm install -g rulesync
  rulesync --version   # tested with 42.0.0
  ```
  Other options: `brew install rulesync`, or run it without installing via
  `npx rulesync <command>`.
- At least one of the target tools: Claude Code, GitHub Copilot CLI or OpenCode.

If you use nvm, rulesync is installed per Node version: after `nvm use <other>`,
reinstall it or the `rulesync` command won't be found.

## Install

```bash
git clone https://github.com/KKogaa/dotagents
cd dotagents && ./setup.sh
```

`setup.sh` gets Node 22.22+ through nvm if needed, then runs `bin/dotagents setup`.
That command installs the pinned rulesync, links `~/.aiglobal` to the repo, installs
the external skills and agents, generates every tool's files, and ends with
`doctor`. Re-run it any time to repair the setup; `./setup.sh --check` only checks.

`rulesync.jsonc` runs in global mode, so generating writes to your home directory:

| Tool | Agents | Skills | Rules |
|---|---|---|---|
| Claude Code | `~/.claude/agents/` | `~/.claude/skills/` | `~/.claude/CLAUDE.md` |
| Copilot CLI | `~/.copilot/agents/` | `~/.copilot/skills/` | `~/.copilot/copilot-instructions.md` |
| OpenCode | `~/.config/opencode/agents/` | `~/.config/opencode/skills/` | `~/.config/opencode/AGENTS.md` |

`delete` is off, so skills installed by other tools in those folders are left alone.

## New machine: Windows + WSL

Everything runs inside WSL; Windows only hosts it. Work through this list in order.
`setup.sh` covers step 6 only; the rest are things this repo checks but doesn't install.

1. **WSL 2 with Ubuntu.** In an admin PowerShell: `wsl --install -d Ubuntu`, reboot,
   then open Ubuntu and create your user. Every command below runs in that shell.
2. **Base packages and Node.**
   ```bash
   sudo apt update && sudo apt install -y git curl build-essential unzip
   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
   exec bash && nvm install 22 && nvm alias default 22
   git config --global core.autocrlf input
   ```
   Check `which node gh` points inside WSL (`/home/...` or `/usr/...`), not at
   `/mnt/c/...`: Windows' PATH leaks into WSL and a Windows `node` or `gh` breaks the
   scripts. If it does, set `appendWindowsPath = false` under `[interop]` in
   `/etc/wsl.conf` and run `wsl --shutdown` from PowerShell.
3. **GitHub CLI.** Install it with apt
   ([instructions](https://github.com/cli/cli/blob/trunk/docs/install_linux.md)), then
   sign in with both accounts: your work account and `KKogaa` (the personal profile
   uses `gh auth token -u KKogaa`).
   ```bash
   gh auth login                                  # once per account
   gh auth switch -u <work-account>               # the default for CIX repos
   gh auth refresh -h github.com -s project       # GitHub Projects (board, backlog)
   gh auth setup-git
   ```
4. **Harnesses.** Install and sign in to Claude Code and agy (Antigravity CLI); the
   fleet routes work to these two. Copilot CLI and OpenCode are optional. The minimum
   versions are in `requirements.json`.
5. **Clone into the WSL filesystem**, not under `/mnt/c` (much slower, and file
   watching is unreliable there):
   ```bash
   mkdir -p ~/projects/personal && cd ~/projects/personal
   git clone https://github.com/KKogaa/dotagents && cd dotagents
   ```
   Profiles are picked by the owner of a repo's `origin`, so any folder layout works.
6. **Copy the local-only files from your old machine** before running setup, so
   they're included in the generated files (see [Local-only files](#local-only-files)):
   `.rulesync/rules/CLAUDE.md` and `.rulesync/skills/fleet/profiles/cix.md`. Use `scp`
   or a password manager; never commit them. Then run `./setup.sh`.
7. **CIX's `inic-pr-review` plugin** (optional, CIX repos). When it's installed, `reviewer`
   reads its rule modules as extra review criteria; it runs none of the plugin's agents.
   In Claude Code, add its marketplace and install
   `inic-pr-review@inic-pr-review-marketplace` (`/plugin`); in agy, put it in
   `~/.gemini/config/plugins/inic-pr-review/`.
8. **workmux** (runs fleet workers). Install it
   (`cargo install --git https://github.com/KKogaa/workmux --locked`) and tmux, then run
   `workmux setup --hooks` in a terminal so workmux can see each harness's status
   (`doctor` checks both). `fleet-worker spawn` trusts each agy worker's worktree for you
   (it adds the exact path to `trustedWorkspaces` in
   `~/.gemini/antigravity-cli/settings.json`, since agy doesn't trust subfolders), except
   for `--pr` workers. For
   Claude Code it marks the repo's main checkout as trusted in `~/.claude.json` (not for
   `--pr` workers). A `--pr` worker never goes to a harness that would ask to trust its folder.
9. **No per-repo registration.** Workers are plain git worktrees next to each repo, so
   there is nothing to register on a new machine.
10. **Other skills** that other installers put in `~/.agents/skills` or
    `~/.claude/skills` (Jelou, Azure, ...) aren't part of this repo. Reinstall the ones
    you use from their own sources.
11. **Check:** `bin/dotagents doctor` should end with no `fail`.

## Workflow

Edit files in `.rulesync/`, never the generated copies, then:

```bash
rulesync generate          # write every tool's files
bin/dotagents doctor       # versions, installs, and whether generated files are current
```

## Product backlog: idea to GitHub Project

Ask the `product-owner` agent with a rough idea. It runs three `product-explorer`
subagents in parallel (users, market and technical lenses), shows you the directions,
helps you choose and scope a first version, then writes `brief.md` and
`backlog.json` (epics → stories with acceptance criteria, priority and size). Those
working files live outside every repo, in
`~/.local/state/dotagents/backlogs/<owner>/<repo>/<slug>/`; nothing is added to the
product's repo. The shared, durable copy is GitHub. After you approve the preview, it
runs:

```bash
dir=~/.local/state/dotagents/backlogs/<owner>/<repo>/<slug>
bin/backlog validate $dir/backlog.json   # format check, no network
bin/backlog plan  $dir/backlog.json      # what would be created
bin/backlog apply $dir/backlog.json      # issues, sub-issues, Project items
```

`apply` creates epics as issues with stories as sub-issues, links dependencies, and
creates the GitHub Project if missing, with Priority and Size fields. The `brief.md`
next to the backlog file becomes the Project README and a marked "Product brief" block
in each epic issue (without one, the README is built from the file's `product` fields).
On later runs only that block is refreshed in existing epics. Re-running it
never duplicates: each issue carries a hidden `backlog-id`. GitHub Projects need the
`project` scope (`gh auth refresh -h github.com -s project`).

## Project setup: backlog to walking skeleton

After the backlog, the `tech-lead` agent makes the technical decisions with you
(recorded as ADRs in `docs/adr/`), creates and configures the repo, builds a
walking skeleton (structure, lint, a real test, hello world, CI, deploy), writes
`AGENTS.md` for the other agents, and adds technical notes to the first stories. The
GitHub part is scripted and idempotent:

```bash
bin/repo-setup check owner/repo                          # read-only report
bin/repo-setup apply owner/repo --create --private       # repo, squash-merge, labels
bin/repo-setup templates .                               # PR, issue and ADR templates
bin/repo-setup apply owner/repo --protect --require-check ci   # after CI exists
```

## Implementation: story to pull request

The `developer` agent takes the next ready story from the GitHub Project (or the one
you name), claims it, selects a `pstack` playbook (`feature`, `bug-fix`, `refactoring`,
or `investigation`), implements the change using the cherry-picked `pstack` skills and
core principles, verifies every acceptance criterion and the project's checks, runs
deployed `e2e` when configured, opens the PR after the push gate, and moves the card
through review. Card moves are scripted:

```bash
bin/board next                  # next ready story: P0 first, smallest first, deps closed
bin/board claim 12              # assign yourself, move to In Progress
bin/board move 12 in-review
bin/board release 12            # give it back
bin/board stale [--release]     # In Progress stories with no PR, branch, or live workmux worker
bin/board status
```

## Review: verified PR reviews

The `reviewer` agent is the fleet's read-only code reviewer and **single verifier**
gate before merging:

- Every project gets the same workflow
  (`fleet/references/review-workflow.md`), with Blocker and Important findings verified
  by `review-verifier`, reported in English.
- **Non-personal projects** (e.g. `CIX-SOFTWARE-LABS`) verify every such finding with the
  subagent, post a "what I understood" comment when publishing, and use the
  `inic-pr-review` rule modules as extra criteria when installed.
- `developer` runs `reviewer` on its PR right after the push (CI is checked at merge time by `bin/fleet-merge`), fixes any confirmed
  **[Blocker]** and **[Important]** findings, and
  re-reviews once.
- When `reviewer` passes (**Ready to merge**, with no failed check),
  the story's board card stays **In Review** and the issue stays open; the report
  says **`VERIFIED — READY TO MERGE`**. With blockers or **Needs discussion**, it
  moves back to **In Progress**.
- A card moves to **Done** (and the issue closes) only when its PR merges into the
  default branch via `Closes #<n>` plus the GitHub Project's workflow, never when
  the PR opens or passes review. `bin/board move <issue> done` refuses if a linked PR
  is open or closed without merging (pass `--force` to override). On
  `KKogaa/dotagents` Project 6, the **Auto-close issue** workflow is safe because a
  card reaches Done only on merge, so it can no longer close an issue early.
- Publishing comments to the PR still requires explicit human confirmation (comment
  only; never approve or merge). Supports re-review after new commits.

## Running the fleet in workmux workers

Three commands split the work: `bin/fleet-route` picks harness and model, `bin/fleet-worker`
runs the workers and `bin/fleet-merge` merges. Old `fleet-route` command names are mapped in
[docs/fleet/runtime-split.md](docs/fleet/runtime-split.md).

The `fleet` skill routes work to the agents above, and when
[workmux](https://github.com/raine/workmux) is installed it sends implementation and
review work to workers: each one a git worktree and branch next to its repo
(`<repo>__worktrees/<name>`) with the agent in its own tmux window, the prompt naming
the agent, and `reviewer` running inside the developer flow as the single verifier gate
before merging. The human's own session is the orchestrator: it starts workers, blocks on them
and relays their questions. Without workmux the fleet runs agents in the current session.

```bash
cd ~/projects/acme/api
fleet-worker spawn developer feat/12-login --prompt-file handoff.md  # pick harness + workmux add
fleet-worker wait api:feat-12-login --first-turn                     # did it start?
fleet-worker wait api:feat-12-login                                  # 0 done, 2 asks the human, 4 quota, 5 timeout, 6 gone
fleet-worker send api:feat-12-login "Yes, push."                     # answer a gate, wait for the next turn
workmux dashboard                                                     # watch every worker
```

`spawn` puts the fleet worker rules (`.rulesync/skills/fleet/references/worker-rules.md`)
in front of the task, so the worker acts directly as the named agent, and records the
worker (repo, branch, harness, model) for `wait`, `send`, `handoff` and `cleanup`. The
base branch defaults to `origin/develop` when it exists, else origin's default branch.
Because worktrees sit next to the repo, a workspace's `AGENTS.md` and `.claude/fleet.md`
are found by walking up. A worker that asks in plain text still shows done in workmux (and
agy reports no "waiting" status at all), so when any worker shows done, `fleet-worker` reads
its output (`workmux capture`) and reports it as waiting when it ends by asking the human
something. agy workers start with `--dangerously-skip-permissions` (fleet workers only, your
agy settings are untouched), and `wait` also reports an open permission dialog (agy's or
Copilot's) as waiting.

### What changed from Agent Orchestrator (ao)

The fleet ran in ao until the `fleet-pre-workmux` tag. Moving to workmux lost:

- **Recorded usage limits.** ao stored the usage limit (with its reset time) on Claude
  Code and Codex turns. workmux has no turn record, so `sync` reads quota errors from
  the last lines of workers' output instead; Claude Code's limit message names no date,
  so it only counts as suspected, and toktop's reading is what blocks Claude Code.
- **Push events.** `ao report` checkpoints reached the orchestrator unasked; now it blocks
  on `fleet-worker wait`/`send` (or `workmux wait`).
- **Orchestrator sessions and failover.** There is no orchestrator session to hand off:
  `fleet-route failover`, the `orchestrate` role and `--kind orchestrator` handoffs are
  gone. The ledger stays as a file the orchestrator writes for the human
  (`~/.local/state/dotagents/orchestrators/<repo-or-workspace>.md`).
- **Per-project registration, rules and permission mode** (`ao-setup`): the rules now
  travel in each worker's prompt, the base branch is picked at spawn, and each harness
  uses its own permission settings (agy workers also get `--dangerously-skip-permissions`).
- **`ao-agents`** (subagents inside each session): use `workmux dashboard` or
  `workmux sidebar`, which show workers, not the subagents inside them.
- **Status without hooks.** ao watched its sessions itself; workmux only knows a worker's
  status through the hooks `workmux setup --hooks` installs, and `workmux capture` only
  works for an agent it tracks.

## Finishing stopped workers

`fleet-worker finish` takes a codemaxxing worker that stopped short on to a merged PR (`KKogaa`
repos) or a reviewed one (other owners); attended work is never touched. Turned on, it runs at each
turn end and in a sweep every 10 minutes. It is off on a new machine until you turn it on.

1. **Install both tools:** first the workmux fork
   (`cargo install --git https://github.com/KKogaa/workmux --locked`, then `workmux setup --hooks`),
   then this repo (`./setup.sh`, or `git pull` and `bin/dotagents setup`): setup writes the sweep
   timer only when workmux is on `PATH`. The sweep needs Linux with systemd; elsewhere run
   `fleet-worker finish --all` from a scheduler.
2. **Turn on.** In `~/.config/dotagents/fleet-models.local.json` (under `$XDG_CONFIG_HOME` if set), merge:

   ```json
   {"finish": {"mode": "on", "rotate": "on"}}
   ```

   and in `~/.config/workmux/config.yaml` (neither setup nor doctor edits it):

   ```yaml
   on_turn_end:
     command: "~/.aiglobal/bin/fleet-worker finish --hook"
   ```

   `mode` is `off`, `dry-run` (the default: only logs to `~/.local/state/dotagents/finish.jsonl`) or
   `on`. `rotate` is the same for a worker at a usage limit, and needs `mode` on too. Codemaxxing
   itself is a separate switch, also off until you turn it on.
3. **Check:** `bin/dotagents doctor`, section "Finishing stopped workers", names whatever is missing.
   `fleet-worker finish <worker> --dry-run` shows the next step for one worker.
4. **Turn off:** set `"mode": "off"` (and `"rotate": "off"`). That stops both the turn-end hook and the
   sweep from taking steps; a `finish <worker>` you type still acts. Notices to orchestrators have their
   own switch: with `"notify": "on"` both still deliver the pending ones, and `"notify": "off"` stops that.

To leave some workers alone, list their worktree paths in `finish.exclude` in that file (a leading `~` is
allowed): no finish acts on them, a typed one included.

## Models: which harness runs what

The fleet runs on **Claude Code** and **agy** (Antigravity CLI). rulesync has no agy
target, so `bin/agy-plugin build` turns what rulesync generated for Claude Code into a
native agy plugin at `~/.gemini/config/plugins/dotagents/` (agents as `*.agent.md`,
skills, and the global rules as `rules/AGENTS.md`), validates it with
`agy plugin validate --strict`, and installs it. `bin/dotagents install|setup` run it
after `rulesync generate`, and `doctor` checks it's up to date. OpenCode and Copilot
CLI still get the generated files, but the fleet doesn't route work to them.

Two keys in `fleet-models.json` (or the local overlay) keep workers from filling a disk:
`workers.tmp_dir` (unset by default) gives each worker its own TMPDIR folder there, removed with
the worker, and `workers.min_free_gb` (default 10) stops `spawn`, `handoff` and foreman dispatch
while `/tmp` or that folder's disk has less free.

`fleet-models.json` lists, per role (`plan`, `review`, `implement`, `hard`,
`light`, `scout`), the harness and model to try in order. Roles differ by effort:
Neon first (`high` for planning, `medium` for review and implementation, `low` for
scouting and light tasks), then Claude Code (`opus`/`sonnet`), then agy's Opus, with
Copilot and OpenCode as backups; `hard` puts Opus first. `bin/fleet-route` picks the
first that is installed, signed in and under its limits, and refuses any model outside
the file's `allowed` list:

```bash
fleet-route roles                          # the table
fleet-route pick developer --agent-cmd     # agy --dangerously-skip-permissions --model gemini-helium-medium (for workmux add -a)
fleet-route usage                          # quota left (toktop) and tokens per model, last 5h / 7d
fleet-route mark agy exhausted --for 5h    # agy hit its quota: skip it for 5 hours
fleet-route sync                           # mark quotas from workers' output, agy logs, repeated errors
fleet-worker handoff <worker> [--spawn]    # move a stopped worker to the next harness or pool, then close it (--keep-old: don't)
fleet-worker finish <worker> [--dry-run]   # take a stopped codemaxxing worker's next step towards a merged PR
fleet-worker finish --all [--dry-run]      # the same for every codemaxxing worker (see "Finishing stopped workers"); `finish.mode` in fleet-models.json: off, dry-run (default) or on; `finish.rotate` likewise for workers at a usage limit (a rotation needs both on)
fleet-route foreman-digest [--days n] [--dry-run]   # weekly: one ntfy push ($NTFY_URL) grouping what foreman merged by source, with parked counts and quota used; an empty week says nothing ran and why
fleet-route foreman-cycle [--project o/n]   # foreman's policy command: next approved board story, else a red default branch or code-scanning alert, within its quota slice; with nothing left, up to 3 `needs-decision` proposals a week from product-explorer; beside work in flight only a story of another epic with disjoint "Boundaries:" files; labels parked stories needs-decision; answers `idle` while GitHub is unavailable (rate limit, 5xx, network); contract JSON on stdin
fleet-worker cleanup [--kill]              # list (or safely remove) finished workers
```

`sync` (run by every `pick` and `spawn`) marks a harness from quota errors in the last
lines of workers' output whose reset the error pins down, agy's own logs (agy can stall
instead of ending its turn), and a circuit breaker when 2+ workers on one harness show
quota errors within an hour.

Quota left comes from [toktop](https://github.com/KKogaa/toktop): `fleet-route` runs
`toktop quota --json`, which asks `claude` (/usage) and `agy` (/quota) at most every 5
minutes and caches the answer. A harness, or an agy pool (Gemini, Claude and GPT), whose
5h or weekly window is used up is skipped until toktop's reset time; one past its
`threshold` is still picked, with a note. Stale, failed or disabled readings are ignored,
so without toktop routing falls back to the marks below. `FLEET_ROUTE_TOKTOP=off` turns it
off, `=offline` reads toktop's cache only. `bin/dotagents doctor` warns when toktop is
missing. Token counts per model still come from the session transcripts (workers
included). Quota errors are also read from logs by `sync`, and anything neither can see
is recorded with `mark`. Inside a session, core agents inherit the session's routed
model across all harnesses (agy, Claude Code, OpenCode); helper subagents
(`comment-sicko`, `e2e`, `review-verifier`, `product-explorer`) run on `flash_lite`
in agy (resolves to `gemini-3.5-flash-lite`, measured 2026-12-07; `flash` resolves to
`gemini-4-hydrogen-tiered-high`), `sonnet` in Claude Code, and
`zai-coding-plan/glm-5.3-flash` in OpenCode.

## Image assets and adding a provider

`asset-maker` generates images through `bin/fleet-asset` so providers are swappable
without editing the agent. The default provider comes from `assets.provider` in
`fleet-models.json` (`agy`), overridable in `$XDG_CONFIG_HOME/dotagents/fleet-models.local.json`:

```bash
bin/fleet-asset providers [--json]
bin/fleet-asset generate --prompt "..." --output path/to/image.jpg [--aspect-ratio 16:9] [--ref ref.png] [--provider agy] [--overwrite] [--json]
```

Unsupported options or unknown providers fail loudly and never fall back to another
provider.

The `--output` extension must match a format the provider writes (`agy`: JPEG, so
`.jpg` or `.jpeg`). Anything else fails before generating; nothing is converted. An
existing file is only replaced with `--overwrite`.

When the provider has no image, the error carries its reason. `agy` retries a
capacity error (HTTP 503) after a wait, set by `capacity_retries` and
`capacity_wait_seconds` under `assets.providers.agy` in `fleet-models.json` (which
also caps the quoted reason with `max_reason_chars`). Quota and other errors
are not retried.

To add a provider (for example, a hosted API):

1. Create `bin/lib/asset-providers/<name>.mjs` exporting `name`, `capabilities`
   (`aspectRatios`, `referenceImages`, `outputSize`, `transparency`, `outputFormats`: `png`, `jpeg`, `webp`), and
   `generate({ prompt, aspectRatio, references, size, transparent, outputPath, overwrite, config, deps })`
   returning `{ provider, path, width, height, format, prompt, aspectRatio, references }`
   (include `model` only when the provider actually reports it).
2. Register it in `BUILTIN_PROVIDERS` inside `bin/lib/assets.mjs`.
3. Select it with `"assets": { "provider": "<name>", "providers": { "<name>": { ... } } }`
   in `fleet-models.json` or your local overlay, or pass `--provider <name>`.

No change to `.rulesync/subagents/asset-maker.md` is needed.

## Adding external skills and agents

`bin/dotagents` installs skills and agents from other GitHub repos, pinned to a
commit so installs are reproducible:

```bash
bin/dotagents add-skill anthropics/skills --skills skill-creator
bin/dotagents add-agent VoltAgent/awesome-claude-code-subagents categories/01-core-development/api-designer.md
bin/dotagents list                 # what's installed, and at which commit
bin/dotagents update               # move everything to the latest commit
bin/dotagents remove-agent api-designer
```

- **Skills** use rulesync's own sources: they're added to `sources` in
  `rulesync.jsonc`, pinned in `rulesync.lock`, and installed into the gitignored
  `.rulesync/skills/.curated/`.
- **Agents** have no rulesync equivalent, so the script handles them. It fetches the
  file at a commit, converts it from Claude, Copilot or OpenCode format with
  `rulesync import` (`--format` overrides the guess from the path), and records the
  commit in `external-agents.json`. The converted copy is gitignored.

Commit `rulesync.jsonc`, `rulesync.lock` and `external-agents.json`: they're enough
to reinstall everything with `bin/dotagents install`.

## For agents

Agents can drive all of this. `AGENTS.md` (also read by Claude through `CLAUDE.md`)
is the reference for an agent working in this repo. The `dotagents` skill is
installed globally, so an agent in any project knows to `cd ~/.aiglobal` and use
the installer when you say "install this skill" or paste a GitHub link. `doctor`
and `list` take `--json`, and every command is non-interactive.

## Versions

`requirements.json` sets the required versions: Node 22.22+, rulesync pinned to an
exact version, gh, and minimum versions of Claude Code, Copilot CLI and OpenCode.
Only installed tools are checked, but at least one of the three is required. To
move to a new rulesync, bump the pin, run `bin/dotagents setup`, and check that
`doctor` passes.

## Local-only files

Work-specific files are gitignored and never published. rulesync still uses them on
the machine that has them:

- `.rulesync/rules/CLAUDE.md`: global rules (GitHub account and org setup)
- `.rulesync/skills/fleet/profiles/cix.md`: the work profile (CIX repos)

On a fresh clone, add your own `.rulesync/rules/*.md` (with `root: true` frontmatter)
and any extra profiles next to `.rulesync/skills/fleet/profiles/personal.md`. Projects
describe themselves in `.claude/fleet.md` (template in the `fleet` skill).

## Caveats

- Claude-specific frontmatter (tool lists, models) lives under a `claudecode:` key and
  only applies to Claude Code. In Copilot and OpenCode the "read-only" agents are
  read-only only by their instructions.
