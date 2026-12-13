# Tsubasa~ Cloud architecture refactor and verification plan

Sole entrypoint, phase tracker, and locked-decision reference for `refactor/architecture-and-verification`.

## 1. The soul (unified spine)

Everything in this branch flows in one straight line: **Lauren Tan's architecture and workflow philosophy (the soul) -> whole-app decoupling and `validate-changes` code quality -> E2E gap coverage and runtime verification**. Full slide diagrams and YAGNI rationale live in [philosophy.md](philosophy.md).

- **Deterministic trust first, prose last ([lauren-tan-transcript.txt](reference/sources/lauren-tan-transcript.txt#L1-L24)):** *"The first two layers are deterministic, so using your code itself."* ([L5-L6](reference/sources/lauren-tan-transcript.txt#L5-L6)). Layer verification on top: *"Verification, both runtime and formal, are great tools to layer on to find bugs and check properties and the invariance in your system that you want to hold true"* ([L12-L16](reference/sources/lauren-tan-transcript.txt#L12-L16)), and leave prose thin: *"And then finally, you want to layer with a little bit of prose. So, things like rules, skills, agents.md, things that require judgment."* ([L21-L24](reference/sources/lauren-tan-transcript.txt#L21-L24)).
- **Context through directory structure and import bans ([lauren-tan-transcript.txt](reference/sources/lauren-tan-transcript.txt#L28-L45)):** *"Another interesting pattern that we use is context through directory structure."* ([L28-L29](reference/sources/lauren-tan-transcript.txt#L28-L29)), where *"imports between them are forbidden or banned by our dependency graph analyzer and some lint rules."* ([L43-L45](reference/sources/lauren-tan-transcript.txt#L43-L45)). In Tsubasa~ Cloud, that drives Goal 1 (`src/shared/` contracts, strictly acyclic `drive/` and `client/` folders, thin routes/CLI/Electron) and Goal 2 (`validate-changes` code quality; performance comes naturally without speculative Goal 3 micro-optimizations).
- **Root-cause guardrails over timer/comment band-aids ([lauren-tan-transcript.txt](reference/sources/lauren-tan-transcript.txt#L75-L91)):** Enforce *"good and very helpful error messages telling the agent to fix the root cause"* ([L87-L89](reference/sources/lauren-tan-transcript.txt#L87-L89)) at Layer 2 for both UI timers and code comments (`U2-D1` Stage 1 suppression/banner/marker bans, `U3-V` Stage 2 default-deny `no-unallowlisted-comment`, zero inline escapes).
- **Runtime verification and user-POV feature map ([lauren-tan-transcript.txt](reference/sources/lauren-tan-transcript.txt#L95-L120)):** Close Tsubasa~ Cloud's audited E2E gaps (`S1-1`..`S5-6`) by *"giving your agent a way to run the code for itself"* ([L104-L105](reference/sources/lauren-tan-transcript.txt#L104-L105)) against *"a site map of all of the features that are available in your application from the user's point of view."* ([L112-L115](reference/sources/lauren-tan-transcript.txt#L112-L115)).

## 2. Shipped Phase 0 baseline (`996092e`..`45b3ecf`)

Phase 0 is complete on this branch. Every Phase 1, Phase 2, and Phase 3 session builds directly on these live files and scripts:

- **Static guardrails (`996092e`, `U0-S`):** [.oxlintrc.json](../../.oxlintrc.json), [.dependency-cruiser.cjs](../../.dependency-cruiser.cjs), [scripts/check-guardrails.mjs](../../scripts/check-guardrails.mjs), and `package.json` scripts `npm run lint`, `npm run check:deps`, `npm run check:guardrails`, `npm run typecheck:all`.
- **Server seams and test env (`8876402`, `45b3ecf`, `U0-A`):** [playwright.config.ts](../../playwright.config.ts), [src/server/routes/debug.ts](../../src/server/routes/debug.ts) (`TSUBASA_DEBUG=1` `GET /api/debug/state`), [test/helpers/serverTestEnv.ts](../../test/helpers/serverTestEnv.ts) (including `45b3ecf` repo-root SQLite path guard and `withTempEnv`), plus `npm run test:{helpers,server-core,drive,cli,client,desktop-build,e2e:web,e2e:desktop,e2e:site}`.
- **Drive seams and loopback Fake Drive (`29d0d4a`, `U0-B`):** [src/server/drive/endpoint.ts](../../src/server/drive/endpoint.ts), [src/server/drive/debugState.ts](../../src/server/drive/debugState.ts) (wired into `GET /api/debug/state`), `resetDriveRuntimeStateForTests()`, and [test/helpers/fakeDriveServer.ts](../../test/helpers/fakeDriveServer.ts) (`/_control/*` fault injection).

## 3. Unified 4-phase DAG and 18-unit tracker

Static guardrails and baseline test suites land **first** (Phases 0 and 1) so every structural move in Phase 2 runs behind automated Baseline-Before / Parity-After gates.

```mermaid
flowchart LR
    U0S["U0-S: Static Guardrails (oxlint, depcruise, check-guardrails.mjs, 7 tsconfigs)"]
    U0A["U0-A: Server Core Seams and Debug Endpoint (S1-1, S1-7)"]
    U0B["U0-B: Drive Seams, Debug State, and Fake Drive (S2-1, S2-8)"]

    U1A["U1-A: Server Core Suites and Fixes (S1-2..S1-6)"]
    U1B["U1-B: Drive Outbox, Sync, and Detector (S2-2..S2-4)"]
    U1C["U1-C: Drive Upload, ZIP64, and Jobs (S2-5..S2-7)"]
    U1D["U1-D: CLI and Extensions Subprocess Suites (S4-1..S4-5)"]
    U1E["U1-E: Client Build, Demo Parity, Unit, and Audit (S3-1..S3-3, S3-5)"]
    U1F["U1-F: Desktop Tier 1, Scripts, and Site Build (S5-1..S5-4)"]

    U2D1["U2-D1: Shared Contracts and Server Core Decouple"]
    U2D2["U2-D2: Drive 9-Domain DAG, 8 Monoliths, and 39 any"]
    U2D3["U2-D3: Client Features/Primitives/Shell, Timers, and 9 any"]
    U2D4["U2-D4: CLI 5 Monoliths, Transport Seam, and Dedupes"]
    U2D5["U2-D5: Electron, Scripts, and Site Splits + Dead CSS/Tokens"]

    U3A["U3-A: Web Playwright Mode A and Mode B (S3-4)"]
    U3B["U3-B: Electron Isolated CDP Smoke (S5-5)"]
    U3C["U3-C: Site Preview and Demo Iframe Smoke (S5-6)"]
    U3V["U3-V: verify-tsubasa + no-comments Skills and AGENTS.md Trim"]

    U0S --> U0A
    U0A --> U0B
    U0B --> U1A
    U0B --> U1B
    U0B --> U1C
    U0B --> U1D
    U0A --> U1E
    U0A --> U1F

    U1A --> U2D1
    U1B --> U2D2
    U1C --> U2D2
    U2D1 --> U2D2
    U1E --> U2D3
    U2D1 --> U2D3
    U1D --> U2D4
    U2D1 --> U2D4
    U1F --> U2D5
    U2D1 --> U2D5

    U2D1 --> U3A
    U2D2 --> U3A
    U2D3 --> U3A
    U2D1 --> U3B
    U2D5 --> U3B
    U2D3 --> U3C
    U2D5 --> U3C
    U2D4 --> U3V
    U3A --> U3V
    U3B --> U3V
    U3C --> U3V
```

Status legend: `[ ]` pending, `[~]` in progress / paused / L3-blocked / needs-fix, `[x]` agent-verified complete (Layer 2 + Layer 3 passed; commits stay manual). Every unit also runs the universal 4-command static baseline (`npm run lint`, `npm run check:deps`, `npm run check:guardrails`, `npm run typecheck:all`) in `verify-1` alongside its unit gate below.

| Status | Phase | Unit | Dependencies | Scope (details in owning doc) | Verification gate |
| --- | --- | --- | --- | --- | --- |
| `[x]` | **Phase 0: Safety net** | `U0-S` | none | Shipped (`996092e`): `oxlint` + `dependency-cruiser` + `scripts/check-guardrails.mjs` + `typecheck:all` ([guardrails.md](guardrails.md)). | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run typecheck:all` |
| `[x]` | Phase 0 | `U0-A` | `U0-S` | Shipped (`8876402`, `45b3ecf`): `S1-1` + `S1-7` server isolation seams, `GET /api/debug/state`, `playwright.config.ts`, `test/helpers/serverTestEnv.ts` ([e2e-specs.md](e2e-specs.md)). | `npx tsc --noEmit -p tsconfig.server.json` ; `npx tsx --test --test-reporter=spec "test/helpers/serverTestEnv.test.ts"` |
| `[x]` | Phase 0 | `U0-B` | `U0-A` | Shipped (`29d0d4a`): `S2-1` + `S2-8` Drive endpoint/retry seams, `debugState.ts`, `resetDriveRuntimeStateForTests()`, `test/helpers/fakeDriveServer.ts` ([e2e-specs.md](e2e-specs.md)). | `npx tsc --noEmit -p tsconfig.server.json` ; `npx tsx --test --test-reporter=spec "test/helpers/fakeDriveServer.test.ts"` |
| `[x]` | **Phase 1: Baseline suites** | `U1-A` | `U0-B` | Server core suites and live fixes (`S1-2`..`S1-6`, plus `/api/instance/{claim,heartbeat}` `lastAuthCompleted` `seq`) ([e2e-specs.md](e2e-specs.md)). | `npm run test:server-core` |
| `[x]` | Phase 1 | `U1-B` | `U0-B` | Drive outbox, sync/delta/mirror, and discrepancy suites + live fixes (`S2-2`..`S2-4`) ([e2e-specs.md](e2e-specs.md)). | `npx tsx --test --test-reporter=spec "test/drive/outbox.test.ts" "test/drive/sync-delta-mirror.test.ts" "test/drive/discrepancies.test.ts"` |
| `[x]` | Phase 1 | `U1-C` | `U0-B` | Drive resumable upload, ZIP64 archive, and persisted-jobs suites + live fixes (`S2-5`..`S2-7`) ([e2e-specs.md](e2e-specs.md)). | `npx tsx --test --test-reporter=spec "test/drive/resumable-upload.test.ts" "test/drive/zip64-archive.test.ts" "test/drive/persisted-jobs.test.ts"` |
| `[x]` | Phase 1 | `U1-D` | `U0-B` | CLI and extensions subprocess suites + live fixes (`S4-1`..`S4-5`) ([e2e-specs.md](e2e-specs.md)). | `npm run build:cli` ; `npm run test:cli` |
| `[x]` | Phase 1 | `U1-E` | `U0-A` | Client build/demo isolation, demo-vs-server parity, pure-logic tests, `useTabLock.ts` `seq` dedupe, and debug/audit hooks (`S3-1`..`S3-3`, `S3-5`) ([e2e-specs.md](e2e-specs.md)). | `npm run build:web` ; `npm run build:demo` ; `npm run test:client` |
| `[ ]` | Phase 1 | `U1-F` | `U0-A` | Desktop Tier 1, scripts (`sync-demo.mjs --check`), packaging, and site build checks (`site/dist/demo/**` SHA-256 parity when `site/package.json` is present) + live fixes (`S5-1`..`S5-4`) ([e2e-specs.md](e2e-specs.md)). | `npm run build:electron` ; `npm run test:desktop-build` |
| `[ ]` | **Phase 2: Decoupling and quality** | `U2-D1` | `U1-A` | Populate all 5 `src/shared/` contract modules (plus `tsconfig.electron.preload.json` `rootDir` fix), make `routes/` thin, extract `processProbe.ts`, lock Split 1 bans, and lock Stage 1 comment guardrails + `ts-expect-error: true` ([architecture.md](architecture.md), [guardrails.md](guardrails.md)). | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run typecheck:all` ; `npm run test:server-core` |
| `[ ]` | Phase 2 | `U2-D2` | `U1-B`, `U1-C`, `U2-D1` | Reorganize `src/server/drive/` into the 6-layer, 9-domain acyclic DAG, split 8 monoliths, clean 39 `any` casts, and lock intra-drive bans ([architecture.md](architecture.md)). | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run typecheck:all` ; `npm run test:drive` ; `npm run test:server-core` |
| `[ ]` | Phase 2 | `U2-D3` | `U1-E`, `U2-D1` | Reorganize `src/client/` into `utils/`, `api.ts`, `hooks/`, `primitives/`, 6 `features/`, `shell/`, and `demo/handlers/`, split 7 monoliths, extract `useCopiedFeedback` + 4 small timer hooks, unify table grid-track tokens in `tokens.stylex.ts`, update `scripts/sync-demo.mjs` paths + `docs/styling-guide.md:91,100`, fix 5 timers + 9 `any`, clear `demo/` Stage 1 comment allowlists, and lock client + zero-`.tsx`-timer bans ([architecture.md](architecture.md)). | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run typecheck:all` ; `npm run build:web` ; `npm run build:demo` ; `npm run test:client` ; `S5-3` `sync-demo` path check |
| `[ ]` | Phase 2 | `U2-D4` | `U1-D`, `U2-D1` | Split 5 CLI monoliths, route all server access through `transport.ts` + `src/shared/`, unify 7 helper clusters, clear `src/cli/transport.ts` Stage 1 comment allowlist to 0, and lock intra-CLI bans ([architecture.md](architecture.md)). | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run typecheck:all` ; `npm run build:cli` ; `npm run test:cli` |
| `[ ]` | Phase 2 | `U2-D5` | `U1-F`, `U2-D1` | Split Electron and site helpers, switch preload/serverHost to `src/shared/desktop.ts`, fix `package-win.mjs` + `site/src/theme.ts:292-295` nested `rAF` + dead site CSS/tokens, and lock Electron/Site bans ([architecture.md](architecture.md)). | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run typecheck:all` ; `npm run build:electron` ; `npm run test:desktop-build` |
| `[ ]` | **Phase 3: Full E2E and skills** | `U3-A` | `U2-D1`, `U2-D2`, `U2-D3` | Web Playwright Mode A and Mode B E2E (`S3-4`); promote `no-explicit-any` to error repo-wide ([e2e-specs.md](e2e-specs.md)). | `npm run test:e2e:web` ; `npm run lint` ; `npm run check:deps` |
| `[ ]` | Phase 3 | `U3-B` | `U2-D1`, `U2-D5` | Isolated Electron CDP smoke (`S5-5`) ([e2e-specs.md](e2e-specs.md)). | `npm run test:e2e:desktop` |
| `[ ]` | Phase 3 | `U3-C` | `U2-D3`, `U2-D5` | Site preview and synced demo iframe smoke (`S5-6`, guarded on `site/package.json`) ([e2e-specs.md](e2e-specs.md)). | `npm run sync:demo` ; `node scripts/sync-demo.mjs --check` ; `npm run test:e2e:site` |
| `[ ]` | Phase 3 | `U3-V` | `U2-D4`, `U3-A`..`U3-C` | Ship and prove `scripts/verify-env.mjs`, `.agents/skills/verify-tsubasa/`, and `.agents/skills/no-comments/` ([verification.md](verification.md)); add `.agents/verification-evidence/` to `.gitignore`; run `/no-comments`, lock Stage 2 `no-unallowlisted-comment` in `scripts/check-guardrails.mjs` ([guardrails.md](guardrails.md)), align/trim `.agents/AGENTS.md` (including L6 and L34), and add `verify-tsubasa/features/*.md` to `.agents/skills/align-documentation/SKILL.md`. | `npm run check:guardrails` ; end-to-end `verify-tsubasa` prove gate |

> [!WARNING]
> **Explicit YAGNI and non-goals:** Goal 3 (speculative micro-optimization) is out of scope. TLA+, Lean 4 (`statechart`), and Bombadil are parked ([philosophy.md](philosophy.md)), and all 19 `[Dropped]` test categories remain rejected ([e2e-specs.md](e2e-specs.md)).

## 4. Locked technical decisions and document map

| Decision | Locked choice | Verified rationale |
| --- | --- | --- |
| 1. Node test runner | `tsx --test --test-reporter=spec` (`node:test`) with **quoted POSIX globs** or explicit file paths | Zero extra deps, avoids bypassing `vite.config.ts` plugins, ~336-770 ms on Windows with per-file `better-sqlite3` isolation (never pass bare dirs: `ERR_UNSUPPORTED_DIR_IMPORT`). Guard [workspaceHelpers.ts](../../src/client/utils/workspaceHelpers.ts#L20) with `import.meta.env?.DEV`, extract `readNdjsonEvents`/`applyMoveProgressEvent` ([useSyncAndRebalance.ts](../../src/client/hooks/useSyncAndRebalance.ts#L70-L168)) free of `api.ts`/`__DEMO_MODE__`, prefer explicit clock/delay seams over `t.mock.timers`, and use `withTempEnv` in `test/helpers/serverTestEnv.ts`. |
| 2. Static toolchain | `oxlint` + `dependency-cruiser` + `scripts/check-guardrails.mjs` | Shipped in `996092e`; ~650 ms on Windows; reuses installed `typescript` for `process.cwd()`, `<style>`, 4 UI timer bans, and phased comment guardrails (`U2-D1` Stage 1 -> `U3-V` Stage 2 `no-unallowlisted-comment`) with zero inline disable escapes ([guardrails.md](guardrails.md)). |
| 3. `site/src/tokens.stylex.ts` | Trim to the **33 site-used tokens** (+ matching `darkColors`) in `U2-D5` | 81 of 114 tokens (71.1%) are unused across `site/src/**`, and the file already diverged by 4 site-only tokens (`canvasHome`, `canvasPolicy`, `textBlack`, `brandAccentDeep`). |
| 4. Attached-mode Electron OAuth | Fix in `U1-A` + `U1-E` via monotonic `lastAuthCompleted` on `/api/instance/{claim,heartbeat}` | `routes/instance.ts` records `{ seq, account, poolId, conflicts }` on OAuth callback ([accounts.ts](../../src/server/routes/accounts.ts#L415)) and returns it on `claim`/`heartbeat` (optional `seq?: number` on `AuthCompletedEvent`). `useTabLock.ts` snapshots `lastSeenAuthSeq` on `claim` and dedupes both IPC and heartbeat (including immediate `visibilitychange` heartbeat at [useTabLock.ts](../../src/client/utils/useTabLock.ts#L501-L505)), zero SSE and zero Electron main/preload changes. |

| Document | Single-owner scope |
| --- | --- |
| [../execution-playbook.md](../execution-playbook.md) | Operational runbook for executing one unit per session via `/orchestrate`, Phase 2 guards, L1-L3 resolution, and dispatch table. |
| [philosophy.md](philosophy.md) | The soul: Lauren Tan talk synthesis, 5 slides in Mermaid/tables, direct transcript quotes, Tsubasa mapping, and Slide 5 YAGNI rationale. |
| [architecture.md](architecture.md) | The refactor: `src/shared/` 5-module contract map, Drive and Client acyclic DAGs, intra-layer bans, 33 monolith/move targets, `validate-changes` ledger, and 206/206 file accounting. |
| [guardrails.md](guardrails.md) | Live static guardrails (`oxlint`, `depcruise`, `scripts/check-guardrails.mjs`), `45b3ecf` test DB isolation rule, cross-layer/AST ban table, 6 UI timing patches, 48 `any` casts, and comment audit. |
| [e2e-specs.md](e2e-specs.md) | E2E gap coverage: unit-lookup index, loopback Fake Drive contract, 60+ live bugs, all 31 specs (`S1-1`..`S5-6`), 19 `[Dropped]` rejections, and Stage 3 coverage ledger. |
| [verification.md](verification.md) | Layer 3 runtime verification: 7-feature user-POV Feature Map, `.agents/skills/verify-tsubasa/` blueprint, and standalone `.agents/skills/no-comments/` adaptation. |
| [reference/](reference/splits/split-1-server-core.md) | Non-normative archive (loaded on demand only): `splits/split-{1..5}-*.md`, `sources/` (transcript, upstream skills, YAGNI `statechart`), and `initial-source.zip`. |
