---
name: trim-tests
description: Trigger only when explicitly asked to audit or trim tests. Audit and trim low-value, redundant, or brittle automated tests and runtime verification checks without extending coverage.
argument-hint: "<paths, suites, or git range> [propose|apply]"
---

# Trim tests

Cut noisy, redundant, and brittle checks across automated test suites and runtime verification targets. Keep tests that prove real behavior and catch bugs static checks miss.

## Scope

Audit the requested files, directories, suites, or git diff range, or the full repository when the user omits a target. Never edit files outside that scope.

Cover every verification layer in scope:

- Automated suites for unit, integration, contract, regression, snapshot, property, fuzz, and custom lint or architecture rule tests.
- Test helpers, mocks, stubs, fixtures, and factories.
- Runtime verification checks, including end-to-end, UI, CLI, and API suites, smoke scripts, debug probes, and manual or scripted verification playbooks.

Run the two stages below in order.

## Stage 1. Map checks and static guarantees

Map what already protects the codebase before judging a single test. Skipping this step causes blind deletions and misses cross-layer overlap.

1. List every automated suite, helper or mock module, and runtime verification check in scope. Record the boundary or failure mode each layer covers.
2. List the project's existing static guarantees that run before tests: compilers, type checkers, linters, formatters, schema validators, and static dependency or architecture rules.
3. Flag obvious overlap across layers, such as unit tests repeating static type checks or slow end-to-end scripts checking invariants that integration suites already prove.

## Stage 2. Audit tests against live code

Read the live production code alongside each test file. Never judge a test from its name, file path, or coverage numbers alone.

Weigh each test and verification step on signal against maintenance cost:

- **Real failure signal.** Keep tests that catch bugs static checks miss: behavioral contracts, state transitions, edge cases, concurrency or error boundaries, and past production regressions. Cut tests that mirror production code line for line, re-verify compiler or lint rules, or only assert mocked return values.
- **Removal impact.** Ask what concrete bug could slip past static checks and other suites during a feature change, refactor, or bugfix if you delete this test today. If you cannot name one, cut it.
- **Refactor brittleness.** Flag tests that break on valid behavior-preserving refactors. Watch for assertions on private internals, mock call order or counts, exact markup, styling, full snapshots, or timing sleeps.
- **Layer overlap.** Check whether another test layer or static check already proves the same invariant with faster feedback or less flake.
- **Helper and fixture cost.** Track mocks, fixtures, and helpers that lose all callers once low-value tests leave.

## Verdicts

Assign every audited test, helper, or verification step one of four verdicts. Do not invent extra categories.

1. **Keep.** Proves a real, non-redundant contract, boundary, edge case, or regression. Leave untouched.
2. **Cut.** Delete the test, dead test file, orphaned mock or helper, or redundant verification step.
3. **Tighten.** Narrow assertions to observable behavior. Drop redundant or internal checks, brittle sleeps, and noisy snapshots so valid refactors stop breaking the test.
4. **Consolidate.** Merge overlapping tests, or collapse repetitive input cases into one parameterized or table-driven test. Keep the real invariant and drop duplicated setup and assertions. Consolidating only reduces duplication and never widens test scope.

Never extend coverage during a trim pass. Do not write new test cases, add new suites, or add speculative checks. If reading production code reveals a real uncovered gap, record it in a separate note after the trim summary without writing tests for it.

## Execution and verification

Default to a proposal ledger in interactive sessions before editing or deleting tests. Skip the ledger only when the user asks to apply edits directly.

Each ledger entry lists five fields:

- File path and test name or line range.
- Verdict: `keep`, `cut`, `tighten`, or `consolidate`.
- Brief justification tied to live production code.
- What still covers the invariant, or why the invariant needs no test.
- Any helpers, mocks, or fixtures that become unused if the edit lands.

Follow these guardrails when applying edits:

- Never delete a failing test to hide a real production bug. Investigate failures first, and keep active bug reproductions unless the codebase dropped that behavior.
- Remove any mocks, fixtures, factories, and helper functions left with zero callers after trimming tests.
- Run the project's existing static checks and surviving test and verification commands after edits. Confirm every remaining check passes before finishing.

## Output summary

End every pass with a compact summary:

- Counts: `cut`, `tightened`, `consolidated`, `helpers-removed`, and `kept`.
- Verification commands run and their pass or fail status.
- Separate out-of-scope gap notes, if code inspection turned up real uncovered risks.
