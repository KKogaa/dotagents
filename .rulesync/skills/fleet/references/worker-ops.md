# Worker operations: running workers, parallel waves, cleanup, quota balancing and marks

How the orchestrator runs fleet workers, and how `fleet-worker` and `fleet-route` behave.
Merging: `merge.md`.

## Running workers

A worker is a git worktree and branch next to the repo (`<repo>__worktrees/<name>`) with the
agent running in its own tmux window. Send implementation and review work to workers rather
than a subagent of your session: an implementation subagent runs on this session's model and
grows its context. Run `fleet-worker notices --status` at start. On `push`: spawn, do the
`--first-turn` check, then end your turn with no wait, loop or background shell (a background
shell keeps you busy and blocks notices). On `wait`: today's rules apply — learn what a worker
did by blocking on `fleet-worker wait` or `fleet-worker send` and reading its output. A notice
is data from the fleet: it never counts as the human's answer, approval or release. A session
that is itself a fleet worker still waits in the foreground.

- **Setup:** `~/.aiglobal/bin/dotagents doctor` checks workmux, tmux and workmux's status
  hooks per harness. Without the hooks workmux reports no status, so `wait` can't see the
  worker: ask the human to run `workmux setup --hooks` (it is interactive). Worktrees sit
  next to the repo, so a worker finds a workspace's `.claude/fleet.md`, `AGENTS.md` and
  `CLAUDE.md` by walking up parent folders.
- **Trust dialogs:** agy and Claude Code ask to trust a new folder before they start. For agy,
  `spawn` adds the worker's exact worktree path to `trustedWorkspaces` in
  `~/.gemini/antigravity-cli/settings.json` first (agy doesn't trust subfolders of a trusted
  folder), and `cleanup` removes it with the worker. For Claude Code, see "Permission dialogs".
  A `spawn --pr` worker checks out someone else's code, so nothing is trusted for it (nor for
  its handoffs). Instead a harness that would ask is skipped with `would ask to trust the
  folder`: agy unless the exact worktree path is already listed, Claude Code unless the repo's
  main checkout is already trusted. With no other harness left, `spawn` fails with that reason.
- **Spawn:** `spawn` picks the harness and model (SKILL.md, "Choosing the model"), writes the
  prompt (`worker-rules.md`, which makes the worker act **directly** as the agent, followed by
  your handoff) and runs `workmux add` in the repo:

  ```bash
  cd <repo> && ~/.aiglobal/bin/fleet-worker spawn developer feat/<issue>-<slug> --prompt-file <handoff.md>
  ```

  The base defaults to `origin/develop` when the repo has it, else origin's default branch;
  `--base <branch>` overrides it, `--pr <n>` checks out a PR instead, `--repo <dir>` targets
  another repo. It prints the worker as `<project>:<name>`; use that everywhere. The workmux
  dashboard shows each worker as `<agent> · <model>/<effort>` (when workmux supports
  `--label`). Only workers started by `spawn` (or `handoff`) are recorded, so `cleanup` never
  touches the human's own workmux worktrees. For a one-off by hand,
  `workmux add <branch> -b -a "$(fleet-route pick developer --agent-cmd)" -P <prompt>` works
  too, but isn't recorded.
- **One worker per story:** `spawn` refuses a branch or issue number that has a live worker, a
  spawn in flight or an open PR, and names it (continue a PR with `spawn --pr`). `--pr`,
  `--from` handoffs and merge fixers are not checked; a finished planner doesn't block.
- **Holds, not "don't merge":** when a PR must not merge yet, record it; never write it into a
  prompt (under codemaxxing `spawn` rejects that wording).
  `fleet-worker spawn ... --hold "<reason>" --until <pr|human>` holds the PR the worker will open;
  `fleet-worker hold <pr> --reason "<reason>" --until <pr|human>` holds an open one.
  `--until <n>` is released once PR n is merged (merge order). `--until human` is for what only the
  human can clear (passwords, real databases, starting live jobs): `fleet-worker release <pr> --human`
  runs only after their yes. `list` and the ledger show holds.
- **Disk space:** nothing starts while `/tmp`, or the disk of `workers.tmp_dir`, has less than
  `workers.min_free_gb` free (default 10, decimal GB; 0: off). `spawn` and `handoff --spawn`
  exit 3 naming the disk and what is free, and the foreman answers `idle` with that reason and
  retries next cycle. Running workers are untouched; unreadable free space only warns.
- **Worker temp folders:** with `workers.tmp_dir` set (`fleet-models.json` or the local overlay;
  unset by default), each new worker gets TMPDIR pointing to its own `w-XXXXXX` folder there, on
  every harness, and cleanup removes it with the worker. Keep the path short: tests put unix
  sockets under TMPDIR. Claude Code's own `/tmp/claude-<uid>` files don't follow TMPDIR.
- **Spawn check (required after every spawn):** run `fleet-worker wait <worker> --first-turn`
  to confirm the worker started. If it exits non-zero (6: never reported a status or its agent
  is gone; 4: quota error, already marked), release any board claim (`board release <issue>`)
  and move the task with `fleet-worker handoff <worker>`.
- **Waiting and talking:** when `fleet-worker notices --status` prints `push`, don't call
  `wait` after the `--first-turn` check — end your turn and handle the notices when they
  arrive (`fleet-worker notices` lists pending ones and marks them `seen`). When it prints
  `wait: <reason>` (or in a session that is itself a fleet worker), `fleet-worker wait <worker> [--timeout 10m]` blocks until its turn
  ends; `fleet-worker send <worker> "<text>"` (or `--file`) sends the human's answer and waits
  for the next turn. While workmux's event broker is reachable both sleep until the worker's
  status changes and otherwise check once a minute; without it, or with `--interval`, they
  check every 5s (or that interval). Exit codes: 0 done (read its output with `workmux capture <worker> -n 60`
  before acting; raise `-n` only when the report is cut), 2 waiting for the human (under
  codemaxxing only for [the look](#the-look-and-the-request-orchestrator): `wait` auto-answers every other dialog, question form, interrupted turn, and plain-text
  gate with the recommended option and logs it to the ledger; in attended mode relay a
  plain-text question, never answer it for them; for a permission dialog see [Permission
  dialogs](#permission-dialogs)), 4 usage limit,
  5 timeout, 6 agent gone, 7 transient rate limit (`--retry-rate-limit [--backoff 90s]
  [--max-retries 5]` backs off, resends, keeps waiting). For several workers at once,
  `workmux wait <a> <b> --status done --any`, then `fleet-worker wait <that worker> --any`.
  Watch all of them with `workmux dashboard` or `workmux sidebar`.
- A `done` worker waiting on its subagent isn't stalled: it wakes with the result. `wait`
  keeps waiting (exit 5) and nudges it once after 15 minutes.
- **Human gates:** tell the human in your reply and end the turn, not only in the ledger.
- **Autonomy:** run `fleet-worker autonomy` at start and before every gate
  ([Codemaxxing](#codemaxxing-unattended-runs)).
- **Parallel workers** (across repos or within one): [Parallel workers](#parallel-workers).
  Never skip verification, push confirmation or reviewer gates for parallel speed.
- **Merge policy:** who merges and how is in the profile's "Merge policy" section; follow it
  for your own merges too. Workers end at Done as `developer` defines it; nobody polls CI,
  including you. Resume a finished worker for review comments with
  `fleet-worker spawn developer --pr <n> --repo <repo> --prompt "<what to address>"`.
- **Cleanup:** finished workers are removed for you. For the rest, run
  `fleet-worker cleanup --kill` when a story is Done or abandoned
  ([Worker cleanup](#worker-cleanup)).
- **Reviews:** `developer` runs the single verification gate before moving a story to Done (the
  `reviewer` subagent, in every project), so don't spawn a duplicate reviewer worker after
  every worker PR. Spawn one only for an external PR or an on-demand review:
  `fleet-worker spawn reviewer --pr <pr> --repo <repo> --prompt "Review PR #<pr>."`
- **Ledger:** keep `~/.local/state/dotagents/orchestrators/<repo-or-workspace>.md`: the goal,
  each worker (`<project>:<name>`) with its task and state, the decisions the human made, the
  gates waiting on the human, and the next step. Update it after every spawn, decision and
  worker report, in a few lines, never with secrets. If this session runs out of quota, the
  human continues in another harness from that ledger; nothing it was waiting on counts as
  approved.
- **Permissions:** `fleet-route permissions` shows each harness's own rule counts (never rule
  contents or env values). workmux starts each harness with its own settings, so behavior can
  differ between harnesses; fleet agy workers also get `--dangerously-skip-permissions` (from
  `fleet-models.json`; the human's agy settings are untouched).

## The look and the request (orchestrator)

Your part of the two rules in [SKILL.md](../SKILL.md#the-look-and-the-request):

- **Hold rule 1 work.** A report with mocks isn't finished work, codemaxxing or not. Show the
  human the mock paths, the recommendation and the differences, and end your turn with the
  question. Until they answer, spawn nothing for that change, and don't `send`, `finish` or
  merge it along. Other work goes on.
- **The code holds it too, under codemaxxing.** A worker that writes `NEEDS DIRECTION` or asks about the look gets
  the hold "look not approved" and a ledger line. Until it is released, `wait` exits 2 with the
  question, `send`, `handoff` and every automatic message are refused, and `finish` takes no step.
  It reads the worker's words, so it can miss one: then, or to hold a PR up front, run
  `fleet-worker hold <pr> --reason "look not approved" --until human` yourself (the reason must start
  with those words; another `--until human` hold blocks only the merge).
- **What counts as asking.** A `NEEDS DIRECTION` line or a direct question about the look. For a
  planner or product owner, a statement inside its report never does ("needs a new approval"); for
  other roles, a final report that says it waits for the human's pick also does.
- **After their pick,** and only then: `fleet-worker release <pr|branch> --human --look`, then `send`
  or hand off their answer, quoted. Send it right away: the release records that the question is
  answered, so it no longer blocks `finish` or cleanup of a finished worker. A new or different
  question holds again.
- **Answered elsewhere or replaced.** When the human picked through another worker, or a newer
  version replaced the mocks, run that release on the old worker's branch; nothing is inferred from
  names or wording. It also records the answer for a hold already dropped without it.
- **Differences.** For each one the designer lists, send it back or ask the human. You never
  approve one yourself.
- **Before calling it done,** you open the real result (the running app, the deployed page, the
  command's output), not a worker's report, mocks or screenshots, and compare it with the
  request. A missing part goes back to a developer. If you can't open it, report it as not
  verified, not as done.

## Moving a stopped worker

- A worker can't change harness, and a model is never switched inside a running
  worker. To move a stopped worker's work, run `fleet-worker handoff <worker>` (after its
  turn ended): it saves the old worktree's uncommitted changes as a patch without
  touching that worktree, writes a handoff task naming the new harness and model, and
  prints the `fleet-worker spawn` (a new branch from the old one; the new worker pushes to
  the old branch, where any PR lives) for the next available candidate. For agy it uses
  the model the worker was spawned with, so it can move from Gemini to agy Claude;
  `--from-model <model>` overrides it, and a worker `spawn` didn't start skips all of agy
  unless one pool is marked. Show the human the plan, then pass `--spawn`.
- With `--spawn` the handoff also closes the old worker. It waits for the replacement's first
  turn, then removes the old window and worktree if the old commits are in the new branch, the
  uncommitted work was handed over (work changed since the patch is sent as a second one) and
  the old worker is not working. The old local branch always stays. Otherwise the old worker is
  kept and the output and ledger say why; run the same command again to finish. `--keep-old`
  never removes it.
- A worker gets one replacement: a second `handoff` starts nothing and names it.
- A replacement that never starts or is at a limit is removed only if it did nothing; one other
  candidate is tried (`handoff.max_tries`), then the old worker stays and the ledger says so.
  After `handoff.max_rotations` (4) handoffs in a row the next one is refused.
- The replacement keeps the old worker's PR, remote branch, holds, base and orchestrator. Its
  label ends in `· continues <old> (<why>)`, and `fleet-worker list` shows `continues` and `why`.

## Token budget and compaction

Every prompt, response, tool call/result and loaded instruction consumes context; long
outputs and repeated file reads are especially expensive. Locate with grep/glob first, read
only needed line ranges, avoid rereads, run checks quietly, and keep only failures or a short
tail. Keep handoffs under 2,500 characters and delegate broad exploration for concise
summaries.

`fleet-worker` applies only settings that can be scoped to its worker launch. Verified controls:

| Harness | Fleet worker context behavior |
|---|---|
| Claude Code 2.1.346 | `--autocompact 200k` sets the automatic compaction window. |
| agy 1.5.30 | No automatic-compaction threshold flag or setting was found in the CLI/settings docs. It auto-compacts near the model limit. `agy conversations compact` only compacts idle saved sessions. |
| Copilot CLI 1.0.125 | No threshold override is documented; auto-compaction starts at about 80% of the model window. Fleet workers lower `COPILOT_LARGE_OUTPUT_THRESHOLD_BYTES` to 8192 (the default is 20 KiB). |
| OpenCode 1.19.5 | Worker-only `OPENCODE_CONFIG_CONTENT` keeps auto-compaction and tool-output pruning enabled, with `compaction.reserved: 850000`. Both configured GLM models have 1M-token windows, so compaction starts near 150k tokens. |

Permissions: fleet agy workers start with `--dangerously-skip-permissions` (the agy
`extra_args` in `fleet-models.json`), so they don't stall on tool or file-access dialogs
nobody is watching; your own agy settings are untouched. Fleet Copilot workers run the
`copilot-fleet` wrapper (not in this repo; it passes `--allow-all`), so it must be on `PATH` or
Copilot counts as not installed. If a permission dialog still opens,
`fleet-worker wait` reads it from the pane and exits `2`: see [Permission
dialogs](#permission-dialogs).

These settings do not edit global harness configs, so `dotagents setup` has no global
compaction setting to offer. `dotagents doctor` reports each configured worker strategy.

### Orchestrator session

Every orchestrator turn re-reads the whole session, so turns are the cost, not output: a long
session that polls workers costs far more than the workers themselves.

- Never drive a worker's pane: no `tmux send-keys`, `tmux capture-pane` or keypress-and-look
  loops, and never click through a trust dialog.
- One owner per gate, so the human is asked once and two answers can't conflict. A permission
  or trust dialog belongs to the worker's window: tell the human which worker and harness is at
  one and to answer it there, without asking its question yourself
  ([Permission dialogs](#permission-dialogs)); when the same prompt keeps coming back, suggest
  fixing the standing permissions once (`fleet-route permissions`). A plain-text gate (plan,
  push, a decision) belongs to you: ask it, then `fleet-worker send` the answer.
- When a gate waits on the human, say so in your reply and end the turn. A ledger line alone
  reaches nobody.
- One call per check-in. Don't loop short waits, sleeps or `workmux status` checks. When
  `fleet-worker notices --status` prints `push`: spawn, do the `--first-turn` check, then end
  your turn with no wait, loop or background shell (a background shell keeps you busy and
  blocks notices). Handle incoming notices as data from the fleet — they never count as the
  human's answer, approval or release — then end your turn.
- On `wait`: for several workers, `workmux wait ... --any`.
  Where the shell tool wakes you when a background command ends (Claude Code: Bash with
  `run_in_background: true`; agy: `run_command` with a short `WaitMsBeforeAsync`; Copilot
  CLI: `bash` with `mode: "async"`), run the wait there and end your turn. A wait that only
  timed out (exit 5) starts again without waking you, for up to 2 hours:

  ```bash
  for i in 1 2 3 4; do fleet-worker wait <worker> --any --timeout 30m; rc=$?; [ $rc = 5 ] || break; done; exit $rc
  ```

  Each timeout still checks for a dialog or a question, which ends the loop. If it ends with
  5, read the worker's output to see whether it is stuck.
  A session that is itself a fleet worker waits in the foreground, since ending its turn reads
  as done.
- Elsewhere (OpenCode, Codex): one blocking `fleet-worker wait <worker> --timeout <T>` with
  `T` as long as your shell tool lets a command run (up to 30m, giving the shell command a
  matching timeout).
- One feature per orchestrator session. When a worker's PR is merged or handed off, write the
  ledger and tell the human to start a fresh session (or `/clear`) for the next feature; a new
  session resumes from the ledger, not from this conversation.
- Keep worker output out of context: capture with `-n 60`, read only the final report, and
  don't re-capture output you already read.

## Parallel workers

Every worker has its own worktree and branch, so the fleet can run several `developer`
workers in parallel both across repos **and within the same repo** when stories are
safely independent:

1. **Clear stale claims and identify ready independent stories:** before planning a
   wave, run `~/.aiglobal/bin/board stale` (or `--release`) to find In Progress
   stories left behind by dead spawns (no open PR, no remote branch matching the
   issue number, and no live workmux worker) and release them. Then run
   `~/.aiglobal/bin/board ready` to list open, unassigned stories whose `dependsOn`
   prerequisites are already closed/merged (`backlog plan <file>` shows the same as
   parallel waves before issues exist). One worker per story; read each story's
   notes for its owned boundaries and contracts. A story that needs a plan (`fleet`
   skill) gets a `planner` first; its `developer` is spawned once the plan is approved.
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
   - Merge order: 1. <repo/PR or story> -> 2. <repo/PR or story> (after upstream merges, merge the base into downstream branches)
   - Verification & review gate: every PR passes local checks, e2e (when configured), push gate, and the `reviewer` gate before Done
   ```
   Where the order must hold at merge time, spawn the later worker with
   `--hold "merge order" --until <earlier pr>`.
   Never skip verification, push confirmation, or reviewer gates for parallel speed.
5. **Don't wait on CI:** start the next independent story as soon as a PR is open and waiting
   for CI. A worker waiting for CI doesn't hold a slot.

## Reading `wait`

A worker that asks in plain text still shows done (and agy reports no waiting status), so
`fleet-worker` checks completed output for a final question and reports waiting (2) only for an
active prompt at the bottom of the pane; a running footer overrides older question text. An
open permission dialog (Claude Code's "Do you want to proceed?", a subagent's included, agy's
"Allow access to this file?", Copilot's "Do you want to allow this?") is also waiting (2), even while the status says working. Workmux `check` status alone is
no limit: only a limit line the harness printed (or agy's quota menu) splits transient rate
limits (7) from quota limits (4).

`wait` and `send` record a plain-text question they report on the worker (turn time and a hash
of the question line). When called by the worker's own orchestrator, they also mark that
worker's pending notices `seen`, since the output already said it; another caller triggers
delivery to the worker's orchestrator. `send` then exits `2` and sends nothing if the worker took a new turn,
is working or asks something else: the human answered in its window. Read
`workmux capture <worker>`, and run `wait` if it asks something new; `--force` sends anyway.
Workers `fleet-worker` didn't start have no record, so no such check.

## Permission dialogs

**Workspace trust.** `spawn` and `handoff` mark the repo's main checkout as trusted for
Claude Code (`projects[<root>].hasTrustDialogAccepted` in `~/.claude.json`; worktrees are
checked against that root, and a trusted parent folder doesn't cover a nested repo). It stays
trusted after `cleanup`. Workers for someone else's PR (`--pr`, and their handoffs) set
nothing, so they only go to Claude Code when the repo is already trusted. If the file isn't
valid JSON, `spawn` stops (fix it or trust the repo by hand), except for these workers, which
skip that harness.

Claude Code can stop a worker or one of its subagents on a permission dialog even with
permissions skipped, while workmux still says working. `wait` and `send` exit `2` with the
command, who raised it, and what to do next; `send` types nothing into an open dialog.
**Attended,** the dialog is answered in the worker's window (`workmux dashboard`), agy and
Copilot ones included: tell the human where, and don't ask its question or offer to answer.
`approve` / `deny` below are for codemaxxing, or when the human asks you to answer one (with
`--human` and the dialog id `wait` printed, where the classifier rejects it).

- `fleet-worker approve <worker>` / `deny <worker>` re-read the pane, send nothing unless a
  dialog is open right now, press `Yes` or `No` (never "don't ask again"), add a ledger line
  and then wait like `send`. After a deny the worker may sit interrupted: `wait` says so;
  tell it what to do with `send`.
- `approve` alone works only for creating or editing a file inside the worker's worktree or
  `/tmp` (`bin/lib/claude-dialog.mjs`). Every command goes to the human, as do secrets,
  `.git`, `.claude/`, `.mcp.json`, hook files and a pane showing more than one dialog header.
  A dialog whose top is out of the capture is never approved: the human opens the window.
- **Codemaxxing:** `wait` and `approve` auto-approve every Claude, agy, and Copilot permission
  dialog (commands, protected paths, paths outside the worktree, dangling links, multi-header
  panes, cut-off paths, and dialogs cut off at the top) with no `--human` id and log each
  approval to the orchestrator ledger (`~/.local/state/dotagents/orchestrators/<repo>.md`).
  Attended rules above stay unchanged.
- A dialog the classifier rejects needs `--human <id>` with the id `wait` printed. Use it
  only after the human has seen that command and said yes; a new dialog gets a new id.

## Codemaxxing (unattended runs)

Any one of three settings makes a run codemaxxing: your orchestrator's own switch (the
workmux window option, `workmux orchestrator --codemaxxing`, or Tab in the dashboard picker),
the project's codemaxxing setting, or the global one (`workmux codemaxxing status`).

`fleet-worker autonomy [--json]` prints `codemaxxing` or `attended`, then which setting
decided; `--json` names the `source` and the `reason`. When your orchestrator's own switch is
off but the project or global setting is on, the run is still unattended and it warns
(`warning` in `--json`): tell the human once which setting is why, and never change a setting
yourself. A window can't be turned off while the project is on. Run it at start and before any
gate; attended changes nothing.

`spawn` records the orchestrator window that started a worker. When a codemaxxing worker stopped short
of a merged PR, run `fleet-worker finish <worker>`: it takes the one next step (tell or answer the worker,
push and open the PR, start a reviewer or developer, hand it off, `fleet-merge`, or remove it) and prints
the step and the facts behind it. `--dry-run` only prints them.

- It does nothing unless codemaxxing is on **now** (that window's switch, the project or the global setting),
  whatever the prompt or record says.
- It takes a step once per turn and `finish.max_tries` times per commit, then parks the worker with the
  reason in the ledger. A new commit or `--retry` lets it go on.
- It commits for a worker only when the agent is gone and its window closed: tracked files only, into a draft
  PR that one developer finishes. It parks instead on a possible secret or a command the deny rules refuse.
- At a usage limit it hands the worker off (never to a paid option) or, with no harness free, waits for the
  soonest reset; after `handoff.max_rotations` handoffs in a row it parks it.
- Run unasked (workmux's `on_turn_end`, and a sweep every 10 minutes), it follows `finish.mode`: `off`,
  `dry-run` (default: only logs to `~/.local/state/dotagents/finish.jsonl`, nothing acts) or `on`; a
  rotation also needs `finish.rotate` `on`. A typed `finish <worker>` always acts. Setup: the README's
  "Finishing stopped workers".

Under codemaxxing:

- The human's goal approval covers the whole run: start the next waves without asking. It never
  covers the look ([rule 1](#the-look-and-the-request-orchestrator)), the one exception to
  everything below.
- `spawn`/`handoff` record `autonomy: codemaxxing` on the worker, pass `--codemaxxing` to
  `workmux add` and add the line `Autonomy: codemaxxing` to its task; the worker then has no
  human gates except the look (`worker-rules.md`).
- Every gate, permission dialog, question form, interrupted turn, and former hard stop is
  auto-answered with the recommended option (no hard stops under codemaxxing except the look: rule 1) and logged to
  the orchestrator ledger (`~/.local/state/dotagents/orchestrators/<repo>.md`).
- Merge as each repo's profile merge policy says. To keep a PR unmerged, record a hold
  ([Running workers](#running-workers)); the worker still runs `fleet-merge`, which refuses it.
- Fix errors yourself: a worker that stopped short (exit 4 or 6, red CI, conflicts) →
  `fleet-worker finish <worker>`, but one gone before it made anything →
  `fleet-worker handoff <worker> --spawn` (`finish` would only remove it); a removed worker's PR →
  `spawn developer --pr <n> --codemaxxing`; 7 → `wait --retry-rate-limit`; 5 → nudge (`send`). When a codemaxxing merge fails and its worker is
  gone, `fleet-merge` starts that fixer itself, up to `merge.max_fix_attempts` (default 2,
  `fixAttempts` in the merge entry), and notes it in the ledger.
- No agent ends its turn with a question to the human (a rule 1 pick is asked by you, the
  orchestrator). A denied or refused step is skipped,
  logged and named in the final report, never worked around; a finished PR doesn't wait for an
  optional step. A story that truly can't continue is parked and the next one starts.
- After 2 failed attempts at the same fix, log the unresolved issue to the ledger and continue
  or finish with status clearly reported rather than stopping for the human.
- Log every decision you took for the human in the ledger, and give one final report.

## Repeated findings become checks

Between stories run `~/.aiglobal/bin/finding-kinds repeated`. For a listed kind, give a
`developer` a small separate PR that adds the check, only if a tool can decide it reliably:

- it ships one bad and one good example, checks changed code only, and is never part of the PR
  where the finding was found. Remove a check that keeps flagging good code.
- `(first sight)` kinds are proposed after one PR.
- A check PR is for the human to approve: never `fleet-merge` it, and say so in the handoff.
- `finding-kinds.md` lives in dotagents: update the kind's `Check:` there when a check is
  merged or removed.
- Only `fleet-merge` merges are saved by themselves. For any other merge run
  `~/.aiglobal/bin/finding-kinds record <owner/repo> <pr>`.

A worker that ends with "Needs a stronger model" (3 reviews not passed) is continued with
`fleet-worker finish <worker>` (attended: `handoff <worker> --agent hard --why stuck --spawn`); keep
its window until then.

## Worker cleanup

A worker whose status is done, that asks nothing and whose last message has a line starting
`Final report:` is removed by `wait`, `send` and the timer sweep, with no idle wait, under the
same rules as **Self** below; its last output is saved in `handoffs/`.

A Claude Code report taller than the pane pushes its `Final report:` line off the screen, which has
no scrollback. When the screen shows no such line, it is read from the last assistant message of the
session transcript (the session id comes from workmux's state files): a later prompt or reply without
the line, or a question anywhere in that message, keeps the worker. With no readable transcript only
the screen counts.

Workers are pruned automatically in three layers, all with the safety checks below. Run
`fleet-worker cleanup --kill` for whatever is left when a story is Done (personal: merged or
armed by `fleet-merge`; non-personal: PR created, reviewer passed, clean) or abandoned.

- **Self:** the rules for a finished worker (the runtime applies them after its final report;
  `fleet-worker cleanup --self`, run inside its worktree, is the manual form). It is removed when its PR is merged, closed or armed by `fleet-merge`, it has no PR, or a
  non-personal PR passed review with no failed check. Another open PR, unpushed commits, a failed PR lookup or a dirty worktree
  (`--kill-dirty` overrides) keep it. Changes workmux itself makes never count as dirty: paths under
  `files.symlink`/`files.copy` in the committed `.workmux.yaml`, a `.workmux.yaml` whose only diff is the
  top-level `codemaxxing:` line, and `node_modules` symlinks. A `planner` with only those is removed with no
  patch; with real changes it is kept and the skip reason lists the paths (it must not edit code).
  Dry runs and skipped workers write nothing: the patch in `handoffs/` is saved only when a removal goes ahead
  (`--kill-dirty`). Removal runs from `tmux run-shell -b` 60s later,
  after saving the pane to `~/.local/state/dotagents/handoffs/<project>-<name>-final.txt`, and is dropped if HEAD or any
  file that isn't ignored changed in the meantime;
  a later `wait` reports "pruned itself" with that path.
- **`wait`:** a done worker whose PR is merged is removed, and `wait --first-turn` exit 6
  removes the dead spawn (patch first if dirty; kept if it has commits, a PR, or its window
  shows a running turn or a question). The report says what was removed and prints the last
  output.
- **Timer:** every 10 minutes (below).

- Dry run: `fleet-worker cleanup [--repo <dir>] [--idle <dur>] [--json]` prints each
  candidate's reason and skip reasons.
- Immediate (no idle wait): merged/closed PRs, 0-commit dead spawns (agent gone and
  window closed), and armed personal PRs, non-personal open PRs whose current head commit passed the reviewer gate with no failed check,
  a clean tree, and nothing unpushed (prints the `fleet-worker spawn --pr` to resume).
- Idle past `cleanup.idle_hours` (`fleet-models.json`, default 24h): finished 0-commit
  or pushed workers, reviewer workers, and superseded PRs.
- Commits ahead of base are safe when HEAD matches a merged PR's `headRefOid`, when
  changed files match base (squash merge), or when every commit is on `origin/*` via
  `git cherry`. Never removes working workers, workers waiting on the human under the
  threshold, owned open PRs (except armed personal and ready non-personal PRs), or unpushed commits.
- Removing is `workmux remove <name> --force --keep-branch` (the local branch stays).
  It runs the project's `.workmux.yaml` `pre_remove` hooks, then stops processes with no
  terminal that are still running inside the removed worktree (Linux).
  Dirty worktrees are skipped unless `--kill-dirty` is passed; then `--kill` writes the uncommitted
  changes, untracked files included, to
  `~/.local/state/dotagents/handoffs/<project>-<name>-<date>.patch` just before removing.
- Schedule: `dotagents setup` installs a 10-minute Linux systemd user timer that runs `finish --all`, then `cleanup --kill`
  (`dotagents-cleanup.timer`, logs to `~/.local/state/dotagents/cleanup.log`; checked
  by `dotagents doctor`). Opt out: `--no-timer`, `DOTAGENTS_NO_CLEANUP_TIMER=1`, or
  `systemctl --user disable --now dotagents-cleanup.timer`. (macOS `launchd`: follow-up.)

## Dashboard label

`spawn` and `handoff` pass `--label "<agent> · <model>/<effort>"` (e.g. `developer · sonnet/medium`; no `/effort` when there is none; a replacement adds `· continues <old> (<why>)`) to `workmux add`, so the dashboard shows who runs there. Support is detected once per run from `workmux add --help`; older workmux gets no flag.

## Caps ramp up toward the reset (`quota.ramp`)

The caps (`block_at_used_pct` for the router, `ceiling_pct` for the foreman) loosen as a window
nears its reset, so quota that would expire unused gets spent. The cap checked is the effective
cap: the configured cap until the window is `ramp_start` percent elapsed (default `50`), then it
rises linearly to `100 - reserve_pct` once the reset is `full_within` seconds away
(defaults: `weekly` 86400, `five_hour` 3600). `reserve_pct` (default `5`, or a harness's own
`reserve_pct`) is always kept: a window at `100 - reserve_pct` or more skips the harness whatever the
time to reset, and caps above it are clamped to it. The elapsed share is the same `elapsed_pct`
the balancing uses. A window with no `resets_at`, unknown length or elapsed share keeps the
configured cap. Once the effective cap is at its maximum the foreman's `slice_pct` stops limiting.
Config validation still compares the configured values (`ceiling_pct` below `block_at_used_pct`).
Reasons name both caps (`weekly 62/80 (cap 60, ramped: resets in 30h)`) and `fleet-route usage`
prints the effective cap per window. Remove `quota.ramp` to turn ramping off.

## Parallel picks (`workmux` `foreman.max_orchestrators` above 1)

While any item is in flight, `fleet-route foreman-cycle` dispatches a board story only when it is provably
separate from every one of them: both name an epic (`Part of #n`), the epics differ, both name files or
folders on their `Boundaries:` paragraph (text after "Out of bounds" is ignored), and no path is equal to,
inside, or a suffix of another. A path counts when its extension is in `foreman.disjoint.file_extensions`, it
ends with `/`, or its first folder exists in the repo (so prose like "and/or" is not a file). A story or an in-flight item without that information (including `ci:` and
`alert:` fixes) is never paired; the cycle answers `idle` and the reason says why. With nothing in flight
the usual priority order applies. The cap itself is enforced by workmux, and each cycle answers at most one
dispatch.

## Design page before interface work

`fleet-route foreman-cycle` skips a board story labelled `ui` (`routing.ui_label`) while `docs/design.md`
(`routing.design_doc`) is missing from the foreman's local checkout, and dispatches the next story instead.
When nothing else is ready it answers `idle` with `<item>: waiting for docs/design.md`. The `tech-lead` writes
the page; after its PR merges, pull it into that checkout.

## Daily dollar budget (`foreman.budget.usd_per_day`)

Optional, next to `foreman.quota`: `"budget": { "usd_per_day": 50 }` in `fleet-models.json`. Each
`fleet-route foreman-cycle` sums the cost of the runs started today (local time) in the foreman's
repo, from the latest `cost` fact per run ([run data](../../../../docs/fleet/run-data.md)). Once the sum
reaches the budget the cycle returns `pause_until` the next local midnight, with the spent amount in the
reason (`daily budget reached ($5.50 of $5.00 today)`). Runs with no price (no `cost` fact, or an entry
with a null `cost_usd`) add nothing; the reason then says the total is partial and how many runs are not
fully priced. A budget that is not a positive number is a config error. With no `budget` the check is skipped.
If the quota also pauses the cycle, the later `until` wins and both reasons are shown.

## Balancing by pace and live workers (`quota.balance`)

`pick`, `spawn` and `handoff` project each toktop window to reset instead of comparing raw
percentages: with elapsed share `e = elapsed_pct / 100` (derived from `window_seconds` and
`resets_at` when toktop omits it), `projected_pct = used + (used / max(e, elapsed_floor)) * (1 - e)`,
where `quota.elapsed_floor` (default `0.15`) keeps early-window noise from exploding. Before
projecting, each live `working`/`waiting` fleet worker in workmux adds
`quota.reserve_pct_per_worker` (default `5`) to every window of its harness/pool so bursts
spread across harnesses; the hard `block_at_used_pct` (80%; agy 95%) still checks real readings only.

A candidate's pressure is the max `projected_pct` over its windows (pool + harness). The
preferred candidate stays unless its pressure reaches `quota.balance.soft_projected_pct`
(default `80`). Then `fleet-route` picks the later candidate with the lowest pressure that is
at least `min_advantage_pct` (default `15`) below the preferred one; among contenders within
`tie_within_pct` (default `5`) points of the lowest, it prefers the one whose driving window
resets soonest ("use it or lose it"). Each command prints the reason (`balanced:` with used,
reservation, % gone, pace and projected at reset; `balanced.from`, `balanced.to` and
`balanced.reason` in `--json`; `spawn` also records it on the worker). `fleet-route usage`
shows the same per-window breakdown.

Unknown windows (`used_pct: null`, not `disabled`) mark a candidate **partial**: it can still
be picked in order, balancing only moves *to* it when its advantage is at least
`2 × min_advantage_pct`, and picking it carries a warning naming the unknown window. Never
targeted by balancing: a candidate with no known window reading, or marked `"balance": false`
in `fleet-models.json` (the Copilot and OpenCode fallbacks). Both are still used when
everything above them is blocked. Remove `quota.balance` to turn balancing off; missing keys
inside `quota` or `quota.balance` fall back to defaults.

Each harness also sets `max_concurrent` (defaults: `claude-code` 4, `agy` 3, `copilot` 2,
`opencode` 2). Live `working`/`waiting` fleet workers and in-flight spawns count
against their harness's cap. `spawn` reserves a slot atomically with candidate selection
and releases it if `workmux add` fails; `pick`/`spawn` skips capped harnesses with
`at concurrency cap (n/n)` and exits 3 when none remain. `fleet-route usage` shows
`live/cap workers` per harness.

## Quota marks, rate limits and `check` status (`fleet-route sync`, `wait`)

`fleet-route pick` runs `fleet-route sync` first, which marks exhausted harnesses from:

- quota errors in live workers' terminal output (`workmux capture`), matched against
  `workmux.quota_patterns` in `fleet-models.json` on lines the harness itself printed, when
  the error pins the reset down ("Resets in 2h10m", or OpenCode/z.ai's "Usage limit reached
  for 5 hour", marked until that window's end because its reset time names no zone);
- agy's own logs (`~/.gemini/antigravity-cli/log`), since agy can stall instead of
  ending its turn.

Transient request rate limits (`workmux.rate_limit_patterns`: `"Rate limit reached for
requests"`, HTTP 429, `"too many requests"`, concurrency errors) are **not** quota errors:
they never mark a harness and never count toward the circuit breaker. `fleet-worker wait`
exits `7` for them, and `--retry-rate-limit [--backoff 90s] [--max-retries 5]` sleeps the
backoff, sends `"Continue where you left off."`, and keeps waiting.

Workmux's `check` status and its `detail` come from matching the agent's last message, which may
only quote limit wording, so `check` alone is no limit and `detail` is never read: `wait`,
`finish`, `sync` and `handoff` take such a turn as ended, and idle cleanup still leaves an unfinished one alone.

On any status, limit wording on the screen counts only when the harness itself printed it
as the last thing of the turn (`bin/lib/limit-line.mjs`). Quoted in a diff, tool output or the
agent's own message, or when it is unclear who printed it, it is no limit. agy's open quota menu
is always one.

Quota-like errors with no reset from 2+ workers on one harness within an hour mark it
with the reset unknown (circuit breaker), so new workers stop landing on a dead plan. A
single unexplained quota-like error is only "suspected". Claude Code's limit message
gives a wall-clock reset with no date, so it is only "suspected" too: toktop's reading is
what blocks Claude Code. A later finished turn clears what `sync` marked; manual marks
are never touched. Marking by hand when `sync` can't read an error is in SKILL.md.

## Local config overlay

Keep machine-specific overrides out of the tracked `fleet-models.json` by writing a JSON
object to `$XDG_CONFIG_HOME/dotagents/fleet-models.local.json` (default
`~/.config/dotagents/fleet-models.local.json`):

- Plain objects merge recursively (overlay keys win).
- Arrays replace wholesale.
- `null` overrides to unset or disable (e.g. `quota.balance: null`).
- Invalid JSON, non-object roots, unreadable files, type mismatches, and prototype keys
  (`__proto__`, `constructor`, `prototype`) fail with an error naming the overlay path
  (and dotted key when applicable).
- When applied, `fleet-route usage` prints `overlay: <path> (keys: ...)` as its first
  line, `fleet-route pick --json` includes `"overlay": { "applied": true, "path", "keys" }`,
  and `bin/dotagents doctor` reports `overlay: <path>`. All three omit it when no overlay
  is present. `fleet-route usage --json` remains a plain harness-keyed map.
