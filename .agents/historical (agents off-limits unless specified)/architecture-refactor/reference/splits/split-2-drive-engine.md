# Split 2 audit: drive-engine (`src/server/drive/`)

Peers: `s2-failure` (Peer A, failure modes, concurrency, streaming) and `s2-harness` (Peer B, test seams, Drive fakes, fault injection, observability).
Scope: all 40 TypeScript files under `src/server/drive/`.
Status: consensus reached between Peer A and Peer B, with cross-split seams synced with Split 1 (`#42`, `#49`) and Split 4 (`#43`).

## Executive summary

`src/server/drive/` owns every call to Google Drive, OAuth token management, outbox draining, cold and delta sync, discrepancy scanning, streaming uploads and downloads, ZIP64 archive streaming, and multi-step transfer jobs. Zero tests exist for any of these 40 files today, and no test harness can run them without live Google OAuth credentials.

Our audit found two coupled problems. First, the engine has concrete concurrency, crash-recovery, protocol, and state-transition bugs across outbox ordering, delta folder renames, resumable upload 308/MD5 handling, conflict resolution ordering, ZIP abort handling, and multi-step job crash windows. Second, the module graph hardcodes Google endpoints, embeds real retry timers (up to 8 minutes for outbox dead-lettering), caches `sqlite.prepare()` statements in 6 files, holds mutable module state in 19 files, and drops error details during retries and background syncs.

Both peers `[Agreed]` on a narrow production seam (`TSUBASA_DRIVE_ENDPOINT`, `TSUBASA_DRIVE_RETRY_SCALE`, `AbortSignal` support in `withDriveRetry`, `resetDriveRuntimeStateForTests()`, and `getDriveDebugState()`) paired with a stateful loopback Fake Drive and OAuth HTTP server. That single fake serves Split 1 server tests, Split 2 drive-engine fault tests, Split 3 live browser E2E, and Split 4 CLI subprocess tests without shallow SDK object mocks.

## Coupling, testability, and runtime observability findings

### Google API, OAuth, and raw `fetch` boundary

- **Compact Drive SDK footprint.** `src/server/drive/` calls 12 `drive_v3.Drive` methods: `about.get`, `changes.getStartPageToken`, `changes.list`, `files.{copy,create,delete,get,list,update}`, and `permissions.{create,delete,list}`.
- **Three SDK client creation sites.** `client.ts:95` creates and caches `google.drive({ version: 'v3', auth })` in a `WeakMap` (`client.ts:9`), while `sourceAuth.ts:447,510` and `importDrive.ts:219` instantiate `google.drive(...)` directly. Passing `rootUrl` to `google.drive({ version: 'v3', auth, rootUrl })` in `googleapis@189` routes all 12 SDK methods to a local loopback URL with normal `Authorization: Bearer <token>` headers.
- **Six OAuth2Client creation sites.** `auth.ts:479,638,660`, `sourceAuth.ts:443,461`, and `importDrive.ts:217` construct `OAuth2Client` against production Google URLs. `google.auth.OAuth2` accepts an `endpoints` object (`oauth2AuthBaseUrl`, `oauth2TokenUrl`, `tokenInfoUrl`, `oauth2RevokeUrl`) to point auth URLs and token exchanges at a local server. `auth.ts:828-841` (`verifyDesktopAppClientId`) also fetches hardcoded `https://accounts.google.com/o/oauth2/v2/auth?...` with a 6s timeout and silently returns `{ isDesktop: true }` on network failure (`auth.ts:865-867`).
- **Fourteen direct `fetch()` calls across four files.** `transfer.ts:244-245,360-361,387,577-578`, `resumableUpload.ts:706-707,791-792,1313,1507,1678`, `downloadArchive.ts:541-542`, and `importDrive.ts:778-779,809,832-833,878`. Chunk PUTs, 308 probes, session deletes, and streaming PUTs already follow the `Location` header returned by resumable init, so only 8 base URLs need endpoint redirection.

### Module singletons, cached SQLite statements, and wall-clock timers

- **Six files cache `sqlite.prepare()` handles at module scope.** `outboxQueue.ts:165`, `outbox.ts:56`, `sync.ts:54-213`, `detectorScan.ts:134-209`, `rebalance.ts:124`, and `operationsDb.ts:42`. Reopening SQLite in-process breaks all six caches unless they are cleared or the test runner isolates each file in its own process.
- **Mutable module-level state across 19 files with no reset hook.** `client.ts:9,19` (`driveClientCache`, `recentDeletionUntilMs`), `auth.ts:81-90,873` (`authPool` and `fs.watch` at `auth.ts:219-243`), `mirror.ts:6-10`, `discrepancyCache.ts:6-9`, `outbox.ts:44-52`, `outboxQueue.ts:326`, `sync.ts:28,324,342`, `delta.ts:65`, `poolSync.ts:22`, `remoteTree.ts:327,449`, `resumableUpload.ts:163-175`, `transfer.ts:55`, `downloadArchive.ts:78,88` (starts an unref'd `setInterval` at module import), `backgroundJobs.ts:19`, `accountEvacuate.ts:50-51`, `crossPoolMove.ts:57-58`, `importDrive.ts:165-166`, `rebalance.ts:36`, and `sharePlanner.ts:252`.
- **Hardcoded retry and cooldown timers.** `errors.ts:183-208` (`withDriveRetry`, 5 retries from 500ms base, up to ~16s; `Retry-After: 0` still sleeps 250 to 500ms at `errors.ts:200-201`), `outbox.ts:98-104` (`2_000 * 2^(attempts-1)` up to 300s across `MAX_OUTBOX_ATTEMPTS = 8` in `outboxQueue.ts:160`, over 8 minutes to reach `dead`), `jobHelpers.ts:10,168-169` and `importDrive.ts:162,744-745` (duplicate ACL 404 backoff arrays), `detectorScan.ts:132,349` (`PENDING_SYNC_RETRY_DELAY_MS = 60_000`), and `client.ts:18` (`RECENT_DELETION_COOLDOWN_MS = 15_000`).

### Runtime observability gaps

- **Silent retries.** `withDriveRetry` (`errors.ts:179-211`) records no attempt count, HTTP status, Drive error reason, `Retry-After` delay, or socket code (`ECONNRESET`, `ETIMEDOUT`).
- **Hidden `pending_drive_sync` failures.** `getOutboxStatusSummary` (`outboxQueue.ts:721-794`) inspects `drive_outbox` and `backgroundJobs` only. Rows stuck in `pending_drive_sync` (including permanent failures at `attempts >= 8` in `outbox.ts:237-248`) have no status helper.
- **No stored sync error reason.** `sync.ts:677`, `delta.ts:430`, `client.ts:11-16`, and `poolSync.ts:128-137` flip `accounts.syncState` to `'error'` without persisting the failure message or timestamp.
- **Stripped outbox error metadata.** `outbox.ts:354-366` stores only `err.message`, dropping the HTTP status and Google Drive `reason`.
- **Opaque in-memory queues and locks.** Agents have no inspection helper for outbox worker state (`workerStopped`, `drainTimerAt`, `activeAccountDrains`, head-of-line blocked rows in `selectNextReadyForAccount`), resumable upload memory budget (`inFlightChunkBytesTotal`, `chunkBudgetWaiters.length`, `inFlightUploadPaths`, `activeUploadReservations`), `activeRebalanceAccounts`, `remoteFolderCache` generation/size, or unrevoked `transfer_job_shares` alongside `readTransferJobDiagnostics` (`crossPoolMove.ts:103-170`).

## Verified failure modes and bugs in live code

### Outbox ordering, retries, and idempotency

1. **Target overlap and leapfrog bugs (`outboxQueue.ts:369-401,448-472`).** `extractOutboxTargets` omits `normalizeFolderPath()` for `file_move`, `file_rename`, and `file_restore`. Worse, `file_move` records only destination folders (never the source folder) and `file_trash` records no `folderPaths` at all. When a `file_move` or `file_trash` fails transiently and enters backoff, a subsequent `folder_prune_account` or `folder_rename_account` targeting the source folder sees no target overlap in `targetsOverlap` and leapfrogs it, leaving orphaned remote folders or breaking folder renames. Conversely, `'/' === '/'` in `folderPathsOverlap` (`outboxQueue.ts:449`) makes one failed root-level file operation head-of-line block unrelated root-level file operations on that account.
2. **Batch 404 dead-lettering (`outboxExecutors.ts:324-337,360-382,398-424`).** Unlike `file_move` (`outboxExecutors.ts:216`), `folder_merge_account`, `folder_move_account`, and `folder_rename_account` do not tolerate `404`/`410` on individual items. One file or folder deleted remotely causes the entire batch op to fail, retry 8 times, go `dead`, skip `ensuredFolderPaths` and `pruneEmptyRemoteFolders`, and block subsequent overlapping ops.
3. **Non-idempotent parent updates on retry (`outboxExecutors.ts:199-214,368-381,408-423`).** `file_restore` (`outboxExecutors.ts:277`) checks whether `currentParents` already equals `[targetRemoteFolderId]` before setting `addParents` and `removeParents`. `file_move`, `folder_move_account`, and `folder_merge_account` skip that check, so a retry after a post-commit crash passes the same folder ID in both `addParents` and `removeParents`.
4. **Auth dead-lettering and drain hangs (`outbox.ts:89-96,325,450-541`, `outboxQueue.ts:545-589`).** `401` and `invalid_grant` immediately mark outbox rows `dead` on attempt 1 without calling `markAccountSyncError`. `drainOutboxForAccount` (`outboxQueue.ts:545-589`) hangs until its 60s timeout when an item re-fails into backoff (`countActiveForAccount` stays 1, so waiters are never notified) or when `workerStopped` is true (`outbox.ts:325`). `drainOutbox()` (`outbox.ts:450-541`) counts only `drive_outbox` rows and can return `drained: true` while `pending_drive_sync` still holds pending rows.

### Delta sync, cold recovery, and remote folder mirror

5. **External managed-folder rename/move leaves stale descendants (`delta.ts:192-250`).** Google Drive `changes.list` emits an event for a renamed or moved folder without emitting change events for its child files. `delta.ts` inserts the new folder path into SQLite and updates caches, but never removes the old folder row or rewrites descendant `files.virtual_path` and `folder_id` rows, then advances `lastSyncToken` past the change.
6. **Outbox suppression drops concurrent external edits (`delta.ts:175-177,398-407`).** Delta sync skips every change whose `fileId` is in `pendingOutboxDriveIds` and still advances `lastSyncToken` to `newStartPageToken`. An external edit or trash on that file while an outbox entry is pending or retrying is lost until a full cold sync.
7. **False-orphan `appProperties` wipe during cold sync (`sync.ts:399-526`).** `scanOrphanStampedFiles` (`sync.ts:475-500`) tests discovered `tsubasa_managed='true'` files against the `validFolderIds` snapshot captured earlier at `sync.ts:399`, without excluding `pendingOutboxDriveIds` or `pendingAppPropertyDriveIds`. A file uploaded or moved into a newly created mirrored folder during the crawl is flagged as an orphan and stripped by `clearOrphanAppProperties` (`sync.ts:526`).
8. **Cold vs delta unstamped divergence and split commit (`sync.ts:524,652-663`, `delta.ts:299`).** Cold sync indexes both stamped and unstamped files inside `_Tsubasa~ Pool N`, while delta sync ignores unstamped files (leaving them for the discrepancy detector). In `sync.ts:652-663`, `applySync()` commits files and folders in one SQLite transaction before updating `accounts.syncState` and `lastSyncToken` in a second write, so a crash between them leaves `syncState = 'syncing'` and drops `startToken`.
9. **Mirror cache stale-ID and generation-bump races (`mirror.ts:41-45,147-218`).** `setCachedRemoteFolder` overwrites `remoteFolderCache` without deleting the previous `driveIdToPathCache` mapping, so a later `evictRemoteFolderByDriveId` on the old ID evicts the new folder path and its descendants. If `bumpCacheGeneration` fires while a folder lookup/creation is in flight (`mirror.ts:150`), a second caller bypasses `inFlightFolderPromises` and both callers can issue `drive.files.create`, producing duplicate remote folders with the same name.

### Discrepancy detector and conflict resolution

10. **Drive-before-SQLite split-brain on conflict resolution (`detectorConflicts.ts:176-200,245-298,500-564`).** `replace_existing` trashes the existing file and clears its `appProperties` on Google Drive first (`detectorConflicts.ts:249-258`), updates the replacement file second (`:272-284`), and commits SQLite third (`:286`). Failure in step 2 or an `ItemConflictError` in step 3 leaves the active file trashed on Drive while SQLite still points to it. Single and batch `keep_both` (`:176-200`, `:500-564`) rename and stamp files on Drive before SQLite commit, leaving renamed orphans on `ItemConflictError`.
11. **Cache expiry and stale scan hazards (`detectorScan.ts:386-412,564-566,723-783`, `detectorConflicts.ts:226-243`).** If the 30s `discrepancyCache` expires before a user clicks `replace_existing` on an unindexed sibling conflict and `replacedDriveFileId` is omitted, `findCachedSiblingAtPath` returns `null` and the competing unindexed file is never trashed. `missingRemote` (`detectorScan.ts:775`) does not exclude `pendingAppPropertyDriveIds`, `pending_drive_sync`, or files uploaded into folders created after `resolveRemoteFolderTree` (`:493`). `performEjectFileToDriveRoot` (`:386-412`) removes cached `driveFileParentsCache` parent IDs without checking whether the file moved since the last scan.

### Resumable upload, chunked transfer, and ZIP/Range downloads

12. **308 missing-`Range` offset bug (`resumableUpload.ts:1342`).** In Google Drive's resumable protocol, HTTP 308 without a `Range` header means 0 bytes were received. `uploadResumableChunkInternal` passes `end + 1` as the fallback to `parseDrive308Offset` (unlike `probeOrResumeUploadJob` at `:1517`, which correctly falls back to `0`), causing the server to report `offsetBytes = end + 1` and skip chunk 0.
13. **Poisoned MD5 hasher on mid-chunk retry (`resumableUpload.ts:1264-1322`).** Streaming a chunk updates `tracker.hash` incrementally (`:1286`). If `fetch` fails mid-chunk, `tracker.nextOffset` remains `start` even though `tracker.hash` already absorbed partial bytes. Retrying the same chunk satisfies `tracker.nextOffset === start`, feeds the chunk bytes into the already-mutated hasher, fails final MD5 verification (`:1410` or `:1417`), and deletes a valid remote Drive file.
14. **Chunk memory budget deadlock on abort (`resumableUpload.ts:220-224`).** When the head waiter in `chunkBudgetWaiters` aborts, `onAbort` splices it out without calling `drainChunkBudgetWaiters()`. Smaller waiters queued behind it remain stalled until an unrelated chunk finishes.
15. **Unserialized probe/cancel and resume accounting gaps (`resumableUpload.ts:164,166,1463-1707`, `transfer.ts:55,432-520`).** `probeOrResumeUploadJob` and `cancelUploadJob` do not run through `serializeJobChunk`, allowing an in-flight final chunk to commit and overwrite `status = 'completed'` after cancellation. `probeOrResumeUploadJob` 200 OK (`:1616-1646`) skips the remote byte-size check, and resuming deletes `activeUploadHashes` (`:1518`), skipping MD5 verification when `X-Local-Md5` is absent. In-memory `recordedTransferBytesByJob` (`:166`) resets across restarts, double-counting prior bytes in `transfer_logs`. `transfer.ts:55` and `resumableUpload.ts:164` maintain separate `inFlightUploadPaths` maps, neither `transfer.ts:444-520` nor `resumableUpload.ts:378-489` re-checks `conflictMode === 'reject'` inside the commit transaction, and `transfer.ts:432-437` leaks `driveData.id` on Google Drive on stream byte-count mismatch.
16. **ZIP cancel hang, 403 rate-limit drop, and Range download gaps (`errors.ts:208`, `downloadArchive.ts:534-562`, `zipStream.ts:429-433,483-489`, `transfer.ts:54,572-607`).** `withDriveRetry` sleeps with plain `setTimeout` and ignores `AbortSignal`, so canceling a ZIP stream while `openDriveEntryStream` is backing off blocks `cancel()` and `generator.return()` up to 60s. `downloadArchive.ts:551-556` constructs its error without reading the response body, so `isRateLimit403` (`errors.ts:117-130`) never retries 403 `rateLimitExceeded` on archive downloads. `transfer.ts:54,572-607` accepts multi-range headers without forwarding Drive's `multipart/byteranges` `Content-Type` and performs zero retry on transient download errors. ZIP64 layouts (>4 GiB offsets/sizes) and mid-stream size drift have no automated extractor verification.

### Multi-step persisted jobs and file operations

17. **Post-commit source-delete crash window (`accountEvacuate.ts:482-528`, `crossPoolMove.ts:695-790`, `rebalance.ts:345-365`).** All three commit the file's new account and `drive_file_id` in SQLite first, then call `deleteRemoteFileIgnoreNotFound` on the old Drive file outside the transaction (only enqueuing outbox on a thrown error). A crash between commit and remote delete permanently orphans the source copy on Drive with no outbox record and blocks `removeAfterEvacuate` or `switchAccountPool`.
18. **Pre-commit crash duplicate window (`importDrive.ts:1229-1365`, `accountEvacuate.ts:441-518`, `crossPoolMove.ts:674-778`, `rebalance.ts:306-350`, `share.ts:254-381`, `operationsCopy.ts:452-516`).** Crashing after remote copy/stream succeeds and before SQLite commits leaves a stamped file on target Drive; resuming the job copies it again and creates a duplicate.
19. **TOCTOU capacity, missing verification, and conflict-mode violations.** Async `validateTargetPlacement` runs before `reserveAccountCapacity` in concurrent loops (`accountEvacuate.ts:422-423`, `crossPoolMove.ts:654-655`, `transfer.ts:170-198`, `resumableUpload.ts:625-640,909-924`). `rebalance.ts` and `operationsCopy.ts` skip `reserveAccountCapacity` and skip MD5/size verification entirely (`rebalance.ts:306-319` discards `size` and `md5Checksum` even though it requests them). `crossPoolMove.ts:698-725` and `importDrive.ts:1090-1117,1277-1307` overwrite concurrently created files despite `reject`/`skip`/`keep_both`, and `crossPoolMove.ts:1164-1193` allows duplicate `finalDestPath` rows in one batch under `overwrite`.
20. **Temporary permission, Share Pool, and startup-recovery leaks.** `crossAccountCopy.ts:58-105` has no persisted cleanup if the process dies before `permissions.delete`. `share.ts:310-381` creates `anyone:reader` public links before SQLite commits and leaves accounts moved into Share Pool on failure. `cancelAccountEvacuationJob` (`accountEvacuate.ts:1024`) and `cancelCrossPoolMoveJob` (`crossPoolMove.ts:1352`) revoke folder shares while active workers are still copying. `recoverOrphanedTransferJobsOnStartup` (`importDrive.ts:1705-1715`) skips `kind = 'upload'` jobs. `importDrive.ts:880` calls `sourceRes.body.cancel()` after `pipeThrough` (`:847`) has already locked the stream. `operationsMove.ts:41-53` and `operations.ts:38-80,104-159,226-233` plan asynchronously outside `sqlite.transaction().immediate()`. `trash.ts:109` uses a non-global `.trashed-*` regex (stripping only one suffix) and `restoreFile` skips `assertFolderPathNotOccupiedByFile`.

## Verification spec and consensus matrix

Every item below was cross-verified by both peers and tagged `[Agreed]`, `[Dropped]`, or `[Escalated]`.

### `[Agreed]` S2-1: Narrow production seams and stateful Fake Drive + OAuth HTTP server

- Add one optional endpoint seam (`TSUBASA_DRIVE_ENDPOINT`, default Google production) routed through shared `createDriveClient()` (used by `client.ts:95`, `sourceAuth.ts:447,510`, `importDrive.ts:219`), shared `createOAuth2Client()` (`auth.ts`, `sourceAuth.ts`, `importDrive.ts`), `verifyDesktopAppClientId` (`auth.ts:828`), and the 8 hardcoded upload/media `fetch` base URLs. Zero behavior change when unset.
- Add `TSUBASA_DRIVE_RETRY_SCALE` (or injectable delay/clock options) scaling `withDriveRetry`, `outbox.ts` backoff, ACL 404 backoff arrays (`jobHelpers.ts`, `importDrive.ts`), `PENDING_SYNC_RETRY_DELAY_MS`, and `RECENT_DELETION_COOLDOWN_MS`.
- Add `signal?: AbortSignal` support to `withDriveRetry` (`errors.ts:179-211`) so cancelled ZIP streams and jobs abort retry sleeps immediately.
- Add `resetDriveRuntimeStateForTests()` clearing all 19 stateful drive modules' Maps, Sets, and timers (stopping `downloadArchive.ts:88` sweep timer or clearing tickets) and optionally clearing the 6 cached `sqlite.prepare()` holders (`outboxQueue.ts:165`, `outbox.ts:56`, `sync.ts:54-213`, `detectorScan.ts:134-209`, `rebalance.ts:124`, `operationsDb.ts:42`) when a DB is reopened.
- Build one stateful loopback Fake Drive + OAuth HTTP server (`127.0.0.1:0`) implementing:
  - The 12 `drive_v3` REST routes, OAuth `/token` and `/oauth2/v2/auth`, multipart uploads, resumable sessions (`Location`, chunk `Content-Range`, `308` with missing/partial/full `Range`, `bytes */total` probe, `DELETE`, `404`/`410` expiry, real MD5 calculation), and `?alt=media` Range 200/206/416 downloads.
  - Per-account Bearer token isolation and real cross-account ACL checks (`permissions.{create,delete,list}`).
  - Monotonic `changes.list` page tokens with injectable `410` expiry.
  - Both programmatic and `/_control/*` HTTP fault injection: status injection (`401`, `403 rateLimitExceeded`, `404`, `410`, `429` + `Retry-After`, `500`/`503`), mid-stream socket abort, remote MD5/size corruption, request barriers for deterministic concurrency races, and direct external Drive mutations.

### `[Agreed]` S2-2: Outbox ordering, retry, idempotency, and drain suite

- Overlap and leapfrog tests: blocked `file_move` or `file_trash` followed by `folder_prune_account` / `folder_rename_account` on the same source folder; normalized vs trailing-slash paths; unrelated root-level `'/'` operations not blocking each other.
- Batch 404 resilience: missing remote file/folder inside `folder_merge_account`, `folder_move_account`, and `folder_rename_account` completes remaining items and prunes source folders instead of dead-lettering.
- Retry idempotency: simulated crash after Drive commits a move/rename, verifying retry does not send `addParents === removeParents` and converges cleanly.
- Auth and drain edge cases: `401`/`invalid_grant` marks account sync error; `drainOutboxForAccount` handles re-failed backoff items and `workerStopped = true` without 60s hang; `drainOutbox()` accounts for `pending_drive_sync`.

### `[Agreed]` S2-3: Sync, delta, cold recovery, and mirror concurrency suite

- Cold crawl capturing `startPageToken` before crawling, replaying mid-crawl remote edits on the next delta sync, and verifying atomic `applySync()` + `lastSyncToken`/`syncState` persistence.
- `changes.list` `410` expired-token automatic fallback to cold sync.
- External managed-folder rename/move in Fake Drive verifying old folder removal and descendant `files.virtual_path`/`folder_id` updates.
- Outbox suppression vs concurrent external edits on the same `driveFileId` so external trashes/edits are not silently dropped when `lastSyncToken` advances.
- Concurrent upload into a newly created mirrored folder while `runColdReconciliation` runs, using a Fake Drive request barrier to verify `scanOrphanStampedFiles` does not wipe the new file's `appProperties`.
- `mirror.ts` tests: generation-bump race under concurrent `ensureRemoteFolderHierarchy` (no duplicate remote folders) and overwriting cached folder IDs followed by `evictRemoteFolderByDriveId` on the old ID.

### `[Agreed]` S2-4: Discrepancy detector and conflict resolution suite

- Deterministic classification across all five buckets (`overCeiling`, `conflicts` for indexed and unindexed siblings, `unindexed`, `modified`, `missingRemote`), including sibling tie-breaking by `discrepancyType`, `modifiedTime`, and `driveFileId`.
- `replace_existing` and `keep_both` (single and batch) fault injection: fail Drive step 2 or force SQLite `ItemConflictError` to verify no trashed-active split-brain or renamed remote orphans; verify `replace_existing` on unindexed sibling conflicts after `discrepancyCache` expiry.
- Concurrent upload during `scanAccountDiscrepancies` (`missingRemote` false-positive guard) and `pending_drive_sync` retry/404 cleanup lifecycle.

### `[Agreed]` S2-5: Resumable upload and streaming transfer suite

- Small multipart (`<= 5 MiB`) vs chunked resumable (`> 5 MiB`) uploads against Fake Drive with real MD5 verification and remote cleanup on MD5/size mismatch.
- Protocol edge cases: Drive `308` with no `Range` header (must resume at offset `0`, not `end + 1`), Drive `308` with partial `Range`, and mid-chunk socket drop followed by retry of the same chunk (must not poison MD5 hasher).
- Memory budget concurrency: aborting a large head waiter in `acquireChunkMemoryBudget` immediately unblocks smaller queued waiters.
- Serialization and restart recovery: concurrent chunk PUT vs `probeOrResumeUploadJob` and `cancelUploadJob`; `404`/`410` session expiry restart from byte 0; 200 OK probe size and MD5 verification; post-restart `transfer_logs` byte accounting without double-counting.
- Cross-module conflict enforcement: shared in-flight path tracking across `transfer.ts` and `resumableUpload.ts`, transactional `conflictMode === 'reject'` enforcement, zero orphan Drive files on stream byte mismatch, and Range download `200`/`206`/`416` behavior (including multi-range handling).

### `[Agreed]` S2-6: ZIP64 streaming and archive download suite

- Feed `createStreamingZip` output into a real ZIP64 extractor/verifier (`yauzl` or Node binary parser) covering standard files, directories, UTF-8 names, Windows-reserved and case-insensitive collision sanitization, and CRC32 validation.
- Synthetic >4 GiB ZIP64 layout test (`calculateZipLayout` + header/data-descriptor/central-directory/ZIP64-EOCD byte assertions) verifying exact `Content-Length` match and APPNOTE 4.5.3 field ordering without allocating 4 GiB of RAM.
- Fault tests: mid-stream file size drift cleanly aborts the stream; Drive `403 rateLimitExceeded` retries when response body is parsed; `AbortSignal` cancel during `withDriveRetry` backoff settles immediately instead of blocking up to 60s.

### `[Agreed]` S2-7: Multi-step persisted jobs, crash recovery, and file operations suite

- `accountEvacuate`: full evacuation, `removeAfterEvacuate` outbox drain guard, crash between SQLite commit and source Drive delete, cancel while workers are active (shares not revoked out from under in-flight copies), and concurrent capacity-reservation contention.
- `crossPoolMove`: multi-file/folder move across pools, `reject`/`skip`/`keep_both`/`overwrite` (including same-batch duplicate `finalDestPath` under `overwrite`), post-commit source cleanup crash recovery, and empty source folder pruning.
- `importDrive`: folder-level copy mode, My Drive `root`-split strategy (top-level subfolders copy, loose root files stream), `403` `writersCanShare=false` stream fallback, 750 GB daily-cap pause and resume, `sourceRes.body` cancel after `pipeThrough`, and non-interactive startup/cancel share revocation.
- `rebalance`, `share`, `crossAccountCopy`, and `operations*`/`trash`: MD5/size verification on copies, `share.ts` SQLite commit vs `anyone:reader` permission ordering and failure rollback, `recoverOrphanedTransferJobsOnStartup` covering `kind = 'upload'` jobs and internal/external `transfer_job_shares`, concurrent `operationsMove`/`operationsCopy` TOCTOU safety, and `trash.ts` double-displaced `.trashed-*` restore + file-vs-folder collision guard.

### `[Agreed]` S2-8: Runtime observability and debug tooling

- Expose `getDriveDebugState()` reporting outbox worker status (`workerStopped`, `drainTimerAt`, `activeAccountDrains`, blocked targets), `pending_drive_sync` counts and failures, `inFlightUploadPaths`, `inFlightChunkBytesTotal`/`chunkBudgetWaiters.length`, `activeUploadReservations`, `activeRebalanceAccounts`, active job IDs, `remoteFolderCache` generation/size, unrevoked `transfer_job_shares`, and recent retry/sync errors.
- Plug `getDriveDebugState()` into Split 1's `TSUBASA_DEBUG=1` `GET /api/debug/state` (`S1-7`).
- Add a bounded structured retry/error ring buffer in `errors.ts` (`withDriveRetry`), include `pending_drive_sync` in `getOutboxStatusSummary`, preserve HTTP status and Drive `reason` in outbox `last_error`, and persist `lastSyncError` when accounts transition to `syncState = 'error'`.

### `[Dropped]` explicitly rejected candidates

- **Shallow `drive_v3.Drive` SDK object mocks.** They bypass all 14 raw `fetch()` paths (multipart framing, resumable `Location`/`308`/`Content-Range`, Web Streams `duplex: 'half'`, `?alt=media` Range), cannot cross process boundaries for CLI or Playwright E2E, and tend to confirm mocked return values instead of catching real protocol bugs.
- **TypeScript-redundant assertions.** Tests checking payload interfaces, enum exhaustiveness, or return types already enforced by `tsconfig.server.json`.
- **Implementation-mirroring helper tests.** Pure arithmetic or regex restatements (`formatBytes`, trivial `normalizeMd5` wrappers, or static error-message string snapshots).

### `[Escalated]` items

None. Peer A and Peer B reached unanimous agreement on all findings, specs `S2-1` through `S2-8`, and `[Dropped]` items.

## Cross-split seam alignment

- **Split 1 (`server-core`, confirmed in `#42` and `#49`):**
  - `TSUBASA_DRIVE_ENDPOINT` and `TSUBASA_DRIVE_RETRY_SCALE` plug directly into Split 1's process-per-file temp `TSUBASA_HOME` + `startTsubasaServer({ port: 0, skipBackgroundStartup: true })` harness (`S1-1`, `S1-6`).
  - Within a test file, SQLite stays open, tables are truncated, and tests call both `resetServerCoreStateForTests()` and `resetDriveRuntimeStateForTests()` so cached `sqlite.prepare()` statements in both splits remain valid.
  - `getDriveDebugState()` (`S2-8`) mounts inside Split 1's `TSUBASA_DEBUG=1` `GET /api/debug/state` (`S1-7`).
- **Split 4 (`cli-ext`, confirmed in `#43`):**
  - The same loopback Fake Drive + OAuth HTTP server (`/_control/*`) serves real `dist/cli/index.js` subprocess tests across both HTTP and `--local` modes (`upload` fast-path and chunked `UPLOAD_SESSION_EXPIRED`, `download` `.part` 206/200/0-byte/hash-mismatch, `import drive`, and `sync`).
  - Split 4's `S4-1` env sanitizer strips inherited `TSUBASA_*` vars by default and explicitly forwards `TSUBASA_DRIVE_ENDPOINT` and `TSUBASA_DRIVE_RETRY_SCALE` when configured.
- **Split 3 (`client-web`):**
  - Live-server Playwright E2E (Split 3 Mode B) can launch Split 1's local server against the same Fake Drive endpoint to test real browser XHR uploads, download tickets, and NDJSON rebalance streams with zero live Google accounts.
