# Developer playbooks & domain guardrails

Load this reference when starting a non-trivial feature, bug fix, refactor, or when
touching backend/async/persistence/frontend boundaries.

## Playbooks

With an approved plan from the **planner** (`Plan: approved, <path>` in your task), skip
the planning steps below (Feature 2-3, Bug fix 2 and 4, Refactoring 2) and follow the
plan.

### Playbook: Feature (new or changed behavior)
1. Trace the affected subsystem and 2–3 nearby modules to learn the codebase's
   package/module names, contracts, and test setup; apply fleet code standards
   (`fleet/references/code-standards.md`) rather than repo style prose for control
   flow, exception handling, placement, and configuration.
2. Name the core data shape and organizing structure first. If the change crosses a
   module or function boundary, apply the `architect` skill (sketch two shapes for
   types, signatures, and module boundaries, then pick the one where each piece of
   state has one owner and callers need to know least).
3. Write a brief plan: files in scope, which acceptance criteria each change covers,
   and the tests that prove each criterion. If the change spans backend and frontend,
   lock down the shared API/event contract (and any shared schema/types) first.
4. Implement in small verifiable units, respecting the domain guardrails below.
5. Verify on the matching surface (run the app, call the endpoint, load the page).

### Playbook: Bug fix (reproduce, root-cause, fix)
Be scientific: every shipped line traces to runtime evidence. Belt-and-suspenders
that "might help" is a hypothesis, not a fix — revert it if evidence refutes it.
1. Reproduce the failure on the matching surface (or synthesize the trigger / add
   temporary instrumentation until it fires).
2. Binary-search the cause: list candidate hypotheses, check regression history with
   `why`, split the problem space with runtime evidence until one mechanism survives.
3. Apply the `tdd` skill when there is a cheap local test path: write the focused
   failing regression test first and verify it fails for the intended reason.
4. If the fix crosses a function or module boundary, apply `architect` first.
5. Implement the smallest root-cause fix that the evidence justifies.
6. Confirm the original repro and regression test now pass. Keep the failing test
   commit before the fix commit when practical.

### Playbook: Refactoring (structure changes, behavior does not)
If cleanup reveals a bug or missing feature, split it out and ship the structural
change first against the pinned contract.
1. Pin current behavior first with characterization tests or an equivalence check.
   Lint and type-check are not a pin.
2. Name the missing domain structure and target shape (`architect` if crossing
   boundaries). Only reshape when it deletes branches, invalid states, or reader load.
3. Subtract before you add: remove dead code, one-caller wrappers, and redundant
   validators before introducing the new shape.
4. Move in small green steps. For API reshapes, migrate every caller and delete the
   old API in the same wave — no throwaway compatibility shims. Spot-check string
   references, docs, and config.
5. Prove behavior is unchanged on the real artifact and confirm reader load dropped;
   otherwise revert.

### Playbook: Investigation (read-only question)
No edits and no PR. Trace with `how` and `why`, cite real `file:line` paths, state
your judgment plainly, and run `unslop` on the reply.

## Domain guardrails

Apply fleet code standards (`fleet/references/code-standards.md`) first; enforce
these domain guardrails whenever applicable:

**Backend, data & async:**
- **Contracts & boundaries:** match API/event paths, shapes, status codes, and error
  formats exactly; keep shared/generated schemas or OpenAPI specs in sync; validate
  every input at the boundary and never return stack traces.
- **Authorization:** check who is calling and whether they may access *this* record
  on every endpoint, not just authentication.
- **Migrations:** use the project's migration tool; keep changes safe for live data
  (nullable or defaulted columns, backfill separately); never edit applied migrations.
- **External calls & secrets:** set timeouts, retry only idempotent calls, map errors
  to the contract; load secrets from environment variables and document new ones in
  `.env.example`.
- **Layering:** keep domain logic out of transport layers and infrastructure config
  (buckets, prefixes, broker settings) inside adapters.
- **Async consumers & concurrency:** activate a request/transaction context
  (`@Transactional` / `@ActivateRequestContext` or equivalent) in non-HTTP workers
  before touching ORM/repositories; acquire a transactional lock, unique constraint,
  or atomic claim *before* irreversible side effects (uploads, notifications,
  payments) — never rely on non-atomic `SELECT`-then-act across pods or retries.
- **PII & error logging:** mask PII (including nested objects/arrays) in payload
  logs; override `toString()` on DTOs/records carrying tokens, secrets, or signed
  URLs (e.g. SAS URLs); never drop the exception/stack trace when logging failures.
- **Queries:** watch for N+1 queries, unbounded lists (paginate), and missing indexes
  on new lookups.

**Frontend & UI:**
- **Design system:** reuse existing components and tokens (colors, spacing,
  typography); build missing shared pieces in the shared components folder.
- **Every state:** handle loading, empty, error (with a clear message and recovery
  path), disabled, and success — make unhappy paths visible.
- **Forms:** validate on the client with the same rules as the contract, show errors
  next to the field, preserve user input on failure, and prevent double submits.
- **Accessibility & responsiveness:** semantic HTML, input labels, keyboard
  navigation, visible focus, alt text, sufficient contrast; check mobile and wide
  layouts.

**Tests:**
- Unit tests for domain logic; API/integration tests for success, validation errors,
  auth failures, and not-found; component tests for visible user behavior (including
  error and empty states). Never call real external services in unit/integration
  tests.
