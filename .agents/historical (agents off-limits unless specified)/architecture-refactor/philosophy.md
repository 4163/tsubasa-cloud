# Lauren Tan talk philosophy and Tsubasa~ Cloud mapping

The soul of this refactor branch, grounded in Lauren Tan's SpaceXSI presentation, "All Code Is Slop (Except Mine)" ([reference/sources/lauren-tan-transcript.txt](reference/sources/lauren-tan-transcript.txt)), integrating all 5 slides natively so the archived originals in [reference/initial-source.zip](reference/initial-source.zip) are fully represented in diagrams and text.

## Slide 1: The poteto pyramid (inverted trust hierarchy)

Lauren orders agent-environment investment from widest, cheapest deterministic layers at the top down to narrow, expensive human review at the bottom:

> *"The first two layers are deterministic, so using your code itself."* ([L5-L6](reference/sources/lauren-tan-transcript.txt#L5-L6))
> *"Verification, both runtime and formal, are great tools to layer on to find bugs and check properties and the invariance in your system that you want to hold true"* ([L12-L16](reference/sources/lauren-tan-transcript.txt#L12-L16))
> *"And then finally, you want to layer with a little bit of prose. So, things like rules, skills, agents.md, things that require judgment."* ([L21-L24](reference/sources/lauren-tan-transcript.txt#L21-L24))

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

| Pyramid layer | Tsubasa~ Cloud baseline | Refactor-branch target |
| --- | --- | --- |
| 1. Codebase | Clean top-level roots, but flat sprawl inside `drive/` and `client/`, 4 SQL-heavy routes, cross-layer type duplication, and 6 UI timing patches. | Reorganize into strictly acyclic domain/feature folders with shared contracts in `src/shared/` ([architecture.md](architecture.md)). |
| 2. Static analysis | Phase 0 (`996092e`) shipped `oxlint` + `dependency-cruiser` + `scripts/check-guardrails.mjs` + `typecheck:all`. | Lock Phase 2 intra-layer, zero-`.tsx`-timer, and phased comment rules (`U2-D1` Stage 1 -> `U3-V` Stage 2 `no-unallowlisted-comment`) ([guardrails.md](guardrails.md)) and land all 31 E2E specs ([e2e-specs.md](e2e-specs.md)). |
| 3. Verification | Ad-hoc manual runs and manual `.agents/frontend-audit/` screenshots. | Ship `.agents/skills/verify-tsubasa/` + 7-feature user-POV Feature Map ([verification.md](verification.md)). Park formal verification as YAGNI. |
| 4. Prose | `.agents/AGENTS.md` enforces architectural boundaries as prose. | Encode boundary and AST rules statically in `dependency-cruiser`/`oxlint`/`scripts/check-guardrails.mjs` and trim redundant prose in `.agents/AGENTS.md`. |
| 5. Human review | Manual runtime checks and boundary review. | Focus human review on product design, API choices, diff sign-off, and manual git commits after Layer 2 + Layer 3 agent gates pass. |

## Slides 2 and 3: Organic architecture and context through directory structure

Slide 2 ("dune: a framework for agents") pairs a thin app shell with three strict constraints. Slide 3 ("directory structure is a form of context") shows two examples: Dune separating `electron-renderer/` and `electron-main/` with a crossed-out **"not even types"** ban (routing shared types strictly through a middle `shared/` folder), and `tibo.dog` encoding hot-path rules in file names (`src/sim/tick.hot.ts`).

> *"Another interesting pattern that we use is context through directory structure."* ([L28-L29](reference/sources/lauren-tan-transcript.txt#L28-L29))
> *"imports between them are forbidden or banned by our dependency graph analyzer and some lint rules."* ([L43-L45](reference/sources/lauren-tan-transcript.txt#L43-L45))
> *"good and very helpful error messages telling the agent to fix the root cause"* ([L87-L89](reference/sources/lauren-tan-transcript.txt#L87-L89))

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
```

```mermaid
flowchart LR
    subgraph Tibo["tibo.dog (filename suffix as context)"]
        T["src/sim/tick.hot.ts"]
        T1["runs every tick"]
        T2["no allocations"]
        T --> T1
        T --> T2
    end
```

### How Tsubasa~ Cloud adapts Slides 2 and 3

- **Use `src/shared/` as the sole cross-layer contract root and enforce "not even types" elsewhere.** Every cross-layer constant, pure utility, IPC type, and storage DTO lives in `src/shared/`, eliminating cross-layer `import type` edges and duplicated constants across `electron <-> client`, `electron <-> server/app`, `client/demo <-> server`, and `cli/ext <-> server`. The single deliberate exception is [api.ts](../../src/client/api.ts#L2) (`import type { AppType }`), which powers Hono RPC (`hc<AppType>`) without codegen ([architecture.md](architecture.md)).
- **Apply directory-as-context where sprawl hurts agents, and skip `.hot.ts` as YAGNI.** Reorganize `src/server/drive/` and `src/client/` into acyclic domain/feature folders after Phase 1 baseline tests pass; keep `src/server/routes/` resource-flat while extracting raw SQL, and keep `src/electron/` and `site/src/` shallow ([architecture.md](architecture.md)). `tibo.dog`'s `.hot.ts` suffix is an alternate filename-context example for tick-based hot loops (compatible with Dune where relevant, not a required companion) and is skipped as YAGNI in Tsubasa~ Cloud.
- **Enforce imperative-timer and comment guardrails at Layer 2 with zero inline escapes.** Tsubasa~ Cloud enforces 4 UI timer rules in `scripts/check-guardrails.mjs` (banning `requestIdleCallback`, zero-delay `setTimeout`, nested `rAF`, and raw timers in `.tsx` components) while leaving legitimate Node timers untouched. It enforces Slide 2's `No comments in code` in two stages: `U2-D1` bans lint suppressions, section banners, and explicit workaround/constraint markers alongside `ts-expect-error: true`, and `U3-V` locks default-deny `no-unallowlisted-comment` over contiguous comment blocks so only verified external-boundary or async-to-sync race invariants survive in centralized `RULE_ALLOWLISTS` ([guardrails.md](guardrails.md)), while `verify-1` and `/no-comments` handle diff review and baseline cleanup ([verification.md](verification.md)).

## Slide 4: Runtime verification and the feature map

Slide 4 ("runtime verification") defines a **feature map** as *"a site map of all of the features that are available in your application from the user's point of view."* ([L112-L115](reference/sources/lauren-tan-transcript.txt#L112-L115)), *"giving your agent a way to run the code for itself"* ([L104-L105](reference/sources/lauren-tan-transcript.txt#L104-L105)) via Playwright/CDP and prove side effects. It references `/create-verification-skill` in `pstack` (`github.com/cursor/plugins`), preserved at [reference/sources/upstream-skills/create-verification-skill/SKILL.md](reference/sources/upstream-skills/create-verification-skill/SKILL.md).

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

Tsubasa~ Cloud's 7-feature map and `.agents/skills/verify-tsubasa/` blueprint live in [verification.md](verification.md). Upstream `/maintain-verification-skill` is skipped as YAGNI in favor of a `Maintenance` section inside `verify-tsubasa/SKILL.md` plus `.agents/skills/align-documentation/SKILL.md`, while recurring Layer 4 rules promote into Layer 2 static checks and tests over time.

## Slide 5: Formal verification and UI fuzzing (parked as YAGNI)

| Tool from talk | Slide / transcript summary | Why parked as YAGNI for Tsubasa~ Cloud |
| --- | --- | --- |
| **TLA+ model** | "Model a state machine. Check that its rules hold." / "model state machines and check that all states are correctly handled" (multi-device notifications). | Requires maintaining a separate Java/TLC spec alongside TypeScript. Tsubasa~ Cloud's state bugs (outbox overlap, delta folder renames, resumable 308/MD5, writer-lock races, multi-tab 409 leases) are deterministic integration bugs caught in milliseconds by the stateful loopback Fake Drive + real SQLite + Playwright suites (`S1-3`, `S2-2..S2-7`, `S3-4`). |
| **Lean 4 proof** | "Write proofs about code. Check every logical step." / "check implementation for bugs" (custom virtualization library). | Tsubasa~ Cloud uses TanStack Virtual rather than a bespoke virtualization engine. Maintaining Lean 4 proofs ([reference/sources/yagni-reference/statechart/SKILL.md](reference/sources/yagni-reference/statechart/SKILL.md)) adds high toolchain cost with no matching custom-algorithm risk. |
| **Bombadil** (`github.com/antithesishq/bombadil`) | Property-based UI fuzzing from the transcript to catch unexpected UI states. | Premature before baseline Playwright Mode A/B E2E (`S3-4`) and `verify-tsubasa` exist. Revisit only if stateful UI regressions persist after `S3-4` is green. |

> [!NOTE]
> [reference/sources/yagni-reference/statechart/SKILL.md](reference/sources/yagni-reference/statechart/SKILL.md) is kept verbatim for historical reference only and must not be installed under `.agents/skills/`.
