# Split 1 audit: server-core

Status: `[Agreed]` between `s1-state` (Peer A, state, concurrency, and storage) and `plan-1` (Peer B, test infrastructure, observability, and contracts).

Scope: `src/server/db/` (3 files), `src/server/storage/` (7 files), `src/server/routes/` (14 files), `src/server/{app,index,lock,paths,ports,virtualPath}.ts` (6 files), `src/shared/storageLimits.ts` (1 file), and `drizzle.config.ts`. Total: 32 files.

Current state: `package.json` has zero test scripts, zero test dependencies, and zero `*.test.*` files under `src/`. Agents working on `server-core` rely on `tsc --noEmit` and manual ad-hoc runs, which miss SQLite DDL drift, lock races, path bugs, rolling-window edge cases, and HTTP streaming failures.

## Testability and isolation blockers

1. **Import-time SQLite and module singletons (`src/server/db/index.ts:9-29,32-33,129-136`, `src/server/storage/quota.ts:294-295`, `src/server/storage/placement.ts:83`, `src/server/routes/instance.ts:15`).**
   Importing `db/index.ts` immediately resolves `dbPath`, computes `dbFingerprint`, creates the parent directory, and opens `sqlite = new Database(dbPath)`. `quota.ts:295` prepares `SELECT total_changes() as c` at module load against that connection. `db/index.ts:129` caches `renameStatements`, `db/index.ts:33` stores `poolRevisions`, `placement.ts:83` holds `inFlightAccountReservations`, and `instance.ts:15` holds `activeInstanceLease`. None of these have a reset or inspection hook.
   In `src/server/index.ts:114-120,147`, `startTsubasaServer()` dynamically imports `./db/index.js`, and `close()` calls `sqlite.close()`. Because Node ESM caches modules, a second `startTsubasaServer()` call in the same process receives the closed `sqlite` handle and throws `The database connection is not open`, even when `options.homeDir` changes.

2. **Unconditional startup side effects (`src/server/index.ts:1,282-302,348`).**
   Top-level `import 'dotenv/config'` leaks the developer's `.env` into any test importing `index.ts`. Inside `startTsubasaServer()`, `hydratePool1Startup()` and `recoverOrphanedTransferJobsOnStartup()` fire without being awaited and cannot be disabled. They race against `close()` and attempt OAuth and Drive calls during local tests.

3. **OS-coupled writer-lock probes (`src/server/lock.ts:47-52,115-208`).**
   `isLockHolderAlive()` spawns synchronous `tasklist` and `powershell.exe` on Windows, or reads `/proc` and spawns `ps` on POSIX, with hardcoded 1s and 5s grace windows and no probe or clock injection seam.

4. **Missing runtime inspection and error stack visibility (`src/server/routes/shared.ts:129`).**
   Agents cannot inspect active `inFlightAccountReservations`, `overviewCache` entries, `poolRevisions`, `activeInstanceLease`, or SQLite `user_version` and WAL size during a live run. In addition, `mapDomainErrorToResponse` (`routes/shared.ts:129`) returns HTTP 500 with `{ error: err.message }` and does not log the stack trace on the server.

## Real bugs and fragile failure modes found in live code

### Virtual paths and glob search

- **Trailing slash preserved and traversal uncollapsed (`src/server/virtualPath.ts:4-10`).**
  The comment promises a leading slash and no trailing slash, yet `path.posix.normalize('/docs/')` returns `'/docs/'`. Because `path.posix.normalize` runs before prepending `'/'`, `normalizeVirtualPath('../../etc')` returns `'/../../etc'`. This breaks downstream callers today:
  - `src/server/storage/export.ts:174,345-349,406-410`: filtering with `--path /docs/` keeps `plan.pathPrefix = '/docs/'`, so `WHERE virtual_path = '/docs/' OR ...` misses the `'/docs'` folder row.
  - `src/server/routes/files.ts:52,58,629,710,741,812`: `GET /api/files?mode=dir&path=/docs/` builds `formatFolderId(poolId, '/docs/')` and returns empty listings; `GET /api/items/stat?path=/docs/` returns 404.
  - `src/server/routes/folders.ts:67-80`: `POST /api/folders` with `virtualPath: '/docs/'` passes `path.posix.basename('/docs/') === 'docs'` and inserts `'/docs/'`, bypassing the unique index against `'/docs'`.
  - `src/server/routes/files.ts:276-298`: the zero-byte download fast path matches `virtual_path = fileId` verbatim without calling `normalizeVirtualPath`.
  - `src/server/db/index.ts:63-69`: `buildDirectoryPrefixBounds('docs')` without a leading slash produces `{ lower: 'docs/', upper: 'docs0' }`, which matches zero indexed rows.
- **`**` glob matching broken (`src/server/routes/files.ts:981-985`).**
  `compileGlobRegex` runs `.replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*')`. The second replace rewrites the `*` produced by the first into `.[^/]*`, so `**` never matches across path separators.

### SQLite schema, migrations, and WAL behavior

- **Live DDL drift between `schema.ts` and `init.ts` (`src/server/db/schema.ts:8` vs `src/server/db/init.ts:22,227`).**
  `schema.ts:8` declares `pools.slug` as `text('slug').notNull()`, while `init.ts:22` creates `slug TEXT` nullable and `init.ts:227` adds a nullable column. `drizzle.config.ts:3` and `init.ts:9` rely solely on comments to keep both files synchronized.
- **Non-atomic multi-step migration (`src/server/db/init.ts:12-393`).**
  `initializeDatabase()` checks `PRAGMA user_version >= 6` (`init.ts:13-16`), then executes DDL, `ALTER TABLE`, legacy Share Pool ID rewrite under `PRAGMA foreign_keys = OFF` (`init.ts:235-332`), default Pool 1 insert, slug and `sort_order` backfill, index creation, and `PRAGMA user_version = 6` as separate operations. If a legacy low-ID Share Pool collides with an existing row at `id = 1_000_000`, `init.ts:327-331` logs a warning and still sets `user_version = 6`, leaving the database split. If a pre-v6 database already has `pools_slug_idx` and a non-share pool holds `'share'`, the backfill transaction hits a unique constraint error.
- **Unshared schema version constant (`src/server/db/init.ts:10`).**
  `CURRENT_SCHEMA_VERSION = 6` is private, so `src/cli/transport.ts:371` hardcodes `userVersion < 6`. Any future schema bump breaks read-only standalone CLI migration checks.
- **Account rename and merge edge cases (`src/server/db/index.ts:155-189`).**
  `renameAccountInDb()` overwrites both `accounts.id` and `accounts.email` with `newId` (`db/index.ts:178`). When `existingWithOld` is absent (`db/index.ts:181-183`), `reassignAccountRows` updates foreign-key child rows to `newId` without checking that `newId` exists in `accounts`, failing FK checks on commit.

### Writer lock races and PID probes

- **Retry budget shorter than grace and recovery timeouts (`src/server/lock.ts:47-50,361,381,494-551`).**
  `MAX_ACQUIRE_ATTEMPTS` (20) times `RETRY_DELAY_MS` (25 ms) equals 500 ms. That is shorter than `PARTIAL_WRITE_GRACE_MS` (1000 ms) and `RECOVER_LOCK_STALE_MS` (5000 ms). A crashed writer leaving a fresh empty lockfile or corrupt `.recover` file causes contenders to exhaust all 20 attempts in 500 ms and throw `WriterLockError(lockPath, null)` before grace expires.
- **Unsafe `release()` unlink on null read (`src/server/lock.ts:465-472`).**
  When `readWriterLock(lockPath)` returns `null` because another process just reaped a stale lock and is mid-write, `if (current && ...)` evaluates false and `release()` calls `fs.unlinkSync(lockPath)`, deleting the new holder's lockfile.
- **Same-millisecond temp collision and non-atomic fallback (`src/server/lock.ts:389-426`).**
  `writeLockPayloadSafely` names its temp file `${lockPath}.${process.pid}.${Date.now()}.tmp`. Two `updateMetadata()` calls in the same millisecond fail `O_EXCL` and fall back to non-atomic `fs.writeFileSync`, exposing truncated JSON to readers.
- **Platform probe gaps (`src/server/lock.ts:115-173,222-253`).**
  On Windows, `isLockHolderAlive` synchronously invokes `tasklist` and `powershell.exe` (2000 ms timeout each), blocking up to 4 seconds; cold PowerShell startup routinely exceeds 2000 ms and fails closed as alive. On POSIX, `isLockHolderAlive` checks only `execName` without process start time, so same-binary `node` PID reuse deadlocks lock acquisition.

### Storage quota math, rolling 24-hour window, placement, and `/.tsubasa`

- **Overview cache countdown staleness and 1 ms boundary mismatch (`src/server/storage/quota.ts:149,175,286-299,389-400,477-482,531-538`).**
  `overviewCache` holds values for up to 30 seconds (`MAX_OVERVIEW_CACHE_TTL_MS`). Within `[cachedAtMs, earliestExpiryMs)`, advancing `nowMs` returns stale `nextResetMs` and `fullResetMs` computed at `cachedAtMs`. The cache also ignores `inFlightAccountReservations`, so `/api/storage` headroom disagrees with `placement.ts` during active uploads. At exact `nowMs === oldestTs + ROLLING_WINDOW_MS`, `earliestExpiryMs` considers the cache expired while `gte(transferLogs.timestamp, nowMs - ROLLING_WINDOW_MS)` (`quota.ts:175`) still includes the expiring row.
- **Non-atomic capacity reservation (`src/server/storage/placement.ts:83-135,446-463,789-856`).**
  `selectPlacementForFile()` and `validateTargetPlacement()` inspect headroom without reserving it; callers invoke `reserveAccountCapacity()` later. Concurrent uploads can select the same account and overshoot the 512 MB reserve or 750 GB daily limit.
- **Nondeterministic tie-breaking and over-ceiling asymmetry (`src/server/storage/placement.ts:144-153,170-172,206-208,285,310-322,821-828` vs `src/server/routes/sync.ts:282-293`).**
  `getEligibleAccounts` has no `ORDER BY`; equal-count affinity ties and equal-headroom best-fit ties depend on scan order. `placement.ts:171` marks `used >= limit` as over-ceiling, whereas `routes/sync.ts:282-293` defines `isOverCeiling` strictly as `used > usableLimit`.
- **Dry-run upload plan `replacedBytes` inflation on partial failure (`src/server/storage/uploadPlan.ts:205-207,223-231,264-357,370-371`).**
  `replacedBytes` accumulates `existing.sizeBytes` before placement runs. When `simulateBatchPlacement` fails and falls back to item-by-item diagnostics, rejected `replace` items still count toward `replacedBytes` and skew `netStorageDeltaBytes`. Duplicate `virtualPath` entries inside one batch are not checked against each other and `decisionQueueByPath.shift()` can mispair sizes.
- **`/.tsubasa` system storage vs audit drift (`src/server/storage/quota.ts:359-383,423-431` vs `src/server/routes/sync.ts:244-248,291`).**
  `getSystemStorageBreakdownSync` counts active files under `/.tsubasa/` via `buildDirectoryPrefixBounds('/.tsubasa')`, and `tsubasaUsedBytes` excludes trashed files (`is_trashed = 0`). Meanwhile `GET /api/sync/audit/local` sums all `files.size_bytes` including trashed files to compute `driftBytes` because trashed Drive files still consume Google Drive quota. Both invariants need explicit verification so future edits do not break either number.

### Route contracts, transactions, ETags, and streaming

- **Global `compress()` across streaming and binary routes (`src/server/app.ts:150-152`, `routes/files.ts:343-346`, `routes/rebalance.ts:156-163`, `routes/storage.ts:232-238`).**
  `app.use('*', compress())` wraps every route, including NDJSON streams and Range downloads. No test currently sends `Accept-Encoding: gzip` over real HTTP to verify incremental NDJSON delivery and intact `Content-Length` and `Content-Range` headers.
- **Non-transactional mutations and missed cache/revision invalidation (`routes/pools.ts:248-297`, `routes/folders.ts:82-114`, `routes/accounts.ts:183-217`, `routes/shared.ts:79-84`).**
  `DELETE /api/pools/:id` runs `LAST_POOL`, account count, file count, and `DELETE` outside a transaction and skips `invalidatePooledStorageOverview(poolId)` and `bumpPoolRevision(poolId)`. `POST /api/folders` checks folder and file collisions outside a transaction before `ensureLocalFolderPath`. `POST /api/accounts/:id/quota/refresh` re-queries the account with an unchecked non-null cast after async `refreshAccountLiveQuota` (`accounts.ts:204-219`), crashing if the account was concurrently removed. `checkPoolEtag` (`routes/shared.ts:79-84`) checks only exact equality on `if-none-match` (ignoring comma lists and `*`), and some mutating paths (`routes/rebalance.ts:59-99`) rely on lower layers for `bumpPoolRevision`.
- **Non-snapshot export and client-disconnect behavior (`storage/export.ts:712-778`, `routes/storage.ts:202-239`, `routes/rebalance.ts:119-168`).**
  `iterateExportJsonl` and `buildCanonicalExport` read entities across separate queries without a snapshot transaction, allowing torn exports under concurrent writes. In `POST /api/sync/rebalance/batch/stream`, client disconnect sets `streamClosed = true` without aborting `executePreparedRebalanceBatch`, and unexpected exceptions log to stderr without emitting an error event.
- **Synchronous `/api/health` pragma vs probe timeouts (`routes/instance.ts:41-51`).**
  `/api/health` executes `sqlite.pragma('journal_mode', { simple: true })` synchronously on every request. Under a heavy SQLite write holding `busy_timeout = 5000`, `/api/health` can stall past Electron's 350 ms probe timeout (`serverHost.ts:41`).

## Agreed verification and tooling plan

Every candidate below is unanimously `[Agreed]` between `s1-state` and `plan-1`. Zero items are `[Escalated]`.

### S1-1: Process-isolated test runner and reset seams `[Agreed]`

- **Runner model:** Run server test files in isolated child processes, each with a fresh temp `TSUBASA_HOME` (and optional `TSUBASA_DRIVE_ENDPOINT`) set before dynamic imports. Within a single test file, keep the SQLite connection open and use a fast table-truncate plus in-memory state reset helper (`resetServerCoreStateForTests()` clearing `poolRevisions`, `overviewCache`, `inFlightAccountReservations`, `activeInstanceLease`, plus calling Split 2's `resetDriveRuntimeStateForTests()`) so module-cached prepared statements in `quota.ts:295`, `db/index.ts:129`, and Split 2 remain valid.
- **Narrow production seams:**
  1. Move `import 'dotenv/config'` from top-level `src/server/index.ts:1` into `runStandalone()` (`index.ts:348`).
  2. Add `skipBackgroundStartup?: boolean` to `StartTsubasaServerOptions` (`index.ts:11-21`) so tests do not race against `hydratePool1Startup()` and `recoverOrphanedTransferJobsOnStartup()`.
  3. Export `CURRENT_SCHEMA_VERSION` from `src/server/db/init.ts:10` for Split 4 (`src/cli/transport.ts:371`).
  4. Cache `journalMode` read at DB open (`db/index.ts:20`) or serve non-blocking `/api/health` (`routes/instance.ts:41-51`) so writes do not stall health probes.

### S1-2: Schema parity, migrations, and account merge suite `[Agreed]`

- **DDL parity check:** Reflect Drizzle table, column, nullability, default, FK, and index definitions from `src/server/db/schema.ts` against `PRAGMA table_info`, `PRAGMA foreign_key_list`, and `PRAGMA index_list` on a freshly initialized `init.ts` database (catches `pools.slug` `NOT NULL` drift immediately). Verify WAL, `foreign_keys = ON`, `busy_timeout = 5000`, and `synchronous = NORMAL` pragmas took effect.
- **Migration fixtures:** Seed pre-v6 SQLite fixtures covering missing `is_share_pool`, `slug`, and `sort_order` columns, legacy low-ID Share Pool rewrite into `id = 1_000_000` (verifying `folders`, `files`, `accounts`, `share_links`, `drive_outbox`, and `transfer_jobs` rewrite cleanly), collision when `id = 1_000_000` already exists, duplicate slug resolution, and idempotent re-execution of `initializeDatabase()`.
- **Account merge tests:** Exercise `renameAccountInDb()` (`db/index.ts:155-189`) for plain rename, merge into an existing target account, conflict deduplication across `share_links`, `pending_drive_sync`, and `transfer_job_shares`, `bumpPoolRevision` trigger, and FK rollback when target is invalid.

### S1-3: Writer lock and path resolution concurrency suite `[Agreed]`

- **Real multi-process contention:** Spawn two Node child processes racing on `acquireWriterLock()` against the same temp `TSUBASA_HOME`. Verify exactly one succeeds, the contender receives `WriterLockError` with live holder metadata, and releasing the winner lets a subsequent contender acquire cleanly.
- **Deterministic probe and clock seam tests:** Add an optional internal `probe` and `clock` injection parameter to `acquireWriterLock()` to test stale-PID reaping, PID reuse (mismatched `execName` and process start time newer than `startedAt`), `fresh_partial` grace vs retry budget, `.recover` lock contention and stale cleanup, `release()` refusing to unlink when `readWriterLock()` returns `null` or another PID owns the file, and same-millisecond `updateMetadata()` atomicity.
- **Path and fingerprint precedence:** Test `paths.ts` precedence (`homeOverride` vs `setTsubasaHomeOverride` vs `TSUBASA_HOME` vs `TSUBASA_DB_PATH` vs package root), symlink resolution in `resolveRealPathOrAncestor`, and case-insensitive `computeDbFingerprint` on Windows.

### S1-4: Storage math, rolling 24-hour window, placement, and `/.tsubasa` suite `[Agreed]`

- **Clock-injected (`nowMs`) real SQLite tests:**
  - Verify 512 MB reserve (`calculateUsableLimit`, `calculateHeadroom`), 14.5 GB `FileExceedsCeilingError` boundary (`MAX_SINGLE_FILE_BYTES` vs `+1` byte), and `isOverCeiling` behavior at `used === usableLimit`, `used === usableLimit + 1`, and `used === limit`.
  - Verify rolling 24-hour transfer aggregation at `oldestTs + ROLLING_WINDOW_MS - 1`, exact `oldestTs + ROLLING_WINDOW_MS`, and `+ 1`, checking `uploadedBytes24h`, `remainingUploadBytes24h`, `nextExpiringBytes`, `nextResetMs`, `fullResetMs`, `overviewCache` invalidation on `recordTransferSync`, and countdown freshness as `nowMs` advances.
  - Verify `/.tsubasa` system breakdown (`getSystemStorageBreakdown`) excludes trashed files while `/api/sync/audit/local` `driftBytes` includes trashed files.
  - Verify `selectPlacementForFile`, `planBatchPlacement`, and `simulateBatchPlacement`: folder affinity walking up ancestors and stopping before `'/'`, bottom-up branch sizing and splitting at subfolder boundaries when a branch exceeds single-account headroom, best-fit selection, deterministic tie-breaking, and `reserveAccountCapacity` preventing concurrent overshoot.
  - Verify `planDryRunUpload` (`uploadPlan.ts`): `reject`, `skip`, `replace`, and `keep_both` policies, partial-failure diagnostics (`reject_ceiling`, `reject_headroom`, `reject_quota_24h`), accurate `replacedBytes` and `netStorageDeltaBytes` when `replace` items fail placement, and duplicate `virtualPath` handling within one batch.

### S1-5: Virtual path and Tier 1 in-process `createApp().request()` route contract suite `[Agreed]`

- **Fast in-process HTTP contract tests (no TCP port or writer lock):**
  - `normalizeVirtualPath` matrix (trailing slashes, backslashes, repeated slashes, `.`, `..`, leading traversal `../../etc`) verified end-to-end through `GET /api/files?mode=dir`, `GET /api/items/stat`, `GET /api/items/find` (including `**`, `*`, `?` globs and `afterPath` pagination), `POST /api/folders`, and `GET /api/export?path=...`.
  - Share Pool 403 read-only guards across pools, folders, files, items, sync, discrepancies, rebalance, share, and transfers routes.
  - `GET /api/files`, `GET /api/folders`, and `GET /api/trash` ETag and `If-None-Match` 304 behavior before and after mutating routes.
  - `/api/instance/{claim,heartbeat,release}`: browser conflict 409, `electron` preempting `browser` on both claim and heartbeat, `replaceInstanceId`, TTL expiry, and release ownership.
  - `/api/pools` CRUD, slug validation and deduplication, reorder completeness validation, Share Pool 403 protection, and `DELETE /api/pools/:id` `LAST_POOL` / `POOL_NOT_EMPTY` atomicity.
  - `/api/export` JSON vs JSONL parity across all 8 entities and 3 presets (`minimal`, `standard`, `full`), filter combinations (`pool`, `account`, `path`, `trashed`), and `storage/redact.ts` guarantees: default email masking across all entities and `SCRUB_TEXT_KEYS`, stable `acc_<8hex>` `accountRef`, `--show-emails` opt-in, and `AmbiguousAccountSelectorError` returning masked candidates.
  - `/api/sync/audit/local`, `/api/sync/outbox` filtering and force-drop guards, and `/api/jobs` listing, filtering, pagination, and cancel/resume error mappings.

### S1-6: Tier 2 live HTTP `startTsubasaServer` streaming and lifecycle suite `[Agreed]`

- **Real loopback HTTP (`port: 0`, `hostname: '127.0.0.1'`, isolated `TSUBASA_HOME`, `skipBackgroundStartup: true`):**
  - `Accept-Encoding: gzip` against `compress()` (`app.ts:150-152`) verifying incremental chunk arrival on `/api/export?format=jsonl` and `/api/sync/rebalance/batch/stream`, plus uncorrupted `Content-Length`, `Content-Range`, and byte payloads on `/api/files/:id/download` (0-byte 200, full 200, 206 Range, 416) and `/api/items/download/:ticket` (GET and HEAD).
  - Client abort mid-stream on upload, download, JSONL export, and rebalance NDJSON stream, checking reservation release and clean stream teardown.
  - Static frontend serving (`app.ts:88-139`): SPA fallback to `index.html`, `/assets/*` immutable cache vs 404 on missing asset, `/api/*` 404 passthrough, `HEAD` empty body with `Content-Length`, and path traversal rejection (`../`, encoded `%2e%2e`, `%5c`, null byte).
  - Server lifecycle: `EADDRINUSE` / `EACCES` fallback to ephemeral port (`index.ts:176-191`), `writer.lock` updated with bound `port` and `hostname` (`index.ts:194`), `tsubasa-server-ready` and `tsubasa-auth-completed` IPC emissions, and `tsubasa-server-shutdown` IPC cleanly closing SQLite and removing `writer.lock`.

### S1-7: Agent observability and debugging aids `[Agreed]`

- **Gated debug state endpoint (`TSUBASA_DEBUG=1`):** Mount `GET /api/debug/state` only when `process.env.TSUBASA_DEBUG === '1'` (excluded from `AppType` or clearly debug-only, disabled in standard and demo builds). Return live internal state in one JSON call: `inFlightAccountReservations`, `overviewCache` entries (keys, `dbVersion`, `cachedAtMs`, `earliestExpiryMs`), `poolRevisions`, `activeInstanceLease`, `writerLock` metadata, SQLite `user_version`, `journal_mode`, `total_changes()`, WAL file size, and Split 2's `getDriveDebugState()` summary.
- **Server-side 500 logging:** Log full error stack traces in `mapDomainErrorToResponse` (`routes/shared.ts:129`) when returning HTTP 500 so agents reading server logs immediately see root causes.

## Explicitly dropped low-value tests `[Dropped]`

- **Mocking `better-sqlite3` or Drizzle queries:** Hides real SQLite FK enforcement, unique indexes, WAL locking, and query-plan bugs. Every Split 1 test runs against real SQLite initialized via `initializeDatabase()`.
- **Constant arithmetic tests on `src/shared/storageLimits.ts`:** Asserting `SAFETY_BUFFER_BYTES === 512 * 1024 * 1024` or `MAX_SINGLE_FILE_BYTES === 14.5 * 1024 ** 3` restates definitions without catching behavior bugs.
- **Type-redundant route validation tests:** Exhaustively testing every missing or wrong-type JSON field on `hono/validator` endpoints where TypeScript and `AppType` already enforce contracts and no state or security boundary is involved.
- **Exact prose or full-JSON snapshot tests:** Asserting exact human error strings or giant response snapshots breaks on copy edits while missing real invariant regressions.
- **Exhaustive Unicode diacritic sweeps on `poolSlug.ts`:** Keep slug tests focused on real invariants (reserved `'share'`/`'all'`, purely numeric rejection, 63-char cap with `-2` deduplication suffix, case-insensitive uniqueness).

## Cross-split seam alignment

| Partner split | Shared seam | Agreed alignment |
| --- | --- | --- |
| Split 2 (`drive-engine`) | `TSUBASA_DRIVE_ENDPOINT`, `TSUBASA_DRIVE_RETRY_SCALE`, cached `sqlite.prepare`, debug state | Split 1 process-per-file temp `TSUBASA_HOME` + `startTsubasaServer({ port: 0, skipBackgroundStartup: true })` hosts Split 2's local Fake Drive + OAuth HTTP server cleanly. Intra-file test reset truncates tables on the open DB and invokes both `resetServerCoreStateForTests()` and Split 2's `resetDriveRuntimeStateForTests()`. Split 2's `getDriveDebugState()` plugs directly into Split 1's `TSUBASA_DEBUG=1` `GET /api/debug/state`. |
| Split 3 (`client-web`) | `AppType` RPC, raw XHR `/api/files/upload`, NDJSON streams, demo handler parity, Mode B live server | Split 1's Tier 2 ephemeral server (`port: 0`, temp `TSUBASA_HOME`, `skipBackgroundStartup: true`) backs Split 3's Mode B live Playwright suite (two-tab `useTabLock` 409 preemption, raw XHR upload, download ticket, NDJSON rebalance stream under `compress()`). Split 3 owns `demo/transport.ts` parity against Split 1 route contracts. |
| Split 4 (`cli-ext`) | `CURRENT_SCHEMA_VERSION`, `lock.ts`, `/api/health`, `export.ts`, `redact.ts` | Split 1 exports `CURRENT_SCHEMA_VERSION` from `src/server/db/init.ts:10` so `src/cli/transport.ts:371` drops hardcoded `6`. Split 1 owns `lock.ts` stale-PID/PID-reuse recovery, `/api/export` JSON/JSONL parity, and `storage/redact.ts` tests (`AmbiguousAccountSelectorError.candidates` already masked at `redact.ts:239-242`). Split 4 owns CLI subprocess transport, `SIGINT`/`SIGTERM` lock release, `--fields`/CSV export, and CLI error envelopes. Confirmed `audit --remote --refresh` (`routes/discrepancies.ts:40`) is SQLite read-only (`write: false` is safe). |
| Split 5 (`desktop-site-build`) | `index.ts` IPC (`ready`/`auth-completed`/`shutdown`), `paths.ts` vs `TSUBASA_DB_PATH`, `/api/health` latency, `electron` lease priority | Split 1 preserves all three IPC messages in `src/server/index.ts:380-394` and tests `tsubasa-server-shutdown` lock cleanup in `S1-6`. Flagged live mismatch where `serverHost.ts:269` passes `homeDir` to `resolveDbPath(homeDir)`, bypassing `TSUBASA_DB_PATH` (`paths.ts:88-92`). Caching `journalMode` in `/api/health` (`routes/instance.ts:41-51`) prevents SQLite writes from tripping Electron's 350 ms probe timeout. Noted attached-mode `onAuthCompleted` + `electron` lease preemption gap for Stage 4/5. |
