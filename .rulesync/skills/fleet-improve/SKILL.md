---
name: fleet-improve
description: >-
  Propose changes to the fleet's model order from its own run data, as a pull request
  with the numbers behind it. Use when the user or the orchestrator asks to improve the
  fleet from its data, to propose fleet config changes, or to run the proposal job.
targets:
  - '*'
---
# Fleet improvement proposal

`bin/fleet-route propose` does the comparison, the edit and the PR. Don't compute
numbers or edit fleet files yourself, and propose nothing it did not report.

1. Run `~/.aiglobal/bin/fleet-route propose`. It only reports.
2. "No change is supported by the data": say so, with the comparisons marked
   "not enough data", and stop.
3. Otherwise this is the push gate: show the proposed changes and ask before opening
   the PR (skipped under `Autonomy: codemaxxing`).
4. Run `~/.aiglobal/bin/fleet-route propose --open` and report the PR URL.

The PR is for the human to review: stop once it is open.
