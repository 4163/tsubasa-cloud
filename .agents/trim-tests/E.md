# Client test trim proposal

All 83 `it` declaration sites in `test/client/*.test.ts` appear once below. Loop-generated cases count once per declaration. This is a proposal; production and test bodies remain unchanged.

## Check map

TypeScript checks contracts across source and tests, but cannot prove emitted bundle isolation, JSON response shapes, IndexedDB commits, browser lease state, or cancellation. Oxlint catches explicit `any`, suppressions, hooks misuse, and ordinary correctness issues. Dependency Cruiser protects imports and demo entry boundaries; it does not prove Vite resolution or dead-code elimination. Guardrails check source imports, timers, comments, route SQL, and inline styles, but do not scan test bodies. Script declarations describe `.mjs` signatures without checking their implementations.

The five suites cover build isolation, diagnostic consumers, independent demo/server implementations, pure client state, and tab ownership. Browser suites exercise rendering and transport wiring; they do not replace deterministic races, malformed input tables, or IndexedDB failure tests. Manual guides are separate I-owned verification steps. No browser or manual check is assumed to replace a client case unless identified below.

## Declaration ledger

### `test/client/build-demo-isolation.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 78, 111 | keep | `vite.config.ts:121` `resolveDemoModuleImport` normalizes aliases, suffixes, and importer queries, rejects deep demo imports, and returns virtual replacements. Incorrect resolution can ship demo code. | These positive/negative resolver cases plus the emitted standard bundle case at 186; import rules alone cannot prove Vite plugin behavior. | None. |
| 130 | keep | `vite.config.ts:55` `resolveDebugFlag` deliberately differs between serve, demo, production, and explicit environment settings. | This truth table; 186 covers only the standard production setting. | None. |
| 138 | keep | `vite.config.ts:167` scanner and `:182` plugin must reject a leak, rather than merely succeed on clean output. The preceding function assertion already fails closed before the conditional invocation. | Negative scanner/plugin invocation here; 186 proves clean build integration. | None. |
| 186 | keep | `src/client/main.tsx` installs the inspector only under `__TSUBASA_DEBUG__`; `vite.config.ts:235` wires the strip plugin. Build output can differ from resolver unit results. | This isolated build checks demo and debug leakage together; 138 checks rejection and 243 proves the sentinels occur in real demo output. | None. |
| 200, 221 | keep | `vite.config.ts:15` rewrites embedded theme keys and removes root-relative icon/font preload links. CRLF input exercises a different regex boundary from the real generated HTML. | Real demo HTML at 200 and synthetic CRLF at 221. Neither compiler nor import rules inspect transformed HTML. | None. |
| 243 | keep | `vite.config.ts:40,167` defines and scans leak sentinels. Their presence in the real demo bundle prevents a mistyped or stale sentinel from silently disabling part of the standard-build isolation check. | This actual-output sentinel check complements clean standard output at 186 and synthetic scanner rejection at 138. | None. |
| 261 | keep | `index.html`, `src/client/utils/theme.ts:57`, and `tokens.stylex.ts` hand-copy boot colors. A token edit can otherwise leave initial document text/background mismatched. | Existing equality checks across these manually duplicated values; normal typechecking and post-load screenshots miss early boot drift. | None; retain `extractBlockTokenColor`. |
| 318 | keep | `vite.config.ts:87` `resolveDemoAppEntry` must recognize only the intended lazy entry and ignore similarly named imports. | This resolver table covers aliases, importer queries, unrelated imports, and missing importers. | None. |
| 344 | keep | `src/client/shell/lazyApp.ts:3` defers standard App loading; `vite.config.ts:111` supplies the eager demo plugin wired at 235. A resolver unit test still passes if that plugin is omitted from the build. | This is the existing emitted proof of standard lazy versus demo eager loading. Retain it alongside resolver case 318. | None. |

### `test/client/debug-hooks.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 57 | keep | `src/client/utils/debugHook.ts:46` combines reads, pending operations, and running jobs into idle state. Incorrect idle state invalidates browser capture/verification waits. | This condition table isolates each source of activity; 104 exercises integration/reset. | None. |
| 104, 150 | keep | `debugHook.ts:36` clamps counts, `:57` detaches job snapshots, and reset clears state and calls injected reset dependencies. | These cases check external inspector state, callback delivery, and mutation isolation. Callback invocation here is the actual dependency contract. | None. |
| 171 | tighten | E-03. Remove only the exact `VIEWPORTS` object equality at 172-175. `scripts/capture-frontend-audit.mjs:11` is capture configuration, while `.agents/frontend-audit/server.mjs:29` consumes filename breakpoint names rather than viewport dimensions. | Keep all four filename examples and the directory/path assertion from this declaration. Those prove the annotator naming contract. | `VIEWPORTS` test import only; production export still used by capture. |
| 204 | keep | `scripts/capture-frontend-audit.mjs:54` parses paths and filters surfaces, throwing when none match. JavaScript implementation is not checked by its `.d.mts` declarations. | Existing defaults, custom flags, and rejection case. Web-demo's HTTP failure case does not cover argument parsing. | None. |

### `test/client/demo-server-parity.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 185, 224 | keep | Local `extractClientSourceRoutes:45` is custom check infrastructure for the inventory at 661. Positive extraction and fail-closed unresolved URL/method checks prevent false coverage claims. | These fixture strings validate the discovery check; 661 consumes it against current client callers. Typechecking cannot prove fixture completeness. | None. |
| 421 | keep | `src/client/demo/db.ts:349` must await transaction completion and reject aborts before notifying success; `:290` must allow subsequent work. | Existing persisted-state comparison and successful later transaction. Browser success flows do not exercise transaction aborts. | None. |
| 661 | keep | The demo uses a separate dispatcher at `src/client/demo/transport.ts:798`. Typed server RPC cannot force it to implement every route used by upload, navigation, and raw fetch callers. | Current caller discovery requires paired fixtures or named binary/transfer exceptions. This is check completeness, not compiler-redundant schema checking. | None. |
| 674 | keep | `demo/transport.ts:297` onward dispatches account/job/instance/sync/LAN routes independently of `src/server/routes/`. Status/code/required-key parity can drift despite valid TypeScript. | Paired real server and demo responses with explicit simulation exceptions, plus disable/enable persisted side effects. This one declaration expands the route fixture table. | None. |
| 737, 744 | keep | `demo/transport.ts:179` advertises the static LAN frontend; `demo/handlers/lan.ts:35` onward implements enable, pair, logout, and reset state independently of live server policy. | Existing health field and full pairing/session/reset transitions, including loopback server rejection. | None. |
| 825 | cut | E-04. `demo/handlers/shared.ts:1-4,27` imports and re-exports the identical `SHARE_POOL_SLUG` binding from `src/shared/poolSlug.ts:1`; `handlers/index.ts:3` re-exports it again. Delete the binding-equality case. | ES module binding identity and TypeScript import resolution already enforce this equality. Retain share execution at 1160/2128 and pool validation at 1564. | `DEMO_SHARE_POOL_SLUG` test import only; no production export deletion. |
| 832 | keep | `demo/handlers/pools.ts:57,140`, `files.ts:55`, `items.ts:182`, and `trash.ts:27,53` return independent persisted/API projections. | Paired status/shape checks include UTF-8 pool name boundaries, move conflict, trash, restore, and purge; server-only suites cannot validate the demo projection. | None. |
| 1160 | keep | `demo/handlers/sync.ts:1215` emits progress, while `share.ts:495,571,583,777` implements metadata-only share workflows. | Existing paired event shapes/statuses plus demo share validation, execution, links, and external-change projection. Pure NDJSON parsing tests do not exercise these producers. | None. |
| 1328 | keep | `demo/handlers/sync.ts:493,596,922` must preserve conflicts on eject-all/stale replace, update quota correctly, and batch-resolve without losing records. | Existing demo state inspection after failed and successful operations; C's real Drive reconciliation cannot prove IndexedDB mutation behavior. | None. |
| 1564 | keep | `demo/handlers/pools.ts:57` and server pool routes both consume shared slug rules, but mapping of errors/statuses and inferred names still differs by handler. | Existing paired reserved/invalid slug cases and derived slug check. | None. |
| 1616 | tighten | E-05. Preserve busy-lock, cancellation, and stale upload assertions. Replace only the fixed 25 ms pre-reset upload delay with a one-shot wait for the existing `runDemoUpload` `onProgress` callback, `demo/handlers/transfers.ts:145`, before calling reset. Bound that wait to 5 seconds, reject if no progress arrives, and clear its timer in finally. This proves the upload reached its existing pending phase without depending on scheduler speed. Leave the separate 40 ms stream-release wait unchanged in this proposal. | Existing result must remain aborted and the stale path absent; concurrent statuses and follow-up lock-release result also stay. No new scenarios or production hooks. | None; callback/deferred state stays local to this test. |
| 1682 | keep | `demo/handlers/items.ts:529` stages a folder move before committing; `shared.ts:155` rejects ancestors occupied by files across folder/upload/restore handlers. | Existing failed move retains original child paths and every operation rejects the blocker. These are distinct entry points sharing an invariant. | None. |
| 1824 | keep | `demo/placement.ts:357` retains decisions by original index and `handlers/accounts.ts:707` applies them to account files, including duplicate paths and trash. | Input-index decisions, persisted evacuation, exclusion routing, and malformed body parity all survive. Index mapping is consumed behavior, not incidental array order. | None. |
| 2041 | keep | `demo/handlers/shared.ts:184` allocates copy paths; `transfers.ts:36` validates names/folders and credits replaced size before placement. | Existing copy counters, invalid upload, folder rejection, keep-both naming, and tight-headroom replace scenario. Browser happy paths do not prove all boundaries. | None. |
| 2128 | keep | `demo/pathHelpers.ts:7,18,30,35`, `quota.ts:103`, `trash.ts:60`, and `share.ts:88` govern extension parsing, rolling-window edges, suffix restoration, and timestamp collisions. | Keep these numeric/path boundaries and real share collision result; no static check proves the calculations. | None. |
| 2249 | keep | `demo/handlers/accounts.ts:729` changes ownership while retaining trash/folder metadata; it must not recreate missing folders. | Existing account change, trash flag, null folder ID, and absence of resurrected folders. Distinct from the duplicate-path evacuation at 1824. | None. |
| 2306 | keep | `demo/transport.ts:110,326,363,394` separately reads raw bodies and maps shared validation; `accounts.ts:589` checks credential-only state. Server mappings live in `src/server/routes/accounts.ts:160` and `jobs.ts:149`. | Existing paired empty/malformed bodies, pagination, credential preconditions, removal and missing-account semantics. Shared parsers alone cannot prove the route wiring. | None. |

### `test/client/pure-logic.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 70, 82 | keep | `src/client/utils/actionPortalLayout.ts:3` handles exact fit and unmeasured widths; `shell/useActionPortalLayout.ts:91` consumes prior state. | Existing exact-fit/overflow and zero/negative width transitions. | None. |
| 75 | tighten | E-06. Delete only the direct exported-constant equality at 76. `actionPortalLayout.ts:9` behavior already proves the eight-pixel hysteresis. | Retain 407/408 thresholds and expanded-state comparison. | `ACTION_PORTAL_EXPAND_HYSTERESIS_PX` test import only. |
| 171, 219, 256 | keep | `utils/queryCache.ts:219` shares an underlying request, decrements subscribers, and defers final abort to a microtask. `shell/useWorkspaceData.ts` reuses it for reads. | Partial/final abort, synchronous remount, rejection fan-out and pre-aborted input each exercise a different reachable path. Browser tests cannot deterministically force them. | None. |
| 290 | keep | `queryCache.ts:105,114` refreshes Map access order and bounds per-pool state. | Accessing pool 1 before inserting 17 checks actual LRU behavior, not merely the exported capacity value. | None. |
| 308, 621 | keep | `uploadQueueModel.ts:178,207,442,615` excludes ineligible accounts and accounts for pending bytes and replacement credit. | Existing per-folder/batch fit and queued byte subtraction, including disabled conflict owner and clamped transfer quota. | None. |
| 414 | keep | `uploadQueueModel.ts:715` reduces committed upload state for `features/upload/useUploadSession.ts:270`. Status precedence, zero-byte percentages, folder-only queues, and retry choices affect controls. | Existing state table, including mixed paused/folder/file and failed/cancelled cases. | None. |
| 637 | keep | `workspaceHelpers.ts:56` removes successful cuts, preserves skipped/failed items, and remaps copy paths and folder IDs. | Existing clipboard outputs and sibling-prefix boundary. Browser drag flows do not replace partial-result combinations. | None. |
| 696 | cut | E-07. This checks only optional `import.meta.env` access in Node. `workspaceHelpers.ts:19` is browser development logging; its user callers are App, item CRUD, and account lifecycle hooks, not a Node logging API. Delete the no-throw smoke assertion. | No Node logging behavior needs a test. Browser runtime error guards remain responsible for failures in actual UI flows; no production helper removal. | `reportDevError` test import only. |
| 702, 715 | keep | `virtualPath.ts:87,111` implements whole-payload drag eligibility and per-item filtering, with deliberately different handling of unknown paths. | Existing self/descendant/same-parent guards, allowSameParent, and filtered IDs. | None. |
| 738 | keep | `moveProgress.ts:19` incrementally decodes UTF-8 and trailing NDJSON while `:5` ignores malformed input. | Existing seven-byte splits cross multibyte characters and omit a final newline. Live stream tests do not guarantee these byte boundaries. | None. |
| 777 | tighten | E-08. Remove `itemsRefAfterStart` and the `job.items` reference identity assertion after duplicate file_start. `moveProgress.ts:49` exposes job state; allocation identity is not consumed by callers as an API. | Keep duplicate done/error counts, bytes, running status without complete, and final partial/error/done outputs. | Local `itemsRefAfterStart` only. |
| 838, 856 | keep | `src/shared/storageFormat.ts:11,45` promotes after rounding and chooses units independently for used/total values. | Existing NaN/negative/rounding/TB/PB boundaries and transfer ratio options. | None. |
| 869 | keep | `utils/accountTransfer.ts:63` composes storage formatting with free-space/rejection labels. | Existing option labels distinguish available space from oversized batch requirements; formatter tests alone do not check this composition. | None. |
| 891 | keep | `utils/format.ts:3,26` has a separate B-through-PB formatter and signed byte wrapper. | Existing sub-KB, rounding and signed output; GB-first storage formatting is a different public contract. | None. |
| 910 | keep | `utils/dataTransfer.ts:69` distinguishes protected browser drag data from empty/non-file/internal drag events. | Existing null, MIME filtering and file-kind counts; ghost trays depend on this distinction. | None. |
| 923, 1004, 1022 | keep | `uploadQueueModel.ts:104` merges accepted files while protecting existing keys, empty folders, and ancestor/descendant occupancy. | Existing duplicate metadata, staged collision table, and collisions within one incoming drop. Browser append tests cover fewer combinations. | None. |
| 1035, 1048, 1066, 1077, 1094 | keep | `uploadQueueModel.ts:147-168` normalizes/prunes empty folders and derives the first surviving accepted target. `useUploadSession.ts:359` consumes that result. | Existing accepted/rejected file ordering, unchanged/folder-only drops, parent pruning in both orders, and normalized staged folders. These cover different branches, not repeated inputs. | None. |
| 1113 | keep | `uploadQueueModel.ts:66,442` uses stable keys for account/conflict overrides across appends. | Existing allocation, replacement summary, original key and accepted scroll target together prove downstream use. | None. |
| 1158 | keep | `uploadQueueModel.ts:958` bounds full-size confirmation probes even when acknowledgments rewind. | Existing alternating full/rewind sequence and final refusal. | None. |
| 1171 | tighten | E-09. Delete only `MAX_CHUNK_RETRIES === 4` and `MAX_SMALL_UPLOAD_RETRIES === 2` assertions. `uploadQueueModel.ts:929-1015` retry classification, no-progress limits, delay bounds and lazy MD5 decisions remain substantive. | Retain HTTP/code tables, acknowledgement outputs using the current retry bound, all delay values/bounds, and final/nonfinal MD5 truth table. | `MAX_SMALL_UPLOAD_RETRIES` test import only; `MAX_CHUNK_RETRIES` still used. |
| 1239 | keep | `features/table/tableDrag.ts:15,26` builds source/selection payloads and marks trash entries. | Existing selected source, unrelated selections, missing IDs, and multi-item outputs. | None. |

### `test/client/tab-lock-seq.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 40, 78, 98 | keep | `hooks/useTabLock.ts:102` coordinates silent claim baseline and confirmed event cursor across heartbeat and desktop IPC. | Existing baseline, monotonic rejection, and both arrival orders; callback deduplication is externally consumed. | None. |
| 136 | keep | `useTabLock.ts:82,164` gates immediate heartbeat by visibility, ownership and unloading. | Existing hidden/checking/blocked/unloading and active cases; 300 tests a different lifecycle abstraction. | None. |
| 208, 219, 242 | keep | `useTabLock.ts:120-162` treats unsequenced legacy pushes separately and does not let untrusted broadcasts advance confirmed cursor. | Existing legacy events, pending broadcasts, exact matching confirmation, and forged payload cases. | None. |
| 256, 274, 289 | keep | `useTabLock.ts:125` changes generation, retires old generations, and silently establishes fallback baselines. | Existing restart, malformed claim, immediate push and null-baseline transitions. These are distinct from monotonic same-generation delivery. | None. |
| 300, 323 | keep | `useTabLock.ts:370` invalidates stale requests and distinguishes persisted page restoration from normal visibility. | Existing stale response promises, repeated visibility events, pagehide/pageshow and failed fresh claim. | None. |
| 357, 383 | keep | `features/upload/uploadTransport.ts:20` rejects absent/stale ownership before network creation; `useTabLock.ts:360` requires a literal affirmative grant. | Existing rejected init/small/chunk/probe/pause operations and status matrix. A compile-time boolean type cannot validate wire payloads. | None. |
| 396 | cut | E-10. The test reads pristine singleton defaults, subscribes and immediately unsubscribes without emitting, then resets that still-pristine singleton. It cannot detect failure to clear active state or deliver callbacks. `useTabLock.ts:707,718` exposes this support state. Delete the entire case. | Retain 383 for initial inactive ownership and 40-289 for coordinator delivery. Full reset correctness is not claimed by this removed no-transition case; meaningful diagnostic reset assertions remain in debug-hooks 104. | `getTabLockDebugState` test import only. Reset/subscribe functions retain other test callers. |

## Helpers and verification steps

Each row is one support ledger item, independent of declaration totals. Ranges can include nested helper implementations and lifecycle steps; inline case-specific callbacks remain owned by the declaration above.

| Path:range | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `test/client/build-demo-isolation.test.ts:27-31` | keep | Reads isolated standard assets, never repository build output. | Declarations 186/344. | None. |
| `test/client/build-demo-isolation.test.ts:33-35` | keep | Reads isolated generated demo HTML. | Declarations 200/243/344. | None. |
| `test/client/build-demo-isolation.test.ts:37-46` | keep | Extracts manually copied token values for boot alignment. | Declaration 261 stays. | None. |
| `test/client/build-demo-isolation.test.ts:49-65` | keep | Temp standard/demo builds remove inherited debug flag and clean failed setup/output. | Surviving emitted-isolation/HTML checks need both builds. | None. |
| `test/client/debug-hooks.test.ts:22-42` | keep | Typed job fixture supplies running/completed states. | Declarations 104/150. | None. |
| `test/client/debug-hooks.test.ts:44-54` | keep | Default lease fixture and afterEach isolate module-level diagnostic state. | Declarations 57/104/150. | None. |
| `test/client/demo-server-parity.test.ts:26-38` | keep | Collects active client sources and intentionally excludes demo implementation. | Discovery at 661. | None. |
| `test/client/demo-server-parity.test.ts:45-155` | keep | Source extractor includes nested addRoute/rpcPattern/resolveUrl/visit/assertConsumedUrls checks. | Positive/negative declarations 185/224 and live inventory 661. | None. |
| `test/client/demo-server-parity.test.ts:157-182` | keep | Aggregates routes and names intercepted/simulated binary exceptions. | Declaration 661 rejects uncovered routes and stale simulated exceptions. | None. |
| `test/client/demo-server-parity.test.ts:243-252` | keep | Required-key comparison allows extra fields and simulation differences. | Paired payload checks 674/832/1160. | None. |
| `test/client/demo-server-parity.test.ts:263-285` | keep | Installs isolated IndexedDB, Fake Drive and temp server; disables BroadcastChannel sharing. | All parity/transaction cases. | None. |
| `test/client/demo-server-parity.test.ts:287-370` | keep | Seeds isolated SQLite for paired requests. | Multiple retained paired tests. | None. |
| `test/client/demo-server-parity.test.ts:372-395` | keep | Authorizes only local fixture accounts against Fake Drive, including temp OAuth files. | Retained routes/stream/evacuation pairs. | None. |
| `test/client/demo-server-parity.test.ts:397-419` | keep | Restores globals and closes temp server/drive. | Required isolation for retained suite. | None. |
| `test/client/demo-server-parity.test.ts:440-659` | keep | Paired route set and route fixture table map current client callers to concrete requests. | Declarations 661/674 retain every fixture. | None. |
| `test/client/demo-server-parity.test.ts:700-700` | keep | Local makeInit supplies request bodies without mocking transport. | Declaration 674. | None. |
| `test/client/demo-server-parity.test.ts:745-749` | keep | Local LAN status reader asserts success before consuming state. | Declaration 744. | None. |
| `test/client/demo-server-parity.test.ts:1616-1680` | tighten | Same E-05, replace only pre-reset 25 ms sleep with observed upload progress. No second proposal/count for this step. | Retained aborted result and absent persisted stale path. | None. |
| `test/client/demo-server-parity.test.ts:2451-2465` | keep | Local credential writer constructs unauthenticated temp fixture credentials and refreshes fixture auth pool. | Declaration 2306 preconditions/removal. | None. |
| `test/client/pure-logic.test.ts:90-126` | keep | Account fixture represents headroom, authorization and rolling quota. | Retained budget and label tests. | None. |
| `test/client/pure-logic.test.ts:128-136` | keep | Minimal file metadata is sufficient for pure placement display calculations. | Declaration 308. | None. |
| `test/client/pure-logic.test.ts:138-169` | keep | Move-job fixture plus cache reset lifecycle isolate reducer/cache tests. | Declarations 171/219/256/290/777. | None. |
| `test/client/pure-logic.test.ts:905-908` | keep | DataTransfer stub models protected items without replacing browser integration tests. | Declaration 910. | None. |
| `test/client/pure-logic.test.ts:964-1001` | keep | Collision fixture table represents staged folder/file ancestor combinations. | Declaration 1004. | None. |
| `test/client/tab-lock-seq.test.ts:4-24` | keep | Non-demo flag plus dynamic imports ensure real ownership guard paths execute in Node. | Declarations 357/383 and coordinator cases. | None. |
| `test/client/tab-lock-seq.test.ts:27-29` | keep | Sequenced completion fixture keeps event identity stable. | Declarations 208-289. | None. |
| `test/client/tab-lock-seq.test.ts:32-38` | keep | Before/after reset isolate singleton subscribers and coordinator state. | All retained tab tests. | None. |

## Counts and exact edit scope

| File | keep | cut | tighten | consolidate | declarations |
| --- | --- | --- | --- | --- | --- |
| build-demo-isolation | 11 | 0 | 0 | 0 | 11 |
| debug-hooks | 4 | 0 | 1 | 0 | 5 |
| demo-server-parity | 17 | 1 | 1 | 0 | 19 |
| pure-logic | 29 | 1 | 3 | 0 | 33 |
| tab-lock-seq | 14 | 1 | 0 | 0 | 15 |
| Total | 75 | 3 | 5 | 0 | 83 |

Support ledger has 27 rows, 26 keep and one tighten linked to E-05. Helpers removed: zero. Seven now-unused test imports/local bindings are listed by their proposal rows: VIEWPORTS, DEMO_SHARE_POOL_SLUG, ACTION_PORTAL_EXPAND_HYSTERESIS_PX, reportDevError, itemsRefAfterStart, MAX_SMALL_UPLOAD_RETRIES, getTabLockDebugState. No exported production helper loses all callers. No shared H helper removal is proposed.

## Verification

Read-only source/AST inventory ran successfully. No suite, build, static gate, runtime, or credential access ran during this split audit. The coordinator reported static gates passed before assignment; this file does not claim to have rerun them.

For later approved execution, run the same baseline and post-change commands from repository root:

```powershell
npm run test:client
npm run typecheck:all
npm run lint
npm run check:deps
npm run check:guardrails
```

`test:client` already builds isolated standard/demo outputs for build cases and uses temp server/SQLite/Fake Drive for parity. Do not substitute reads of existing generated output. If baseline fails, investigate before trimming. No new coverage or production changes are part of any item.

All eight proposed changes stay within the client test files. Capture filename assertions, production capture configuration, build checks, shared script/config files, and H-owned helpers remain unchanged. Pure drop counting/merging, portal fit transitions, upload activity summary states, and stable upload keys remain covered by the declaration ledger; G can rely on those surviving checks when assessing browser overlap.

## Separate gaps and limitations

The existing case at parity 1616 names reset drift during both uploads and streams, but its reset portion only checks upload. This proposal does not add a stream-reset scenario. The existing fixed 40 ms cancellation cleanup wait also remains a timing risk; no new observability hook is proposed.

The removed pristine-state tab case does not prove active singleton teardown. Record that limitation without claiming fresh coverage from debug-hooks' injected reset callbacks. No new reset test is proposed.

