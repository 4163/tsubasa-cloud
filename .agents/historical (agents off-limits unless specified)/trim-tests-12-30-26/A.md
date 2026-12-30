# A. Server core

This proposal covers five files. Test lines identify declarations in the current checkout. Production references start at `src/server/` unless they include a repository path. Numbers in the proof column refer to the current test file unless qualified.

## Test declarations

### `test/server-core/db-schema-migrations.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 135 | keep | `db/index.ts:19-27` and `db/init.ts:13-51` set pragmas and schema version. | Read back WAL, foreign keys, timeout, durability and version. | None |
| 149 | keep | `db/schema.ts:4-207` and `db/init.ts:55-300` define tables independently. | Reflection catches default, key, column and index drift missed by TypeScript. | None |
| 287 | keep | `db/init.ts:65-83` adds folder paths and a root-change trigger. | Upgrade preserves sync and outbox state. Reopen retains paths until retargeting. | None |
| 308 | keep | `db/driveFolderPaths.ts:78-89` and `db/index.ts:178-195` scope subtree edits and account reassignment. | Case-sensitive siblings, merged IDs, conditional trash and cascades. | None |
| 355 | tighten | `db/migrateFilePaths.ts:6-22` rewrites JSON values. At 388-391 compare parsed objects, dropping serialization order and whitespace. | Keep both complete payloads, pending paths, job and item paths, IDs, local paths and FK checks. | None |
| 395, 408 | keep | `db/migrateFilePaths.ts:8-10,25-55` skips malformed JSON and rejects path collisions. | Preserved bytes on success and untouched files, queue, version and FKs on failure. | None |
| 425 | tighten | `db/init.ts:288-301` adds legacy columns. Drop presence checks 450-451. | 453-460 reads and verifies both columns. Keep slug nullability and version. | None |
| 463 | keep | `db/init.ts:55-63` upgrades existing pools. Fresh defaults also affect the seed row at 401-406. | Migrated rows, default constraints and newly initialized pool values. | None |
| 519, 638 | keep | `db/init.ts:303-397` rewrites Share Pool IDs in one transaction. | Preserve custom IDs and dependent references, abort on reserved ID collision. | None |
| 663 | keep | `db/init.ts:399-453` rebuilds the unique index after backfill. | Conflicting slugs, order and rerun stability. | None |
| 709, 760 | keep | `db/index.ts:220-242` chooses email on rename. | Child reassignment, revision, email fallback and override. | None |
| 781, 884 | keep | `db/index.ts:178-195,234-272` merges conflicting rows or refuses an orphan reassignment. | Child deduplication, missing-target error, no-op and unchanged revision. | None |
| 932 | keep | `db/index.ts:32-38,81-88` computes SQL bounds and opens a read-only connection. | Root, slash and Windows bounds plus rejected snapshot writes. | None |

### `test/server-core/lock-and-paths.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 81 | keep | `lock.ts:131-163,380-392` relies on exclusive file creation. | Two real workers contest one lock, report holder identity and hand off to parent. | None |
| 197 | cut | Delete 197-227. `lock.ts:402-449` retries the same stale-holder branch once a stale recovery file clears. | 342 reaps a dead writer twice and checks PID and recovery-file cleanup. 229 exercises uncontended stale recovery. | None |
| 229 | keep | `processProbe.ts:202-240` distinguishes reused PIDs by executable and start time. | Reject a live match, recover both mismatches. | None |
| 306, 342 | keep | `lock.ts:197-231,394-412` has separate partial-write and recovery timeouts. | Short budget fails closed. Fake time measures both grace periods and immediate dead-owner cleanup. | None |
| 412, 437 | keep | `lock.ts:234-340` checks identity before release and atomically replaces metadata. | Corrupt and foreign locks survive. Same-tick updates persist and clean temporary files. | None |
| 467, 514 | keep | `paths.ts:66-124,127-168` resolves home precedence and canonicalizes missing descendants. | Explicit, environment, memory and default paths plus real junction aliases and Windows case. | None |

### `test/server-core/routes-tier1.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 140 | keep | `storage/catalogQuery.ts:503-672` uses distinct SQL branches for recursive, scoped and root listings. | Check hashes on returned files and null for folders or missing hashes. | None |
| 168 | tighten | `routes/files.ts:251-257` maps unavailable auth to 401. At 174-179 drop exact prose, retaining the affected account in the error and the CLI command in the hint. | Keep the 401 status, code, details object and zero upstream traffic. | None |
| 183 | tighten | `routes/files.ts:60,310,328` uses `virtualPath.ts:3-8`. At 212 retain the backslash and dot-segment inputs. At 243 retain the combined traversal input. | `storage-quota-placement.test.ts:110` keeps canonicalization cases. Retain route-specific find, stat, glob, cursor, creation, collision, export and zero-byte results. | None |
| 355 | tighten | `routes/shared.ts:71-73` and `routes/pools.ts:114-219` distinguish two 403 codes. Require `expectedCode` at 367 and remove only the conditional wrapper at 599-601. | All 23 entries already supply the code. Keep every guard across folders, files, items, pools, sync, rebalance, discrepancies, transfers and share. | None |
| 607 | tighten | `routes/shared.ts:96-120` parses all validators. Run 619-633 once on files, using its tag before the revision bump. | Keep weak ETag, exact 304 and revision invalidation on all three mounts at `routes/files.ts:61`, `routes/folders.ts:33` and `routes/trash.ts:60`. Keep every parser input with a current tag. | None |
| 667 | keep | `src/shared/lanAccess.ts:14-32` builds and recognizes control URLs. | Query and fragment stripping, slash handling and false positives. | None |
| 676 | keep | `lan.ts:227-262` removes broken subscribers while broadcasting. | Remaining delivery, failed delivery and no repeat attempts. | None |
| 709 | keep | `lan.ts:125-153` checks stop after asynchronous bind. | Late listener closes and configuration rejects. | None |
| 720, 737 | keep | `index.ts:201-231` and `lan.ts:125-153` enable LAN per process. | Startup opt-in without a file, legacy settings untouched, independent listener and restart disabled. | None |
| 770 | keep | `app.ts:129-186,259-275` restricts remote assets and desktop controls. | Compiled pairing page, cache headers, blocked dev files and native controls. | None |
| 801, 888 | keep | `routes/lan.ts:99-151` and `routes/instance.ts:99-137,154-191` bind sessions, proof and lease tier. | Cookie flags, restricted endpoints, path masking, visible proof, same-session replacement and selective abort on logout or disable. | None |
| 933 | keep | `routes/instance.ts:129-137` rearms timeout on renewal. | Timer-driven abort without a subsequent request. | None |
| 956 | keep | `lan.ts:155-185` tracks per-address and global failures and token lifetimes. | Code and session expiry, retries, distinct IP and global threshold. | None |
| 985 | keep | `lan.ts:25-58` and `app.ts:237-252` gate host, socket and origin before CORS. | Static versus dev preflight, trusted origin, untrusted host and mapped loopback. | None |
| 1020 | tighten | `app.ts:279-286` shares one path predicate and `lan.ts:35-37` shares browser detection. At 1027-1033 run Origin against all four paths and the other two headers on transfers/upload only. | Retain six denials covering every path and signal, plus active browser and a CLI-style fetch. | None |
| 1055 | keep | `routes/accounts.ts:198` and `drive/core/auth.ts:692-740` bound input and consume PKCE state. | Raw bytes, declared limit, eviction, mismatch, expiration, concurrent links and single use. | None |
| 1114 | keep | `routes/instance.ts:27-80,154-235` combines ownership rules with auth generation and sequence. | Claim versus heartbeat, desktop preemption, release, lazy expiry and reset across generations. | None |
| 1265 | keep | `storage/pools.ts:83-337` and `routes/pools.ts:148-219` govern slug uniqueness, reorder and deletion. | Explicit and auto slugs, mixed IDs, incomplete order, last or occupied pool, revision and folder cleanup. | None |
| 1371 | tighten | At 1455-1466 drop `account_id` and `op_type` projections, types and expectations fixed by WHERE. `routes/pools.ts:122-123` enqueues metadata sync. | Keep one matching row, pool and null Drive ID, renames, revision, UID and `src/shared/poolSlug.ts:21-54` byte and character checks. | None |
| 1471 | keep | `routes/accounts.ts:299-330` rechecks account after quota refresh. | Drive barrier deletes the row mid-request and verifies 404. | None |
| 1515 | keep | `routes/storage.ts:146-252` and `storage/export.ts:109-205,812-924` assemble two formats and redact selectors. | Preset entity sets, row parity, trash filtering, opt-in email and ambiguous selector privacy. | None |
| 1637 | keep | `routes/jobs.ts:86-109,135-144,193-210` maps in-memory jobs to the same progress fields read by `src/cli/lib/jobWaiter.ts:230-255`. | Keep response defaults, result metadata, list-detail equality, exclusion by status and kind, and separately addressable evacuation detail. | None |
| 1691 | keep | `storage/localAudit.ts:100-152`, `routes/sync.ts:29-126` and `routes/jobs.ts:113-213` expose persisted data. | Trash-inclusive drift, ceiling list, dead filter, force warning, bulk deletion, persisted job and 404. | None |
| 1876 | keep | `routes/accounts.ts:352` and `drive/sync/accountMove.ts:331-415` reserve paths across accounts during planning. | Bad payloads, missing accounts, unhydrated preference, totals, duplicate files, both file-folder orders and Share Pool. | None |

### `test/server-core/server-http-lifecycle.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 209 | keep | `routes/files.ts:194-227` and `drive/transfers/streaming.ts:463-494` resolve identifiers before media requests. | ID, virtual path and Drive ID fetch payload or reject wrong pool and trash before upstream GET. | None |
| 231 | keep | `drive/share/execute.ts:177-221,558-573` switches pools before validating capacity. | 507, restored root and account, updated usage, no copy or reservation. | None |
| 261 | keep | `drive/jobs/rebalance.ts:346-417,452-472` accounts bytes before trash propagation and handles cancellation. | PATCH barrier proves source survives, copied target is removed, upload logged and reservations cleared. | None |
| 299 | tighten | `routes/jobs.ts:215-223` interpolates error messages. At 305 and 311 drop exact English but keep the job ID and applicable kind in error text. | Keep missing 404 and persisted and live 409 with their machine-readable codes. | None |
| 315 | tighten | `drive/transfers/resumableUpload.ts:1570-1706` pauses and cancels. Narrow prose at 351-353 to job ID and cancelled state. | Keep single DELETE, remote cancellation, stored item and job state, offset, blocked chunk, probe, pause and JOB_NOT_ACTIVE. | None |
| 356 | keep | `drive/jobs/importDrive.ts:222-235,272-279,916-968` schedules credential-dependent work. | 202 followed by durable failure with a pending item. 1582 resets the item for diagnostics. | None |
| 385 | keep | `drive/jobs/recovery.ts:27-135` pauses jobs before asynchronous revocation. | DELETE barrier, mixed credentials, retained cancellation, permission state and unresolved count. | None |
| 423 | keep | `routes/storage.ts:206-242` closes HEAD early. `storage/export.ts:864-909` owns the snapshot. | Raw success and failure HEAD bodies, cache and compression headers, WAL checkpoints. | None |
| 457, 469 | keep | Test helper `readNdjson` at 68-109 guards streaming tests against false success or hangs. | Reject status, media type, empty stream, socket reset and stalled headers. Preserve timeout fallback. | None |
| 488 | keep | `app.ts:190-223` bypasses gzip. `storage/export.ts:864-909` holds a read transaction until streaming ends. | First-line checkpoint, concurrent insertion excluded, final line count and unlocked WAL. | None |
| 524 | keep | `routes/files.ts:194-264` and `routes/items.ts:246-305` serve ranged and ticketed bodies. | Raw gzip negotiation, zero length, full and partial bytes, 416, ZIP HEAD and GET. | None |
| 609 | keep | `routes/rebalance.ts:101-165` propagates disconnect while `drive/jobs/rebalance.ts:236-262,472` releases active accounts. | Start record before blocked copy and eventual idle after stream break. 261 checks reservations directly on a different abort path. | None |
| 656, 697 | keep | `app.ts:97-147` resolves dev, default and explicit frontend directories per request. | Late build, dev root isolation, default dist availability and explicit path precedence. | None |
| 731 | keep | `app.ts:134-186` filters decoded paths and serves SPA or static content. | Raw traversal, missing assets, API 404, HEAD, immutable versus no-cache. | None |
| 780 | keep | `routes/lan.ts:23-76,131-151` and `lan.ts:216-263` handle native event streams. | SSE framing, proof rejection, status updates, deletion, disconnect and clean shutdown over sockets. | None |
| 862 | keep | `index.ts:201-224` retries an occupied port and updates the writer lock. | Actual listener port matches on-disk lock. | None |
| 885 | keep | `index.ts:373-419` wires standalone LAN, OAuth and shutdown IPC. | Real child ready, redirect, sequenced auth and claim agree. Exit succeeds and lock disappears. | None |
| 1043 | tighten | `storage/transferJobs.ts:219-253,369-373` already formats persisted detail. Delete synthetic formatter row 1103-1132 and `formatPersistedTransferJob` import at 1044. | Move the existing virtual-path expectation to `remoteDetails.job.metadata` at 1098-1101 using `/docs/report.pdf`. Keep forbidden keys, null item path and local HTTP checks. | Inline `fmt-1` fixture |
| 1135 | keep | `routes/files.ts:190-191` and `routes/shared.ts:176-181` map upload abort to 499. | Abort during upstream POST, then verify status and UPLOAD_ABORTED. | None |
| 1165 | keep | `routes/jobs.ts:304-315` passes lease to `drive/transfers/resumableUpload.ts:1272-1307,1620-1628`. | Resume rebinds active owner and lease release persists INSTANCE_RELEASED. | None |
| 1283 | keep | `routes/jobs.ts:268-273,325-330` blocks import control remotely. | Both 403s, untouched share and job, zero Drive calls, local cancel succeeds. | None |
| 1340 | keep | `routes/jobs.ts:41-53,225-258,304-319` restricts three upload actions independently. | Old owner, missing header, active wrong owner, replacement, CLI and non-upload behavior. | None |
| 1501 | keep | `routes/transfers.ts:148-175` limits local paths to local non-browser requests. | No persisted job after both 403s. CLI stores job and item paths. | None |
| 1582 | tighten | `routes/jobs.ts:170-190` returns diagnostics in the same response. Reuse the body read at 1658 for 1667-1671, removing the second detail request. | Keep status, leak checks across all endpoints, parsed placeholders, failed item and loopback comparisons. Require a captured detail response. | None |

### `test/server-core/storage-quota-placement.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 110 | keep | `virtualPath.ts:3-8` normalizes relative paths and clamps traversal. | Fast input table covers separators, empty and root inputs, dot segments and parent traversal. Supports narrowing `routes-tier1.test.ts:183`. | None |
| 138 | keep | `storage/quota.ts:46-57` and `storage/placement.ts:93-140,767-830` distinguish full from over-limit. | Direct math, file cap, candidate flags and zero-byte target decisions. `routes-tier1.test.ts:1691` checks audit output. | None |
| 192 | keep | `storage/quota.ts:176-298` aggregates uploads separately from downloads. | Same-time sums, exact expiry, countdowns and empty window. | None |
| 239 | tighten | Drop debug expiry assertion 249. `storage/quota.ts:247-268,512-521` refreshes cached download totals at expiry. | Same account reports 42 then 0 at expiry, with no upload timer. 254 retains cache reuse. | None |
| 254 | keep | `storage/quota.ts:373-406,451-522` overlays reservations and invalidates cached totals. | Cache timestamp proves reuse. Keep active, released and newly logged totals, countdowns and invalidation. | None |
| 314 | keep | `storage/quota.ts:422-449,524-562` uses scoped prefix bounds and active rows. | Sibling and trash exclusions, direct breakdown and overview totals. | None |
| 354 | keep | `storage/placement.ts:227-268,347-406` chooses affinity before best fit. | Ancestor match, stop at root and unknown branch. | None |
| 397 | keep | `storage/placement.ts:547-639` places a whole branch only when it fits. | Subdirectory destinations and aggregate bytes. | None |
| 423 | keep | `storage/placement.ts:165-180,227-289` breaks ties by account ID. | Reversed candidates and equal-count SQL and map ties. | None |
| 464, 499 | keep | `storage/placement.ts:407-418,844-878` and `storage/quota.ts:78-103` reserve disk and transfer budgets. | All-or-nothing batch failure, ordered idempotent release, competing target and automatic selections. | None |
| 549, 574, 626 | keep | `storage/uploadPlan.ts:134-253,269-374` retries placement and accounts for duplicates by input index. | Failed aliases, partial quota and ceiling rejections, skip, conflict, keep-both and repeated replacement totals. | None |
| 702 | keep | `storage/export.ts:174-205,452-464,520-525,864-924` separates filtered export and streaming snapshot transactions. | Trimmed path filters, writes between metadata and rows, early generator return and fresh read. `server-http-lifecycle.test.ts:488` exercises socket delivery. | None |

## Embedded helpers and steps

Each row counts one helper, fixture or group of related setup steps. Inline callbacks share their parent row. The synthetic formatter row belongs to the test at 1043 and counts once here.

| Path and lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `test/server-core/db-schema-migrations.test.ts:41-62` | keep | Table reset list and obsolete indexes mirror `db/init.ts:85-285`. | 99 drops tables and 149 checks table count and obsolete index absence. | None |
| `test/server-core/db-schema-migrations.test.ts:64-91` | keep | Drizzle defaults in `db/schema.ts:4-15` include SQL expressions and booleans. | 149 compares normalized defaults with SQLite. | None |
| `test/server-core/db-schema-migrations.test.ts:99-115` | keep | `dropAllAppTables` and `restoreFreshSchema` reset `db/init.ts:13-51` version gates. | Fresh baseline and 425, 463 legacy DDL. | None |
| `test/server-core/db-schema-migrations.test.ts:117-132` | keep | Create isolated home before importing `db/index.ts:10-17`. Restore schema per case. | All 17 cases need real SQLite and cleanup. | None |
| `test/server-core/db-schema-migrations.test.ts:343-353` | keep | Version 6 paths trigger `db/migrateFilePaths.ts:25-56`. | 355, 395, 408 start with identical queued rows. | None |
| `test/server-core/lock-and-paths.test.ts:27-45` | tighten | Remove unused `getNow` member and type at 29, 42. `lock.ts:359-362` reads `clock.now` and `clock.sleep`. | 229, 306, 342 and 437 keep fake time and elapsed sleep. | None |
| `test/server-core/lock-and-paths.test.ts:47-55` | keep | Raw writes and real mtime drive `lock.ts:197-225`. | 229, 306, 342 and 412 still seed damaged or stale locks. | None |
| `test/server-core/lock-and-paths.test.ts:58-78` | keep | Temporary homes isolate `paths.ts:66-108`. Teardown tracks child processes and restores override. | 81 and 467-514 retain directories, children and cleanup. | None |
| `test/server-core/lock-and-paths.test.ts:87-150` | keep | Worker script and `spawnWorker` exercise `lock.ts:344-392` across processes. | 81 reads JSON identity, release and exit status. | None |
| `test/server-core/routes-tier1.test.ts:29-66` | tighten | Drop only `typeof` assertion at 50. `test/helpers/serverTestEnv.ts:267-274` rejects an invalid reset argument before invoking it. | 57-60 still reset fake Drive and `drive/debugState.ts:206` before every case. Preserve startup and cleanup. | None |
| `test/server-core/routes-tier1.test.ts:68-102` | keep | Account, Share Pool and folder inserts match `db/schema.ts:4-50`. | 140, 355, 1265, 1371 and 1876 vary pool and parent IDs. | None |
| `test/server-core/routes-tier1.test.ts:104-137` | tighten | Remove unused `mimeType` option at 109 and retain its text/plain value at 129. `storage/catalogQuery.ts:553-621` reads it. | 140, 183, 355 and 1876 retain hash, size, trash, account, folder and Drive ID controls. | None |
| `test/server-core/routes-tier1.test.ts:644-665` | keep | `post`, `pairedApp`, `remote` and `issue` exercise `lan.ts:25-58,155-178` using a stub listener. | 801-1055 use real session logic with controlled socket addresses and code checks. | None |
| `test/server-core/routes-tier1.test.ts:680-688` | keep | Broken subscriber throws on send and close in `lan.ts:233-258`. | 676 checks remaining delivery and removal. | None |
| `test/server-core/routes-tier1.test.ts:747-749` | keep | Status and toggle target the current server after restart, `index.ts:87-100`. | 737 reads both listener lifetimes. | None |
| `test/server-core/routes-tier1.test.ts:775-779` | keep | Stub listener and remote method wrapper reach `app.ts:259-275`. | 770 exercises unpaired remote GET and POST. | None |
| `test/server-core/routes-tier1.test.ts:843-847,866` | keep | Source file reader and visibility PATCH exercise account redaction and `routes/lan.ts:135-143`. | 801 compares both local and remote account endpoints and toggles proof validity. | None |
| `test/server-core/routes-tier1.test.ts:891-901` | keep | Toggle, pair and claim isolate cookies in `routes/instance.ts:154-191`. | 888 compares owners before logout and disable. | None |
| `test/server-core/routes-tier1.test.ts:959-964,980-982` | keep | Clock override and per-IP pair helper drive `lan.ts:162-185`. | 956 exercises two limits and restores time. | None |
| `test/server-core/routes-tier1.test.ts:1064-1065,1071-1082,1098` | keep | Upload, link and callback helpers drive `routes/accounts.ts:198` and `drive/core/auth.ts:692-740`. | 1055 reuses byte limits, PKCE parameters and callback requests. | None |
| `test/server-core/routes-tier1.test.ts:1777-1833` | keep | OAuth writer and managed account setup supply `drive/sync/accountMove.ts:56-99,132-177`. | 1876 needs unhydrated and authorized accounts. | None |
| `test/server-core/routes-tier1.test.ts:1835-1874,1889-1894` | keep | Managed file seed mirrors local and remote paths. `postPlan` reaches `routes/accounts.ts:352`. | 1876 exercises both path-conflict directions. | None |
| `test/server-core/server-http-lifecycle.test.ts:22-66` | keep | Raw HTTP avoids decoding or path normalization before `app.ts:150-204`. | 423, 524, 731 and 780 inspect wire headers or raw paths. | None |
| `test/server-core/server-http-lifecycle.test.ts:68-109` | keep | NDJSON reader validates headers, framing, abort and teardown for `app.ts:190-204`. | 457 and 469 cover rejection. 488 and 609 stream real responses. | None |
| `test/server-core/server-http-lifecycle.test.ts:119-155` | tighten | Drop only `typeof` assertion at 134. `test/helpers/serverTestEnv.ts:267-274` validates and calls the reset function. | 138-141 reset Drive. Keep child, home and server teardown. | None |
| `test/server-core/server-http-lifecycle.test.ts:157-199` | keep | Authorized accounts and transfer source seed live and cached usage separately for `drive/share/execute.ts:177-221`. | 209, 231, 261 and upload tests require real SQLite rows, fake credentials and fake Drive files. | None |
| `test/server-core/server-http-lifecycle.test.ts:201-207` | keep | Bounded polling waits for `drive/jobs/rebalance.ts:261-262` or `drive/jobs/importDrive.ts:231-234` cleanup. | 261, 356, 609 and 1582 require empty active sets. | None |
| `test/server-core/server-http-lifecycle.test.ts:302,327-330` | keep | Two pause wrappers and PUT preserve distinct requests to `routes/jobs.ts:215` and `routes/transfers.ts:227`. | 299 and 315 repeat actions at different job states. | None |
| `test/server-core/server-http-lifecycle.test.ts:659` | keep | Status is fetched afresh while `app.ts:105-126` resolves the frontend. | 656 checks availability before and after build creation. | None |
| `test/server-core/server-http-lifecycle.test.ts:788-823` | keep | Window request, subscription and event reader verify `routes/lan.ts:23-76` over raw SSE. | 780 reads multiple sessions through deletion and shutdown. | None |
| `test/server-core/server-http-lifecycle.test.ts:889-936` | keep | Standalone fixture isolates `index.ts:373-419` with temporary OAuth files and fake Drive. | 885 checks child-only LAN and IPC behavior. | None |
| `test/server-core/server-http-lifecycle.test.ts:938-980` | tighten | Drop message cache 938,946-950,971. `index.ts:392,407` emits ready and auth separately. The auth event requires a callback request. | 982 and 995 each wait once. The auth listener precedes the callback. Keep stderr, message filter, exit, cleanup and timeout. | None |
| `test/server-core/server-http-lifecycle.test.ts:1103-1132` | cut | Synthetic formatter fixture duplicates `storage/transferJobs.ts:373`. | 1043 retains remote metadata checks on the real stored row. | Remove named test import at 1044 |
| `test/server-core/server-http-lifecycle.test.ts:1223-1281` | tighten | Return only `app`, `lan` and `remoteFetch` at 1280. Keep origin, cookie and socket inside the closure for `lan.ts:25-58`. | 1283, 1501 and 1582 use only those three returned members. | None |
| `test/server-core/storage-quota-placement.test.ts:5-7,87-107` | keep | Fixed byte units and epoch control `storage/quota.ts:176-298`. Load modules under a temporary home. | 138-702 use the same isolated connection and cleanup. | None |
| `test/server-core/storage-quota-placement.test.ts:17-41` | tighten | Drop unused email, pool, sync and disabled overrides. Keep generated email, pool 1, idle and enabled in SQL bindings for `storage/placement.ts:102-140`. | 138-702 vary only account ID, limit and usage. | None |
| `test/server-core/storage-quota-placement.test.ts:43-69` | tighten | Drop unused pool, name and Drive ID options. Preserve pool 1 and derived values for `storage/placement.ts:200-255`. | 314, 354, 423, 574, 626 and 702 still control paths, sizes, owners and trash. | None |
| `test/server-core/storage-quota-placement.test.ts:71-85` | tighten | Drop unused pool and parent options. Use the explicit folder names both callers supply and remove the unused fallback at 78. Bind 1 and null for `storage/export.ts:452-464`. | 702 uses root folders with explicit IDs, names and paths. | None |
| `test/server-core/storage-quota-placement.test.ts:473-474` | keep | Batch wrapper fixes pool and time for `storage/placement.ts:844-864`. | 464 varies only batch items. | None |

## Proposal totals and checks

| Unit | Kept | Tightened | Consolidated | Cut | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Test declarations | 79 | 13 | 0 | 1 | 93 |
| Helper and step rows | 29 | 9 | 0 | 1 | 39 |

No reusable helpers would lose their last caller. One inline fixture would go with the formatter import. No shared helper signatures, production contracts or schemas change.

Keep the path table at `storage-quota-placement.test.ts:110` before narrowing route inputs. Preserve the schema version at `db-schema-migrations.test.ts:135-147` and raw GET and HEAD lengths and encoding checks at `server-http-lifecycle.test.ts:524-604` for other suites. Apply the formatter fixture and metadata assertion changes together. The lock cut leaves all worker and clock helpers in use.

The coordinator reported passes for `npm run typecheck:all`, `npm run lint`, `npm run check:deps` and `npm run check:guardrails`. No runtime tests ran for this proposal. There is no pretest hook or build prerequisite for server core. With repository dependencies installed, run the following at baseline and after approved edits. Investigate any existing failure before removing checks.

```powershell
npm run typecheck:all
npm run lint
npm run check:deps
npm run check:guardrails
npm run test:server-core
```

## Coverage gaps outside the proposal

- `server-http-lifecycle.test.ts:609-652` waits for an empty active-account set after a socket disconnect. It does not directly verify capacity release. `drive/jobs/rebalance.ts:257-262` releases reservations and clears account IDs separately. The explicit reservation check at 285 covers a different cancellation point.
- `db/init.ts:307-311` rejects multiple legacy Share Pools. The collision case at `db-schema-migrations.test.ts:638` covers an occupied reserved ID with one legacy Share Pool.
