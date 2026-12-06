# Tsubasa~ Cloud architecture refactor and verification roadmap

Master planning package for the refactor branch, combining the 5-layer E2E verification audit (31 test specs, 60+ live runtime bugs) with whole-app decoupling and `validate-changes` quality work across all 206 in-scope source files.

## Document map

| Document | Single-owner scope |
| --- | --- |
| [../execution-playbook.md](../execution-playbook.md) | Operational runbook for executing one unit per session via `/orchestrate`, Phase 2 guards, L1-L3 resolution, and dispatch table. |
| [PROMPT.md](PROMPT.md) | Ready-to-run refactor-branch kickoff prompt scoped to Branch Goals 1 and 2. |
| [decoupling-and-quality-scope.md](decoupling-and-quality-scope.md) | `src/shared/` contract map, `src/server/drive/` and `src/client/` acyclic DAGs, intra-layer import bans, 33 monolith/move targets, `validate-changes` ledger, and 206/206 file accounting. |
| [static-guardrails-and-layout.md](static-guardrails-and-layout.md) | Live boundary audit (206 files), `oxlint` + `dependency-cruiser` + `scripts/check-guardrails.mjs` toolchain and cross-layer/AST ban table, and imperative timer, `any`, and comment audits. |
| [lauren-takeaways.md](lauren-takeaways.md) | Lauren Tan talk synthesis, native Mermaid diagrams of all 5 slides, conceptual Tsubasa~ Cloud mapping, and Slide 5 YAGNI rationale. |
| [runtime-verification-skill.md](runtime-verification-skill.md) | 7-feature user-POV Feature Map, `.agents/skills/verify-tsubasa/SKILL.md` blueprint, and standalone `.agents/skills/no-comments/SKILL.md` adaptation. |
| [e2e-audit/README.md](e2e-audit/README.md) | 5-layer E2E testing and debugging audit: shared loopback Fake Drive architecture, 60+ live bugs, all 31 specs (`S1-1` through `S5-6`), rejected test patterns, and Stage 3 coverage ledger. |
| [e2e-audit/splits/](e2e-audit/splits/split-1-server-core.md) | Per-split raw consensus audits (`split-1-server-core.md` through `split-5-desktop-site-build.md`). |
| [sources/lauren-tan-transcript.txt](sources/lauren-tan-transcript.txt) | Cut-down presentation transcript. |
| [sources/upstream-skills/](sources/upstream-skills/create-verification-skill/SKILL.md) | Upstream `create-verification-skill/SKILL.md` and `no-comments/SKILL.md` references. |
| [sources/yagni-reference/statechart/SKILL.md](sources/yagni-reference/statechart/SKILL.md) | Upstream TLA+/Lean 4 skill kept for reference only (YAGNI, do not install). |
| [initial-source.zip](initial-source.zip) | User-placed archive of original `refactor/` slides (including updated `3-directory-structure.jpg`), transcript, and skills. |

## Unified 4-phase safety-first execution roadmap

Static guardrails and baseline test suites land **first** (Phases 0 and 1) so every structural move in Phase 2 runs behind automated Baseline-Before / Parity-After gates. In [e2e-audit/README.md](e2e-audit/README.md), the E2E smoke units are labeled Phase 2 (`U2-A`..`U2-C`); in this master roadmap they run as **Phase 3 (`U3-A`..`U3-C`)** right after Phase 2 decoupling (`U2-D1`..`U2-D5`).

```mermaid
flowchart LR
    U0S["U0-S: Static Guardrails (oxlint, depcruise, check-guardrails.mjs, 6 tsconfigs)"]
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

### Phase summary and parallel execution units

Status legend: `[ ]` pending, `[~]` in progress, `[-]` agent-verified, `[x]` user-verified.

| Status | Phase | Unit | Dependencies | Scope (details in owning doc) | Verification gate |
| --- | --- | --- | --- | --- | --- |
| `[ ]` | **Phase 0: Safety net** | `U0-S` | none | Install `oxlint` + `dependency-cruiser`, add `scripts/check-guardrails.mjs` (`process.cwd()`, `<style>`, UI timer Rules 1-3), enable Phase 0 cross-layer rules ([static-guardrails-and-layout.md](static-guardrails-and-layout.md)), and add `typecheck:all` across all 6 tsconfigs. | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run typecheck:all` |
| `[ ]` | Phase 0 | `U0-A` | `U0-S` | E2E `S1-1` + `S1-7`: test deps, `playwright.config.ts`, server isolation seams, `TSUBASA_DEBUG=1` `GET /api/debug/state`, `test/helpers/serverTestEnv.ts` ([e2e-audit/README.md](e2e-audit/README.md)). | `npx tsc --noEmit -p tsconfig.server.json` ; `npx tsx --test --test-reporter=spec "test/helpers/serverTestEnv.test.ts"` |
| `[ ]` | Phase 0 | `U0-B` | `U0-A` | E2E `S2-1` + `S2-8`: Drive endpoint/retry seams, `debugState.ts`, `resetDriveRuntimeStateForTests()`, and `test/helpers/fakeDriveServer.ts` ([e2e-audit/README.md](e2e-audit/README.md)). | `npx tsc --noEmit -p tsconfig.server.json` ; `npx tsx --test --test-reporter=spec "test/helpers/fakeDriveServer.test.ts"` |
| `[ ]` | **Phase 1: Baseline suites** | `U1-A` | `U0-B` | Server core suites and live fixes (`S1-2`..`S1-6`, plus `/api/instance/{claim,heartbeat}` `lastAuthCompleted` `seq`) ([e2e-audit/README.md](e2e-audit/README.md)). | `npm run test:server-core` |
| `[ ]` | Phase 1 | `U1-B` | `U0-B` | Drive outbox, sync/delta/mirror, and discrepancy suites + live fixes (`S2-2`..`S2-4`) ([e2e-audit/README.md](e2e-audit/README.md)). | `npx tsx --test --test-reporter=spec "test/drive/outbox.test.ts" "test/drive/sync-delta-mirror.test.ts" "test/drive/discrepancies.test.ts"` |
| `[ ]` | Phase 1 | `U1-C` | `U0-B` | Drive resumable upload, ZIP64 archive, and persisted-jobs suites + live fixes (`S2-5`..`S2-7`) ([e2e-audit/README.md](e2e-audit/README.md)). | `npx tsx --test --test-reporter=spec "test/drive/resumable-upload.test.ts" "test/drive/zip64-archive.test.ts" "test/drive/persisted-jobs.test.ts"` |
| `[ ]` | Phase 1 | `U1-D` | `U0-B` | CLI and extensions subprocess suites + live fixes (`S4-1`..`S4-5`) ([e2e-audit/README.md](e2e-audit/README.md)). | `npm run build:cli` ; `npm run test:cli` |
| `[ ]` | Phase 1 | `U1-E` | `U0-A` | Client build/demo isolation, demo-vs-server parity, pure-logic tests, `useTabLock.ts` `seq` dedupe, and debug/audit hooks (`S3-1`..`S3-3`, `S3-5`) ([e2e-audit/README.md](e2e-audit/README.md)). | `npm run build:web` ; `npm run build:demo` ; `npm run test:client` |
| `[ ]` | Phase 1 | `U1-F` | `U0-A` | Desktop Tier 1, scripts, packaging, and site build checks + live fixes (`S5-1`..`S5-4`) ([e2e-audit/README.md](e2e-audit/README.md)). | `npm run build:electron` ; `npm run test:desktop-build` |
| `[ ]` | **Phase 2: Decoupling and quality** | `U2-D1` | `U1-A` | Populate all 5 `src/shared/` contract modules (plus `tsconfig.electron.preload.json` `rootDir` fix), make `routes/` thin, extract `processProbe.ts`, and lock Split 1 bans ([decoupling-and-quality-scope.md](decoupling-and-quality-scope.md)). | `npm run lint` ; `npm run check:deps` ; `npm run typecheck:all` ; `npm run test:server-core` |
| `[ ]` | Phase 2 | `U2-D2` | `U1-B`, `U1-C`, `U2-D1` | Reorganize `src/server/drive/` into the 6-layer, 9-domain acyclic DAG, split 8 monoliths, clean 39 `any` casts, and lock intra-drive bans ([decoupling-and-quality-scope.md](decoupling-and-quality-scope.md)). | `npm run lint` ; `npm run check:deps` ; `npm run test:drive` ; `npm run test:server-core` |
| `[ ]` | Phase 2 | `U2-D3` | `U1-E`, `U2-D1` | Reorganize `src/client/` into `utils/`, `api.ts`, `hooks/`, `primitives/`, 6 `features/`, `shell/`, and `demo/handlers/`, split 7 monoliths, extract `useCopiedFeedback` + 4 small timer hooks, fix 5 timers + 9 `any`, and lock client + zero-`.tsx`-timer bans ([decoupling-and-quality-scope.md](decoupling-and-quality-scope.md)). | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run build:web` ; `npm run build:demo` ; `npm run test:client` |
| `[ ]` | Phase 2 | `U2-D4` | `U1-D`, `U2-D1` | Split 5 CLI monoliths, route all server access through `transport.ts` + `src/shared/`, unify 7 helper clusters, and lock intra-CLI bans ([decoupling-and-quality-scope.md](decoupling-and-quality-scope.md)). | `npm run lint` ; `npm run check:deps` ; `npm run build:cli` ; `npm run test:cli` |
| `[ ]` | Phase 2 | `U2-D5` | `U1-F`, `U2-D1` | Split Electron and site helpers, switch preload/serverHost to `src/shared/desktop.ts`, fix `package-win.mjs` + `site/src/theme.ts:292-295` nested `rAF` + dead site CSS/tokens, and lock Electron/Site bans ([decoupling-and-quality-scope.md](decoupling-and-quality-scope.md)). | `npm run lint` ; `npm run check:deps` ; `npm run check:guardrails` ; `npm run build:electron` ; `npm run test:desktop-build` |
| `[ ]` | **Phase 3: Full E2E and skills** | `U3-A` | `U2-D1`, `U2-D2`, `U2-D3` | Web Playwright Mode A and Mode B E2E (`S3-4`); promote `no-explicit-any` to error repo-wide ([e2e-audit/README.md](e2e-audit/README.md)). | `npx playwright test test/e2e/web-demo.spec.ts test/e2e/web-live.spec.ts` ; `npm run lint` ; `npm run check:deps` |
| `[ ]` | Phase 3 | `U3-B` | `U2-D1`, `U2-D5` | Isolated Electron CDP smoke (`S5-5`) ([e2e-audit/README.md](e2e-audit/README.md)). | `npx playwright test test/e2e/electron-smoke.spec.ts` |
| `[ ]` | Phase 3 | `U3-C` | `U2-D3`, `U2-D5` | Site preview and synced demo iframe smoke (`S5-6`) ([e2e-audit/README.md](e2e-audit/README.md)). | `npm run sync:demo` ; `npx playwright test test/e2e/site-demo.spec.ts` |
| `[ ]` | Phase 3 | `U3-V` | `U2-D4`, `U3-A`..`U3-C` | Ship and prove `scripts/verify-env.mjs`, `.agents/skills/verify-tsubasa/`, and `.agents/skills/no-comments/` ([runtime-verification-skill.md](runtime-verification-skill.md)); add `.agents/verification-evidence/` to `.gitignore`; delete encoded constraint comments and trim redundant prose in `.agents/AGENTS.md`. | End-to-end `verify-tsubasa` prove gate |

> [!WARNING]
> **Explicit YAGNI and non-goals:** Goal 3 (speculative micro-optimization) is out of scope. TLA+, Lean 4 (`statechart`), and Bombadil are parked ([lauren-takeaways.md](lauren-takeaways.md)), and all 19 `[Dropped]` test categories remain rejected ([e2e-audit/README.md](e2e-audit/README.md)).

## Locked technical decisions

All 4 pre-Phase-0 technical decisions reached unanimous 3/3 consensus against live code:

| Decision | Locked choice | Verified rationale |
| --- | --- | --- |
| 1. Node test runner | `tsx --test --test-reporter=spec` (`node:test`) with **quoted POSIX globs** (e.g. `tsx --test --test-reporter=spec "test/server-core/*.test.ts"`) or explicit file paths | Zero new dev dependencies, avoids a separate `vitest.config.ts` to bypass `vite.config.ts`'s `stripDemoModulePlugin()`/`unplugin-stylex`/`react()`, and runs in ~336-770 ms on Windows PowerShell 5.1 / `cmd.exe` with default per-file `better-sqlite3` isolation (never pass bare directories, which hit `ERR_UNSUPPORTED_DIR_IMPORT`). Guard [workspaceHelpers.ts](../../src/client/utils/workspaceHelpers.ts#L20) with `import.meta.env?.DEV`, extract `readNdjsonEvents`/`applyMoveProgressEvent` ([useSyncAndRebalance.ts](../../src/client/hooks/useSyncAndRebalance.ts#L70-L168)) free of `api.ts`/`__DEMO_MODE__`, prefer explicit `nowMs`/`probe`/`TSUBASA_DRIVE_RETRY_SCALE` seams over `t.mock.timers`, and provide a `withTempEnv` helper in `test/helpers/serverTestEnv.ts`. |
| 2. Static toolchain | `oxlint` + `dependency-cruiser` + `scripts/check-guardrails.mjs` | ~650 ms total on Windows; reuses installed `typescript` (`ts.createSourceFile`) for `process.cwd()`, inline `<style>`, and 4 UI timer bans with zero comment-disable escape hatches ([static-guardrails-and-layout.md](static-guardrails-and-layout.md)). |
| 3. `site/src/tokens.stylex.ts` | Trim to the **33 site-used tokens** (+ matching `darkColors`) in `U2-D5` | 81 of 114 tokens (71.1%) are unused across `site/src/**`, and the file already diverged from `src/client/tokens.stylex.ts` by 4 site-only tokens (`canvasHome`, `canvasPolicy`, `textBlack`, `brandAccentDeep`). |
| 4. Attached-mode Electron OAuth | Fix in `U1-A` + `U1-E` via monotonic `lastAuthCompleted` on `/api/instance/{claim,heartbeat}` | `routes/instance.ts` records `{ seq, account, poolId, conflicts }` on OAuth callback ([accounts.ts](../../src/server/routes/accounts.ts#L415)) and returns it on `claim`/`heartbeat` (with optional `seq?: number` on `AuthCompletedEvent`). `useTabLock.ts` snapshots `lastSeenAuthSeq` on `claim` and dedupes both IPC and heartbeat (including immediate `visibilitychange` heartbeat at [useTabLock.ts](../../src/client/utils/useTabLock.ts#L501-L505)), requiring zero SSE and zero Electron main/preload changes. |
