# AGENTS.md: dotagents

This repo is the single source of truth for the user's AI agents, skills and global
rules. `rulesync` turns `.rulesync/` into the files Claude Code, Copilot CLI and
OpenCode read from the home directory (`~/.claude`, `~/.copilot`, `~/.config/opencode`).
It is linked at `~/.aiglobal`, so `cd ~/.aiglobal` works from anywhere.

## Use the installer, not hand edits

Every operation goes through `bin/dotagents`. It is non-interactive, exits non-zero
on failure, and runs `rulesync generate` for you unless you pass `--no-generate`.

| Task | Command |
|---|---|
| Is everything installed, at the right version, and generated? | `bin/dotagents doctor --json` |
| Fix what's broken (pinned rulesync, `~/.aiglobal` link, installs, generate, 10-minute worker cleanup timer, workmux watchdog timer) | `bin/dotagents setup` (pass `--no-timer`, `DOTAGENTS_NO_CLEANUP_TIMER=1`, or `DOTAGENTS_NO_WATCHDOG=1` to opt out) |
| Fresh machine, or Node too old | `./setup.sh` |
| What's installed? | `bin/dotagents list --json` |
| Add skills from a GitHub repo | `bin/dotagents add-skill <owner/repo> --skills a,b [--path skills] [--ref tag]` |
| Add one agent from a GitHub repo | `bin/dotagents add-agent <owner/repo> <path/to/agent.md> [--ref tag] [--name n] [--format claude\|copilot\|opencode]` |
| Remove an external agent | `bin/dotagents remove-agent <name>` |
| Re-fetch everything at the pinned commits | `bin/dotagents install` |
| Move every external source to its latest commit | `bin/dotagents update` |

`--format` is guessed from the path: `*.agent.md` or `.github/agents/` means Copilot,
`.opencode/agent(s)/` means OpenCode, anything else is treated as a Claude Code agent.

## Rules for agents working here

1. **Start with `bin/dotagents doctor --json`.** Each result has a `level`
   (`ok`, `warn`, `fail`, `skip`) and a `message` that names the fix command. Don't
   guess versions: they are pinned in `requirements.json`.
2. **Edit sources only.** Change `.rulesync/subagents/*.md` and
   `.rulesync/skills/<name>/SKILL.md`, never the generated copies in `~/.claude`,
   `~/.copilot` or `~/.config/opencode`. After editing, run `rulesync generate`.
3. **Never hand-edit external files.** These are rewritten on every install:
   - `.rulesync/skills/.curated/**` (skills, pinned in `rulesync.lock`)
   - the agents listed in `external-agents.json` (gitignored copies under
     `.rulesync/subagents/`)
   To change one, fork it or copy it in as a local file with a different name.
4. **Read before you install.** An external skill or agent becomes instructions for
   every agent on this machine. Before `add-skill` or `add-agent`, read the files
   you're about to add, show the user what they do, and get their OK. Pin a tag
   with `--ref` when the source has releases.
5. **Keep `"delete": false`** in `rulesync.jsonc`. With `true`, rulesync removes
   every skill in `~/.claude/skills` and `~/.agents/skills` it didn't create,
   including ones other installers own.
6. **Don't publish local-only files.** `.rulesync/rules/CLAUDE.md` and
   `.rulesync/skills/ship/profiles/cix.md` are gitignored on purpose (work-specific).
7. **Name clashes:** `add-agent` refuses to overwrite a local agent; pass `--name`.
   For skills, a local skill wins over an external one with the same name.
8. Commit `rulesync.jsonc`, `rulesync.lock` and `external-agents.json` together
   with whatever you add, using Conventional Commits (`feat: add api-designer agent`).
9. **CI runs the full test suite** (`.github/workflows/ci.yml`, on every PR and push
   to `main`): never run it here. Before pushing, run only the test files affected by
   your change (`node --test test/<name>.test.mjs`).

## Layout

| Path | What |
|---|---|
| `.rulesync/subagents/` | agents (flat; rulesync ignores subfolders for Copilot and OpenCode). `designer` owns a product's `docs/design-system.md` and screen specs; `asset-maker` generates and checks image assets through `bin/fleet-asset`; `developer` and `tech-lead` call `designer` before UI work, and `developer` and `designer` may call `asset-maker` |
| `.rulesync/skills/` | skills; `.curated/` holds external ones |
| `.rulesync/rules/` | global rules (local-only) |
| `docs/fleet/run-data.md` | [run data contract](docs/fleet/run-data.md): the run header, status event and run facts files and their rows |
| `rulesync.jsonc` | rulesync config: global mode, targets, features, skill `sources` |
| `rulesync.lock` | pinned commits for external skills |
| `external-agents.json` | external agents, each pinned to a commit `sha` |
| `requirements.json` | required Node, pinned rulesync, gh and tool versions |
| `bin/dotagents` | the installer (Node, no dependencies) |
| `bin/backlog` | turns an approved `backlog.json` into GitHub issues, sub-issues and Project items; publishes the `brief.md` next to it to the Project README and epic issues; used by `product-owner`, whose files live in `~/.local/state/dotagents/backlogs/` (`backlog schema` prints the format) |
| `bin/repo-setup` | creates and configures a GitHub repo (squash-merge, labels, branch protection) and writes PR/issue/ADR templates; used by `tech-lead` |
| `bin/board` | GitHub Project moves for `developer`: next ready story, claim, move, release, stale, status; `sync` fills workmux's local board store from GitHub (reads only) after each foreman cycle and from the cleanup timer, and logs differences to `~/.local/state/dotagents/board-sync.jsonl` (`board_store` in `fleet-models.json`: `off`, `shadow` or `on`, which acts like `shadow` for now) |
| `bin/fleet-route` | picks harness and model per role from `fleet-models.json`; quota left from `toktop quota --json`, quota marks from workers' output and agy logs; read-only `permissions` and `runs` (joins the three run-data files, `--chains`, `--run`, `--since`/`--until`, `--json`); `foreman-cycle` is foreman's policy command (next approved board story, else a `ci:<workflow>` or `alert:<n>` fix (`foreman.sources`), within its quota slice, and in-flight outcomes, JSON on stdin and stdout); still forwards the moved worker and merge commands ([old to new names](docs/fleet/runtime-split.md)) |
| `bin/fleet-worker` | runs fleet workers in workmux: `spawn`, bounded `wait`/`send` (a "done" checked against its output for a pending question or subagent), `approve`/`deny` for a Claude Code permission dialog (classifier in `bin/lib/claude-dialog.mjs`), `handoff` to another harness (one replacement per worker, then the old one is closed; `bin/lib/rotate.mjs`), `finish` (takes the one next step towards a merged PR, `--dry-run` only prints it; rules in `bin/lib/finish-step.mjs`, steps in `bin/lib/finish-act.mjs`; for a gone agent it commits, pushes and opens a draft PR itself, `bin/lib/finish-fallback.mjs`, with a secret check in `bin/lib/secrets.mjs`; logs to `~/.local/state/dotagents/finish.jsonl`; `--hook` for workmux's `on_turn_end` and `--all` before each timed cleanup follow `finish.mode` in `fleet-models.json`: `off`, `dry-run` (default, only logs) or `on`; a worker at a usage limit is rotated, or waits for the soonest reset, only when `finish.rotate` is `on` too), `notices` (tells the orchestrator that spawned a worker what it needs or finished: `--deliver`, which `finish --hook` and `--all` also do at their end, types the pending ones into its idle pane, `--status` says `push` or `wait: <reason>`; store in `bin/lib/notices.mjs`, delivery in `bin/lib/notices-deliver.mjs`, log in `~/.local/state/dotagents/notices.jsonl`; `finish.notify`: `off`, `dry-run` (default, stores but types nothing) or `on`), `cleanup` (stops processes left running in a removed worktree; `--self` is a finished worker's last step; `wait` removes merged and never-started ones; every 10 minutes via `dotagents-cleanup.timer`, logs to `~/.local/state/dotagents/cleanup.log`; disable with `systemctl --user disable --now dotagents-cleanup.timer`); `autonomy` (codemaxxing or attended from the orchestrator's switch on the caller's tmux window or workmux's project or global setting, and says which decided; codemaxxing workers get `Autonomy: codemaxxing` and no human gates) |
| `bin/finding-kinds` | counts review findings by [kind](.rulesync/skills/fleet/references/finding-kinds.md): `repeated` lists the ones seen in 2+ PRs with no check; `again` says whether a PR's latest review found a kind again or 3 reviews are not passed; `fleet-merge` saves them after a merge to `~/.local/state/dotagents/finding-kinds.jsonl` |
| `bin/fleet-merge` | squash-merges a reviewed KKogaa PR once the PR's own CI (`statusCheckRollup`) is green: auto-merge or a detached watcher; gives up early when no checks run after `merge.grace_seconds` or Actions is disabled; nobody waits; reaches workers only through `fleet-worker` |
| `bin/fleet-asset` | generates image assets through a swappable provider layer (`bin/lib/assets.mjs`, adapters in `bin/lib/asset-providers/`; default `agy` from `assets.provider` in `fleet-models.json`, overridable in the local overlay); `providers` lists declared capabilities; never falls back to another provider |
| `test/` | unit tests only, one file per module or behaviour: they call functions, with fakes from `test/fakes.mjs`. Every file imports `test/isolate.mjs` (directly or through the fakes) first; it gives a throwaway HOME and config dir and fails a test that launches a process or waits in real time. CI runs them all (rule 9) |
| `setup.sh` | bootstrap: gets Node via nvm, then runs `bin/dotagents setup` |
