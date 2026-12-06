# Lauren Tan talk takeaways and Tsubasa~ Cloud adjustments

Synthesis of Lauren Tan's SpaceXSI presentation, "All Code Is Slop (Except Mine)" ([sources/lauren-tan-transcript.txt](sources/lauren-tan-transcript.txt)), integrating all 5 presentation slides natively so the archived PNGs in [initial-source.zip](initial-source.zip) are fully represented in text and diagrams.

## Slide 1: The poteto pyramid (inverted trust hierarchy)

Lauren orders agent-environment investment from widest, cheapest deterministic checks at the top down to narrow, expensive human review at the bottom.

```mermaid
flowchart TD
    L1["1. Codebase (good API design, architecture, refactoring)"]
    L2["2. Static analysis (lints, types, compilers, tests, CI)"]
    L3["3. Verification (formal, runtime)"]
    L4["4. Prose (rules, skills, AGENTS.md)"]
    L5["5. Human review"]

    L1 -->|"increasing cost"| L2
    L2 -->|"increasing cost"| L3
    L3 -->|"increasing cost"| L4
    L4 -->|"increasing cost"| L5
```

| Pyramid layer | Tsubasa~ Cloud today | Refactor-branch target |
| --- | --- | --- |
| 1. Codebase | Clean top-level roots, but flat sprawl inside `drive/` and `client/`, 4 SQL-heavy routes, cross-layer type duplication, and 6 UI timing patches. | Reorganize into strictly acyclic domain/feature folders with shared contracts in `src/shared/` ([decoupling-and-quality-scope.md](decoupling-and-quality-scope.md)). |
| 2. Static analysis | Only root `tsc --noEmit` runs; zero linter, zero import-graph checks, zero automated tests. | Add `oxlint` + `dependency-cruiser` + `scripts/check-guardrails.mjs`, check all 6 tsconfigs ([static-guardrails-and-layout.md](static-guardrails-and-layout.md)), and land all 31 specs ([e2e-audit/README.md](e2e-audit/README.md)). |
| 3. Verification | Ad-hoc manual runs and manual `.agents/frontend-audit/` screenshots. | Ship `.agents/skills/verify-tsubasa/` + 7-feature user-POV Feature Map ([runtime-verification-skill.md](runtime-verification-skill.md)). Park formal verification as YAGNI. |
| 4. Prose | `.agents/AGENTS.md` enforces architectural boundaries only as prose. | Encode boundary and AST rules statically in `dependency-cruiser`/`oxlint`/`scripts/check-guardrails.mjs` and trim redundant prose in `.agents/AGENTS.md`. |
| 5. Human review | Humans manually catch runtime races, boundary slips, and UI regressions. | Focus human review on product design, API choices, and final diff sign-off after static and runtime gates pass. |

## Slides 2 and 3: Organic architecture and context through directory structure

Slide 2 ("dune: a framework for agents") pairs a thin app shell with three strict constraints. Slide 3 ("directory structure is a form of context") shows two examples: Dune separating `electron-renderer/` and `electron-main/` with a crossed-out **"not even types"** ban (routing shared types strictly through a middle `shared/` folder), and `tibo.dog` encoding hot-path rules in file names (`src/sim/tick.hot.ts`).

```mermaid
flowchart LR
    APP["App framework (navigation, rendering, IPC)"]
    F1["One folder per feature"]
    F2["Strict import bans"]
    F3["No comments in code"]

    APP --> F1
    APP --> F2
    APP --> F3
```

```mermaid
flowchart LR
    subgraph Dune["Dune (context through directory structure)"]
        R["electron-renderer/ (features/, client/, primitives/)"]
        S["shared/ (shared types)"]
        M["electron-main/ (startup/, notifications/, update/)"]
        R --> S
        M --> S
        R -. "FORBIDDEN: not even types" .- M
    end

    subgraph Tibo["tibo.dog (filename suffix as context)"]
        T["src/sim/tick.hot.ts"]
        T1["runs every tick"]
        T2["no allocations"]
        T --> T1
        T --> T2
    end
```

### How Tsubasa~ Cloud adapts Slides 2 and 3

- **Use `src/shared/` as the sole cross-layer contract root and enforce "not even types" elsewhere.** Every cross-layer constant, pure utility, IPC type, and storage DTO lives in `src/shared/`, eliminating cross-layer `import type` edges and duplicated constants across `electron <-> client`, `electron <-> server/app`, `client/demo <-> server`, and `cli/ext <-> server`. The single deliberate exception is [api.ts](../../src/client/api.ts#L2) (`import type { AppType }`), which powers Hono RPC (`hc<AppType>`) without codegen (exact contract map and Node host seams live in [decoupling-and-quality-scope.md](decoupling-and-quality-scope.md)).
- **Apply directory-as-context where sprawl hurts agents, and skip `.hot.ts` as YAGNI.** Reorganize `src/server/drive/` and `src/client/` into acyclic domain/feature folders after Phase 1 baseline tests pass; keep `src/server/routes/` resource-flat while extracting raw SQL, and keep `src/electron/` and `site/src/` shallow ([decoupling-and-quality-scope.md](decoupling-and-quality-scope.md)). `tibo.dog`'s `.hot.ts` suffix is an alternate filename-context example for tick-based hot loops (compatible with Dune where relevant, not a required companion) and is skipped as YAGNI in Tsubasa~ Cloud.
- **Enforce imperative-timer lint rules and keep comment hygiene surgical.** Lauren banned imperative timer workarounds via lint rules with root-cause messages and cut 99% of comments in Grokbot. Tsubasa~ Cloud enforces 4 UI timer rules in `scripts/check-guardrails.mjs` (banning `requestIdleCallback`, zero-delay `setTimeout`, nested `rAF`, and raw timers in `.tsx` components) while leaving legitimate Node timers untouched, encodes internal constraint comments as lint/tests and deletes them, and keeps only external-API or OS invariant comments with proof ([static-guardrails-and-layout.md](static-guardrails-and-layout.md)).

## Slide 4: Runtime verification and the feature map

Slide 4 ("runtime verification") defines a **feature map** as a user-POV sitemap giving human and agent shared vocabulary so the agent can drive real flows (via Playwright/CDP) and prove side effects. It references `/create-verification-skill` in `pstack` (`github.com/cursor/plugins`), preserved at [sources/upstream-skills/create-verification-skill/SKILL.md](sources/upstream-skills/create-verification-skill/SKILL.md).

```mermaid
flowchart LR
    W["What features exist (Feature map root)"]
    H["How users reach it (User POV entrypoints and ARIA handles)"]
    P1["What proves it works (UI state and visual evidence)"]
    P2["What proves it works (SQLite, Fake Drive, CLI exit/NDJSON)"]

    W --> H
    H --> P1
    H --> P2
```

Tsubasa~ Cloud's 7-feature map and `.agents/skills/verify-tsubasa/` blueprint live in [runtime-verification-skill.md](runtime-verification-skill.md).

## Slide 5: Formal verification and UI fuzzing (parked as YAGNI)

| Tool from talk | Slide / transcript summary | Why parked as YAGNI for Tsubasa~ Cloud |
| --- | --- | --- |
| **TLA+ model** | "Model a state machine. Check that its rules hold." / "model state machines and check that all states are correctly handled" (multi-device notifications). | Requires maintaining a separate Java/TLC spec alongside TypeScript. Tsubasa~ Cloud's state bugs (outbox overlap, delta folder renames, resumable 308/MD5, writer-lock races, multi-tab 409 leases) are deterministic integration bugs caught in milliseconds by the stateful loopback Fake Drive + real SQLite + Playwright suites (`S1-3`, `S2-2..S2-7`, `S3-4`). |
| **Lean 4 proof** | "Write proofs about code. Check every logical step." / "check implementation for bugs" (custom virtualization library). | Tsubasa~ Cloud uses TanStack Virtual rather than a bespoke virtualization engine. Maintaining Lean 4 proofs ([sources/yagni-reference/statechart/SKILL.md](sources/yagni-reference/statechart/SKILL.md)) adds high toolchain cost with no matching custom-algorithm risk. |
| **Bombadil** (`github.com/antithesishq/bombadil`) | Property-based UI fuzzing from the transcript to catch unexpected UI states. | Premature before baseline Playwright Mode A/B E2E (`S3-4`) and `verify-tsubasa` exist. Revisit only if stateful UI regressions persist after `S3-4` is green. |

> [!NOTE]
> [sources/yagni-reference/statechart/SKILL.md](sources/yagni-reference/statechart/SKILL.md) is kept verbatim for historical reference only and must not be installed under `.agents/skills/`.
