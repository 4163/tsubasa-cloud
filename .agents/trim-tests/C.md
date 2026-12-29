# C. Drive reconciliation, outbox and sync

Test lines mark declarations. Production paths start at `src/server/drive/` unless marked otherwise. Each remaining proof stays in the named test unless another location is given.

### `test/drive/discrepancies.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 237 | keep | `discrepancies/scan.ts:66-92,225-324,407-531` ranks siblings and verifies missing IDs. | Five buckets, exact matches across accounts, three tie breakers, trash, ejection and 404. | None |
| 494, 516 | keep | `discrepancies/conflicts.ts:243-299` compares indexed identity and resolves unindexed sibling paths live. | Stale targets reject before any PATCH, including moves, removal and replacement. | None |
| 529, 567 | keep | `discrepancies/provisional.ts:102-130` checks both row equality and later outbox writes. Folder writes nest IDs in the payload. | Single and batch retries preserve names and checksum. Equal full rows after round trips force the later-write guard. | None |
| 594 | keep | `discrepancies/conflicts.ts:603-621` runs bounded PATCHes. `discrepancies/provisional.ts:171-185` rolls each failure back. | SQLite cleanup while a sibling is blocked, then final counts and remote state. | None |
| 621 | keep | `discrepancies/conflicts.ts:532-575` adds committed IDs to the batch guard. | Duplicate input returns one success and one failure with one local file. | None |
| 636 | keep | `discrepancies/conflicts.ts:327-329` checks pending writes on both accounts. | A different owner's rename blocks replacement before PATCH. | None |
| 651 | keep | `outbox/executors.ts:303-313,323-337` rechecks name and parents after the incoming PATCH. | A renamed target stays live and trash remains queued. Outbox 1053 covers reindexing instead. | None |
| 672 | keep | `outbox/queue.ts:501-507` recovers unclaimed processing rows. `outbox/executors.ts:253-305` sequences conditional trash. | The old target survives through the PATCH barrier. Replay stamps the checksum and then trashes it. | None |
| 704 | keep | `discrepancies/provisional.ts:130-145` restores displaced rows when the incoming PATCH fails. | SQLite and both remote files survive failure. A retry replaces the old row. | None |
| 785 | keep | `discrepancies/conflicts.ts:128-144,243-262` snapshots an implicit target before the incoming GET. | A new winner during GET triggers a conflict without Drive mutation. Line 494 supplies an explicit target. | None |
| 855 | keep | `outbox/executors.ts:273-313` persists failed conditional trash. `outbox/queue.ts:600-612` needs the path after replacement. | The stored path and clearing flag survive failure. Drain clears old tags and trashes the target. | None |
| 917 | keep | `discrepancies/conflicts.ts:197-229,520-621` reserves copies after metadata fetch and before PATCH. | Competing names, failed single rollback, batch numbering and partial success. | None |
| 1082 | keep | `discrepancies/cache.ts:52-59` expires reports. `discrepancies/conflicts.ts:267-273` rescans for the sibling. | Forced expiry, correct victim and clean rescan. | None |
| 1127 | tighten | Drop request reset and GET assertion at 1150, 1152. `discrepancies/indexing.ts:294-322` must detach the current parent. | The external move plus 1154-1160 checks root-only parentage, cleared flag and rescan. The fake retains unremoved parents at `test/helpers/fakeDriveServer.ts:1532-1541`. | None |
| 1163 | keep | `discrepancies/scan.ts:333-395,461-528` rechecks pending IDs and parent membership. | Mid-scan upload, relocation and pending stamp yield no false missing or conflicting files. Sync 1013 checks a different writer. | None |
| 1255 | tighten | Remove 1326-1348. `outbox/worker.ts:253-285` deletes pending stamps on 404 before incrementing attempts. Drop 1289 and the unused `attempts` projection and type at 1287-1288. | Outbox 986 checks the same worker branch with a missing remote and a local row. Keep the attempts wait at 1283, 500 error, retry and immediate 404 via `discrepancies/indexing.ts:227-268`. | Local `goneDrainId` fixture only |

### `test/drive/outbox.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 197, 272 | keep | `operations/move.ts:217-223` and `operations/trash.ts:54-62` emit source paths. `outbox/queue.ts:589-612,680-734` also reads legacy file IDs. | Normalized source and ancestor blockers, legacy fallback and unrelated ready work. | None |
| 355 | keep | `outbox/queue.ts:528-545,680-734,1207-1242` excludes root from overlaps but retains ID ordering. | Selection, blocked diagnostics and a real cycle leave only related work pending. | None |
| 433, 536 | keep | `outbox/executors.ts:421-565` handles missing rename, move and merge members separately. | 404 PATCH and 410 GET still allow sibling changes and duplicate cleanup. Merge creates empty destinations and prunes source. | None |
| 601 | keep | `outbox/executors.ts:88-98,227,387,483,533` computes parent changes at four call sites. | Request parameters catch overlapping or unnecessary parent changes that fake Drive can mask. Keep final parents, restore and prune checks. | None |
| 796 | keep | `outbox/worker.ts:287-304,405-416` records auth failures independently. | 401 covers both queues. Revoked refresh covers ordinary outbox. Check dead counts, exhausted stamps and account error state. | None |
| 914 | keep | `outbox/queue.ts:897-957,1010-1033` distinguishes backoff, stopped entry and active cancellation. | Rejection reason and elapsed bounds catch hangs. Keep the PATCH barrier and settlement wait. | None |
| 986 | keep | `outbox/worker.ts:217-285,456-483,529-547` includes stamps and offsets prior exhausted work for scoped drains. | Missing and live stamp IDs disappear, live metadata changes, previous exhaustion counts only globally. | None |
| 1053 | keep | `outbox/executors.ts:320-350` checks local indexing after the final GET. | A newly indexed target stays live, PATCH count stays zero and work fails for retry. | None |
| 1083 | keep | `outbox/queue.ts:736-789` propagates folder prerequisites to stamps. `outbox/worker.ts:355-362` schedules the next retry. | Timer points to the folder retry. Deleting that blocker lets both dependent writes drain. | None |
| 1111 | keep | `outbox/queue.ts:711-734,1385-1393` propagates dead blockers until retry. | Unrelated work proceeds, no timer spins and retry restores the final file and stamp. | None |
| 1155, 1187 | keep | `outbox/queue.ts:754-788` carries pre-scope deadlines only for dependencies. `outbox/worker.ts:584-611` handles stalled drains. | Dead chains ignore unrelated older retries. A required older retry delays and then releases the scoped rename. | None |
| 1209 | keep | `outbox/queue.ts:830-887` wakes coalesced rows. `outbox/executors.ts:650-678` reads current metadata. | One pending row, no file or folder suppression, latest root tags despite a dead file op. | None |

### `test/drive/sync-delta-mirror.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 275 | tighten | Drop 369. `sync/cold.ts:188-221,341-444` excludes unstamped files and preserves pending stamps. | Exact paths at 364-368 already exclude the external file. Keep token capture, replay and both rollback triggers for cold and `sync/delta.ts:995-1035`. | None |
| 450 | keep | `sync/delta.ts:254-272,1065-1072` handles expired tokens under the sync lock. | Cold rebuild, refreshed stored token and empty follow-up delta. | None |
| 499 | keep | `sync/delta.ts:496-539,630-731,854-862,1053-1056` rewrites and prunes subtrees. | Warm and cleared cache, shared or empty parents, folder-only invalidation, external trash versus ejection. | None |
| 702 | keep | `sync/delta.ts:337-359,509-538,732-843` uses prefix bounds and rebuilds restored subtrees. | Mixed-case sibling survives rename, eviction, trash and restore. | None |
| 734 | keep | `sync/delta.ts:517-520,549-557,1023-1034` defers removed folders with queued children. | Token and local rename survive until drain. Persistent mapping enables deletion after cache clear. | None |
| 764, 794 | keep | `sync/delta.ts:299-305` falls back on missing root coverage. `sync/cold.ts:428-440` can seed mappings while holding the token. | Reused path keeps new descendants. Dead rename holds progress while an unrelated folder deletion still replays. | None |
| 838 | keep | `sync/delta.ts:435-453,521-538,860-861` restores sibling mappings on ejection. | Two simultaneous same-name Drive folders retain the surviving file and path. | None |
| 860 | keep | `sync/localWrites.ts:7-19` observes writes even if drained between refreshes. See `sync/cold.ts:331-333,428-444` and `sync/delta.ts:981-1034`. | Four orphan PATCH races protect a local rename and hold the token. | None |
| 900 | keep | `sync/delta.ts:542-547,867-879,949-977,1023-1034` holds a suppressed page. | Sibling edits apply immediately. External trash and content replay after drain with the local rename intact. | None |
| 1013 | keep | `sync/cold.ts:293-350` rechecks orphan ancestry and limits pruning to prior files. | New upload survives with tags and row. Pending stamp survives, real orphan loses tags, later folder deletion removes the upload. | None |
| 1100 | keep | `core/mirror.ts:61-96,127-155,192-212,271-306` maintains paired indexes and serializes creation across generations. | Stale eviction preserves replacement and child. Three concurrent callers share one remote hierarchy. | None |
| 1150 | keep | `sync/pool.ts:110-184`, `accounts/hydration.ts:89-110,254-306` and `core/remoteTree.ts:464-495` distinguish new and existing accounts. | Startup, sync-all, import, preferred-pool hydration and offline reassignment protect remote roots. | None |
| 1357, 1457 | keep | `core/poolRegistry.ts:62-116` reconciles UID, timestamp and slug. `accounts/hydration.ts:142-146` selects backfill recipients. | Collision suffix, quiet legacy roots, newer matching UID adoption and repair of foreign or missing UID without source writes. | None |
| 1576 | keep | `core/remoteTree.ts:347-375` stamps or clears metadata. `sync/delta.ts:577-588` handles root changes separately. | Pool switch, cache retention, source exclusion, propagation and Share Pool cleanup. | None |
| 1671 | keep | `sync/accountMove.ts:178-225,295-303` rebinds files and prunes only vacant source folders. | Exact pool paths, trashed sibling, local empty and resync counts. Reuse the reader below without altering assertions. | None |
| 1792 | keep | `sync/accountMove.ts:86-92,228-265,418-424` targets mirrored accounts and drains only active prunes. | Only the matching account receives work. Sequential moves drain prunes and reject an unrelated rename. | None |
| 1904 | keep | `accounts/hydration.ts:284-306` changes pool on the same root. `src/server/db/init.ts:76-81` clears paths. | Remote cleanup and destination survival through `sync/delta.ts:299-305` fallback. `test/server-core/db-schema-migrations.test.ts:304-305` changes root ID. | None |

### Embedded helpers and steps

Count each named helper or hook once. Setup includes quota constants and dynamic bindings. Each test owns its inline seeds, barriers, faults and triggers.

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `test/drive/discrepancies.test.ts:16-18` | keep | `md5Hex` supplies independent content hashes for `discrepancies/scan.ts:245-251`. | 237, 529, 672 and acceptance fixtures. | None |
| `test/drive/discrepancies.test.ts:20-33` | keep | `waitForCondition` bounds asynchronous rollback and background stamps at `discrepancies/actions.ts:76-79`. | 594, 1255 retain predicate waits. | None |
| `test/drive/discrepancies.test.ts:55-106` | keep | `before` binds the fake endpoint and temporary SQLite before imports. | All 18 declarations use isolated accounts. | None |
| `test/drive/discrepancies.test.ts:108-114` | keep | `beforeEach` resets fake Drive and `debugState.ts` caches. | 1082 starts without stale reports. | None |
| `test/drive/discrepancies.test.ts:116-120` | keep | `after` stops worker activity and closes test resources. | 1255 leaves no test server running. | None |
| `test/drive/discrepancies.test.ts:122-175` | keep | `registerAccountWithPoolRoot` supplies the registered root required by `discrepancies/scan.ts:119-139`. | 237 needs two accounts. | None |
| `test/drive/discrepancies.test.ts:177-193` | keep | `seedLocalFolder` links nested parent IDs for `discrepancies/indexing.ts:193-208`. | 855 uses a nested replacement path. | None |
| `test/drive/discrepancies.test.ts:195-231` | tighten | No `seedLocalFile` caller passes `poolId`, `mimeType` or `isTrashed`. Remove those options and branches, retaining 1, `text/plain`, 0 and NULL. | 237 still varies size and hash. 855 still seeds a nested file. | None |
| `test/drive/discrepancies.test.ts:233-235` | keep | `getFakeFile` reads remote state through `test/helpers/fakeDriveServer.ts:3104`. | 41 calls check postconditions across the suite. | None |
| `test/drive/outbox.test.ts:36-72` | keep | `before` configures the fake endpoint and scaled retries before imports. | 796 and 914 use real worker retries or errors. | None |
| `test/drive/outbox.test.ts:74-80` | keep | `beforeEach` resets timers and account drains via `outbox/worker.ts:206-215`. | 986 starts independently of 914's worker stop. | None |
| `test/drive/outbox.test.ts:82-86` | keep | `after` stops the worker and closes test resources. | All 15 declarations share this teardown. | None |
| `test/drive/outbox.test.ts:88-135` | keep | `registerAccount` supplies both fresh and expired fake credentials to `core/client.ts`. | 796 reaches token refresh. | None |
| `test/drive/outbox.test.ts:137-153` | keep | `seedLocalFolder` supplies the destination and parent chain for `operations/move.ts`. | 197 and nested seeds at 272. | None |
| `test/drive/outbox.test.ts:155-185` | tighten | No `seedLocalFile` caller passes `poolId`, `sizeBytes` or `isTrashed`. Remove those options and branches, retaining 1, 16, 0 and NULL. | 197, 272, 796, 986, 1053, 1083 and 1111 still use identical rows. | None |
| `test/drive/outbox.test.ts:187-195` | keep | `markOutboxFailedWithFutureBackoff` makes retry order deterministic at `outbox/queue.ts:711-734`. | 197, 272, 355 use a future deadline. | None |
| `test/drive/sync-delta-mirror.test.ts:46-121` | keep | `before` binds fake Drive and SQLite before loading sync and account modules. | All 19 declarations share this setup. | None |
| `test/drive/sync-delta-mirror.test.ts:123-129` | keep | `beforeEach` clears accounts and mirror state via `debugState.ts`. | 1100 starts with clean forward and reverse indexes. | None |
| `test/drive/sync-delta-mirror.test.ts:131-135` | keep | `after` resets Drive state and closes test resources. | The suite releases its temporary home and server. | None |
| `test/drive/sync-delta-mirror.test.ts:137-166` | tighten | Remove the unused `includeTokens` option at 140 and guard at 155, 165. Every caller writes tokens. | 1150 still removes the token file at 1336 for offline switching. | None |
| `test/drive/sync-delta-mirror.test.ts:168-200` | keep | `registerPoolAccount` seeds a root without a change event for `sync/cold.ts:183-193`. | Cold and incremental scenarios start at a known token. | None |
| `test/drive/sync-delta-mirror.test.ts:202-244` | keep | `listLocalFiles` reads committed rows after `sync/delta.ts:995-1035`. | 499 needs account scope and 702 reads all rows. | None |
| `test/drive/sync-delta-mirror.test.ts:246-251` | keep | `listLocalFolderPaths` orders persisted paths by pool. | 499 and 702 use this reader. Reuse it in 1671. | None |
| `test/drive/sync-delta-mirror.test.ts:253-257` | keep | `getAccountSyncState` reads stored progress after `sync/cold.ts:440` and delta. | 275, 450 and 900 compare tokens and state. | None |
| `test/drive/sync-delta-mirror.test.ts:259-273` | keep | `seedCachedDiscrepancyReport` primes the cache before `sync/delta.ts:1053-1056`. | 499 checks invalidation even on empty-folder changes. | None |
| `test/drive/sync-delta-mirror.test.ts:706-713` | keep | Local `seed` builds case-distinct nested trees for prefix operations. | 702 uses both spellings. | None |
| `test/drive/sync-delta-mirror.test.ts:768-776` | keep | Local `seed` controls change events for `sync/delta.ts:299-305` recovery. | 764 distinguishes silent replacement from replay. | None |
| `test/drive/sync-delta-mirror.test.ts:842-848` | keep | Local `seed` creates parallel same-path IDs for `sync/delta.ts:435-453`. | 838 ejects only one. | None |
| `test/drive/sync-delta-mirror.test.ts:1190-1193` | keep | `getPoolIds` reads all pools after `core/remoteTree.ts:480-495`. | 1150 checks both startup and later imports. | None |
| `test/drive/sync-delta-mirror.test.ts:1679-1694` | keep | `seedManagedPath` also creates empty managed folders scanned at `sync/accountMove.ts:275-280`. | 1671 includes an empty hierarchy. | None |
| `test/drive/sync-delta-mirror.test.ts:1696-1716` | keep | `seedRemoteManagedFile` provides virtual IDs and trash state for `sync/accountMove.ts:150-170`. | 1671 uses both active and trashed inputs. | None |
| `test/drive/sync-delta-mirror.test.ts:1747-1749` | cut | `listPoolFolders` repeats the exact query and projection at 246-251. | Replace calls at 1753, 1754, 1776 and 1784 with `listLocalFolderPaths` using the same pool IDs. | Remove only this local function. |

### Counts and verification

| Unit | Cut | Tightened | Consolidated | Kept | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Test declarations | 0 | 3 | 0 | 49 | 52 |
| Helpers and hooks | 1 | 3 | 0 | 28 | 32 |

One helper removed if applied. No shared helper changes. Retain outbox 986 before trimming discrepancies 1255. Keep the fake Drive and temporary SQLite environment in each suite.

The coordinator reports all four static commands below passed. No pretest hook. No runtime results in this proposal. For baseline and after any trim, run these from the repository root. Investigate failures before removing checks.

```powershell
npm run typecheck:all
npm run lint
npm run check:deps
npm run check:guardrails
npm run test:drive
```

### Coverage gaps outside the trim

- The three suites never select `deduplicate` in `discrepancies/conflicts.ts:108-125,629-670`. The batch branch removes local records only for successful remote trash operations.
- Sync 900 holds a single page. It does not exercise the nonfinal progress write in `sync/delta.ts:1023-1034` when the first suppressed page precedes more changes.
