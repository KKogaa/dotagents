# Fleet code standards and precedence

These rules apply across every repository the fleet works in.

## Precedence: project context vs. fleet code standards

- **Repo docs are project context only.** `AGENTS.md`, `CLAUDE.md`,
  `.github/copilot-instructions.md`, `.github/instructions/*`, and `CONTRIBUTING.md`
  tell you about the project: commands (install, lint, type-check, test, build,
  deploy), structure and package/module names, domain terms, services and
  integrations, environments, and definition-of-done checks to run.
- **Code style and practices always come from the fleet.** These rules, the
  developer's engineering principles, the reviewer's checks, and the language
  best-practices skills (`typescript-best-practices`, `java-best-practices`,
  `quarkus-best-practices`, `python-best-practices`, `go-best-practices`) govern
  how code is written and reviewed. When a repo's docs say otherwise about style or
  practice (for example allowing `while` loops, constants in classes, `try`/`catch`
  per call, or a different layering), **the fleet rule wins** and the agent does not
  follow the repo's style prose.
- **Repo names, fleet placement rules.** Use the repo's own package and folder names
  when placing code, but apply the fleet's placement rules.
- **Enforced tooling must pass.** Lint, format, and static-analysis configs that CI
  runs (Checkstyle, ESLint, Prettier, SpotBugs, Ruff, etc.) still must pass. Never
  edit or disable them to fit a fleet rule. If a fleet rule and an enforced tool
  truly conflict, satisfy the tool and record the conflict in the PR body
  (`developer`) or as a note (`reviewer`) — never break CI.
- **Workflow config.** Branching, commit format, PR format, base branch, and merge
  policy come from the profile (`fleet/profiles/`) and `.claude/fleet.md`.
  `.claude/fleet.md` is fleet's own project config (not `AGENTS.md`); its review
  checklist, verification commands, and safety limits still apply.

## Code standards

Apply these to all code you write or change; refactor untouched existing code only
when the task touches it.

- **Flat control flow.** Keep each method to one loop and at most one `switch`:
  - no loop inside a loop (extract the inner loop into a named method or a stream),
    and no `while` or `do`/`while` loops (use a for-each, bounded `for` or stream);
  - no `switch` (or `if`/`else` chain) inside a `switch`;
  - no flags that coordinate two loops (`exhausted`, `hasMore`, an index declared
    outside its loop) — extract the inner loop into a named method or let a small
    stream-producing object hide paging;
  - replace an inner `switch` that only counts or maps with a delegated call (e.g.
    `stats.countSkip(reason)` backed by an `EnumMap`) or a lookup table;
  - use guard clauses and early returns instead of nested `if`s.
- **Deliberate exception handling.** Don't wrap every call in its own `try`/`catch`:
  - put one handler where a unit of work ends (one message, one request, one lead
    or group in a batch), not around each step inside it;
  - catch the specific exception you can act on; `catch (Exception)` or
    `catch (RuntimeException)` only at that outer boundary (consumer, scheduler,
    controller), and say why there;
  - never swallow: either recover with a real fallback, return a typed outcome, or
    rethrow (wrapped, with the cause); a catch that only logs and returns `null`,
    `false` or an empty value is a bug;
  - no nested `try` blocks and no `try`/`catch` inside a loop body: extract the body
    into a method that handles its own failure, or return an outcome;
  - log an exception once, where it's handled, with the exception as the cause — not
    at every layer it passes through.
- **One type per file (Java `src/main`).** Never declare more than one type in a
  `src/main` file: no nested, inner or local class, record, enum or interface (JUnit
  5 `@Nested` test classes are allowed). Move each type to its own file, placed by
  the hexagonal rule below.
- **Records first (Java).** Use `record` for every immutable data type: DTOs,
  domain models and value objects, map keys, results, `sealed` variants and adapter
  payloads (Lombok `@Builder` past ~5 fields, invariants in the compact constructor).
  Use a Lombok class only for JPA entities (`@Getter @Setter @NoArgsConstructor`,
  never `@Data`), objects with real mutable state, and types a framework must
  instantiate and mutate. This wins over a repo instruction that shows domain
  models as Lombok classes; see `java-best-practices`.
- **Hexagonal placement.** In hexagonal projects, use the repo's own package and
  folder names, but put every type in the layer that owns it by these rules:
  - `application/service/` holds only the use-case implementations (the beans that
    implement `application/port/in/`) and collaborator services — no data carriers,
    results, keys, stats or enums there;
  - data passed between application services (inputs, results, keys, pages, stats)
    are DTO records in the application DTO package (e.g. `application/port/dto/`, or
    `application/dto/` if the repo has none);
  - business concepts, value objects and their enums go in `domain/model/` (or the
    repo's `domain/enums/`); pure rules and validators in `domain/service/`;
  - payloads of an adapter (HTTP, Service Bus, Jelou, DB) stay in that adapter's
    package (`infrastructure/adapter/.../dto` or `entity`) and never leak into
    `application` or `domain`;
  - respect the dependency direction `infrastructure → application → domain`.

  Extracting a class (to flatten a method, or for one type per file) means placing
  it by these rules, not dropping it next to the service it came from.
- **No hardcoded values.** No constants holding values inside a class (`static final`
  limits, sizes, intervals, timeouts, zones, formats, regex patterns, prefixes,
  names, URLs, template codes). Read them from configuration with the default kept
  in the config file (Quarkus: `application.yml` `${ENV_VAR:default}` through a
  `@ConfigMapping` behind a config port; see `quarkus-best-practices`). Fixed
  identifiers of a contract (error codes, event names, statuses) are enums. `domain`
  never reads config: pass the configured values in from the application service.
  Query text (JPQL/SQL) and framework constants (`MediaType.APPLICATION_JSON`) are
  code, not values.
- **Language best-practices skills.** Apply the matching skill for the stack:
  `typescript-best-practices` (`.ts`/`.tsx`), `java-best-practices` (`.java`),
  `quarkus-best-practices` (Quarkus), `python-best-practices` (`.py`), or
  `go-best-practices` (`.go`).

## Review enforcement

- What the repo's linter enforces, the linter and its marked exceptions decide:
  don't re-check it by hand. Check the rest yourself.
- Added or changed lines that break these rules are **`[Important]`**
  findings — even if the repo's `AGENTS.md` or `.github/instructions/*` allows them.
  Code the diff doesn't touch is at most `[Suggestion]`.
- Do **not** raise findings solely for breaking style or practice prose in a repo's
  `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`,
  `.github/instructions/*`, or `CONTRIBUTING.md`.
- If an enforced CI tool genuinely conflicts with a fleet rule, satisfy the tool and
  record the conflict as a note rather than blocking the PR.
