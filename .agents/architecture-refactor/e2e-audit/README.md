# End-to-end testing, debugging, and verification audit

Tsubasa~ Cloud has zero automated tests, zero test dependencies, and zero test scripts in [package.json](../../../package.json#L10-L55). Verification stops at `tsc --noEmit` (which checks only root `tsconfig.json`) and manual builds. Across 5 independent audit splits covering all 180+ source files in server core, Google Drive engine, web client and demo, CLI and extensions, and Electron desktop plus marketing site, we found 60+ live runtime bugs, race conditions, and contract gaps that static typechecking cannot see.

This report documents what agents miss today, defines one shared test and debug architecture across all 5 runtime layers, catalogs every verified bug with exact source locations, specifies 31 concrete test and debug specs (`S1-1` through `S5-6`), lists low-value test patterns to reject, and lays out a dependency-ordered execution plan ready for parallel implementation.

## Review guide

Start with this file for the cross-layer architecture, live-bug summary, rejected test patterns, and execution roadmap. Open the detailed split audits below for per-file notes, peer review context, and full seam alignment:

| Split audit | Scope | Agreed specs |
| --- | --- | --- |
| [split-1-server-core.md](splits/split-1-server-core.md) | Server core: SQLite/Drizzle, writer lock, storage math, HTTP routes (32 files) | `S1-1` through `S1-7` |
| [split-2-drive-engine.md](splits/split-2-drive-engine.md) | Google Drive engine: OAuth, outbox, sync, uploads, ZIP64, persisted jobs (40 files) | `S2-1` through `S2-8` |
| [split-3-client-web.md](splits/split-3-client-web.md) | Web client, demo engine, Vite isolation, and frontend audit tooling (88+ files) | `S3-1` through `S3-5` |
| [split-4-cli-ext.md](splits/split-4-cli-ext.md) | CLI transport, lock recovery, resumable transfers, and extension isolation (22 files) | `S4-1` through `S4-5` |
| [split-5-desktop-site-build.md](splits/split-5-desktop-site-build.md) | Electron desktop shell, packaging scripts, marketing site, and build configs | `S5-1` through `S5-6` |

## 1. What agents miss today

Agents currently edit Tsubasa~ Cloud blind to runtime state. Even when `npm run typecheck` and `npm run build` pass, SQLite schema drift, writer-lock races, Google Drive resumable protocol errors, browser tab-lease preemption, CLI stdout corruption, and Electron preload failures slip through undetected.

> [!IMPORTANT]
> The repository guardrail in [AGENTS.md](../../../.agents/AGENTS.md#L34) forbids creating new test suites during active feature implementation ("No new test harnesses during implementation"). Because agents cannot build throwaway runners mid-task, permanent, pre-built test suites and opt-in runtime debug endpoints are mandatory infrastructure. Without them, agents have no safe way to verify live behavior during orchestration.

### Blind-spot summary by layer

| Layer | Audited scope | What passes today | What breaks silently at runtime | Primary debugging blocker |
| --- | --- | --- | --- | --- |
| Server core (Split 1) | 32 files in `src/server/{db,storage,routes}` and server root | Root `tsc --noEmit` | Drizzle vs `init.ts` DDL drift, virtual path trailing-slash bugs, broken `**` glob search, writer-lock races, rolling 24h quota staleness, `compress()` breaking streams | Import-time SQLite singleton (`db/index.ts`), unconditional startup OAuth/sync, HTTP 500 omitting stack traces, no cache or reservation inspector |
| Drive engine (Split 2) | 40 files in `src/server/drive/` | `tsconfig.server.json` compile | Outbox leapfrogging, stale descendants on external folder renames, false-orphan `appProperties` wipes, 308 offset skip, poisoned MD5 on chunk retry, ZIP cancel hang, crash windows in multi-step jobs | Hardcoded Google URLs across 3 SDK sites, 6 OAuth sites, and 14 raw `fetch()` calls; 8-minute retry timers; 6 cached `sqlite.prepare()` files; 19 stateful modules; silent retries |
| Web client and demo (Split 3) | 88 files in `src/client/`, `index.html`, `vite.config.ts`, `.agents/frontend-audit/` | Root `tsc --noEmit` and `vite build` | `useTabLock` 409 preemption, StrictMode pool-switch races, untyped raw XHR upload drift, demo code leaking via `@/client/demo/*`, untyped `demo/transport.ts` 404 drift, `<dialog>` lock/focus glitches, `GhostWorkspaceBackdrop` track drift | No browser test runner, no React `ErrorBoundary` (render crash leaves `#root` blank), no `window.__tsubasaDebug` idle/cache hook, manual-only `.agents/frontend-audit/` screenshots |
| CLI and extensions (Split 4) | 22 files in `src/cli/`, `src/cli/README.md`, `extensions/README.md` | `tsconfig.cli.json` compile | `audit --local` flag collision, plain-text stderr breaking `--json` NDJSON, stale lock on `SIGINT`/`SIGTERM`, unvalidated 206 `Content-Range`, stdin RAM exhaustion, extension `list` collision and dangling symlink escapes | Import-time `void main()`, no isolated subprocess runner stripping `TSUBASA_*`, opaque `details: null` on spawn failures |
| Desktop, site, and build (Split 5) | `src/electron/` (7 files), `scripts/` (4 files), `site/`, build configs | Partial `typecheck` and `build` (skips Electron and CLI) | Attached-mode OAuth drop, silent Electron-to-browser preload downgrade, 350ms `/api/health` timeout spawning duplicate server, `TSUBASA_DB_PATH` mismatch, broken `.cjs` preload rename, subpath CSS asset 404s on `site/` | Global `app.requestSingleInstanceLock()` collides with live desktop app, `dialog.showErrorBox` hangs headless runs, `BaseWindow` + `WebContentsView` invisible to default Playwright `firstWindow()` |

## 2. Unified E2E test and debug architecture

All 5 layers share one loopback test foundation rather than maintaining five incompatible mock stacks. Every backend, browser, CLI, and Electron test runs against real SQLite (initialized by `initializeDatabase()`), real Hono HTTP routing, and one stateful loopback Fake Drive + OAuth HTTP server.

```mermaid
flowchart TD
    FD["Loopback Fake Drive and OAuth HTTP Server (127.0.0.1:0)"]
    CTRL["Fault Control API (/_control/*, barriers, status injection)"]
    ENV["Isolated Temp TSUBASA_HOME + Env Seams (TSUBASA_DRIVE_ENDPOINT, TSUBASA_DRIVE_RETRY_SCALE)"]
    SRV["Local Tsubasa Server (startTsubasaServer port: 0, skipBackgroundStartup: true)"]
    DBG["Server Debug Endpoint (TSUBASA_DEBUG=1 GET /api/debug/state + getDriveDebugState())"]
    WDBG["Client Debug Hook (dev/test window.__tsubasaDebug + ErrorBoundary)"]

    CTRL --> FD
    ENV --> SRV
    FD --> SRV
    SRV --> DBG

    S1["Split 1: Server Core (Tier 1 in-process + Tier 2 live HTTP)"]
    S2["Split 2: Drive Engine (Outbox, Sync, Upload, ZIP64, Jobs)"]
    S3["Split 3: Web Client Playwright (Mode A Demo + Mode B Live)"]
    S4["Split 4: CLI and Extensions (dist/cli/index.js HTTP and --local)"]
    S5["Split 5: Desktop and Site (Electron CDP Smoke + Site Preview)"]

    ENV --> S1
    SRV --> S1
    DBG --> S1

    ENV --> S2
    FD --> S2
    DBG --> S2

    SRV --> S3
    WDBG --> S3
    DBG --> S3

    ENV --> S4
    SRV --> S4
    FD --> S4

    ENV --> S5
    SRV --> S5
    WDBG --> S5
```

### Locked cross-split seams and debug hooks

Every production seam is strictly opt-in and produces zero behavior change when unset.

| Seam or hook | Owner | Mechanism and exact files | Consumers |
| --- | --- | --- | --- |
| `TSUBASA_DRIVE_ENDPOINT` | Split 2 (`S2-1`) | Routes 3 SDK `google.drive({ rootUrl })` sites ([client.ts](../../../src/server/drive/client.ts#L95), [sourceAuth.ts](../../../src/server/drive/sourceAuth.ts#L447-L510), [importDrive.ts](../../../src/server/drive/importDrive.ts#L219)), 6 `OAuth2Client` sites, `verifyDesktopAppClientId` ([auth.ts](../../../src/server/drive/auth.ts#L828-L841)), and 8 raw `fetch()` base URLs to the loopback fake. | Splits 1, 2, 3, 4 |
| `TSUBASA_DRIVE_RETRY_SCALE` | Split 2 (`S2-1`) | Scales `withDriveRetry`, outbox backoff, ACL 404 backoff arrays, `PENDING_SYNC_RETRY_DELAY_MS`, and `RECENT_DELETION_COOLDOWN_MS`. Plus `signal?: AbortSignal` in `withDriveRetry` ([errors.ts](../../../src/server/drive/errors.ts#L179-L211)). | Splits 1, 2, 4 |
| Server startup and isolation | Split 1 (`S1-1`) | Move `import 'dotenv/config'` from [index.ts](../../../src/server/index.ts#L1) into `runStandalone()` ([index.ts](../../../src/server/index.ts#L348)); add `skipBackgroundStartup?: boolean` to `StartTsubasaServerOptions` ([index.ts](../../../src/server/index.ts#L11-L21)); cache `journalMode` for `/api/health` ([instance.ts](../../../src/server/routes/instance.ts#L41-L51)). | Splits 1, 2, 3, 4, 5 |
| Intra-process test state reset | Splits 1 + 2 (`S1-1`, `S2-1`) | Process-per-file temp `TSUBASA_HOME` keeps SQLite open so cached `sqlite.prepare()` statements stay valid. Tests must call `createServerTestEnv()` before any static or dynamic import of a DB-backed module (including transitive `db/index.ts` importers such as `drive/auth.ts`), and `createServerTestEnv()` and `truncateTables()` fail closed if `homeDir` or `dbPath` falls inside the repository root or outside the isolated temp home. Between tests in one file, truncate tables and call `resetServerCoreStateForTests()` + `resetDriveRuntimeStateForTests()`. | Splits 1, 2 |
| `CURRENT_SCHEMA_VERSION` export | Split 1 (`S1-1`) | Export constant from [init.ts](../../../src/server/db/init.ts#L10) so [transport.ts](../../../src/cli/transport.ts#L371) drops its hardcoded `< 6` check. | Splits 1, 4 |
| Writer lock probe/clock seam | Split 1 (`S1-3`) | Optional internal `probe` and `clock` injection parameter on `acquireWriterLock()` ([lock.ts](../../../src/server/lock.ts#L47-L52)) to test stale PID reaping, PID reuse, and grace timers without 4s Windows `powershell.exe` calls. | Split 1 |
| `TSUBASA_DEBUG=1` `GET /api/debug/state` | Splits 1 + 2 (`S1-7`, `S2-8`) | Mounted only when `TSUBASA_DEBUG === '1'`. Returns `inFlightAccountReservations`, `overviewCache`, `poolRevisions`, `activeInstanceLease`, `writerLock`, SQLite `user_version`/`journal_mode`/`total_changes()`/WAL size, and `getDriveDebugState()`. | All agents, Splits 1, 2, 3 |
| Server 500 stack logging | Split 1 (`S1-7`) | Log full error stack traces inside `mapDomainErrorToResponse` ([shared.ts](../../../src/server/routes/shared.ts#L129)) on HTTP 500. | All agents |
| `window.__tsubasaDebug` + `ErrorBoundary` | Split 3 (`S3-5`) | Wrap `<App />` and `<TabLockGate />` ([main.tsx](../../../src/client/main.tsx#L86-L101)) in an `ErrorBoundary` rendering `[role="alert"]`. Expose dev/test-only `window.__tsubasaDebug` (`pendingOpsCount`, `inFlightReads`, `accountMoveJobs`, `tabLock`, reset helper). | Split 3, Split 5 |
| Electron isolated test hooks | Split 5 (`S5-5`) | Read `TSUBASA_ELECTRON_USER_DATA` and call `app.setPath('userData', ...)` before `app.requestSingleInstanceLock()` ([main.ts](../../../src/electron/main.ts#L41)); skip `dialog.showErrorBox` and exit non-zero when `TSUBASA_NO_ERROR_DIALOG=1`; permit `--remote-debugging-port` for CDP access to `BaseWindow`'s `WebContentsView`. | Split 5 |

```ts
// Shared server debug state shape returned by GET /api/debug/state when TSUBASA_DEBUG=1
interface DebugStateResponse {
  serverCore: {
    inFlightAccountReservations: Record<string, number>;
    overviewCache: Array<{ key: string; dbVersion: number; cachedAtMs: number; earliestExpiryMs: number }>;
    poolRevisions: Record<number, number>;
    activeInstanceLease: { instanceId: string; ownerKind: 'browser' | 'electron'; expiresAtMs: number } | null;
    writerLock: Record<string, unknown> | null;
    sqlite: { userVersion: number; journalMode: string; totalChanges: number; walBytes: number };
  };
  drive: ReturnType<typeof getDriveDebugState>; // outbox, pending_drive_sync, upload budget, caches, retry ring buffer
}
```

## 3. High-signal fragile paths and live bugs surfaced by the audit

Every finding below was verified against live code in Stage 3 and passes `tsc --noEmit` cleanly today.

### Split 1: Server core

| Bug or fragile path | Exact source location | Why `tsc` misses it | Caught by |
| --- | --- | --- | --- |
| Import-time SQLite singleton breaks second `startTsubasaServer()` in same process | [index.ts](../../../src/server/db/index.ts#L9-L33), [index.ts](../../../src/server/index.ts#L114-L147), [quota.ts](../../../src/server/storage/quota.ts#L294-L295) | Module-level `new Database()` and cached `sqlite.prepare()` fail at runtime after `sqlite.close()` | `S1-1` |
| Top-level `dotenv/config` and unawaited startup OAuth/sync race tests | [index.ts](../../../src/server/index.ts#L1), [index.ts](../../../src/server/index.ts#L282-L302) | Side effects run on import and inside `startTsubasaServer()` with no opt-out flag | `S1-1` |
| `normalizeVirtualPath` preserves trailing `/` and fails to collapse `../../etc` | [virtualPath.ts](../../../src/server/virtualPath.ts#L4-L10), [export.ts](../../../src/server/storage/export.ts#L174), [files.ts](../../../src/server/routes/files.ts#L52-L58), [folders.ts](../../../src/server/routes/folders.ts#L67-L80), [index.ts](../../../src/server/db/index.ts#L63-L69) | String return type hides trailing-slash misses in `dir`, `stat`, `export`, duplicate folder inserts, and zero-byte download fast path (`files.ts:276-298`) | `S1-5` |
| `compileGlobRegex` breaks `**` matching across path separators | [files.ts](../../../src/server/routes/files.ts#L981-L985) | Second `.replace(/\*/g, '[^/]*')` rewrites the `.*` produced by the first replace into `.[^/]*` | `S1-5` |
| Live DDL drift: `pools.slug` is `NOT NULL` in Drizzle but nullable in `init.ts` | [schema.ts](../../../src/server/db/schema.ts#L8), [init.ts](../../../src/server/db/init.ts#L22), [init.ts](../../../src/server/db/init.ts#L227), [drizzle.config.ts](../../../drizzle.config.ts#L3) | Raw SQL strings in `init.ts` are not typechecked against Drizzle schema | `S1-2` |
| Non-atomic v6 migration sets `user_version = 6` even on Share Pool ID `1_000_000` collision | [init.ts](../../../src/server/db/init.ts#L12-L393), [init.ts](../../../src/server/db/init.ts#L235-L332) | Multi-step DDL, `foreign_keys = OFF` rewrite, and slug backfill run outside one transaction | `S1-2` |
| `CURRENT_SCHEMA_VERSION = 6` is private; CLI hardcodes `< 6` | [init.ts](../../../src/server/db/init.ts#L10), [transport.ts](../../../src/cli/transport.ts#L371) | Numeric literal matches today but breaks silently on schema v7 | `S1-1`, `S4-2` |
| `renameAccountInDb` overwrites `email` with `newId` and risks FK failure when old row is absent | [index.ts](../../../src/server/db/index.ts#L155-L189) | `reassignAccountRows` updates child FKs without checking `newId` exists in `accounts` | `S1-2` |
| Writer lock retry budget (500ms) is shorter than partial-write (1s) and recover (5s) grace windows | [lock.ts](../../../src/server/lock.ts#L47-L50), [lock.ts](../../../src/server/lock.ts#L494-L551) | `20 * 25ms` exhausts before crashed partial lock or `.recover` file expires | `S1-3` |
| `release()` unlinks a newly acquired lock if `readWriterLock()` returns `null` mid-write | [lock.ts](../../../src/server/lock.ts#L465-L472) | `if (current && ...)` evaluates false on `null`, falling through to `fs.unlinkSync` | `S1-3` |
| Same-ms `updateMetadata()` collides on temp name and falls back to non-atomic `writeFileSync` | [lock.ts](../../../src/server/lock.ts#L389-L426) | `${lockPath}.${pid}.${Date.now()}.tmp` hits `EEXIST`, exposing truncated JSON | `S1-3` |
| Windows `tasklist`/`powershell.exe` stalls 4s (failing closed); POSIX skips process start time | [lock.ts](../../../src/server/lock.ts#L115-L173), [lock.ts](../../../src/server/lock.ts#L222-L253) | Cold PowerShell exceeds 2000ms timeout; POSIX PID reuse of `node` deadlocks acquisition | `S1-3` |
| `overviewCache` returns stale reset countdowns, ignores in-flight reservations, and has 1ms window mismatch | [quota.ts](../../../src/server/storage/quota.ts#L149-L175), [quota.ts](../../../src/server/storage/quota.ts#L286-L299), [quota.ts](../../../src/server/storage/quota.ts#L389-L400), [quota.ts](../../../src/server/storage/quota.ts#L477-L538) | Cache TTL (30s) freezes `nextResetMs`/`fullResetMs` and `gte(..., nowMs - ROLLING_WINDOW_MS)` disagrees with `earliestExpiryMs` at exact boundary | `S1-4` |
| Non-atomic capacity reservation allows concurrent uploads to overshoot 512MB reserve or 750GB cap | [placement.ts](../../../src/server/storage/placement.ts#L83-L135), [placement.ts](../../../src/server/storage/placement.ts#L446-L463), [placement.ts](../../../src/server/storage/placement.ts#L789-L856) | `selectPlacementForFile()` and `validateTargetPlacement()` check headroom before callers reserve it | `S1-4` |
| Nondeterministic account tie-breaking and `used >= limit` vs `used > usableLimit` asymmetry | [placement.ts](../../../src/server/storage/placement.ts#L144-L172), [placement.ts](../../../src/server/storage/placement.ts#L285-L322), [sync.ts](../../../src/server/routes/sync.ts#L282-L293) | `getEligibleAccounts` lacks `ORDER BY`; ceiling check disagrees with audit route | `S1-4` |
| Dry-run upload plan inflates `replacedBytes` when `replace` items fail placement; duplicate paths mispair | [uploadPlan.ts](../../../src/server/storage/uploadPlan.ts#L205-L231), [uploadPlan.ts](../../../src/server/storage/uploadPlan.ts#L264-L371) | `replacedBytes` accumulates before placement runs and `decisionQueueByPath.shift()` ignores duplicate batch paths | `S1-4` |
| `/.tsubasa` breakdown excludes trash while `/api/sync/audit/local` `driftBytes` includes trash | [quota.ts](../../../src/server/storage/quota.ts#L359-L431), [sync.ts](../../../src/server/routes/sync.ts#L244-L291) | Subtle dual invariant has zero regression protection against future SQL edits | `S1-4`, `S1-5` |
| Global `compress()` wraps streaming NDJSON and binary Range download routes | [app.ts](../../../src/server/app.ts#L150-L152), [files.ts](../../../src/server/routes/files.ts#L343-L346), [rebalance.ts](../../../src/server/routes/rebalance.ts#L156-L163), [storage.ts](../../../src/server/routes/storage.ts#L232-L238) | Gzip buffering and header mutation appear only over real HTTP with `Accept-Encoding: gzip` | `S1-6`, `S3-4` |
| Non-transactional mutations, missed cache/revision invalidation, unchecked null cast, strict ETag compare | [pools.ts](../../../src/server/routes/pools.ts#L248-L297), [folders.ts](../../../src/server/routes/folders.ts#L82-L114), [accounts.ts](../../../src/server/routes/accounts.ts#L183-L219), [shared.ts](../../../src/server/routes/shared.ts#L79-L84), [rebalance.ts](../../../src/server/routes/rebalance.ts#L59-L99) | `DELETE /api/pools/:id` skips transaction and invalidation; `quota/refresh` crashes if account deleted mid-flight; `checkPoolEtag` ignores comma lists and `*` | `S1-5` |
| Non-snapshot exports and un-aborted rebalance stream on client disconnect | [export.ts](../../../src/server/storage/export.ts#L712-L778), [storage.ts](../../../src/server/routes/storage.ts#L202-L239), [rebalance.ts](../../../src/server/routes/rebalance.ts#L119-L168) | Multi-query export tears under concurrent writes; closing stream sets `streamClosed = true` without aborting work | `S1-5`, `S1-6` |
| Synchronous `/api/health` pragma stalls past Electron's 350ms probe timeout | [instance.ts](../../../src/server/routes/instance.ts#L41-L51), [serverHost.ts](../../../src/electron/serverHost.ts#L41) | `sqlite.pragma('journal_mode')` blocks behind `busy_timeout = 5000` during heavy writes | `S1-1`, `S5-2` |

### Split 2: Drive engine (`src/server/drive/`)

| # | Bug or fragile path | Exact source location | Why `tsc` misses it | Caught by |
| --- | --- | --- | --- | --- |
| 1 | Outbox target overlap misses source folders (`file_move`, `file_trash`), skips normalization, and head-of-line blocks `'/'` | [outboxQueue.ts](../../../src/server/drive/outboxQueue.ts#L369-L401), [outboxQueue.ts](../../../src/server/drive/outboxQueue.ts#L448-L472) | `folder_prune_account` and `folder_rename_account` leapfrog retrying moves/trashes; `'/' === '/'` blocks unrelated root files | `S2-2` |
| 2 | Batch folder outbox ops dead-letter on single 404/410 item | [outboxExecutors.ts](../../../src/server/drive/outboxExecutors.ts#L324-L337), [outboxExecutors.ts](../../../src/server/drive/outboxExecutors.ts#L360-L424) | Unlike `file_move` (`:216`), `folder_merge_account`, `folder_move_account`, and `folder_rename_account` fail the entire batch and skip pruning | `S2-2` |
| 3 | Retry sends identical folder ID in `addParents` and `removeParents` | [outboxExecutors.ts](../../../src/server/drive/outboxExecutors.ts#L199-L214), [outboxExecutors.ts](../../../src/server/drive/outboxExecutors.ts#L368-L423) | Missing `currentParents` check (present in `file_restore:277`) breaks post-commit crash retries | `S2-2` |
| 4 | Auth `401`/`invalid_grant` skips `markAccountSyncError`; `drainOutboxForAccount` hangs 60s; `drainOutbox` ignores `pending_drive_sync` | [outbox.ts](../../../src/server/drive/outbox.ts#L89-L96), [outbox.ts](../../../src/server/drive/outbox.ts#L325), [outbox.ts](../../../src/server/drive/outbox.ts#L450-L541), [outboxQueue.ts](../../../src/server/drive/outboxQueue.ts#L545-L589) | Waiters are never notified when an op re-fails into backoff or `workerStopped` is true | `S2-2` |
| 5 | External managed-folder rename/move leaves stale old folder and descendant paths | [delta.ts](../../../src/server/drive/delta.ts#L192-L250) | Drive `changes.list` omits child events; delta inserts new folder and advances `lastSyncToken` without rewriting descendants | `S2-3` |
| 6 | Outbox suppression drops concurrent external edits on the same `driveFileId` | [delta.ts](../../../src/server/drive/delta.ts#L175-L177), [delta.ts](../../../src/server/drive/delta.ts#L398-L407) | Skipped change is lost permanently when `lastSyncToken` advances to `newStartPageToken` | `S2-3` |
| 7 | Cold sync strips `appProperties` from concurrently uploaded or moved files | [sync.ts](../../../src/server/drive/sync.ts#L399-L526) | `scanOrphanStampedFiles` (`:475-500`) tests against stale `validFolderIds` without excluding pending outbox/appProperties IDs | `S2-3` |
| 8 | Cold vs delta unstamped divergence and non-atomic `applySync()` + `syncState` commit | [sync.ts](../../../src/server/drive/sync.ts#L524), [sync.ts](../../../src/server/drive/sync.ts#L652-L663), [delta.ts](../../../src/server/drive/delta.ts#L299) | Crash between two writes leaves `syncState = 'syncing'` and drops `startToken` | `S2-3` |
| 9 | Mirror cache stale-ID eviction and generation-bump duplicate folder creation | [mirror.ts](../../../src/server/drive/mirror.ts#L41-L45), [mirror.ts](../../../src/server/drive/mirror.ts#L147-L218) | `setCachedRemoteFolder` leaks old `driveIdToPathCache` entry; generation bump bypasses `inFlightFolderPromises` | `S2-3` |
| 10 | Drive-before-SQLite split-brain on `replace_existing` and `keep_both` conflicts | [detectorConflicts.ts](../../../src/server/drive/detectorConflicts.ts#L176-L200), [detectorConflicts.ts](../../../src/server/drive/detectorConflicts.ts#L245-L298), [detectorConflicts.ts](../../../src/server/drive/detectorConflicts.ts#L500-L564) | Failure after Drive trash/rename or SQLite `ItemConflictError` leaves active file trashed or renamed orphans on Drive | `S2-4` |
| 11 | 30s `discrepancyCache` expiry skips sibling trash; `missingRemote` false positives; stale parent eject | [detectorScan.ts](../../../src/server/drive/detectorScan.ts#L386-L412), [detectorScan.ts](../../../src/server/drive/detectorScan.ts#L493), [detectorScan.ts](../../../src/server/drive/detectorScan.ts#L564-L566), [detectorScan.ts](../../../src/server/drive/detectorScan.ts#L723-L783), [detectorConflicts.ts](../../../src/server/drive/detectorConflicts.ts#L226-L243) | `findCachedSiblingAtPath` returns `null` after 30s; `missingRemote` ignores pending syncs and mid-scan uploads | `S2-4` |
| 12 | Resumable HTTP 308 without `Range` header advances offset to `end + 1` instead of `0` | [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L1342) | Wrong fallback passed to `parseDrive308Offset` (contrast `:1517`), skipping chunk 0 | `S2-5` |
| 13 | Mid-chunk retry poisons incremental MD5 hasher and deletes a valid remote upload | [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L1264-L1322), [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L1410-L1417) | `tracker.hash` absorbs partial bytes before failure while `tracker.nextOffset` stays at `start` | `S2-5` |
| 14 | Aborting head waiter in `chunkBudgetWaiters` deadlocks smaller queued waiters | [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L220-L224) | `onAbort` splices waiter without calling `drainChunkBudgetWaiters()` | `S2-5` |
| 15 | Unserialized probe/cancel, skipped 200 OK size/MD5 checks, restart byte double-count, split `inFlightUploadPaths`, orphan leak | [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L164-L166), [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L378-L489), [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L1463-L1707), [transfer.ts](../../../src/server/drive/transfer.ts#L55), [transfer.ts](../../../src/server/drive/transfer.ts#L432-L520) | Probe/cancel bypass `serializeJobChunk`; `recordedTransferBytesByJob` resets on restart; `transfer.ts:432-437` leaks `driveData.id` on byte mismatch | `S2-5` |
| 16 | ZIP cancel blocks 60s in `withDriveRetry`, archive 403 drops rate-limit body, multi-range download lacks `multipart/byteranges` | [errors.ts](../../../src/server/drive/errors.ts#L117-L130), [errors.ts](../../../src/server/drive/errors.ts#L208), [downloadArchive.ts](../../../src/server/drive/downloadArchive.ts#L534-L562), [zipStream.ts](../../../src/server/drive/zipStream.ts#L429-L489), [transfer.ts](../../../src/server/drive/transfer.ts#L54), [transfer.ts](../../../src/server/drive/transfer.ts#L572-L607) | Plain `setTimeout` ignores `AbortSignal`; `downloadArchive.ts:551-556` never reads 403 JSON body; download lacks transient retries | `S2-5`, `S2-6` |
| 17 | Post-commit source-delete crash window permanently orphans source Drive copies | [accountEvacuate.ts](../../../src/server/drive/accountEvacuate.ts#L482-L528), [crossPoolMove.ts](../../../src/server/drive/crossPoolMove.ts#L695-L790), [rebalance.ts](../../../src/server/drive/rebalance.ts#L345-L365) | SQLite commits new `drive_file_id` before deleting old Drive file outside transaction | `S2-7` |
| 18 | Pre-commit crash window duplicates files on job resume | [importDrive.ts](../../../src/server/drive/importDrive.ts#L1229-L1365), [accountEvacuate.ts](../../../src/server/drive/accountEvacuate.ts#L441-L518), [crossPoolMove.ts](../../../src/server/drive/crossPoolMove.ts#L674-L778), [rebalance.ts](../../../src/server/drive/rebalance.ts#L306-L350), [share.ts](../../../src/server/drive/share.ts#L254-L381), [operationsCopy.ts](../../../src/server/drive/operationsCopy.ts#L452-L516) | Resume copies again if process died after remote copy succeeded and before SQLite commit | `S2-7` |
| 19 | TOCTOU capacity races, discarded MD5/size in rebalance/copy, and conflict-mode overwrites | [accountEvacuate.ts](../../../src/server/drive/accountEvacuate.ts#L422-L423), [crossPoolMove.ts](../../../src/server/drive/crossPoolMove.ts#L654-L725), [crossPoolMove.ts](../../../src/server/drive/crossPoolMove.ts#L1164-L1193), [rebalance.ts](../../../src/server/drive/rebalance.ts#L306-L319), [importDrive.ts](../../../src/server/drive/importDrive.ts#L1090-L1117), [importDrive.ts](../../../src/server/drive/importDrive.ts#L1277-L1307), [transfer.ts](../../../src/server/drive/transfer.ts#L170-L198), [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L625-L640), [resumableUpload.ts](../../../src/server/drive/resumableUpload.ts#L909-L924) | Concurrent loops check capacity before reserving; `rebalance.ts` drops requested `size` and `md5Checksum`; duplicate `finalDestPath` under `overwrite` | `S2-7` |
| 20 | Temp permission leaks, Share Pool rollback gaps, active-worker share revoke, skipped `upload` recovery, locked `pipeThrough` cancel, non-global `.trashed-*` | [crossAccountCopy.ts](../../../src/server/drive/crossAccountCopy.ts#L58-L105), [share.ts](../../../src/server/drive/share.ts#L310-L381), [accountEvacuate.ts](../../../src/server/drive/accountEvacuate.ts#L1024), [crossPoolMove.ts](../../../src/server/drive/crossPoolMove.ts#L1352), [importDrive.ts](../../../src/server/drive/importDrive.ts#L847-L880), [importDrive.ts](../../../src/server/drive/importDrive.ts#L1705-L1715), [operationsMove.ts](../../../src/server/drive/operationsMove.ts#L41-L53), [operations.ts](../../../src/server/drive/operations.ts#L38-L233), [trash.ts](../../../src/server/drive/trash.ts#L109) | Unpersisted ACL cleanup; public `anyone:reader` created before SQLite commit; `sourceRes.body.cancel()` fails after `pipeThrough` locks stream; `trash.ts` strips only one `.trashed-*` suffix | `S2-7` |

### Split 3: Web client, demo engine, and frontend audit tooling

| Fragile path or live gap | Exact source location | Why `tsc` misses it | Caught by |
| --- | --- | --- | --- |
| `useTabLock` 4-layer coordination (`Web Locks`/`localStorage`, `BroadcastChannel`, `/api/instance/*`, Electron IPC) and silent browser downgrade | [useTabLock.ts](../../../src/client/utils/useTabLock.ts#L24-L55), [useTabLock.ts](../../../src/client/utils/useTabLock.ts#L110-L139), [useTabLock.ts](../../../src/client/utils/useTabLock.ts#L197-L250), [useTabLock.ts](../../../src/client/utils/useTabLock.ts#L299-L435) | Mid-session 409 preemption, non-409 fallback, `?auth=success` broadcast, and missing `window.tsubasaDesktop` are runtime state transitions | `S3-4` (Mode B), `S3-5` |
| Pool-switch races, 4 module-level caches, StrictMode deferred abort, and `files:<poolId>` cache key | [queryCache.ts](../../../src/client/utils/queryCache.ts#L40-L43), [queryCache.ts](../../../src/client/utils/queryCache.ts#L217-L300), [useWorkspaceData.ts](../../../src/client/hooks/useWorkspaceData.ts#L30-L31), [useWorkspaceData.ts](../../../src/client/hooks/useWorkspaceData.ts#L88-L152), [useWorkspaceData.ts](../../../src/client/hooks/useWorkspaceData.ts#L286-L395) | Ref-counted `AbortController` sharing, sequence ref guards, and `trashStaleRef` invalidation fail only under async timing | `S3-3`, `S3-4`, `S3-5` |
| Raw `XMLHttpRequest` upload bypasses typed RPC; local `uploadQueueModel` placement drift; concurrency-3 round-robin and abort/retry | [useUploadRunner.ts](../../../src/client/hooks/useUploadRunner.ts#L113-L224), [useUploadRunner.ts](../../../src/client/hooks/useUploadRunner.ts#L328-L397), [useUploadRunner.ts](../../../src/client/hooks/useUploadRunner.ts#L462-L487), [useUploadQueue.ts](../../../src/client/hooks/useUploadQueue.ts#L158-L312), [uploadQueueModel.ts](../../../src/client/utils/uploadQueueModel.ts#L322-L537) | Raw XHR query params and error payloads are untyped strings; `replace` headroom and `keep_both` 24h logic can drift from server | `S3-3`, `S3-4` (Mode A & B) |
| Optimistic CRUD rollback across pool switch, `MOVE_CONFLICT` clipboard remap, NDJSON chunk parsing, and 409 discrepancy rescan | [useItemCrudAndTransfer.ts](../../../src/client/hooks/useItemCrudAndTransfer.ts#L158-L230), [useItemCrudAndTransfer.ts](../../../src/client/hooks/useItemCrudAndTransfer.ts#L715-L896), [workspaceHelpers.ts](../../../src/client/utils/workspaceHelpers.ts#L53-L100), [useSyncAndRebalance.ts](../../../src/client/hooks/useSyncAndRebalance.ts#L70-L168), [useSyncAndRebalance.ts](../../../src/client/hooks/useSyncAndRebalance.ts#L588-L689), [useExternalChanges.ts](../../../src/client/hooks/useExternalChanges.ts#L192-L300) | Multi-step rollback into `poolCache`, chunk-split NDJSON lines without `complete`, and `scanSeqRef` drops only appear live | `S3-3`, `S3-4` |
| Virtualized row heights (36/44/64px), marquee auto-scroll, modal keyboard silencing, drag-drop dedupe, and `<dialog>` lock/animations | [FileTable.tsx](../../../src/client/components/FileTable.tsx#L62-L64), [useMarqueeSelection.ts](../../../src/client/hooks/useMarqueeSelection.ts#L102-L234), [useTableKeyboardNav.ts](../../../src/client/hooks/useTableKeyboardNav.ts#L68-L100), [useSelectionAndClipboard.ts](../../../src/client/hooks/useSelectionAndClipboard.ts#L236-L248), [useExternalDropUpload.ts](../../../src/client/hooks/useExternalDropUpload.ts#L83), [useDialogLifecycle.ts](../../../src/client/hooks/useDialogLifecycle.ts#L93-L273), [virtualPath.ts](../../../src/client/utils/virtualPath.ts#L10-L95), [dataTransfer.ts](../../../src/client/utils/dataTransfer.ts#L100-L128) | DOM geometry, WAAPI `getAnimations()` timing, `closedby`, `dirReader.readEntries()` >100 loop, and event propagation require a real browser | `S3-3`, `S3-4` (Mode A) |
| `stripDemoModulePlugin` misses `@/client/demo/*` aliases and subpath imports | [vite.config.ts](../../../vite.config.ts#L30-L67), [vite.config.ts](../../../vite.config.ts#L88-L90) | Vite plugin matches only relative `demo/index` and `demo/backdrop`, risking leaking 4,715-line `handlers.ts` into `dist/` | `S3-1` |
| Untyped regex routing in `createDemoFetch()` and 4 `__DEMO_MODE__` bypass flows | [transport.ts](../../../src/client/demo/transport.ts#L142-L658), [api.ts](../../../src/client/api.ts#L5), [useUploadRunner.ts](../../../src/client/hooks/useUploadRunner.ts#L244), [useItemCrudAndTransfer.ts](../../../src/client/hooks/useItemCrudAndTransfer.ts#L248-L308), [useAccountLifecycle.ts](../../../src/client/hooks/useAccountLifecycle.ts#L166-L259) | `createDemoFetch` is typed only as `typeof fetch`, returning `404 Unhandled demo endpoint` on route drift | `S3-2`, `S3-4` |
| Inline theme boot colors, `GhostWorkspaceBackdrop` track drift (`124px` vs stale `96px` doc), and missing `ErrorBoundary` | [index.html](../../../index.html#L17-L66), [tokens.stylex.ts](../../../src/client/tokens.stylex.ts#L17-L81), [theme.ts](../../../src/client/utils/theme.ts#L53-L54), [GhostWorkspaceBackdrop.tsx](../../../src/client/components/GhostWorkspaceBackdrop.tsx#L798), [FileTable.tsx](../../../src/client/components/FileTable.tsx#L173), [styling-guide.md](../../../docs/styling-guide.md#L91), [main.tsx](../../../src/client/main.tsx#L86-L101), [workspaceHelpers.ts](../../../src/client/utils/workspaceHelpers.ts#L19-L23) | Hardcoded HTML hex colors and 1,330-line duplicated backdrop CSS drift silently; uncaught render errors leave `#root` blank | `S3-1`, `S3-4`, `S3-5` |

### Split 4: CLI and extensions

| # | Bug or contract gap | Exact source location | Why `tsc` misses it | Caught by |
| --- | --- | --- | --- | --- |
| 1 | `audit --local` collides with global `--local` transport flag | [context.ts](../../../src/cli/context.ts#L261-L264), [ops.ts](../../../src/cli/commands/ops.ts#L1095-L1098), [helpSchema.ts](../../../src/cli/lib/helpSchema.ts#L224) | `parseGlobalArgs` eats `--local` first, bypassing HTTP auto-discovery and failing `audit --local --server <url>` with exit `2` | `S4-2` |
| 2 | Outbox drain timeout/dead warning writes plain text to stderr in `--json` and `--quiet` modes | [transport.ts](../../../src/cli/transport.ts#L439-L450), [README.md](../../../src/cli/README.md#L44), [index.ts](../../../src/cli/index.ts#L296-L298) | Breaks NDJSON-only stderr contract; should emit structured `outbox_drain_warning` or stay silent under `--quiet` | `S4-1`, `S4-2` |
| 3 | Hardcoded `userVersion < 6` and incomplete `migrationLock` cleanup/re-probe | [transport.ts](../../../src/cli/transport.ts#L329-L334), [transport.ts](../../../src/cli/transport.ts#L368-L395), [init.ts](../../../src/server/db/init.ts#L10) | `migrationLock` omits `process.once('exit')` cleanup and `/api/health` re-probe on `WriterLockError` | `S1-1`, `S4-2` |
| 4 | Unhandled `SIGINT`/`SIGTERM` leaves stale `data/tsubasa.writer.lock` | [transport.ts](../../../src/cli/transport.ts#L309-L325) | Only `process.once('exit')` is registered, which Node skips on default signal termination | `S4-2` |
| 5 | Duplicate HTTP error parsers emit `code: "RUNTIME_ERROR"` with exit `3` or `5` | [context.ts](../../../src/cli/context.ts#L151-L204), [transport.ts](../../../src/cli/transport.ts#L111-L164), [errors.ts](../../../src/cli/lib/errors.ts#L69-L91) | Missing body `code` on HTTP 429/507/502/503/504 produces contradictory error envelope vs exit code | `S4-5` |
| 6 | Reserved extension name `list` passes `validateExtensionName` | [extensions.ts](../../../src/cli/lib/extensions.ts#L77-L90), [extensions.ts](../../../src/cli/lib/extensions.ts#L151-L163), [ext.ts](../../../src/cli/commands/ext.ts#L86), [README.md](../../../extensions/README.md#L33) | Listed as valid in `tsubasa ext list`, yet `handleExt` intercepts `list` so it can never execute | `S4-3` |
| 7 | `discoverExtensions` passes dangling external symlinks, missing entries, and directory entries | [extensions.ts](../../../src/cli/lib/extensions.ts#L92-L137), [extensions.ts](../../../src/cli/lib/extensions.ts#L254-L302), [extensions.ts](../../../src/cli/lib/extensions.ts#L358-L366) | `realpathSync` runs only when `existsSync` is true; neither discovery nor load verifies `stat.isFile()` | `S4-3` |
| 8 | `probePythonInterpreter` accepts Python 2 | [extensions.ts](../../../src/cli/lib/extensions.ts#L371-L408) | Line 397 checks exit `0` without matching `Python 3.` in `--version` output | `S4-3` |
| 9 | Missing Python and child spawn failures return `details: null` | [extensions.ts](../../../src/cli/lib/extensions.ts#L448-L453), [extensions.ts](../../../src/cli/lib/extensions.ts#L493-L505) | Hides `command`, `argv`, `entryPath`, `err.code`, and probed interpreter list | `S4-3` |
| 10 | `uploadFromStdin` buffers unbounded RAM when piped input exceeds `--size` | [upload.ts](../../../src/cli/commands/upload.ts#L850-L871) | `pendingBuffers` accumulates until EOF instead of failing fast when `sentBytes + pendingLen > sizeBytes` | `S4-4` |
| 11 | `new Uint8Array(chunkBuf)` copies every chunk and doubles upload RAM | [upload.ts](../../../src/cli/commands/upload.ts#L511), [upload.ts](../../../src/cli/commands/upload.ts#L820), [chunks.ts](../../../src/cli/lib/chunks.ts#L3) | Copies `Buffer` instead of creating a zero-copy view, breaching the 32 MiB budget | `S4-4` |
| 12 | Download HTTP 206 resume appends to `.part` without checking `Content-Range` start | [download.ts](../../../src/cli/commands/download.ts#L721-L731) | Mismatched proxy offset silently corrupts `.part` (and succeeds if file has no stored hash) | `S4-4` |
| 13 | Single-folder download ignores `localLooksLikeDir` | [download.ts](../../../src/cli/commands/download.ts#L963-L990), [README.md](../../../src/cli/README.md#L69) | Line 988 checks only `multipleSources`, dumping contents directly into target directory instead of `<dir>/<folder-name>/` | `S4-4` |
| 14 | `account move-pool --evacuate` bypasses `jobWaiter` and throws hardcoded `RUNTIME_ERROR` | [accounts.ts](../../../src/cli/commands/accounts.ts#L1140-L1156) | Posts `{ wait: true }`, skipping NDJSON progress polling, `failedItems`, email scrubbing, and quota/conflict exit codes | `S4-4` |
| 15 | `classifyJobFailure` matches substrings (`'google'`, `'drive'`, `'quota'`) on file paths | [jobWaiter.ts](../../../src/cli/lib/jobWaiter.ts#L271-L319) | Paths like `/quota/doc.pdf` or `google_drive_backup.zip` misclassify generic failures as exit `3` or `5` | `S4-4`, `S4-5` |
| 16 | Plain-text stderr and human-output redaction gaps | [auth.ts](../../../src/cli/commands/auth.ts#L398-L423), [context.ts](../../../src/cli/context.ts#L429-L444), [ops.ts](../../../src/cli/commands/ops.ts#L937-L956) | `auth add` writes text to stderr under `--json`/`--quiet`; `emitSuccess` skips scrubbing `humanText`; `outbox drop` skips `scrubEmailsInString` (verified `AmbiguousAccountSelectorError.candidates` is already clean at [errors.ts](../../../src/cli/lib/errors.ts#L160) and [redact.ts](../../../src/server/storage/redact.ts#L196-L242)) | `S4-1`, `S4-5` |

### Split 5: Desktop, site, and build

| # | Bug or fragile path | Exact source location | Why `tsc` misses it | Caught by |
| --- | --- | --- | --- | --- |
| 1 | Attached Electron mode drops OAuth `tsubasa:auth-completed` events | [serverHost.ts](../../../src/electron/serverHost.ts#L271-L296), [main.ts](../../../src/electron/main.ts#L449-L453), [useTabLock.ts](../../../src/client/utils/useTabLock.ts#L121-L135), [instance.ts](../../../src/server/routes/instance.ts#L26-L28) | `startServerHost` never wires `onAuthCompleted` in `attached` mode; external browser tab is blocked by Electron's lease and cannot cross-profile `BroadcastChannel` | `S5-2`, `S5-5` (cross-split design fix) |
| 2 | Spawned dev server crashes go undetected after startup | [serverHost.ts](../../../src/electron/serverHost.ts#L205-L209), [serverHost.ts](../../../src/electron/serverHost.ts#L238-L242) | `cleanupStartupListeners` removes child `error` and `exit` listeners after `tsubasa-server-ready` | `S5-2` |
| 3 | Startup failure leaks server, keeps `writer.lock`, and blocks headless runs on `showErrorBox` | [main.ts](../../../src/electron/main.ts#L396-L425), [main.ts](../../../src/electron/main.ts#L445-L467) | Setting `teardownComplete = true` before `app.quit()` skips `serverHost.close()` and `trayMenu.destroy()` in `before-quit` | `S5-5` |
| 4 | 350ms `/api/health` timeout, `resolveDbPath(homeDir)` ignoring `TSUBASA_DB_PATH`, and 350ms Vite fallback 404 | [serverHost.ts](../../../src/electron/serverHost.ts#L41-L110), [serverHost.ts](../../../src/electron/serverHost.ts#L269), [paths.ts](../../../src/server/paths.ts#L88-L100), [instance.ts](../../../src/server/routes/instance.ts#L41-L51) | `TimeoutError` returns `free` and spawns a crashing duplicate server; `resolveDbPath(homeDir)` causes fingerprint mismatch | `S1-1`, `S1-3`, `S5-2` |
| 5 | Global single-instance lock blocks isolated agent runs; `BaseWindow` + `WebContentsView` hides renderer from default Playwright | [main.ts](../../../src/electron/main.ts#L41), [main.ts](../../../src/electron/main.ts#L382-L436), [windowRim.ts](../../../src/electron/windowRim.ts#L70-L84), [package.json](../../../package.json#L13) | Test launches quit against user's live tray app; `_electron.launch().firstWindow()` misses `WebContentsView` | `S5-5` |
| 6 | Preload failures silently downgrade Electron to `browser`; secondary IPC gaps | [preload.ts](../../../src/electron/preload.ts#L1-L39), [main.ts](../../../src/electron/main.ts#L233-L282), [main.ts](../../../src/electron/main.ts#L339-L359), [vite-env.d.ts](../../../src/client/vite-env.d.ts#L5-L20), [useTabLock.ts](../../../src/client/utils/useTabLock.ts#L51-L55) | Broken `preload.cjs` leaves `window.tsubasaDesktop` undefined; `sendSync`, missing `event.sender` check, unhandled `openExternal`, unbounded `whoami /groups`, denied `window.open` downloads | `S5-4`, `S5-5` |
| 7 | Tray popup load-error latch, `display.bounds` taskbar overlap, `MENU_HEIGHT = 77` DPI clipping, untested `paths.ts` | [trayMenu.ts](../../../src/electron/trayMenu.ts#L28), [trayMenu.ts](../../../src/electron/trayMenu.ts#L317-L342), [trayMenu.ts](../../../src/electron/trayMenu.ts#L437-L482), [paths.ts](../../../src/electron/paths.ts#L17-L75), [windowRim.ts](../../../src/electron/windowRim.ts#L23-L42), [windowRim.ts](../../../src/electron/windowRim.ts#L128-L129) | Rejected `loadPromise` latches until window closes; `bounds` instead of `workArea` overlaps taskbar | `S5-1`, `S5-5` |
| 8 | Root `typecheck` misses 4 tsconfigs; `build` skips Electron/CLI; `.cjs` rename unverified | [package.json](../../../package.json#L17-L25), [tsconfig.electron.preload.json](../../../tsconfig.electron.preload.json#L1-L19), [electron-builder.yml](../../../electron-builder.yml#L16-L24) | Inline `node -e` rename to `.cjs` or ESM syntax inside preload fails only at Electron launch | `S5-4` |
| 9 | Windows packaging signal handler races `restoreSqlite()` against live `cmd.exe` child tree | [package-win.mjs](../../../scripts/package-win.mjs#L115-L163), [package-win.mjs](../../../scripts/package-win.mjs#L216-L266), [dev.mjs](../../../scripts/dev.mjs#L75), [electron-builder.yml](../../../electron-builder.yml#L29-L37), [installer.nsh](../../../build/installer.nsh#L1-L11) | `activeChild.kill(signal)` leaves `electron-builder` writing `better-sqlite3/build` instead of using `taskkill /PID /T /F` | `S5-3` |
| 10 | `scripts/start.mjs` IPC shutdown contract unverified | [start.mjs](../../../scripts/start.mjs#L8-L26), [start.mjs](../../../scripts/start.mjs#L50-L74) | Dropped or renamed `tsubasa-server-shutdown` IPC causes 5s stall, `SIGKILL`, and stale `writer.lock` | `S5-3`, `S1-6` |
| 11 | `site/` build skips `demo/index.html` check; `CHROME_SOURCE_FILES` drifts silently | [sync-demo.mjs](../../../scripts/sync-demo.mjs#L14-L28), [sync-demo.mjs](../../../scripts/sync-demo.mjs#L93-L159), [package.json](../../../site/package.json#L8) | Missing `sync:demo` ships broken iframe; renamed paths become silent no-ops in `git log` | `S5-3`, `S5-4` |
| 12 | Subpath CSS `url('/fonts/...')` and `url('/assets/svg-r44.svg')` break under `VITE_SITE_ORIGIN` subpath; unverified origin rewrites and routes | [vite.config.ts](../../../site/vite.config.ts#L9-L68), [global.css](../../../site/src/global.css#L3-L164), [index.html](../../../site/index.html#L11-L98), [index.html](../../../site/data-policy/index.html#L11-L83), [robots.txt](../../../site/public/robots.txt), [sitemap.xml](../../../site/public/sitemap.xml) | Vite does not rewrite root-relative CSS `public/` URLs; `%VITE_SITE_ORIGIN%` leaks and `/data-policy` / `/demo` preview routes are unchecked | `S5-4` |
| 13 | Untyped string-literal contract between `DemoWindow` and embedded demo build | [DemoWindow.tsx](../../../site/src/components/DemoWindow.tsx#L7-L9), [DemoWindow.tsx](../../../site/src/components/DemoWindow.tsx#L96-L165), [theme.ts](../../../site/src/theme.ts#L5), [global.css](../../../site/src/global.css#L125-L190), [main.tsx](../../../src/client/main.tsx#L74), [useResolvedTheme.ts](../../../src/client/hooks/useResolvedTheme.ts#L95), [theme.ts](../../../src/client/utils/theme.ts#L4), [vite.config.ts](../../../vite.config.ts#L21) | Neither root nor site `tsc` checks `'tsubasa:demo-ready'`, `'tsubasa:site-theme-sync'`, `'tsubasa-demo-theme-choice'`, 250ms cover unmount, or `grain-masked grain-masked-none` | `S5-6` |

## 4. Layer-by-layer E2E coverage plan

All 31 specs below were unanimously `[Agreed]` in Stage 3 (zero `[Escalated]` items).

### Server core (`S1-1` through `S1-7`)

Run with process-isolated `tsx --test` per file (`npm run test:server-core`). Each file binds a fresh temp `TSUBASA_HOME` before dynamically importing server modules, keeps SQLite open across tests in that file, and resets state via table truncation + `resetServerCoreStateForTests()` + `resetDriveRuntimeStateForTests()`.

- **`S1-1` Process-isolated test runner and narrow production seams.** Move `dotenv/config` into `runStandalone()`, add `skipBackgroundStartup?: boolean` to `StartTsubasaServerOptions`, export `CURRENT_SCHEMA_VERSION` from `src/server/db/init.ts`, and cache `journalMode` for non-blocking `/api/health`.
- **`S1-2` Schema parity, migrations, and account merge.** Reflect Drizzle tables, columns, nullability, defaults, FKs, and indexes from `schema.ts` against `PRAGMA table_info`, `PRAGMA foreign_key_list`, and `PRAGMA index_list` on an `init.ts` DB, plus WAL, `foreign_keys = ON`, `busy_timeout = 5000`, and `synchronous = NORMAL`. Seed pre-v6 SQLite fixtures covering missing `is_share_pool`/`slug`/`sort_order`, legacy Share Pool rewrite into `id = 1_000_000` across `folders`, `files`, `accounts`, `share_links`, `drive_outbox`, and `transfer_jobs`, collision when `1_000_000` exists, duplicate slugs, idempotent re-run, and `renameAccountInDb()` (plain rename, merge, conflict deduplication across `share_links`/`pending_drive_sync`/`transfer_job_shares`, `bumpPoolRevision`, and invalid-target FK rollback).
- **`S1-3` Writer lock and path resolution concurrency.** Spawn two real Node child processes racing on `acquireWriterLock()` against the same temp `TSUBASA_HOME`. Use the internal `probe`/`clock` seam for stale-PID reaping, PID reuse (`execName` + process start time newer than `startedAt`), `fresh_partial` grace vs retry budget, `.recover` contention/cleanup, `release()` refusing unlink on `null` read or foreign PID, and same-ms `updateMetadata()` atomicity. Verify `paths.ts` precedence (`homeOverride`, `setTsubasaHomeOverride`, `TSUBASA_HOME`, `TSUBASA_DB_PATH`, package root), `resolveRealPathOrAncestor` symlinks, and case-insensitive Windows `computeDbFingerprint`.
- **`S1-4` Storage math, rolling 24h window, placement, and `/.tsubasa`.** Clock-injected (`nowMs`) real SQLite tests for 512MB reserve, 14.5GB `FileExceedsCeilingError` (`MAX_SINGLE_FILE_BYTES` vs `+1`), `isOverCeiling` at `usableLimit`, `usableLimit + 1`, and `limit`; rolling 24h window at `oldestTs + ROLLING_WINDOW_MS - 1`, exact boundary, and `+ 1` (`uploadedBytes24h`, `remainingUploadBytes24h`, `nextExpiringBytes`, `nextResetMs`, `fullResetMs`, `overviewCache` invalidation on `recordTransferSync`, countdown freshness); `/.tsubasa` excluding trash vs `/api/sync/audit/local` `driftBytes` including trash; `selectPlacementForFile`, `planBatchPlacement`, and `simulateBatchPlacement` (ancestor affinity stopping before `'/'`, bottom-up branch splitting, best-fit, deterministic tie-breaking, concurrent `reserveAccountCapacity`); and `planDryRunUpload` (`reject`/`skip`/`replace`/`keep_both`, partial-failure diagnostics `reject_ceiling`/`reject_headroom`/`reject_quota_24h`, accurate `replacedBytes` and `netStorageDeltaBytes`, duplicate `virtualPath` in one batch).
- **`S1-5` Virtual paths and Tier 1 in-process `createApp().request()` contracts.** Verify `normalizeVirtualPath` matrix (trailing `/`, `\`, repeated `/`, `.`, `..`, `../../etc`) through `GET /api/files?mode=dir`, `/api/items/stat`, `/api/items/find` (`**`, `*`, `?`, `afterPath`), `POST /api/folders`, and `/api/export?path=...`. Test Share Pool 403 guards across all mutating routers; ETag/304 on `/api/{files,folders,trash}`; `/api/instance/{claim,heartbeat,release}` (409 browser conflict, `electron` preemption on claim and heartbeat, `replaceInstanceId`, TTL expiry, release ownership); `/api/pools` CRUD, slug validation/dedupe, reorder completeness, Share Pool 403, atomic `LAST_POOL`/`POOL_NOT_EMPTY`; `/api/export` JSON vs JSONL parity across 8 entities, 3 presets (`minimal`, `standard`, `full`), filters, and `redact.ts` masking (`SCRUB_TEXT_KEYS`, stable `acc_<8hex>`, `--show-emails`, masked `AmbiguousAccountSelectorError`); plus `/api/sync/audit/local`, `/api/sync/outbox`, and `/api/jobs`.
- **`S1-6` Tier 2 live HTTP `startTsubasaServer` streaming and lifecycle.** Real loopback (`127.0.0.1:0`, `skipBackgroundStartup: true`) tests sending `Accept-Encoding: gzip` against `compress()` to verify incremental chunk arrival on `/api/export?format=jsonl` and `/api/sync/rebalance/batch/stream`, intact `Content-Length`/`Content-Range` on `/api/files/:id/download` (0-byte 200, full 200, 206, 416) and `/api/items/download/:ticket` (GET/HEAD); mid-stream client abort releasing reservations; static SPA fallback, `/assets/*` immutable vs 404, `/api/*` 404 passthrough, `HEAD` empty body, traversal rejection (`../`, `%2e%2e`, `%5c`, null byte); and lifecycle (`EADDRINUSE`/`EACCES` ephemeral fallback, `writer.lock` port update, `tsubasa-server-ready`, `tsubasa-auth-completed`, and `tsubasa-server-shutdown` IPC closing SQLite and removing `writer.lock`).
- **`S1-7` Agent observability.** Mount `TSUBASA_DEBUG=1` `GET /api/debug/state` (including Split 2's `getDriveDebugState()`) and log full 500 stack traces in `mapDomainErrorToResponse`.

### Drive engine (`S2-1` through `S2-8`)

Run against the shared loopback Fake Drive + OAuth HTTP server (`npm run test:drive`).

```ts
// Example Fake Drive fault-injection flow used by S2-3, S2-5, and S4-4
const fakeDrive = await startFakeDriveServer();
process.env.TSUBASA_DRIVE_ENDPOINT = fakeDrive.url;
process.env.TSUBASA_DRIVE_RETRY_SCALE = '0.01';

// Inject HTTP 308 without Range header on chunk 0 PUT, then assert offset stays 0
await fetch(`${fakeDrive.url}/_control/faults`, {
  method: 'POST',
  body: JSON.stringify({ match: { method: 'PUT', pathPrefix: '/upload/drive/v3/files' }, once: true, status: 308, headers: {} }),
});
```

- **`S2-1` Narrow production seams and stateful loopback Fake Drive + OAuth HTTP server.** Implement `TSUBASA_DRIVE_ENDPOINT` via shared `createDriveClient()` and `createOAuth2Client()` plus 8 raw `fetch()` base URLs; `TSUBASA_DRIVE_RETRY_SCALE`; `AbortSignal` in `withDriveRetry`; `resetDriveRuntimeStateForTests()` clearing all 19 stateful modules and 6 cached `sqlite.prepare()` holders. Build the loopback fake (`127.0.0.1:0`) supporting all 12 `drive_v3` methods, OAuth `/token` and `/oauth2/v2/auth`, multipart and resumable sessions (`Location`, `Content-Range`, `308` missing/partial/full `Range`, `bytes */total`, `DELETE`, `404`/`410`, real MD5), `?alt=media` Range 200/206/416, per-account Bearer isolation, real cross-account ACLs, monotonic `changes.list` tokens + `410` expiry, and programmatic plus `/_control/*` fault injection (status codes, mid-stream socket abort, MD5/size corruption, request barriers, direct external Drive mutations).
- **`S2-2` Outbox ordering, retry, idempotency, and drain.** Overlap/leapfrog with retrying `file_move`/`file_trash` vs `folder_prune_account`/`folder_rename_account`, normalized vs trailing-slash paths, non-blocking unrelated root `'/'` ops; batch 404/410 resilience in `folder_{merge,move,rename}_account`; post-commit retry idempotency (no `addParents === removeParents`); `401`/`invalid_grant` marking sync error; `drainOutboxForAccount` without 60s hang on backoff or `workerStopped`; `drainOutbox()` accounting for `pending_drive_sync`.
- **`S2-3` Sync, delta, cold recovery, and mirror concurrency.** Cold crawl `startPageToken` capture + mid-crawl replay + atomic `applySync()`/`lastSyncToken`/`syncState`; `changes.list` `410` fallback to cold sync; external managed-folder rename/move rewriting descendants and removing old folder; outbox suppression preserving concurrent external edits; Fake Drive request barrier proving `scanOrphanStampedFiles` does not wipe concurrent uploads in new mirrored folders; `mirror.ts` generation-bump duplicate-folder guard and old-ID eviction guard.
- **`S2-4` Discrepancy detector and conflict resolution.** Classification across all 5 buckets (`overCeiling`, `conflicts` indexed/unindexed, `unindexed`, `modified`, `missingRemote`) with sibling tie-breaking (`discrepancyType`, `modifiedTime`, `driveFileId`); `replace_existing` and single/batch `keep_both` fault injection verifying zero trashed-active split-brain or renamed orphans; unindexed sibling `replace_existing` after 30s `discrepancyCache` expiry; concurrent upload `missingRemote` guard; `pending_drive_sync` retry and 404 cleanup.
- **`S2-5` Resumable upload and streaming transfer.** Small multipart (`<= 5 MiB`) vs chunked resumable (`> 5 MiB`) with real MD5 verification and remote cleanup on mismatch; `308` missing `Range` (resume at `0`, not `end + 1`), partial `Range`, mid-chunk socket drop without MD5 hasher poisoning; aborting head waiter in `acquireChunkMemoryBudget` unblocking smaller waiters; serialized chunk PUT vs `probeOrResumeUploadJob`/`cancelUploadJob`, `404`/`410` restart from byte 0, 200 OK size/MD5 check, post-restart `transfer_logs` without double-counting; shared `inFlightUploadPaths` across `transfer.ts` and `resumableUpload.ts`, transactional `conflictMode === 'reject'`, zero orphan files on byte mismatch, Range 200/206/416 and multi-range downloads.
- **`S2-6` ZIP64 streaming and archive download.** Verify `createStreamingZip` output with a real ZIP64 parser (`yauzl` or binary parser) for files, folders, UTF-8 names, Windows-reserved/case-insensitive collision sanitization, and CRC32; synthetic >4 GiB ZIP64 layout test (`calculateZipLayout` + APPNOTE 4.5.3 byte assertions matching `Content-Length` without 4 GiB RAM); mid-stream size-drift abort; 403 `rateLimitExceeded` retry with parsed body; immediate `AbortSignal` cancel during `withDriveRetry`.
- **`S2-7` Multi-step persisted jobs, crash recovery, and file ops.** `accountEvacuate` (evacuation, `removeAfterEvacuate` drain guard, post-commit source-delete crash, active-worker cancel share safety, capacity contention); `crossPoolMove` (`reject`/`skip`/`keep_both`/`overwrite` including same-batch duplicate `finalDestPath`, post-commit crash recovery, empty folder pruning); `importDrive` (folder copy, My Drive `root`-split, `403 writersCanShare=false` stream fallback, 750GB daily cap pause/resume, `sourceRes.body` post-`pipeThrough` cancel, non-interactive share revocation); `rebalance`, `share`, `crossAccountCopy`, `operations*`, and `trash` (copy MD5/size verification, `share.ts` SQLite-before-`anyone:reader` rollback, `recoverOrphanedTransferJobsOnStartup` including `kind = 'upload'` and `transfer_job_shares`, concurrent `operationsMove`/`operationsCopy` TOCTOU, `trash.ts` double-displaced `.trashed-*` restore and file-vs-folder collision).
- **`S2-8` Runtime observability.** `getDriveDebugState()` plugged into `S1-7` `GET /api/debug/state`, bounded retry/error ring buffer in `errors.ts`, `pending_drive_sync` in `getOutboxStatusSummary`, HTTP status + Drive `reason` in outbox `last_error`, and persisted `lastSyncError` when `syncState = 'error'`.

### Web client, demo engine, and frontend audit (`S3-1` through `S3-5`)

Split fast Node contract/unit checks (`npm run test:client`) from two-mode Playwright browser E2E (`npm run test:e2e:web`).

| Playwright mode | Server and data source | What it verifies |
| --- | --- | --- |
| **Mode A (Demo)** | `dist/demo` served by `vite preview`, deterministic IndexedDB Hocchan Union seed + reset | Virtualized `FileTable` flat DOM count and 36/44/64px row heights; marquee drag-select + auto-scroll; keyboard nav and modal shortcut silencing; internal/external drag-drop; `<dialog>` WAAPI close (`data-closing`), `isLocked` reopen, focus restore, `prefers-reduced-motion`; `UploadDrawer`, `MoveConflictModal`, `ExternalChangesDrawer`, `ShareModal`; WCAG AAA 7:1 contrast (light/dark, zero gold text on light), `axe-core`, `pointer-events: none` grain, unclipped `ActionPortal`, `GhostWorkspaceBackdrop` computed geometry parity |
| **Mode B (Live)** | `dist/` served by Split 1's `startTsubasaServer({ port: 0, hostname: '127.0.0.1', skipBackgroundStartup: true })` + temp `TSUBASA_HOME` + Split 2 Fake Drive | Two-tab `useTabLock` (`TabBlockedModal`, 409 heartbeat preemption, `?auth=success` `AUTH_COMPLETED` broadcast + URL strip); real wire protocols bypassed in demo mode (raw XHR `/api/files/upload` progress/abort/retry, single and archive download tickets, NDJSON `/api/sync/rebalance/batch/stream` under `compress()`); mocked `window.tsubasaDesktop` (`isElectron`, `isElevated` banner, theme sync) vs browser fallback |

- **`S3-1` Build and demo-isolation gates.** Extend `stripDemoModulePlugin` (`vite.config.ts:30-67`) to intercept `@/client/demo/*` aliases and any `src/client/demo/` subpath. Post-build scanner fails `build:web` if `dist/assets/*.js` contains `tsubasa-demo-v1`, `createDemoFetch`, `DEMO_ROSTER`, or `HOCCHAN_SNAPSHOT_FILES`; verifies `dist/demo/index.html` rewrote `'tsubasa-demo-theme-choice'` and stripped `/favicon*` and font preloads; verifies `index.html` boot colors match `tokens.stylex.ts` and `theme.ts`.
- **`S3-2` Demo-vs-server route and payload contract test.** Fast Node test scanning all `/api/...` routes invoked by `src/client/` against `createDemoFetch()` (zero `404 Unhandled demo endpoint`) and comparing HTTP status codes and top-level JSON/NDJSON shapes against Split 1's `createApp().request()`.
- **`S3-3` Pure-logic Node unit tests (zero DOM mocking).** `queryCache.ts` (`dedupeInFlight` ref-counted abort, LRU eviction), `uploadQueueModel.ts` (`computeFolderSummaries`, `computeBatchFit` for `replace` vs `keep_both`), `workspaceHelpers.ts` (`applyMoveResultsToClipboard`), `virtualPath.ts` (`canDropInternalItemsToPath`, `filterMovableItemsToPath`), and `useSyncAndRebalance.ts` (`readNdjsonEvents`, `applyMoveProgressEvent` on chunk splits, malformed lines, duplicates, and truncated streams).
- **`S3-4` Two-mode Playwright browser E2E.** Mode A + Mode B above with `axe-core` critical/serious assertions; every test fails immediately on uncaught `pageerror`, unexpected `console.error`, or unexpected HTTP `>= 500`.
- **`S3-5` Client debugging hooks and automated `.agents/frontend-audit/` capture.** React `ErrorBoundary` in `main.tsx`, dev/test `window.__tsubasaDebug` inspector/reset hook (eliminating Playwright sleeps), and `scripts/capture-frontend-audit.mjs` rendering `1366x768` (`--desktop-16x9`) and `390x844` (`--mobile`) light/dark views into `.agents/frontend-audit/<SurfaceName>/`.

### CLI and extensions (`S4-1` through `S4-5`)

Run compiled `node dist/cli/index.js` as primary target after `npm run build:cli` (`npm run test:cli`), plus a targeted parity pass via `tsx src/cli/index.ts`.

```ts
// Example S4-1 strict --json / NDJSON subprocess invariant helper
function assertJsonCliContract(stdout: string, stderr: string, exitCode: number) {
  const stderrLines = stderr.trim() ? stderr.trim().split(/\r?\n/) : [];
  for (const line of stderrLines) JSON.parse(line); // every stderr line must be NDJSON or error envelope
  if (exitCode === 0) {
    const doc = JSON.parse(stdout); // stdout must be exactly one JSON document, zero stray log lines
    if (doc === null || typeof doc !== 'object' || doc.ok === false) throw new Error('Unexpected JSON stdout payload');
  } else {
    const last = JSON.parse(stderrLines.at(-1) ?? '{}');
    if (last.ok !== false || last.error?.exitCode !== exitCode) throw new Error('Mismatched error envelope');
  }
}
```

- **`S4-1` Isolated CLI subprocess runner and compiled-vs-dev parity.** Strip inherited `TSUBASA_*` and `PORT` env vars by default, pass isolated temp `TSUBASA_HOME` (and `TSUBASA_DRIVE_ENDPOINT`/`TSUBASA_DRIVE_RETRY_SCALE` only when configured), and assert strict `--json` stdout (single JSON document, even on fresh `--local` DB init) and NDJSON-only stderr on every JSON run.
- **`S4-2` Transport auto-discovery, writer lock, and outbox drain.** Ephemeral Split 1 server + `writer.lock` `dbFingerprint` match routing HTTP vs mismatched default-port fallback to `--local`; explicit `--server <dead>` / `TSUBASA_API_URL` exiting `5` (`SERVER_UNREACHABLE`) without opening SQLite; `--server` + `--local` exiting `2`; `audit --local` not colliding with global `--local`; live holder causing `WRITER_LOCK_HELD` (exit `4`), TOCTOU `/api/health` re-probe forwarding HTTP, `SIGINT`/`SIGTERM` lock release, stale-lock recovery; `--local` outbox wait vs `--no-wait-outbox` vs structured NDJSON `outbox_drain_warning` on timeout/dead rows.
- **`S4-3` `tsubasa ext` zero-DB/zero-lock isolation and fixture runners.** Temp `TSUBASA_HOME/extensions/` fixtures (`node`, `python` gated on Python 3, `exec`, and invalid manifests: `../` escape, external symlink, dangling external symlink, reserved `list`, missing `entry`, directory `entry`, `minSchemaVersion > 1`). Hold `writer.lock` with no `tsubasa.db`, run `tsubasa ext <node-fixture> --flag --json --help`, assert exit `0`, zero `tsubasa.db` created, verbatim argv forwarding, exact `TSUBASA_*` env contract (`TSUBASA_API_URL` unset in `local`, set in `http`), compiled callback `node "$TSUBASA_CLI_BIN" export --format jsonl`, child exit passthrough, and `SIGINT` (`130`) / `SIGTERM` (`143`) forwarding.
- **`S4-4` Resumable transfer protocol and `jobWaiter`.** Against Split 1 server + Split 2 Fake Drive: fast (`<= 5 MiB`) vs chunked (`> 5 MiB`) upload, `UPLOAD_SESSION_EXPIRED` `/probe` + prefix MD5 rehash + completion, `LOCAL_FILE_CHANGED` (exit `4`), stdin `-` `--size` match/short/overflow fail-fast; `.part` + `.part.meta.json` 206 resume with `Content-Range` start validation, 200 truncate-to-0 fallback, 0-byte no-Range, corrupt `.part` MD5 auto-recovery, single-folder `localLooksLikeDir`, stdout `-` verification, `--progress-interval 0` vs default NDJSON events; `jobWaiter` HTTP polling events, non-zero exits on `failed`, `paused` (`DAILY_TRANSFER_CAP` -> exit `3`), `cancelled` (exit `4`), and `account move-pool --evacuate` parity.
- **`S4-5` Automation contract, export, redaction, non-TTY guards, Windows paths, and help schema.** `tsubasa export` JSON/JSONL/CSV parity across HTTP and `--local`, `--fields` preserving `_type` and `null`-filling missing keys, RFC 4180 CSV escaping, `--trashed`, default email masking vs `--show-emails`; non-TTY (`stdin: 'ignore'`) `--yes` matrix across all 6 destructive commands (`rm --permanent`, `trash purge`, `pool delete`, `account remove`, `outbox drop`, `share clear`: exit `2` without `--yes`, succeeds with `--dry-run`, executes with `--yes`); exit-code `0..6` live matrix; raw email redaction across stdout/stderr/human/error output; Windows local vs remote paths (`C:\data\file.bin`, `C:/data/file.bin`, `archive:/path`, rejecting `C:foo.js` and `C:\foo.js`); and `CLI_HELP_SCHEMA.commands` 1:1 parity with `COMMAND_HANDLERS` plus `--help --json`.

### Desktop, site, and build (`S5-1` through `S5-6`)

Split fast Tier 1 Node/build checks (`npm run test:desktop-build`) from Tier 2 live Electron and site Playwright smoke (`npm run test:e2e:desktop`, `npm run test:e2e:site`).

```powershell
# Example S5-5 isolated Electron smoke launch (safe even while user runs Tsubasa~ Cloud in tray)
$env:TSUBASA_HOME = "$env:TEMP\tsubasa-smoke-home"
$env:TSUBASA_ELECTRON_USER_DATA = "$env:TEMP\tsubasa-smoke-userdata"
$env:TSUBASA_NO_ERROR_DIALOG = "1"
npx electron dist/electron/main.js --remote-debugging-port=9222
```

- **`S5-1` `src/electron/paths.ts` unit suite.** `resolveElectronHomeDir` precedence (`TSUBASA_HOME`, `!isPackaged`, portable markers `.portable`/`data`/`.oauths` vs `userDataPath`), `readDesktopPrefs`/`writeDesktopPrefs` roundtrip and corrupt JSON fallback, and `resolveShellBackgroundColor`.
- **`S5-2` `src/electron/serverHost.ts` integration suite.** Ephemeral loopback stub + compiled `dist/server/index.js` in temp `TSUBASA_HOME`: matching `dbFingerprint` attach, `TSUBASA_DB_PATH` match, occupied-port fallback, `TSUBASA_RENDERER_URL` and Vite-vs-static fallback, mid-session spawned-server crash detection, and `tsubasa-server-ready`/`tsubasa-auth-completed`/`tsubasa-server-shutdown` IPC roundtrips verifying `writer.lock` cleanup.
- **`S5-3` Script contract checks.** `scripts/start.mjs` exiting `1` on missing build artifacts and exiting cleanly in `< 5s` on `SIGINT` with `writer.lock` released; `injectPortableMarkerIntoZip` unit test on temp `.zip`; every path in `CHROME_SOURCE_FILES` and `BACKDROP_FILE` (`scripts/sync-demo.mjs:93-105`) verified on disk.
- **`S5-4` Multi-tsconfig, `.cjs` preload, packaging-input, and site build check.** Typecheck all 6 tsconfigs (`tsconfig.json`, `tsconfig.server.json`, `tsconfig.cli.json`, `tsconfig.electron.json`, `tsconfig.electron.preload.json`, `site/tsconfig.json`); run `build:electron` and verify `dist/electron/{main.js,preload.cjs,trayPreload.cjs}` exist, `preload.js`/`trayPreload.js` are absent, and `.cjs` files parse as CommonJS; verify all `electron-builder.yml:16-24` inputs exist (`dist/electron/main.js`, `dist/cli/index.js`, `dist/server/index.js`, `dist/index.html`, `build/icon.{ico,png}`); build `site/` with custom `VITE_SITE_ORIGIN` (including subpath) verifying zero `%VITE_SITE_ORIGIN%` tokens in `site/dist/{index.html,data-policy/index.html,robots.txt,sitemap.xml}`, `site/dist/demo/index.html` exists after `sync:demo`, CSS assets resolve under subpath, and `vite preview` returns 200 on `/data-policy` and 302 on `/demo` -> `/demo/`.
- **`S5-5` Isolated Electron smoke runner.** Using `TSUBASA_ELECTRON_USER_DATA`, `TSUBASA_NO_ERROR_DIALOG=1`, and `--remote-debugging-port` against temp `TSUBASA_HOME`: assert `window.tsubasaDesktop.isElectron === true` inside `BaseWindow`'s `WebContentsView`, IPC roundtrips (`setTitle`, `getThemeChoice`/`setThemeChoice` to `desktop-prefs.json`, `isElevated`, `onAuthCompleted`), `electron` lease preempting `browser` on `/api/instance/claim`, `TrayMenuController` loading `trayPreload.cjs` (`tsubasa:tray-state`, `tsubasa:tray-action`), and clean `before-quit` teardown leaving zero orphaned Node server or `writer.lock`.
- **`S5-6` Site preview + synced demo Playwright smoke.** Load `site` preview with synced `demo/`, assert iframe posts `tsubasa:demo-ready` and unmounts `[data-demo-cover]` before the 250ms fallback, toggling site theme posts `tsubasa:site-theme-sync` and updates iframe theme, and `grain-masked grain-masked-none` suppresses double grain.

> [!WARNING]
> Attached-mode OAuth completion (`Split 1` + `Split 5` open cross-split bug): when Electron attaches to an existing standalone backend (`mode: 'attached'`), the external browser tab is blocked by Electron's `electron` lease priority and cannot reach Electron via `BroadcastChannel`. Fixing this requires either a lightweight server event/poll channel (such as an auth-completion counter on `/api/instance/heartbeat` or SSE) so attached Electron windows receive `tsubasa:auth-completed` without relying on child-process IPC.

## 5. Strict value filter (what to explicitly reject)

Future agents must reject the `[Dropped]` categories below across all 5 splits. Every rejected category either duplicates TypeScript, bypasses the real failure mode, or breaks on harmless copy/style edits.

| Split | Explicitly `[Dropped]` test category | Why it is rejected |
| --- | --- | --- |
| Split 1 | Mocking `better-sqlite3` or Drizzle queries | Hides real SQLite FK enforcement, unique indexes, WAL locking, and query-plan bugs |
| Split 1 | Constant arithmetic tests on `src/shared/storageLimits.ts` | Restates literal definitions (`512 * 1024 * 1024`, `14.5 * 1024 ** 3`) without catching logic bugs |
| Split 1 | Type-redundant `hono/validator` field checks | TypeScript and `AppType` already enforce payload types where no state or security boundary exists |
| Split 1 | Exact error-prose or full-JSON response snapshots | Breaks on copy tweaks while missing real invariant regressions |
| Split 1 | Exhaustive Unicode diacritic sweeps on `poolSlug.ts` | Over-tests string normalization; keep only reserved names, numeric rejection, 63-char cap, and uniqueness |
| Split 2 | Shallow `drive_v3.Drive` SDK object mocks | Bypasses all 14 raw `fetch()` paths (multipart, `Location`/`308`/`Content-Range`, Web Streams, Range) and cannot cross process boundaries |
| Split 2 | `tsconfig.server.json`-redundant interface or enum tests | Duplicates compiler checks |
| Split 2 | Implementation-mirroring helper tests (`formatBytes`, trivial `normalizeMd5`, static error strings) | Tests code restatements rather than Drive protocol behavior |
| Split 3 | Static StyleX style-object or generated class-name assertions | Tests build internals rather than rendered contrast, geometry, or pointer behavior |
| Split 3 | Full-DOM or React component-tree snapshots | Brittle on refactors and blind to layout clipping, contrast, and z-index/backdrop bugs |
| Split 3 | Shallow hook-mock unit tests | Confirms mocked return values instead of real cache, race, or DOM contracts |
| Split 3 | Client-side RPC type assertions | Already enforced by `tsc` via `hc<AppType>` |
| Split 4 | Formatting arithmetic tests (`formatBytes`, `formatDuration`, `renderTable`) | Low signal and duplicates implementation formulas |
| Split 4 | Trivial flag-typo or static human help-text snapshots | High churn; use structural `CLI_HELP_SCHEMA` parity (`S4-5`) instead |
| Split 4 | `tsconfig.cli.json`-redundant type assertions | Duplicates compiler checks |
| Split 4 | Mocking `fetch` inside individual CLI command handlers | Real local HTTP + temp SQLite + Fake Drive exercises the full transport, lock, and stream protocol |
| Split 5 | Static pixel or color snapshots on `windowRim.ts` and `trayMenu.ts` | Brittle across OS themes and DPI without verifying IPC or geometry invariants |
| Split 5 | Full NSIS installer/uninstaller execution in routine CI | Slow, invasive on host registry/filesystem; verify packaging inputs and ZIP marker in Tier 1 (`S5-3`, `S5-4`) |
| Split 5 | Assertions duplicating `tsconfig.electron.json` or `site/tsconfig.json` | Duplicates compiler checks |

## 6. Phased execution roadmap and Stage 3 coverage ledger

The roadmap splits implementation into 3 phases of disjoint execution units so `/orchestrate` can run Phase 1 (6 parallel units) and Phase 2 (3 parallel units) without two agents editing the same file. In the master refactor plan ([../README.md](../README.md)), whole-app decoupling (`U2-D1`..`U2-D5`) slots ahead of this report's E2E smoke phase (`U2-A`..`U2-C` run as master Phase 3 `U3-A`..`U3-C`).

```mermaid
flowchart LR
    U0A["U0-A: Server Core Seams and Debug Endpoint (S1-1, S1-7)"]
    U0B["U0-B: Drive Seams, Debug State, and Fake Drive (S2-1, S2-8)"]

    U1A["U1-A: Server Core Suites and Fixes (S1-2..S1-6)"]
    U1B["U1-B: Drive Outbox, Sync, and Detector (S2-2..S2-4)"]
    U1C["U1-C: Drive Upload, ZIP64, and Jobs (S2-5..S2-7)"]
    U1D["U1-D: CLI and Extensions Subprocess Suites (S4-1..S4-5)"]
    U1E["U1-E: Client Build, Demo Parity, Unit, and Audit (S3-1..S3-3, S3-5)"]
    U1F["U1-F: Desktop Tier 1, Scripts, and Site Build (S5-1..S5-4)"]

    U2A["U2-A: Web Playwright Mode A and Mode B (S3-4)"]
    U2B["U2-B: Electron Isolated CDP Smoke (S5-5)"]
    U2C["U2-C: Site Preview and Demo Iframe Smoke (S5-6)"]

    U0A --> U0B
    U0B --> U1A
    U0B --> U1B
    U0B --> U1C
    U0B --> U1D
    U0A --> U1E
    U0A --> U1F

    U1A --> U2A
    U1B --> U2A
    U1C --> U2A
    U1E --> U2A
    U1A --> U2B
    U1F --> U2B
    U1E --> U2C
    U1F --> U2C
```

> [!TIP]
> `U0-A` runs first solely to install shared dev dependencies (`@playwright/test`, `@axe-core/playwright`, `yauzl`) and wire `package.json` test scripts and `playwright.config.ts` once. After `U0-B` lands the shared Fake Drive server, all 6 units in Phase 1 (`U1-A` through `U1-F`) have completely disjoint file scopes and can execute in parallel.

### Execution unit plan

| Unit | Phase / Dependencies | Exclusive file scope | Mapped specs | Verification commands |
| --- | --- | --- | --- | --- |
| `U0-A` | Phase 0 (none) | `package.json`, `playwright.config.ts`, `src/server/{index,app,lock}.ts`, `src/server/db/{init,index}.ts`, `src/server/routes/{instance,shared,debug}.ts`, `test/helpers/serverTestEnv.ts` | `S1-1`, `S1-7` | `npx tsc --noEmit -p tsconfig.server.json` ; `npx tsx --test test/helpers/serverTestEnv.test.ts` |
| `U0-B` | Phase 0 (`U0-A`) | `src/server/routes/debug.ts`, `src/server/drive/{endpoint,debugState,errors,client,auth,sourceAuth,transfer,resumableUpload,downloadArchive,importDrive,outbox,outboxQueue,jobHelpers,detectorScan,sync,delta,poolSync,rebalance,operationsDb,mirror,discrepancyCache,remoteTree,backgroundJobs,accountEvacuate,crossPoolMove,sharePlanner}.ts`, `test/helpers/fakeDriveServer.ts` | `S2-1`, `S2-8` | `npx tsc --noEmit -p tsconfig.server.json` ; `npx tsx --test test/helpers/fakeDriveServer.test.ts` |
| `U1-A` | Phase 1 (`U0-B`, parallel with `U1-B..U1-F`) | `src/server/{app,lock,virtualPath}.ts`, `src/server/db/{init,index}.ts`, `src/server/storage/{quota,placement,uploadPlan,export}.ts`, `src/server/routes/{files,folders,pools,accounts,rebalance,storage,sync}.ts`, `test/server-core/*.test.ts` | `S1-2`, `S1-3`, `S1-4`, `S1-5`, `S1-6` | `npm run test:server-core` |
| `U1-B` | Phase 1 (`U0-B`, parallel with `U1-A,C..F`) | `src/server/drive/{outboxQueue,outboxExecutors,outbox,delta,sync,mirror,detectorConflicts,detectorScan}.ts`, `test/drive/{outbox,sync-delta-mirror,discrepancies}.test.ts` | `S2-2`, `S2-3`, `S2-4` | `npx tsx --test test/drive/outbox.test.ts test/drive/sync-delta-mirror.test.ts test/drive/discrepancies.test.ts` |
| `U1-C` | Phase 1 (`U0-B`, parallel with `U1-A,B,D..F`) | `src/server/drive/{resumableUpload,transfer,downloadArchive,zipStream,accountEvacuate,crossPoolMove,importDrive,rebalance,share,crossAccountCopy,operations,operationsMove,operationsCopy,trash}.ts`, `test/drive/{resumable-upload,zip64-archive,persisted-jobs}.test.ts` | `S2-5`, `S2-6`, `S2-7` | `npx tsx --test test/drive/resumable-upload.test.ts test/drive/zip64-archive.test.ts test/drive/persisted-jobs.test.ts` |
| `U1-D` | Phase 1 (`U0-B`, parallel with `U1-A..C,E,F`) | `src/cli/{context,transport}.ts`, `src/cli/lib/{errors,extensions,jobWaiter,chunks}.ts`, `src/cli/commands/{ops,upload,download,accounts,auth}.ts`, `test/cli/*.test.ts` | `S4-1`, `S4-2`, `S4-3`, `S4-4`, `S4-5` | `npm run build:cli` ; `npm run test:cli` |
| `U1-E` | Phase 1 (`U0-A`, parallel with `U1-A..D,F`) | `vite.config.ts`, `src/client/main.tsx`, `src/client/App.tsx`, `src/client/vite-env.d.ts`, `src/client/utils/queryCache.ts`, `src/client/utils/useTabLock.ts`, `scripts/capture-frontend-audit.mjs`, `test/client/*.test.ts` | `S3-1`, `S3-2`, `S3-3`, `S3-5` | `npm run build:web` ; `npm run build:demo` ; `npm run test:client` |
| `U1-F` | Phase 1 (`U0-A`, parallel with `U1-A..E`) | `src/electron/{main,serverHost,trayMenu}.ts`, `scripts/package-win.mjs`, `site/src/global.css`, `test/desktop/*.test.ts` | `S5-1`, `S5-2`, `S5-3`, `S5-4` | `npm run build:electron` ; `npm run test:desktop-build` |
| `U2-A` | Phase 2 (`U1-A`, `U1-B`, `U1-C`, `U1-E`, parallel with `U2-B,C`) | `test/e2e/web-demo.spec.ts`, `test/e2e/web-live.spec.ts` | `S3-4` | `npx playwright test test/e2e/web-demo.spec.ts test/e2e/web-live.spec.ts` |
| `U2-B` | Phase 2 (`U1-A`, `U1-F`, parallel with `U2-A,C`) | `test/e2e/electron-smoke.spec.ts` | `S5-5` | `npx playwright test test/e2e/electron-smoke.spec.ts` |
| `U2-C` | Phase 2 (`U1-E`, `U1-F`, parallel with `U2-A,B`) | `test/e2e/site-demo.spec.ts` | `S5-6` | `npm run sync:demo` ; `npx playwright test test/e2e/site-demo.spec.ts` |

### Complete Stage 3 coverage ledger

Every agreed spec (`S1-1..S5-6`) and every verified finding from all 5 split audits is mapped below for 100% traceability.

| Spec ID | Split | Agreed scope and mapped Stage 3 findings | Execution unit |
| --- | --- | --- | --- |
| `S1-1` | Split 1 | Process-isolated runner, `resetServerCoreStateForTests()`, `dotenv/config` into `runStandalone()`, `skipBackgroundStartup`, `CURRENT_SCHEMA_VERSION` export, cached `/api/health` `journalMode` (Blockers 1, 2; `/api/health` stall; unshared schema version) | `U0-A` |
| `S1-2` | Split 1 | Drizzle vs `init.ts` DDL parity (`pools.slug` drift), SQLite WAL/FK/busy pragmas, pre-v6 migration fixtures (Share Pool `1_000_000` rewrite & collision, slug backfill, idempotency), `renameAccountInDb()` merge/FK rollback | `U1-A` |
| `S1-3` | Split 1 | Two-process `acquireWriterLock()` race, `probe`/`clock` seam (500ms retry vs 1s/5s grace, `release()` null-read unlink, same-ms `updateMetadata()`, Windows 4s timeout, POSIX PID reuse), `paths.ts` precedence/`TSUBASA_DB_PATH`/symlinks/fingerprint | `U1-A` |
| `S1-4` | Split 1 | Clock-injected quota & placement: 512MB reserve, 14.5GB ceiling, `isOverCeiling` parity, rolling 24h boundary & `overviewCache` countdown/invalidation, `/.tsubasa` breakdown vs audit `driftBytes`, ancestor affinity/branch splitting/tie-breaking/`reserveAccountCapacity`, `planDryRunUpload` `replacedBytes` & duplicate paths | `U1-A` |
| `S1-5` | Split 1 | Tier 1 `createApp().request()`: `normalizeVirtualPath` trailing-slash/traversal matrix across routes & zero-byte download, `compileGlobRegex` `**` glob, Share Pool 403s, ETag/304 & `If-None-Match` list/`*`, `/api/instance/*`, transactional `/api/pools` & `/api/folders`, `/api/accounts/:id/quota/refresh` null guard, `/api/export` JSON/JSONL & `redact.ts`, `/api/sync/{audit/local,outbox}`, `/api/jobs` | `U1-A` |
| `S1-6` | Split 1 | Tier 2 live `startTsubasaServer`: `Accept-Encoding: gzip` on `compress()` over JSONL export, rebalance NDJSON, Range 200/206/416 & download tickets; client abort teardown; static SPA/assets/traversal; `EADDRINUSE` fallback, `writer.lock` port, server IPC (`ready`, `auth-completed`, `shutdown`) | `U1-A` |
| `S1-7` | Split 1 | `TSUBASA_DEBUG=1` `GET /api/debug/state` (including Split 2 `getDriveDebugState()`) and HTTP 500 stack trace logging in `mapDomainErrorToResponse` (Blocker 4) | `U0-A` |
| `S2-1` | Split 2 | `TSUBASA_DRIVE_ENDPOINT` (3 SDK, 6 OAuth, `verifyDesktopAppClientId`, 8 raw `fetch` base URLs), `TSUBASA_DRIVE_RETRY_SCALE`, `AbortSignal` in `withDriveRetry`, `resetDriveRuntimeStateForTests()` (19 stateful modules + 6 cached `sqlite.prepare` files), stateful loopback Fake Drive + OAuth HTTP server + `/_control/*` | `U0-B` |
| `S2-2` | Split 2 | Outbox suite: Findings #1 (overlap/leapfrog/`'/'` blocking), #2 (batch 404 dead-lettering), #3 (non-idempotent `addParents`/`removeParents`), #4 (401/`invalid_grant` sync error, 60s `drainOutboxForAccount` hang, `pending_drive_sync` drain) | `U1-B` |
| `S2-3` | Split 2 | Sync/delta/mirror suite: Findings #5 (external folder rename stale descendants), #6 (outbox suppression dropping external edits), #7 (false-orphan `appProperties` wipe), #8 (cold vs delta unstamped & split commit), #9 (`mirror.ts` stale-ID eviction & generation-bump duplicate folders), `changes.list` 410 fallback | `U1-B` |
| `S2-4` | Split 2 | Discrepancy suite: 5-bucket classification & tie-breaking, Findings #10 (Drive-before-SQLite split-brain on `replace_existing` and `keep_both`), #11 (30s cache expiry sibling miss, `missingRemote` false positive, stale parent eject), `pending_drive_sync` lifecycle | `U1-B` |
| `S2-5` | Split 2 | Resumable upload & transfer suite: multipart vs chunked MD5, Findings #12 (`308` missing `Range` offset), #13 (poisoned MD5 hasher on retry), #14 (`chunkBudgetWaiters` abort deadlock), #15 (probe/cancel serialization, 200 OK checks, restart byte double-count, shared `inFlightUploadPaths`, transactional `reject`, orphan leak), #16 (Range & multi-range download) | `U1-C` |
| `S2-6` | Split 2 | ZIP64 & archive suite: real extractor CRC32/UTF-8/sanitization, synthetic >4 GiB APPNOTE 4.5.3 `Content-Length` parity, Finding #16 (mid-stream size drift, archive 403 `rateLimitExceeded` body parse, `AbortSignal` cancel during `withDriveRetry`) | `U1-C` |
| `S2-7` | Split 2 | Persisted jobs & file ops suite: Findings #17 (post-commit source-delete crash window), #18 (pre-commit crash duplicate window), #19 (TOCTOU capacity, rebalance/copy MD5/size, conflict-mode overwrites & duplicate `finalDestPath`), #20 (temp permission leak, Share Pool rollback, active-worker share revoke, `kind = 'upload'` startup recovery, `pipeThrough` cancel, non-global `.trashed-*`, `operations*` transactions) | `U1-C` |
| `S2-8` | Split 2 | Drive observability: `getDriveDebugState()` mounted in `S1-7`, `errors.ts` structured retry ring buffer, `pending_drive_sync` in `getOutboxStatusSummary`, HTTP status + Drive `reason` in outbox `last_error`, persisted `lastSyncError` | `U0-B` |
| `S3-1` | Split 3 | Hardened `stripDemoModulePlugin` (`@/client/demo/*` and subpaths), post-build `dist/assets/*.js` demo marker scan, `dist/demo/index.html` theme-key & preload strip check, `index.html` vs `tokens.stylex.ts`/`theme.ts` boot color parity | `U1-E` |
| `S3-2` | Split 3 | Node contract test comparing all client `/api/*` routes through `createDemoFetch()` against Split 1's `createApp().request()` (catches untyped `demo/transport.ts` 404 and payload drift) | `U1-E` |
| `S3-3` | Split 3 | Pure-logic Node unit tests: `queryCache.ts` (`dedupeInFlight`, LRU), `uploadQueueModel.ts` (`computeFolderSummaries`, `computeBatchFit`), `workspaceHelpers.ts` (`applyMoveResultsToClipboard`), `virtualPath.ts` (`canDropInternalItemsToPath`, `filterMovableItemsToPath`), `useSyncAndRebalance.ts` (`readNdjsonEvents`, `applyMoveProgressEvent`) | `U1-E` |
| `S3-4` | Split 3 | Two-mode Playwright E2E + `axe-core`: Mode A (virtualized `FileTable` 36/44/64px, marquee, keyboard/modal silencing, drag-drop, `<dialog>` WAAPI/`isLocked`/focus, drawers/modals, WCAG AAA 7:1 contrast, `GhostWorkspaceBackdrop` parity) and Mode B (multi-tab `useTabLock` 409 & OAuth, raw XHR upload, download tickets, NDJSON rebalance under `compress()`, mocked `window.tsubasaDesktop`) | `U2-A` |
| `S3-5` | Split 3 | React `ErrorBoundary` in `main.tsx`, dev/test `window.__tsubasaDebug` inspector & reset hook, automated `scripts/capture-frontend-audit.mjs` for `.agents/frontend-audit/` | `U1-E` |
| `S4-1` | Split 4 | Isolated subprocess runner (`dist/cli/index.js` + `tsx src/cli/index.ts` parity), stripped `TSUBASA_*`/`PORT`, strict `--json` single-doc stdout and NDJSON-only stderr (Fixes #2, #16 plain-text stderr) | `U1-D` |
| `S4-2` | Split 4 | Transport auto-discovery & `dbFingerprint`, explicit `--server` exit 5 & flag conflicts, `audit --local` collision (#1), `CURRENT_SCHEMA_VERSION` & `migrationLock` (#3), `WRITER_LOCK_HELD` / TOCTOU re-probe / `SIGINT`+`SIGTERM` cleanup (#4), outbox wait/`--no-wait-outbox`/NDJSON `outbox_drain_warning` (#2) | `U1-D` |
| `S4-3` | Split 4 | `tsubasa ext` zero-DB/zero-lock proof, `node`/`python` (Python 3 check, #8)/`exec` fixtures, invalid manifests (`list` #6, missing/dangling-symlink/directory entry #7, `../`, `minSchemaVersion`), structured spawn `details` (#9), compiled callback & signal forwarding | `U1-D` |
| `S4-4` | Split 4 | Resumable upload/download & `jobWaiter` against Fake Drive: multipart vs chunked, `UPLOAD_SESSION_EXPIRED`, `LOCAL_FILE_CHANGED`, stdin overflow fail-fast (#10), zero-copy `Uint8Array` view (#11), `.part` 206 `Content-Range` check (#12), 200/0-byte/corrupt MD5 recovery, single-folder `localLooksLikeDir` (#13), `account move-pool --evacuate` `jobWaiter` parity (#14), structured error classification (#15) | `U1-D` |
| `S4-5` | Split 4 | `tsubasa export` JSON/JSONL/CSV/`--fields`/`--trashed`/redaction, non-TTY `--yes` matrix (6 destructive commands), exit-code `0..6` & unified HTTP error parser (#5, #15), full email redaction (#16), Windows path boundaries, `CLI_HELP_SCHEMA` parity | `U1-D` |
| `S5-1` | Split 5 | `src/electron/paths.ts` unit suite (`resolveElectronHomeDir`, `readDesktopPrefs`/`writeDesktopPrefs`, `resolveShellBackgroundColor`, Finding #7) | `U1-F` |
| `S5-2` | Split 5 | `src/electron/serverHost.ts` integration suite (attach `dbFingerprint`, `TSUBASA_DB_PATH` fix #4, 350ms probe & Vite fallback #4, mid-session server crash detection #2, IPC roundtrips & lock cleanup, attached-mode OAuth gap #1) | `U1-F` |
| `S5-3` | Split 5 | Script contract checks: `scripts/start.mjs` missing build & `< 5s` `SIGINT` IPC lock release (#10), `scripts/package-win.mjs` `injectPortableMarkerIntoZip` & `taskkill /PID /T /F` fix (#9), `scripts/sync-demo.mjs` `CHROME_SOURCE_FILES`/`BACKDROP_FILE` existence (#11) | `U1-F` |
| `S5-4` | Split 5 | 6-tsconfig typecheck, `build:electron` `.cjs` preload check (#6, #8), `electron-builder.yml` required inputs (#8), `site/` `VITE_SITE_ORIGIN` + subpath CSS fix (#12) + `sync:demo` check (#11) + `/data-policy` 200 & `/demo` 302 preview | `U1-F` |
| `S5-5` | Split 5 | Isolated Electron smoke (`TSUBASA_ELECTRON_USER_DATA`, `TSUBASA_NO_ERROR_DIALOG=1`, `--remote-debugging-port`, #3, #5): `window.tsubasaDesktop.isElectron` under sandbox (#6), IPC roundtrips (#1, #6), `electron` lease preemption, `TrayMenuController` & `trayPreload.cjs` (#7), clean `before-quit` teardown (#3) | `U2-B` |
| `S5-6` | Split 5 | Site preview + synced demo Playwright smoke: `tsubasa:demo-ready` & `< 250ms` `[data-demo-cover]` unmount, `tsubasa:site-theme-sync` theme toggle, and `grain-masked grain-masked-none` double-grain suppression (#13) | `U2-C` |
