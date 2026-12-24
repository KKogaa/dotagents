# Finding kinds

Every review finding gets one kind from this list; use a new `kebab-case` name only when none
fits. `[first sight]`: leaked personal data, money or lost work, so a check is proposed after
one PR. `Check:` names the repos where an automatic check already exists.
`~/.aiglobal/bin/finding-kinds repeated` reads this file.

- `secret-or-pii-leak`: a secret or personal data reaches a log, a third party or a repo [first sight]
- `lost-data`: stored data or uncommitted work is deleted or overwritten [first sight]
- `money-error`: a wrong charge, refund, credit, cost or usage total [first sight]
- `security-hole`: injection, missing auth, or an action approved without being seen
- `nested-loop`: a loop inside a loop. Check: KKogaa/encaja, KKogaa/workmux
- `unbounded-loop`: `while`, `do` or a bare `loop`. Check: KKogaa/encaja, KKogaa/workmux
- `nested-control-flow`: a nested match, if or try, or a second loop in one method
- `hardcoded-limit`: a timeout, interval, size or threshold written in code. Check: KKogaa/encaja, KKogaa/workmux
- `hardcoded-value`: a URL, name or contract string written in code
- `swallowed-error`: a failure is caught or defaulted and nobody is told
- `unhandled-failure`: a failing step crashes, gets stuck or leaves no way forward
- `race-condition`: concurrent or late events act on outdated data
- `stale-state`: state is kept or cleared when it should not be
- `bad-parsing`: text or input is matched wrongly
- `blocking-call`: slow or repeated work holds up a screen, lock or loop
- `missing-test`: new behaviour or an error path with no unit test
- `stale-docs`: docs or comments are wrong or missing for the change
- `undocumented-config`: a new variable or setting is not in the example config
- `misleading-message`: a screen or message says something untrue
- `hidden-ui`: content is cut off, covered or below what is visible
- `text-shown-twice`: the same information appears twice on one screen
- `platform-gap`: fails on another backend, OS, shell or tool version
- `duplicate-code`: the same logic or value lives in two places
- `unused-code`: code, a field or an endpoint nothing uses
- `unmet-criterion`: an acceptance criterion the PR claims but does not meet
- `out-of-scope`: a change no criterion asked for
- `broken-build`: a conflict, bad migration order or red CI
