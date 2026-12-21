# Whole-app decoupling and `validate-changes` quality scope

Single-owner blueprint for Branch Goal 1 (whole-app decoupling via directory-as-context and strict import bans) and Branch Goal 2 (`validate-changes` code and architecture quality) across all **206 in-scope source files**. Execute in **Phase 2**, after Phase 0 static guardrails and Phase 1 baseline suites (`U1-A`..`U1-F`) are green.

## 1. `src/shared/` contract map and minimal exceptions

Every cross-layer constant, pure utility, IPC type, and storage DTO lives in `src/shared/` (zero imports from `server/`, `client/`, `cli/`, or `electron/`).

| Module in `src/shared/` | Owned exports and consolidated sources | Build / isolation note |
| --- | --- | --- |
| `storageLimits.ts` | Existing limits (`SAFETY_BUFFER_BYTES`, `MAX_SINGLE_FILE_BYTES`, `DAILY_UPLOAD_LIMIT_BYTES`), plus `ROLLING_WINDOW_MS` (3x: [quota.ts](../../src/server/storage/quota.ts#L27), [quota.ts](../../src/client/demo/quota.ts#L19), [AccountTransferGauge.tsx](../../src/client/components/AccountTransferGauge.tsx#L80)) and chunk transfer constants (`SMALL_UPLOAD_FAST_PATH_BYTES`, `CHUNK_ALIGNMENT_BYTES`, `DEFAULT_CHUNK_SIZE_BYTES`, 32 MiB ceiling; 2x: [chunks.ts](../../src/cli/lib/chunks.ts#L1-L4), [resumableUpload.ts](../../src/server/drive/resumableUpload.ts#L33-L37)). | Pure constants only. |
| `poolSlug.ts` | Moved from [poolSlug.ts](../../src/server/storage/poolSlug.ts#L1-L148) (breaks `db/ <-> storage/` cycle via [init.ts](../../src/server/db/init.ts#L2-L7)), plus `SHARE_POOL_SLUG` (fixes live drift `'share'` at [poolSlug.ts](../../src/server/storage/poolSlug.ts#L1) vs `'share-pool'` at [handlers.ts](../../src/client/demo/handlers.ts#L64)), `SHARE_POOL_RESERVE_ID = 1_000_000` (4x: [format.ts](../../src/client/utils/format.ts#L31), [handlers.ts](../../src/client/demo/handlers.ts#L62), [init.ts](../../src/server/db/init.ts#L235), [poolRegistry.ts](../../src/server/drive/poolRegistry.ts#L11)), `SHARE_POOL_FOLDER_NAME` (2x: [poolRegistry.ts](../../src/server/drive/poolRegistry.ts#L9), [handlers.ts](../../src/client/demo/handlers.ts#L63)), and `SHARE_POOL_SORT_ORDER`. | Pure string/constant helpers only. |
| `desktop.ts` | **Strictly type-only** IPC and auth contracts: `DesktopThemeChoice` (3x: [vite-env.d.ts](../../src/client/vite-env.d.ts#L5), [preload.ts](../../src/electron/preload.ts#L3), [paths.ts](../../src/electron/paths.ts#L4)), `DesktopAuthCompletedPayload`, `TsubasaDesktopBridge` ([vite-env.d.ts](../../src/client/vite-env.d.ts#L5-L20)), `AuthCompletedEvent` with optional `seq?: number` ([serverHost.ts](../../src/electron/serverHost.ts#L3)), and `TrayMenuAction`/`TrayMenuState` (2x: [trayMenu.ts](../../src/electron/trayMenu.ts#L10-L16), [trayPreload.ts](../../src/electron/trayPreload.ts#L3-L9)). | Update [tsconfig.electron.preload.json](../../tsconfig.electron.preload.json#L14-L15) from `rootDir: "./src/electron"`, `outDir: "./dist/electron"` to `rootDir: "./src"`, `outDir: "./dist"` (prevents `TS6059`). Zero runtime exports so sandboxed `preload.cjs`/`trayPreload.cjs` emit zero `require()` calls. |
| `domainTypes.ts` | **Type-only** shared storage/share DTOs: `AccountTransferStats` (3x: [quota.ts](../../src/server/storage/quota.ts#L29), [types.ts](../../src/client/types.ts#L5), [accounts.ts](../../src/cli/commands/accounts.ts#L62)), `ClusterTransferOverview` (2x: [quota.ts](../../src/server/storage/quota.ts#L45), [types.ts](../../src/client/types.ts#L21)), `AccountStorageSummary` ([quota.ts](../../src/server/storage/quota.ts#L52)), `SystemStorageBreakdown`, `PooledStorageOverview` (3x: [quota.ts](../../src/server/storage/quota.ts#L74), [accounts.ts](../../src/cli/commands/accounts.ts#L56-L57), [files.ts](../../src/cli/commands/files.ts#L56-L57)), and `EmptyShareAccount` ([quota.ts](../../src/server/storage/quota.ts#L543), [useShareWizard.ts](../../src/client/hooks/useShareWizard.ts#L17)). | Eliminates `client/demo -> server/storage/quota.ts` type imports. Do not stuff CLI-local response shapes here. |
| `redact.ts` | Moved from [redact.ts](../../src/server/storage/redact.ts#L1-L247) (uses only `node:crypto`, zero DB/Drive/HTTP imports). | Stops [ext.ts](../../src/cli/commands/ext.ts#L2) -> [context.ts](../../src/cli/context.ts#L5) -> [redact.ts](../../src/cli/lib/redact.ts#L1) from transitively pulling `src/server/` into `tsubasa ext`. |

**Deliberate minimal cross-layer exceptions (3 total):**
1. [api.ts](../../src/client/api.ts#L2) keeps `import type { AppType } from '../server/app.js'` for Hono RPC (`hc<AppType>`).
2. Node host bridges (`src/cli/transport.ts` and `src/electron/serverHost.ts` / `spawnedServer.ts`) remain the sole bridges to `src/server/{paths,lock,ports}.ts` and lazy `server/{index,app}.ts`, plus root [vite.config.ts](../../vite.config.ts#L6) reading `ports.ts`.
3. `site/src/` stays completely isolated from root `src/**`; iframe strings (`'tsubasa:demo-ready'`, `'tsubasa:site-theme-sync'`, `'tsubasa-demo-theme-choice'`) stay verified by `S5-6`.

## 2. Strictly acyclic `src/server/drive/` layout (6 layers, 9 domains)

Tracing all 40 files found 0 runtime cycles, 1 type-only cycle (`discrepancyCache.ts <-> detectorScan.ts`), and 4 accidental cross-domain couplings:

1. 13 files import [sync.ts](../../src/server/drive/sync.ts#L22-L322) solely for SQLite index helpers -> extract `core/localIndex.ts`.
2. [accountEvacuate.ts](../../src/server/drive/accountEvacuate.ts#L44-L45), [crossPoolMove.ts](../../src/server/drive/crossPoolMove.ts#L49-L51), and [importDrive.ts](../../src/server/drive/importDrive.ts#L43-L53) import `resumableUpload.ts`/`transfer.ts` for shared errors; [resumableUpload.ts](../../src/server/drive/resumableUpload.ts#L19) imports `jobHelpers.ts` for `normalizeMd5`; [crossPoolMove.ts](../../src/server/drive/crossPoolMove.ts#L44) and [transfers.ts](../../src/server/routes/transfers.ts#L38) import `MoveConflictMode` from `operationsMovePlan.ts` -> move shared errors, `normalizeMd5`, and `MoveConflictMode` into `core/errors.ts`.
3. [downloadArchive.ts](../../src/server/drive/downloadArchive.ts#L12-L16) imports `sharePlanner.ts` solely for path/timestamp helpers -> extract `core/pathHelpers.ts`.
4. [accountEvacuate.ts](../../src/server/drive/accountEvacuate.ts#L20-L24) imports `crossPoolMove.ts` solely for `readTransferJobDiagnostics` -> move to `jobs/helpers.ts`.

```mermaid
flowchart TD
    L0["L0 core/ (errors, endpoint, poolRegistry, appProperties, auth, sourceAuth, client, backgroundJobs, mirror, remoteTree, crossAccountCopy, localIndex, pathHelpers)"]
    L1["L1 outbox/ (queue, executors, worker)"]
    L2A["L2 accounts/ (hydration, lifecycle)"]
    L2B["L2 operations/ (db, crud, movePlan, move, copy, trash)"]
    L3["L3 discrepancies/ (types, cache, scan, indexing, conflicts, actions)"]
    L4A["L4 sync/ (cold, delta, pool)"]
    L4B["L4 transfers/ (uploadCommit, uploadBudget, resumableUpload, streaming, zipStream, downloadArchive)"]
    L4C["L4 share/ (planner, execute)"]
    L5["L5 jobs/ (helpers, rebalance, evacuatePlan, accountEvacuate, crossPoolMovePlan, crossPoolMove, importDriveScan, importDriveStream, importDrive, recovery)"]
    ROOT["Root facade (drive/index.ts re-exporting all 9 domains + drive/debugState.ts)"]

    L0 --> L1
    L0 --> L2A
    L1 -->|"queue only"| L2A
    L0 --> L2B
    L1 --> L2B

    L0 --> L3
    L1 --> L3
    L2B -->|"db only"| L3

    L0 --> L4A
    L1 --> L4A
    L2A --> L4A
    L3 -->|"cache only"| L4A

    L0 --> L4B
    L1 --> L4B
    L2B -->|"db only"| L4B

    L0 --> L4C
    L1 --> L4C
    L2A --> L4C
    L2B -->|"db only"| L4C

    L0 --> L5
    L1 --> L5
    L2B -->|"db only"| L5
    L3 -->|"cache only"| L5

    L0 --> ROOT
    L1 --> ROOT
    L2A --> ROOT
    L2B --> ROOT
    L3 --> ROOT
    L4A --> ROOT
    L4B --> ROOT
    L4C --> ROOT
    L5 --> ROOT
```

## 3. Strictly acyclic `src/client/` layout

All 88 files in `src/client/` reorganize into a top-down layer DAG with zero cross-feature imports and React-free `utils/`.

```mermaid
flowchart TD
    BASE["Base layer: tokens.stylex.ts, types.ts, utils/ (13 pure/DOM helpers, zero React or api.ts)"]
    API["api.ts (sole ../server/app.js type-only RPC and demo-bridge seam)"]
    HOOKS["hooks/ (5 shared hooks: useDialogLifecycle, useScrollableKeyboardNav, useResolvedTheme, useTabLock, useBeforeUnload)"]
    PRIM["primitives/ (8 base components: Icons, ModalDialog, ModalChrome, DrawerPrimitives, SelectField, AccountAvatar, RedactedEmail, DitherDivider)"]

    F1["features/table/"]
    F2["features/upload/"]
    F3["features/discrepancies/"]
    F4["features/share/"]
    F5["features/sidebar/"]
    F6["features/items/"]

    SHELL["shell/ (App, WorkspaceOverlays, Header, ActionPortal, ActionPortalBars, GhostWorkspaceBackdrop, TabBlockedModal, useWorkspaceData, useWorkspaceNavigation, useSyncAndRebalance)"]
    DEMO["demo/ (isolated behind api.ts + demo/backdrop.ts; handlers split into demo/handlers/)"]

    BASE --> API
    BASE --> HOOKS
    BASE --> PRIM
    HOOKS --> PRIM

    API --> F1
    API --> F2
    API --> F3
    API --> F4
    API --> F5
    API --> F6
    PRIM --> F1
    PRIM --> F2
    PRIM --> F3
    PRIM --> F4
    PRIM --> F5
    PRIM --> F6

    F1 --> SHELL
    F2 --> SHELL
    F3 --> SHELL
    F4 --> SHELL
    F5 --> SHELL
    F6 --> SHELL

    DEMO -->|"via api.ts only"| API
    DEMO -->|"backdrop.ts only"| SHELL
```

## 4. Intra-layer import-ban matrix (`dependency-cruiser`)

Cross-layer rules live in [guardrails.md](guardrails.md). The rules below enforce strict internal DAGs within each layer.

| Layer | Rule scope | Forbidden imports | Rationale |
| --- | --- | --- | --- |
| **Server core** | `src/shared/**` | `src/server/**`, `src/client/**`, `src/cli/**`, `src/electron/**` | Leaf contract layer. |
| Server core | `src/server/db/**` | `../storage/**`, `../drive/**`, `../routes/**` | Acyclic `shared -> db -> storage -> drive -> routes -> app`. |
| Server core | `src/server/storage/**` | `../drive/**`, `../routes/**` | Domain math/queries free of Drive/HTTP. |
| Server core | `src/server/routes/**` | Direct `sqlite.prepare` | Thin HTTP/RPC handlers delegating SQL to `storage/` and `drive/`. |
| **Drive engine** | `drive/core/**` | All 8 higher domain folders | L0 foundation only. |
| Drive engine | `drive/outbox/**` | Everything except `core/` | L1 outbox. |
| Drive engine | `drive/accounts/**` | Everything except `core/`, `outbox/queue` | L2 account hydration/lifecycle. |
| Drive engine | `drive/operations/**` | Everything except `core/`, `outbox/` | L2 CRUD/move/copy/trash. |
| Drive engine | `drive/discrepancies/**` | Everything except `core/`, `outbox/`, `operations/db`; `cache.ts` allows `types.ts` only | Zero type cycle. |
| Drive engine | `drive/sync/**` | Everything except `core/`, `outbox/`, `accounts/`, `discrepancies/cache` | L4 cold/delta/pool sync. |
| Drive engine | `drive/transfers/**` | `share/`, `sync/`, `jobs/` (allow `core/`, `outbox/`, `operations/db` only) | L4 uploads, downloads, ZIP64. |
| Drive engine | `drive/share/**` | `transfers/`, `sync/`, `jobs/` (allow `core/`, `outbox/`, `operations/db`, `accounts/` only) | L4 Share Pool. |
| Drive engine | `drive/jobs/**` | `transfers/`, `sync/`, `share/`, and sibling job-to-job imports (allow `core/`, `outbox/`, `operations/db`, `discrepancies/cache` only) | L5 jobs with zero sideways edges. |
| Drive engine | `drive/*/**` + external callers | Subfolders forbid `drive/index.ts` and `drive/debugState.ts`; routes/server import via `drive/index.ts` | Single facade (`cli/transport.ts` keeps lazy imports). |
| **Web client** | `src/client/utils/**` | `react`, `react-dom`, `../api.js` | Pure/DOM helpers only. |
| Web client | `src/client/features/<A>/**` | `src/client/features/<B>/**` (`A !== B`), `src/client/shell/**` | Zero cross-feature imports. |
| Web client | `src/client/primitives/**` | `src/client/features/**`, `src/client/shell/**`, `src/client/api.ts` | Reusable base components only. |
| **CLI** | `src/cli/commands/**` | Any `src/server/**` (not even `import type`) and sibling `src/cli/commands/**` | Only `transport.ts` bridges `src/server/`; zero cross-command imports. |
| CLI | `src/cli/lib/**` | `src/cli/commands/**`, `src/cli/index.ts`, any `src/server/**` (not even `import type`) | Acyclic `index -> commands -> lib + context`; `lib/` uses `src/shared/`. |
| CLI | `src/cli/**` | `src/client/**`, `src/electron/**` | Zero UI/desktop reach-in. |
| **Electron + Site** | `src/electron/{preload,trayPreload}.ts` | `src/server/**`, `src/client/**`, runtime `src/electron/**` | Sandboxed CJS preload boundary (imports type-only `src/shared/desktop.ts`). |
| Electron + Site | `src/electron/paths.ts` | `electron` | Pure Node module (`S5-1`). |
| Electron + Site | `site/src/**` | Root `src/**`; inside `site/src/`, `components/` forbids `pages/` and `entries/` | Isolated MPA DAG: `entries/ -> pages/ -> components/ -> {theme, tokens.stylex, url}`. |

## 5. Monolith splits and move targets (33 files)

| Split | Source file (size) | Mixed responsibilities or coupling | Target split / move |
| --- | --- | --- | --- |
| Split 1 | [poolSlug.ts](../../src/server/storage/poolSlug.ts#L1-L148) (148L) + [redact.ts](../../src/server/storage/redact.ts#L1-L247) (247L) | `db/ <-> storage/` cycle + transitive `tsubasa ext -> server` leak | Move to `src/shared/poolSlug.ts` and `src/shared/redact.ts`. |
| Split 1 | [files.ts](../../src/server/routes/files.ts#L37-L986) (987L) | 620L raw SQLite catalog queries (`dupes`, `meta`, `stat`, `find`, 11 `sqlite.prepare` sites) | Extract to `src/server/storage/catalogQuery.ts`. Keep `routes/` flat (14 -> 15 files). |
| Split 1 | [transfers.ts](../../src/server/routes/transfers.ts#L155-L969) (970L) | Mixes `/api/transfers/*` and `/api/jobs/*` (160L raw job SQL) | Split `/api/jobs/*` into `src/server/routes/jobs.ts` and move job SQL out of routes. |
| Split 1 | [pools.ts](../../src/server/routes/pools.ts#L20-L459) (571L) + [sync.ts](../../src/server/routes/sync.ts#L41-L320) (379L) | Raw SQL pool CRUD (5 `sqlite.prepare`) + 140L local audit and raw outbox SQL | Extract `storage/pools.ts` and `storage/localAudit.ts`; delegate outbox SQL to `drive/outbox/queue.ts`. |
| Split 1 | [lock.ts](../../src/server/lock.ts#L67-L254) (555L) + [placement.ts](../../src/server/storage/placement.ts#L83-L135) (858L) | Couples OS process probing with lock state; couples in-flight reservations with placement math | Extract `src/server/processProbe.ts` and atomic reservation helper. |
| Split 2 | [importDrive.ts](../../src/server/drive/importDrive.ts#L1-L1833) (1,833L) | Remote scan, streaming fallback, job loop, and startup orphan recovery (`:1705-1833`) | Split into `jobs/{importDriveScan,importDriveStream,importDrive,recovery}.ts`. |
| Split 2 | [resumableUpload.ts](../../src/server/drive/resumableUpload.ts#L1-L1707) (1,707L) + [transfer.ts](../../src/server/drive/transfer.ts#L1-L653) (653L) | Duplicate upload commit, `inFlightUploadPaths`, and validation | Split and unify into `transfers/{uploadCommit,uploadBudget,resumableUpload,streaming}.ts`. |
| Split 2 | [crossPoolMove.ts](../../src/server/drive/crossPoolMove.ts#L1-L1369) (1,369L) + [accountEvacuate.ts](../../src/server/drive/accountEvacuate.ts#L1-L1041) (1,041L) | Mix planning, execution, and shared diagnostics | Split into `jobs/{crossPoolMovePlan,crossPoolMove,evacuatePlan,accountEvacuate}.ts`; move diagnostics to `jobs/helpers.ts`. |
| Split 2 | [detectorScan.ts](../../src/server/drive/detectorScan.ts#L1-L815) (815L) + [discrepancyCache.ts](../../src/server/drive/discrepancyCache.ts#L1-L130) (130L) + [sync.ts](../../src/server/drive/sync.ts#L22-L322) (681L) | Type cycle + scanning/indexing mix + 13 callers pulling local index helpers from `sync.ts` | Split into `discrepancies/{types,cache,scan,indexing}.ts`, `core/localIndex.ts`, and `sync/cold.ts`. |
| Split 3 | [handlers.ts](../../src/client/demo/handlers.ts#L1-L4715) (4,715L, 157 KB) | Monolithic 9-domain mock backend | Split into `demo/handlers/{pools,storage,accounts,files,items,trash,sync,share,transfers,index}.ts`. |
| Split 3 | [App.tsx](../../src/client/App.tsx#L1-L1828) (1,828L) + [useItemCrudAndTransfer.ts](../../src/client/hooks/useItemCrudAndTransfer.ts#L1-L1213) (1,213L) | Oversized composition shell; 4 mixed CRUD/transfer concerns | Extract `shell/{useWorkspaceModals,useDemoCrossTabSync}.ts` and `features/items/{useItemDownload,useItemMoveCopy,useItemCrud}.ts`. |
| Split 3 | [FileTable.tsx](../../src/client/components/FileTable.tsx#L1-L1423) (1,423L) + [FileTableRows.tsx](../../src/client/components/FileTableRows.tsx#L1-L1426) (1,426L) + [ExternalChangesDrawer.tsx](../../src/client/components/ExternalChangesDrawer.tsx#L1-L1262) (1,262L) + [ShareModal.tsx](../../src/client/components/ShareModal.tsx#L1-L1226) (1,226L) | Oversized table, row, drawer, and modal views | Extract `features/table/{FileTableHeader,FolderRow,FileRow,rowStyles}.ts`, `features/discrepancies/DiscrepancySectionLists.tsx`, and `features/share/{ShareDrivePicker,ShareResultView}.tsx`. |
| Split 4 | [files.ts](../../src/cli/commands/files.ts#L1-L1853) (1,853L) + [ops.ts](../../src/cli/commands/ops.ts#L1-L1388) (1,388L) + [accounts.ts](../../src/cli/commands/accounts.ts#L1-L1214) (1,214L) | 8 commands in `files.ts`; 7 domains in `ops.ts`; cross-imported `resolveAccountArg` | Split into `commands/files/{status,browse,mutate,move}.ts`, `commands/{trash,sync,outbox,share,audit,db}.ts`, and `commands/accounts/{index,evacuate}.ts`; move `resolveAccountArg` to `context.ts`. |
| Split 4 | [upload.ts](../../src/cli/commands/upload.ts#L1-L1229) (1,229L) + [download.ts](../../src/cli/commands/download.ts#L1-L1050) (1,050L) | Mix CLI parsing with chunked/stdin and `.part` engines (`jobs.ts:21` cross-imports `upload.ts`) | Extract `lib/uploadEngine.ts` and `lib/downloadEngine.ts`. |
| Split 5 | [trayMenu.ts](../../src/electron/trayMenu.ts#L34-L507) (507L, 44 KB) + [main.ts](../../src/electron/main.ts#L74-L468) (468L) + [serverHost.ts](../../src/electron/serverHost.ts#L51-L329) (329L) | Inline 35 KB HTML/assets; mixed ICO/UIPI/origin/IPC; mixed probe/spawn/attach | Extract `electron/{trayMenuTemplate,trayIcon,windowsPlatform,navigationPolicy,serverProbe,spawnedServer}.ts`. |
| Split 5 | [DitherCanvas.tsx](../../site/src/components/DitherCanvas.tsx#L14-L407) (407L) + [theme.ts](../../site/src/theme.ts#L17-L366) (366L) | Pure Bayer math + cursor registry + React wrapper; View Transition clip-path + provider | Extract `site/src/{ditherRenderer,ditherCursor,themeTransition}.ts`. |

## 6. `validate-changes` quality ledger (Branch Goal 2)

Timer patches (6, incl. `site/src/theme.ts:292-295`), localized `any` casts (48 -> 0), and comment hygiene live in [guardrails.md](guardrails.md).

- **Boundary reach-ins to eliminate:**
  - CLI -> Server: [auth.ts](../../src/cli/commands/auth.ts#L6) (`resolveOAuthsDir` -> expose `oauthsDir` on `CliTransport`), [ops.ts](../../src/cli/commands/ops.ts#L1373) (`sqlite.backup`), and [auth.ts](../../src/cli/commands/auth.ts#L443) (`authPool.handleCallback`) -> route through `transport.ts`.
  - Client -> Demo: [useAccountLifecycle.ts](../../src/client/hooks/useAccountLifecycle.ts#L3), [useItemCrudAndTransfer.ts](../../src/client/hooks/useItemCrudAndTransfer.ts#L3), [useUploadRunner.ts](../../src/client/hooks/useUploadRunner.ts#L3), and [App.tsx](../../src/client/App.tsx#L40) -> route through `src/client/api.ts`.
  - Electron hardening: guard `event.sender` ([main.ts](../../src/electron/main.ts#L234-L254)), `.catch()` on `shell.openExternal` ([main.ts](../../src/electron/main.ts#L346-L358)) and `loadPromise` ([trayMenu.ts](../../src/electron/trayMenu.ts#L437-L441)), timeouts on `whoami /groups` ([main.ts](../../src/electron/main.ts#L268)) and `execFile('reg', ...)` ([windowRim.ts](../../src/electron/windowRim.ts#L35-L40)), `workArea` clamp ([trayMenu.ts](../../src/electron/trayMenu.ts#L331)), and `before-quit` leak ([main.ts](../../src/electron/main.ts#L460-L467)).
- **Duplicated helpers to unify:**
  - Server core: `chunkArray()` in [uploadPlan.ts](../../src/server/storage/uploadPlan.ts#L75-L80), `pickBestFit` ([uploadPlan.ts](../../src/server/storage/uploadPlan.ts#L96-L114)), over-ceiling check ([placement.ts](../../src/server/storage/placement.ts#L171) vs [sync.ts](../../src/server/routes/sync.ts#L282-L293)), and `OutboxRow` ([outboxQueue.ts](../../src/server/drive/outboxQueue.ts#L108) vs [sync.ts](../../src/server/routes/sync.ts#L22)).
  - Drive engine: `normalizeFolderPath` 4x ([remoteTree.ts](../../src/server/drive/remoteTree.ts#L38), [outboxQueue.ts](../../src/server/drive/outboxQueue.ts#L636), [outboxExecutors.ts](../../src/server/drive/outboxExecutors.ts#L74), [delta.ts](../../src/server/drive/delta.ts#L45)), `isStrictDescendant`/`stripParentPrefix` 2x ([downloadArchive.ts](../../src/server/drive/downloadArchive.ts#L114-L127), [sharePlanner.ts](../../src/server/drive/sharePlanner.ts#L201-L282)), ACL 404 retry + `transfer_job_shares` CRUD 2x ([jobHelpers.ts](../../src/server/drive/jobHelpers.ts#L10-L177) vs [importDrive.ts](../../src/server/drive/importDrive.ts#L162-L752)), and `getDeletePendingDriveSyncStmt` 3x ([sync.ts](../../src/server/drive/sync.ts#L204), [detectorScan.ts](../../src/server/drive/detectorScan.ts#L152), [outboxQueue.ts](../../src/server/drive/outboxQueue.ts#L296)).
  - Client: `getParentDir` ([seed.ts](../../src/client/demo/seed.ts#L273) vs [virtualPath.ts](../../src/client/utils/virtualPath.ts#L40)); 4x duplicated `COPY_FEEDBACK_DURATION_MS` copy-toast timers ([ActionPortalBars.tsx](../../src/client/components/ActionPortalBars.tsx#L369), [FileTable.tsx](../../src/client/components/FileTable.tsx#L862), [ShareModal.tsx](../../src/client/components/ShareModal.tsx#L708), [useAccountLifecycle.ts](../../src/client/hooks/useAccountLifecycle.ts#L140)) -> shared `hooks/useCopiedFeedback.ts`; [App.tsx](../../src/client/App.tsx#L1398) moves into `shell/useDemoCrossTabSync.ts`, while the other 4 `.tsx` timer sites ([App.tsx](../../src/client/App.tsx#L886), [ActionPortal.tsx](../../src/client/components/ActionPortal.tsx#L476), [AccountTransferGauge.tsx](../../src/client/components/AccountTransferGauge.tsx#L86), and single-`rAF` `useDemoReadySignal` from [main.tsx](../../src/client/main.tsx#L72-L73)) move into 4 focused `.ts` hooks in `U2-D3` so all `.tsx` files have zero raw timers; duplicated desktop and coarse `gridTemplateColumns` track strings in [FileTable.tsx](../../src/client/components/FileTable.tsx#L173) and [GhostWorkspaceBackdrop.tsx](../../src/client/components/GhostWorkspaceBackdrop.tsx#L798) -> shared `layout.tableGridColumns` and `layout.tableGridColumnsCoarse` tokens in [tokens.stylex.ts](../../src/client/tokens.stylex.ts); update [sync-demo.mjs](../../scripts/sync-demo.mjs#L93-L105) (`BACKDROP_FILE` and `CHROME_SOURCE_FILES`) plus [styling-guide.md](../../docs/styling-guide.md#L91-L100) (relocated paths and `124px` track) alongside the `U2-D3` `shell/` and `features/{sidebar,table}/` moves.
  - CLI (7 clusters): HTTP error parsing ([context.ts](../../src/cli/context.ts#L151-L204) vs [transport.ts](../../src/cli/transport.ts#L111-L164)), transport probing ([transport.ts](../../src/cli/transport.ts#L205-L306)), remote stat ([download.ts](../../src/cli/commands/download.ts#L92), [files.ts](../../src/cli/commands/files.ts#L128-L145), [upload.ts](../../src/cli/commands/upload.ts#L171)), stream backpressure write ([download.ts](../../src/cli/commands/download.ts#L415) vs [export.ts](../../src/cli/commands/export.ts#L35)), account cell format ([files.ts](../../src/cli/commands/files.ts#L155) vs [jobs.ts](../../src/cli/commands/jobs.ts#L23)), paginated folder crawl ([download.ts](../../src/cli/commands/download.ts#L102) vs [files.ts](../../src/cli/commands/files.ts#L1699)), and 5x job-wait boilerplate -> `runAndWaitJob` in `lib/jobWaiter.ts`.
  - Scripts and site: Windows tree-kill ([package-win.mjs](../../scripts/package-win.mjs#L216-L226) vs [dev.mjs](../../scripts/dev.mjs#L69-L102)), [sync-demo.mjs](../../scripts/sync-demo.mjs) (`--check` relative-path/SHA-256 verification in `U1-F`, relocated `shell/` and `features/{sidebar,table}/` paths in `U2-D3`), nested `rAF` cleanup at [theme.ts](../../site/src/theme.ts#L292-L295) in `U2-D5`, hardcoded hexes in [theme.ts](../../site/src/theme.ts#L10-L13) vs [tokens.stylex.ts](../../site/src/tokens.stylex.ts#L17-L87), inconsistent `.js` relative imports in `site/src/`, and 35 KB grain PNG duplicated in [trayMenu.ts](../../src/electron/trayMenu.ts#L35) and [global.css](../../site/src/global.css#L19).
- **Dead and stale code to remove:**
  - Server core: unused `POST /api/files/upload/session` ([files.ts](../../src/server/routes/files.ts#L110-L168)); align or document aliases `/api/storage` vs `/overview` ([storage.ts](../../src/server/routes/storage.ts#L29-L37)) and `/api/accounts` vs `/pool` ([accounts.ts](../../src/server/routes/accounts.ts#L47-L55)).
  - Drive engine: zero-caller exports `formatCopyCandidateName`/`getAvailableCopyPath` ([operationsDb.ts](../../src/server/drive/operationsDb.ts#L318-L360)), `formatBytes` ([rebalance.ts](../../src/server/drive/rebalance.ts#L549-L556)), `POOL_FOLDER_PREFIX`/`parsePoolIdFromFolderName` ([poolRegistry.ts](../../src/server/drive/poolRegistry.ts#L8-L44)), `getDescendantFolderIds` ([remoteTree.ts](../../src/server/drive/remoteTree.ts#L221-L227)), `calculateZipContentLength` ([zipStream.ts](../../src/server/drive/zipStream.ts#L195-L197)), always-empty `pathLimitViolations: []` ([appProperties.ts](../../src/server/drive/appProperties.ts#L4-L9), verify CLI contract first), and re-export the 6 omitted modules in `drive/index.ts`.
  - Client: zero-caller exports `getRecordsByIndex` ([db.ts](../../src/client/demo/db.ts#L426)) and `getPersonaByEmail` ([roster.ts](../../src/client/demo/roster.ts#L31)). (StyleX is already clean: 0 `<style>` tags, 20 valid dynamic `style` transforms.)
  - CLI: unreachable `token === '--local'` ([ops.ts](../../src/cli/commands/ops.ts#L1095-L1098)) and no-op ternary in [jobWaiter.ts](../../src/cli/lib/jobWaiter.ts#L141-L151).
  - Site: dead app-only CSS selectors ([global.css](../../site/src/global.css#L71-L271)), broken subpath `url('/fonts/...')` / `url('/assets/svg-r44.svg')` ([global.css](../../site/src/global.css#L3-L164)), and 81/114 unused app-only tokens (71.1%) in [tokens.stylex.ts](../../site/src/tokens.stylex.ts#L1-L236) (trim to the 33 site-used tokens + matching `darkColors` in `U2-D5`).

## 7. Complete 206/206 file accounting

| Split | Scope | Total | Decouple / split / move | Targeted fixes / refactors only | Already clean and cohesive (keep internals intact) |
| --- | --- | --- | --- | --- | --- |
| Split 1 | `src/server/{db,storage,routes}` + root + `src/shared/` | 31 | **8:** `routes/{files,transfers,pools,sync}.ts`, `lock.ts`, `storage/{placement,poolSlug,redact}.ts` | **10:** `db/{index,init,schema}.ts`, `index.ts`, `virtualPath.ts`, `storage/{quota,export,uploadPlan}.ts`, `routes/{instance,shared}.ts` | **13:** `app.ts`, `paths.ts`, `ports.ts`, `shared/storageLimits.ts`, `storage/index.ts`, `routes/{accounts,discrepancies,folders,items,rebalance,share,storage,trash}.ts` |
| Split 2 | `src/server/drive/` | 40 | **8:** `importDrive.ts`, `resumableUpload.ts`, `transfer.ts`, `crossPoolMove.ts`, `accountEvacuate.ts`, `detectorScan.ts`, `discrepancyCache.ts`, `sync.ts` | **0** (bug fixes land in Phase 1; moves land cleanly in Phase 2) | **32** (move into acyclic domain folder without splitting): `appProperties`, `auth`, `backgroundJobs`, `client`, `crossAccountCopy`, `errors`, `mirror`, `poolRegistry`, `remoteTree`, `sourceAuth`, `outbox`, `outboxExecutors`, `outboxQueue`, `accountHydration`, `accountLifecycle`, `operations`, `operationsCopy`, `operationsDb`, `operationsMove`, `operationsMovePlan`, `trash`, `detector`, `detectorConflicts`, `delta`, `poolSync`, `downloadArchive`, `zipStream`, `share`, `sharePlanner`, `jobHelpers`, `rebalance`, `index` |
| Split 3 | `src/client/` | 88 | **7:** `demo/handlers.ts`, `App.tsx`, `useItemCrudAndTransfer.ts`, `FileTable.tsx`, `FileTableRows.tsx`, `ExternalChangesDrawer.tsx`, `ShareModal.tsx` | **27:** root `{api.ts,main.tsx,tokens.stylex.ts,types.ts,vite-env.d.ts}` (5), `components/{AccountTransferGauge,ActionPortal,ActionPortalBars,RenameModal}.tsx` (4), `hooks/{useAccountLifecycle,useDialogLifecycle,useMarqueeSelection,useResolvedTheme,useShareWizard,useUploadRunner,useWorkspaceData}.ts` (7), `utils/{dataTransfer,format,queryCache,useBeforeUnload,useTabLock}.ts` (5), `demo/{db,hocchanSnapshot,quota,roster,seed,transport}.ts` (6) | **54** (relocate into `primitives/` / `features/` / `shell/` / `hooks/` / `utils/` keeping internals intact): `components/` (23), `hooks/` (12), `utils/` (10), `demo/` (4), `global.css` + `assets/` (5) |
| Split 4 | `src/cli/` | 22 | **5:** `commands/{files,ops,upload,accounts,download}.ts` | **8:** `context.ts`, `transport.ts`, `lib/{extensions,jobWaiter}.ts`, `commands/{auth,pools,jobs,import}.ts` | **9:** `index.ts`, `lib/{chunks,errors,format,helpSchema,redact,selectors}.ts`, `commands/{ext,export}.ts` |
| Split 5 | `src/electron/` (7), `scripts/` (4), `site/src/` (14) | 25 | **5:** `electron/{trayMenu,main,serverHost}.ts`, `site/src/components/DitherCanvas.tsx`, `site/src/theme.ts` | **8:** `electron/{paths,preload,trayPreload,windowRim}.ts`, `scripts/{package-win,sync-demo}.mjs`, `site/src/global.css`, `site/src/tokens.stylex.ts` | **12:** `scripts/{dev,start}.mjs`, `site/src/{url.ts,entries/{home,data-policy}.tsx,components/{BrandMark,RevealingFooter,SiteLayout,DemoWindow,SiteHeader}.tsx,pages/{HomePage,DataPolicyPage}.tsx}` |
| **Total** | **All 5 splits** | **206** | **33** | **53** | **120** |
