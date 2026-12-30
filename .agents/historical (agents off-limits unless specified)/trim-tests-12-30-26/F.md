# F. Desktop, launch scripts and site demo

Stage 3 trim proposal. Each number marks one source declaration. Loops count once, and the site skip directive is a setup step. Removal lines refer to the current test file. Helpers and steps count separately by row, with adjacent callbacks and fixtures grouped by purpose.

## Tests

### `test/desktop/build-and-site.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 120 | keep | `src/electron/downloads.ts:15-43` accepts valid IDs and builds file and ticket URLs. | Two attempts for one file stay distinct. The archive uses the ticket route. | None |
| 131 | keep | `src/electron/downloads.ts:15-30` validates untrusted IPC before URL construction. | Malformed IDs, path injection, bad tickets and invalid pools. | None |
| 145 | cut | Drop 145-159. `package.json:19` already runs the six root no-emit checks. | Run typecheck:all explicitly. There is no pretest hook. | ROOT_TSCONFIGS |
| 161 | cut | Drop 161-173, empty group 144-174 and multi-tsconfig wording at 143. `scripts/check-site.mjs:5-11` uses the same `site/package.json` guard. | typecheck:all runs the site compiler. `scripts.test.ts:2147` exercises missing worktrees and missing configs. | TSC_BIN after both cuts |
| 177 | tighten | `package.json:28` emits CJS and shared ESM. Drop token scans 211-216, 231-232 and second syntax pass 238-246. | Retain output, cleanup, ESM import and wrapped CJS parse. Line 252 checks nonempty files. `electron-smoke.spec.ts:729` exercises both loaded bridges. | sharedDesktopSource, checkRes |
| 252 | keep | `electron-builder.yml:16-24` includes dist, manifest and tray icons. A successful compile can omit resources. | Config references and nonempty files, including CLI and both icons. No installer inspection. | None |
| 287 | tighten | `scripts/sync-demo.mjs:198-203,234-242` requires index.html for parity. Drop the implied nonempty count at 341. | Keep sync, CLI check, both builds and parity checks, rewritten metadata, CSS assets and direct preview requests including both redirects via `site/vite.config.ts:19-66`. | None |

### `test/desktop/downloads.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 75 | keep | `src/electron/downloads.ts:70-85,115-138` throttles bytes but reports state changes immediately. | Controlled clock, byte and state sequence, pause, resume and dismissal. | None |
| 103 | keep | `src/electron/downloads.ts:57-60,93-95,140-147,203-216` checks sender and frame and ignores late events. | Invalid commands, cancellation and stale native updates. | None |
| 124 | tighten | `src/electron/downloads.ts:5,88-91,130-132,205-215` reports interruption through three paths. Relax exact sentence at 137 to interruption and retry wording. | One terminal failure, actionable error, cancellation where applicable and dismissal. | None |
| 143 | keep | `src/electron/downloads.ts:219-233` clears the item before native cancel. | Cancellation without a teardown update plus handler and listener cleanup. | None |

### `test/desktop/paths.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 33, 61 | consolidate | `src/electron/paths.ts:25-33` checks env before development fallback. Use one table with shared marker setup for the existing four combinations. | Trimmed override in both modes. Missing and blank env still use packageRoot in development. | None |
| 90, 127 | consolidate | `src/electron/paths.ts:35-43` selects the executable directory on marker presence. Fold the unmarked case into the packaged table. | Keep separate roots for each of three markers and installed userData fallback. | None |
| 147 | tighten | `src/electron/paths.ts:46-69` persists JSON. Drop existsSync at 157 immediately before the unconditional read. | Path, missing default, parsed bytes and roundtrips for all choices. | None |
| 164, 196 | keep | `src/electron/paths.ts:50-75` handles invalid reads and failed writes differently. | Corrupt and unreadable preferences fall back. Blocked writes warn without throwing. | None |
| 219 | keep | `src/electron/main.ts:403-405` passes IPC through `src/electron/paths.ts:21-23,87-91`. | Invalid values and auto-to-system mapping, including inputs that fallback preferences can hide. | None |
| 233 | keep | `src/electron/paths.ts:78-85` supplies startup colors at `src/electron/main.ts:197,461`. | Six explicit and system-following combinations catch incorrect pre-render backgrounds. | None |

### `test/desktop/scripts.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 554 | keep | `scripts/dev-lan.mjs:48-60,183-191` and `scripts/dev.mjs:107-113` reject usage errors before startup. | CLI exit codes, help and no database. | None |
| 568 | tighten | `scripts/dev-lan.mjs:63-70,116-134` rejects unsafe targets and gives a single discovery hint. Drop 578, implied by 579. | Exact hint count, target negatives, no DB or lock. | None |
| 590 | tighten | `scripts/dev-lan.mjs:193-209` sends config and open requests. Drop fixture flag 595,615,653 and reply with literal true at 616. | Keep request body and headers, foreign identity and redirect rejection, repeated POSTs, native and fallback outputs and no DB. | enabled |
| 661 | tighten | `scripts/dev-lan.mjs:194-199` rechecks identity after the build. Drop success read count 691 and repeated no-address message 690. | Keep healthReads for changed identity, one build, success then no further config on mismatch. Line 885 checks the empty-address output. | None |
| 706 | keep | `scripts/start.mjs:51-74` must run standalone and pass --lan only on opt-in. | Copied launcher and actual child argv. | None |
| 717 | keep | `scripts/dev.mjs:51-68,114-142` and `scripts/lanWebBuild.mjs:13-18` select command, env and output. | Plain, LAN and server-only launches record watch and build args, dotenv, failure status and preserved dist. | None |
| 752 | tighten | `scripts/dev-lan.mjs:146-159` permits matching Vite only on the default backend port. Drop cumulative request counts 781,784. | Three chosen URLs and zero off-port requests remain. | None |
| 791 | keep | `scripts/dev-lan.mjs:44-46,116-130` loads package dotenv before probing. | Copied entry point verifies DB identity under dotenv, explicit env and --home without DB creation. | None |
| 845 | tighten | `scripts/dev-lan.mjs:91-104` treats malformed JSON and HTML as parse failures. Drop 878, the second parse-error subprocess. | Trimmed message, blank, null and HTML fallback with HTTP codes. | None |
| 885 | keep | `scripts/dev-lan.mjs:137-142,171-180,201-202` guards valid JSON null at three boundaries. | Operation-specific failures and empty network guidance. | None |
| 928 | keep | `scripts/dev-lan.mjs:20-42,220-232` normalizes the entry path. | Junction and Windows drive-case launches must actually print help. | None |
| 957 | tighten | `scripts/start.mjs:34-63` emits missing inputs. Drop ordered helper assertions 963-966,974. | Both CLI failures check missing names and avoid false diagnostics. Line 982 still needs findMissingBuildArtifacts. | None |
| 982 | tighten | `scripts/start.mjs:66-74,108-122,176-181` serves static output and enforces shutdown. Drop stopwatch 1032,1040,1047-1050. | Bounded 5000 ms exit wait, successful SIGINT, real HTML and lock lifecycle. | shutdownStartedAt, shutdownElapsedMs |
| 1062 | tighten | `scripts/start.mjs:117-122` escalates unresponsive children. Drop extra threshold 1096,1099,1102. | Keep 250 ms shutdown setting, 4 s bound, nonzero result and separate lock rejection. | killStart, killElapsedMs |
| 1124 | keep | `scripts/start.mjs:151-163` suppresses late readiness and resends shutdown. | Parent sees no ready message and child receives both shutdown requests. | None |
| 1202, 1242 | keep | `scripts/package-win.mjs:128-211` finds ZIPs and edits them via Windows PowerShell. | Independent reader checks marker replacement and payload integrity. Missing and corrupt inputs fail closed. | None |
| 1264 | tighten | `scripts/package-win.mjs:235-258,302-331` waits for taskkill and child exit. Drop duplicate exitCodes collection 1297,1313,1334. | Child and grandchild dead at restore, shared teardown and ordered restore then exit:130. | local exitCodes |
| 1342 | keep | `scripts/package-win.mjs:213-216,259-299,319-327` handles absent and dead children and restore failure. | Real child stops before restore, error logs and SIGTERM exits 143. | None |
| 1385 | tighten | `scripts/package-win.mjs:312-330` coalesces signals across async restore. Drop getter counter 1395,1401,1428 and promise identity 1421-1422. | Keep null child, gated restore, await all calls, one restore and first-signal exit. Line 1264 retains Windows promise identity. | getActiveChildCalls |
| 1435 | keep | `scripts/sync-demo.mjs:13-30,354-372` passes literal paths to Git. Imports cannot catch stale path strings. | Nonempty list, Git separators and actual files. | None |
| 1454 | tighten | `scripts/sync-demo.mjs:81-137,198-242` compares by relative path. Drop ordered key list 1480-1485 and success snapshots 1477-1478,1493-1494. | POSIX nested missing and changed paths, extras, missing index, file count and read-only CLI at 1529. Line 1625 needs collectDirectoryDigests. | digests, beforeSource, beforeTarget |
| 1529 | tighten | `scripts/sync-demo.mjs:69-79,396-412` handles CLI mode. Drop direct parser repeats 1542-1544. | CLI rejects unknown input and checks missing, matching and mismatched trees read-only. Line 1690 enters build mode with empty argv. | parseSyncDemoArgs import |
| 1582 | keep | `scripts/sync-demo.mjs:281-339,354-361` stages replacement and tolerates missing Git. | Two generations, obsolete asset removal, staging cleanup, intact target on invalid input and quiet non-Git fallback. | None |
| 1625 | keep | `scripts/sync-demo.mjs:95-125` walks real paths and follows links. | Cycles fail and dangling links identify their path. | None |
| 1658 | keep | `scripts/sync-demo.mjs:258-279` copies before recursive pruning on a locked directory fallback. | Exact destination tree and preservation when source is missing. | None |
| 1690 | keep | `scripts/sync-demo.mjs:414-425` treats spawn errors separately from exit status. | Injected ENOENT must reach diagnostics and exit 1. | None |
| 1714 | keep | `scripts/verify-env.mjs:89-134,151-260,1168-1173` isolates paths and reports CLI misuse. | Defaults and errors, forbidden roots, environment scrub and JSON failure. | None |
| 1788, 1808 | keep | `scripts/verify-env.mjs:333-365,757-780,1092-1114` restricts creation and removal to owned runs. | Sentinel survives collision and failed startup. Copies, wrong paths, PID and token cannot shut down the active daemon. | None |
| 1801 | keep | `scripts/verify-env.mjs:382-384,990-1004` requires an exact numeric holder. | Missing, string and foreign PID negatives and a matching positive. | None |
| 1838 | keep | `scripts/verify-env.mjs:739-780,925-1073,1076-1130` reports daemon state and teardown as JSON. | CLI lifecycle, temp DB, Fake Drive, lock, process exit, idempotence and repository metadata sentinel. | None |
| 1939 | keep | `scripts/verify-env.mjs:289-309,878-890,939-980,1092-1112` fails closed. | Bad manifests, foreign health, dead process, unauthenticated shutdown and missing CDP targets. | None |
| 2081 | keep | `scripts/check-guardrails.mjs:187-224` permits only the AppType type import. | Negative fixtures include re-exports and nested imports. | None |
| 2099, 2116 | keep | `scripts/check-guardrails.mjs:226-306,477-535` distinguishes scoped aliases, shadowing and narrow exceptions. | Injected violations and valid sites exercise resolver and stale exceptions. | None |
| 2147 | keep | `scripts/check-site.mjs:5-11` distinguishes absent and incomplete sites. | Temporary cwd probes both outcomes independently of the checkout. | None |
| 2158 | keep | `scripts/check-deps.mjs:15-27` loads `.dependency-cruiser.cjs:188-219,509-519,593-603,641-648,663-679`. | Invalid graph checks diagnostics, targets, rule multiplicity and type cycles. | None |
| 2238 | tighten | `scripts/check-guardrails.mjs:351-386,547-564` reports blocks by line. Drop lengths 2251,2266,2281 implied by exact line arrays. | Keep ranges, JSX text, shebang and exclusions. | None |
| 2314 | keep | `scripts/check-guardrails.mjs:566-594` reports stale and exceeded allowlists differently. | Zero, exact and excess fixtures verify both diagnostics. | None |
| 2344 | cut | Drop 2344-2348. `scripts/check-guardrails.mjs:621-690` already scans the same roots and fails on violations including missing allowlisted files. | Run check:guardrails explicitly. The arbitrary >200 file floor tracks repository size and has no equivalent after removal. Keep injected rule tests above. | runGuardrails import |

### `test/desktop/serverHost.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 227 | keep | `src/electron/serverProbe.ts:36-119` distinguishes refusal, reset, hung health, wrong identity and slow success. | Real TCP and HTTP outcomes. The 500 ms delay supplies probe input. | None |
| 327 | keep | `src/electron/serverHost.ts:52-58,148-164` handles DB override before explicit home resolution in `src/server/paths.ts:88-99`. | Default and memory paths plus actual custom fingerprint attachment. | None |
| 382 | tighten | `src/electron/serverHost.ts:167-187` tries the lock port after a failed preferred probe. Drop the occupied-port claim in the title. Lines 407-415 use a free port. | Lock port and URL selection with real lock metadata. | None |
| 430 | tighten | `src/electron/serverHost.ts:83-118` selects override, static HTML, trusted Vite or fallback. Drop repeated LAN URL derivations 516,526-529. | Keep every renderer choice. Line 907 checks LAN fallback through startServerHost. `scripts.test.ts:752` checks CLI URLs. | None |
| 555, 622 | keep | `src/electron/serverHost.ts:167-195,223-230` distinguishes unrelated listeners from a hung live writer. | Spawn elsewhere and release locks for unrelated listeners. Fail closed on the writer's port. | None |
| 652 | keep | `src/server/index.ts:392-414` and `src/electron/spawnedServer.ts:249-291` exchange ready, OAuth and shutdown messages. | Spawned mode, renderer override, session, event payload, released port and lock, no crash callback. | None |
| 734 | tighten | `src/electron/spawnedServer.ts:169-214` reports a crash once. Drop intermediate length assertion 788. | Crash promise, abnormal exit, log and final count after close at 797. | None |
| 805 | keep | `src/electron/serverHost.ts:121-145` passes identity through attachment and leaves the host running. `src/server/routes/instance.ts:187-192` returns auth on heartbeat. | Wrong and matching proxies, proof, auth without IPC, surviving lock and separate owner shutdown. | None |
| 993 | tighten | `src/electron/serverProbe.ts:29-34` clamps positive fractions. Drop second submillisecond example 995. | 0.5, floor cases and invalid overrides. | None |
| 1005 | tighten | `src/electron/spawnedServer.ts:91-135` retries on late ready. Drop stopwatch 1040,1042,1046. | 4 s bound beats the 5 s fallback. Stub requires both messages for exit 0. Keep listener checks. | local startedAt, elapsedMs |
| 1058 | tighten | `src/electron/spawnedServer.ts:78-98` bypasses the timer on disconnection. Drop stopwatch 1075,1077,1080. | 3 s bound beats the 5 s fallback. Keep disconnected state, child termination and cleanup. | local startedAt, elapsedMs |
| 1092 | keep | `src/electron/spawnedServer.ts:249-257` closes before rejecting a startup timeout. | The sole elapsed bound catches a full shutdown timeout on the disconnected path. No unexpected exit. | None |
| 1135 | tighten | `src/electron/serverHost.ts:198-220` embeds with custom DB and corrected home. Drop 1189 because openPromise only resolves on this event at 1181. | Keep SSE, status, visibility, open-window refusal after close, DB and lock checks during and after the isolated process. | None |
| 1258 | keep | `src/electron/desktopSession.ts:326-344,377-390` aborts enrollment and waits for release. | Two held phases check shared connection, proof DELETE and no subscription. | None |
| 1304 | keep | `src/electron/desktopSession.ts:272-279,296-310` serializes PATCH and honors cancellation. | Failure then success, abort prevents extra writes. | None |
| 1341 | keep | `src/electron/serverHost.ts:138-143` and `src/electron/desktopSession.ts:326-344` revalidate after 403. | Transient probe failure, new proof on recovery and refusal to enroll against another DB. | None |
| 1436 | keep | `src/electron/desktopSession.ts:347-375` queues one LAN activation during recovery. | Held probe, hidden enrollment, exact writes and no window on mismatch. | None |
| 1533, 1650 | keep | `src/electron/desktopSession.ts:131-181,191-254,281-288` retries dropped streams and stops on 403 or close. | Chunk parsing, reconnect, abort before held PATCH release, one invalidation. The 100 and 120 ms negative observation windows exceed configured retries. | None |

### `test/e2e/electron-smoke.spec.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 549 | keep | `src/electron/main.ts:140-171,333-352,470-496` and `src/electron/trayMenuTemplate.ts:212,248-250` handle autostart and tray state. | Hidden lease absence, tray size and accessible state, LAN survives close and workspace appears on Show. | None |
| 595 | tighten | `src/electron/main.ts:114-131,243-251,596-606,718-728` restores or opens LAN. Drop Playwright Page identity at 678. | Native window ID, focus, controls, hidden main, lease, reopen via IPC, shutdown and same-home restart. | None |
| 729 | tighten | `src/electron/preload.ts:9-95` and `src/electron/trayPreload.ts:4-24` expose sandbox bridges. Drop presence probes and expected keys 757-759,763-769,774-776,780-782,797-798,802-803 and repeat dead-PID assertion 970. | Keep isolation, remaining method checks, actual title, themes, elevation, auth, lease 409, tray actions and waitForProcessDead. Downloads run at 1009 and 1056. | None |
| 1009 | keep | `src/electron/downloads.ts:97-113,149-216` binds by attempt and rejects bad requests. | Real bytes for duplicate files, invalid ID reuse, bad path, failed ticket, hidden save path and terminal controls. | None |
| 1056 | tighten | `src/client/shell/TransferActivityBar.tsx:77-83,737-924` and `src/client/features/items/useElectronDownloads.ts:59-85,117-143` drive ZIP retry. Drop repeated finished-file widths 1107-1108 and retry widths 1133,1137,1141. | Retain mixed and solo caps, paused and cancelled states, active and completed width comparisons, fresh ticket, resume, ZIP bytes and dismissal. | None |
| 1162 | tighten | `src/electron/main.ts:49-52,592-613` gates by userData. Drop 1254-1257. `src/electron/trayMenuTemplate.ts:268-275` calls invokeAction on Quit. | CDP main bridge, actual tray quit and exit 0 for both instances, duplicate suppression, independent server PIDs and locks. | cHasTrayApi |
| 1285 | keep | `src/electron/main.ts:526-589,730-742` suppresses startup dialogs and tears down on failure. | Blocked DB path, bounded exit 1, fatal diagnostic, no writer lock or answering server. | None |

### `test/e2e/site-demo.spec.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 202 | tighten | `site/src/components/SiteHeader.tsx:113-144` defines palette and rotation. Drop fixed hover and pressed RGB tuples at 220-223 and comparisons 231,235. Iterate over the same two themes. | Keep rotation, pressed and hover attributes, transition capture, rest and both hover recovery paths. Exact feedback shades can change. | hoverColor, pressedColor |
| 262 | keep | `site/src/components/SiteHeader.tsx:29-41,95-97,151-154` and `site/src/components/RevealingFooter.tsx:55` set coarse layout. | Both routes at 320 and 390, tap recovery, 44 px targets, no overlap or overflow. | None |
| 310 | keep | `site/src/useThemeToggleInteraction.ts:91-109` separates keyboard and pointer activation. `site/src/themeTransition.ts:40-52` skips reduced motion. | Real Tab, Enter and Space, visible focus and reduced-motion click. | None |
| 339, 357, 381 | consolidate | `site/src/useThemeToggleInteraction.ts:32-54,86-123` distinguishes repeat, pointer loss and cancellation. Use one parameterized declaration with shared light seed, policy navigation, guard and disposal. | Four isolated pages. Preserve repeat recovery, pre-click reset and pending commit for blur and pointercancel, clock and storage checks only for hide. | None |
| 399 | tighten | `scripts/sync-demo.mjs:198-203,246-249,399-411` calls the same comparison in --check. Drop 400-402 and 418. | CLI checks the current mirror independently of desktop-build. The isolated output comparison remains. Both require index.html. | runSyncDemoCheck import and syncCheck |
| 425 | keep | `site/src/components/DemoWindow.tsx:77-80,174-195` and `site/src/theme.ts:69-75` choose the demo surface independently. | Opposing stored themes with iframe withheld expose wrong first paint across all three layers. | None |
| 453 | tighten | `site/src/components/DemoWindow.tsx:89-100,123-149,170-195` consumes `src/client/hooks/useDemoReadySignal.ts:7-9`. Drop 581,585-586 after the wait at 561-571. | Retain visible idle grid, source and origin, observed cover, ready before removal, no fallback firing and under 250 ms. Narrow timer probe below. | None |
| 609 | keep | `site/src/theme.ts:73-84,195-238` and `src/client/hooks/useResolvedTheme.ts:109-145` distinguish policy overrides and standalone storage. | Deferred forwarding, existing and new tabs, visibility replay and demo-only changes. | None |
| 660 | tighten | `site/src/components/DemoWindow.tsx:103-115` sends dark and light to `src/client/hooks/useResolvedTheme.ts:76-107`. Name this host-to-iframe sync for both themes. Drop repeated reads 737,740-742 and assertions 751-753. | Wait 710-733 checks HTML, shell and storage. Keep host state, exact message count, theme, parent and origin. | Remove rootShell, duplicate snapshot fields, the `storageKey` parameter at 735 and the `DEMO_THEME_STORAGE_KEY` argument at 744. Keep the constant for 434 and 730. |
| 771 | tighten | `site/src/global.css:72-80,108-114,150-154` defines layer order. Drop class flags and literal host indices 801-802,814-815,818,822-823. | Keep relative order, positioned isolation, suppressed pseudo-element and pointer behavior, plus iframe grain checks against `src/client/global.css:79-89`. | hasGrainMasked, hasGrainMaskedNone |
| 851 | tighten | `site/src/components/DemoWindow.tsx:35-40` fixes mobile height. Drop computed height 872,879 and duplicate redirect 913-917. Remove /demo from title. | Rendered 540 px, no overflow and policy 200 with heading. `build-and-site.test.ts:287` checks default and subpath redirects at 450-454,473-477. | computedHeight, demoRedirectRes |

## Helpers and verification steps

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `test/helpers/buildProcesses.ts:5-21` | keep | Register subprocesses until close, including previews started by sitePreview.ts:61. | runProcess at 34 and both preview users retain tracking. | None |
| `test/helpers/buildProcesses.ts:23-97` | keep | Capture output, errors, timeout and termination via `scripts/package-win.mjs:213-299`. | `build-and-site.test.ts:73,218,295,306,344` and `site-demo.spec.ts:165,404` still launch external commands. | None |
| `test/helpers/buildProcesses.ts:99-101` | keep | Drain surviving registered children. | `build-and-site.test.ts:104` and `site-demo.spec.ts:191` still need fallback teardown. | None |
| `test/helpers/sitePreview.ts:9-27` | keep | Choose an available Vite CLI, guard absent worktrees and clear inherited origin for `site/vite.config.ts:7-17`. | Default builds in both suites and custom subpath build at `build-and-site.test.ts:344`. | None |
| `test/helpers/sitePreview.ts:29-49` | keep | Allocate a free loopback port for strict preview binding. | startSitePreview at 58, including the subpath server. | None |
| `test/helpers/sitePreview.ts:51-121` | keep | Spawn preview with the right base, bound health polling and close on failure or teardown. | `build-and-site.test.ts:440,464` and `site-demo.spec.ts:179` require real HTTP. | None |
| `test/desktop/build-and-site.test.ts:21-36` | tighten | `package.json:19` owns config coverage. Remove 22,29-36 with 145 and 161. | REPO_ROOT, sync path and origin constants remain live at 73,295,325,349. | TSC_BIN and ROOT_TSCONFIGS |
| `test/desktop/build-and-site.test.ts:38-61` | keep | `electron-builder.yml:16-24` and `site/vite.config.ts:52-65` define assets and rewritten outputs. | 252 and 287 need the packaging, metadata and CSS lists. | None |
| `test/desktop/build-and-site.test.ts:63-69`, `test/desktop/build-and-site.test.ts:103-108` | keep | Track subpath output separately from the default Vite build and drain child processes. | 287 allocates the temp directory, 177 and 252 also run subprocesses. | None |
| `test/desktop/build-and-site.test.ts:71-78` | keep | npm.cmd needs the Windows shell branch for `package.json:23-28`. | 177,252,287 still invoke npm. | None |
| `test/desktop/build-and-site.test.ts:80-101` | keep | Extract non-data URLs from emitted CSS after `site/vite.config.ts:74-84` applies the base. | 287 checks required URLs, local files and HTTP bodies. | None |
| `test/desktop/build-and-site.test.ts:111-118` | keep | Supply valid inputs for `src/electron/downloads.ts:15-43`. | 120 and 131 use positive and mutated payloads. | None |
| `test/desktop/downloads.test.ts:9-72` | keep | createDownload binds real attachDownloads handlers to event emitters, tracks updates and checks teardown. | 75,103,124,143 call invoke or bind and exercise native events. | None |
| `test/desktop/paths.test.ts:18-30` | keep | Allocate and remove independent roots for `src/electron/paths.ts:25-75`. | Both home tables and preference cases 147,164,196 need isolation. | None |
| `test/desktop/scripts.test.ts:66-99`, `test/desktop/scripts.test.ts:537-544` | keep | Allocate roots, scrub inherited env, register children and terminate survivors via `scripts/package-win.mjs:213-299`. | LAN, start and packaging tests require setup and teardown. | None |
| `test/desktop/scripts.test.ts:58-64`, `test/desktop/scripts.test.ts:100-173` | tighten | No caller reads durationMs. Remove 63,101,118,151. | Keep bounded exit, signal and captured streams for 982,1124 and runNodeScript. | durationMs, startedAt |
| `test/desktop/scripts.test.ts:175-189` | keep | Spawn Node with selectable script, cwd, env and timeout. | 554-957,1110,1529,1714,1838,1939,2147,2158 still exercise CLI execution. | None |
| `test/desktop/scripts.test.ts:191-210`, `test/desktop/scripts.test.ts:314-401` | keep | Read a PID before acting and clean up surviving grandchildren after `scripts/package-win.mjs:235-258`. | 1264 needs real Windows liveness, including during restore. | None |
| `test/desktop/scripts.test.ts:212-230` | keep | Bound event waits and clear timers on either outcome. | 1062,1124,1385 retain force-kill, boot and restore waits. | None |
| `test/desktop/scripts.test.ts:232-312`, `test/desktop/scripts.test.ts:403-417` | keep | Detect `src/server/index.ts:406-414` readiness or early exit and read actual static HTTP. | 982 needs both, 1062 also waits for readiness. | None |
| `test/desktop/scripts.test.ts:419-503` | keep | Build a stored ZIP and read it independently with yauzl after `scripts/package-win.mjs:151-211`. | 1202 checks marker addition and replacement without losing payloads. | None |
| `test/desktop/scripts.test.ts:505-535` | keep | writeTree and snapshotTreeState supply independent file and directory comparisons. | 1529,1582,1658 still use snapshots. Earlier CLI fixtures and 2158 need writeTree. | None |
| `test/desktop/scripts.test.ts:547-552`, `test/desktop/scripts.test.ts:570-575` | keep | Invoke `scripts/dev-lan.mjs` via tsx and release a reserved port for discovery failure. | 554,568,590,885 use the launcher. 568 requires an absent listener. | None |
| `test/desktop/scripts.test.ts:592-630` | tighten | Remove stub-only enabled bookkeeping at 595,615,616 as specified at 590. | Real HTTP captures body, headers and config and open requests. | enabled |
| `test/desktop/scripts.test.ts:663-685`, `test/desktop/scripts.test.ts:753-776` | keep | Controlled health responses and child imports exercise `scripts/dev-lan.mjs:137-159,193-199`. | 661 changes identity across build. 752 uses choose to test proxy selection. | None |
| `test/desktop/scripts.test.ts:707-709`, `test/desktop/scripts.test.ts:718-731`, `test/desktop/scripts.test.ts:792-824` | keep | Copied launchers, isolated dotenv and small reporting children expose actual argument and output selection. | 706,717 and 791 retain distinct env and argv contracts. | None |
| `test/desktop/scripts.test.ts:846-866`, `test/desktop/scripts.test.ts:886-912` | keep | callError and the null-response server expose `scripts/dev-lan.mjs:91-107,137-142,171-180`. | 845 retains four response variants. 885 exercises three operations. | None |
| `test/desktop/scripts.test.ts:993-1017`, `test/desktop/scripts.test.ts:1063-1089`, `test/desktop/scripts.test.ts:1125-1176` | keep | Provide Windows SIGINT input, an unresponsive child and a late-ready IPC peer for `scripts/start.mjs:108-163`. | 982,1062,1124 require different shutdown behavior. | None |
| `test/desktop/scripts.test.ts:1268-1291`, `test/desktop/scripts.test.ts:1386-1413` | tighten | Keep real cmd grandchild and asynchronous restore gate. Remove getter counter at 1395,1401 as at 1385. | 1264 observes tree termination. 1385 checks one restore and exit. | getActiveChildCalls |
| `test/desktop/scripts.test.ts:1704-1711` | keep | statPathSignature samples file size and mtime only. | 1838 compares DB and WAL metadata around the isolated daemon lifecycle. | None |
| `test/desktop/scripts.test.ts:1969-2045` | keep | Serve foreign health and CDP targets with a temporary manifest for `scripts/verify-env.mjs:878-890,953-976`. | 1939 distinguishes missing targets, mismatched identity and dead daemon. | None |
| `test/desktop/scripts.test.ts:2160-2204` | keep | Copied `scripts/check-deps.mjs` and dependency rules scan an intentionally invalid graph. | 2158 proves diagnostics a clean tree cannot exercise. | None |
| `test/desktop/serverHost.test.ts:48-95`, `test/desktop/serverHost.test.ts:301-315` | keep | Real loopback HTTP and free-port helpers plus raw TCP reset exercise `src/electron/serverProbe.ts:36-119`. | 227 needs all three. Later host and SSE cases reuse the first two. | None |
| `test/desktop/serverHost.test.ts:97-126` | keep | Bound IPC, stream and process waits with timer cleanup. | 652,734,805,1005,1058,1135 and session races retain deadlines. | None |
| `test/desktop/serverHost.test.ts:128-161` | tighten | Only email is destructured at 655,808. Remove clientId from return type 134 and result 160. | Keep client ID in the Fake Drive grant and temp OAuth file for both modes. | unused return field |
| `test/desktop/serverHost.test.ts:164-224`, `test/desktop/serverHost.test.ts:547-553` | keep | Track stubs, handles, children and homes, manage Fake Drive and fail early on missing compiled server. | 555-805 use the compiled host. All related fixtures retain cleanup. | None |
| `test/desktop/serverHost.test.ts:816-892` | keep | Standalone readiness listener and matched and mismatched Vite stubs drive `src/electron/serverHost.ts:121-145`. | 805 needs real upstream health and separate owner teardown. | None |
| `test/desktop/serverHost.test.ts:1006-1028`, `test/desktop/serverHost.test.ts:1059-1062`, `test/desktop/serverHost.test.ts:1093-1108` | keep | Late-ready, no-IPC and self-disconnecting children select three `src/electron/spawnedServer.ts` shutdown paths. | 1005,1058,1092 retain fixture timing as input. | None |
| `test/desktop/serverHost.test.ts:1143-1225` | tighten | Remove duplicate open-event check 1189 in the embedded tsx script as at 1135. | Keep stale home override, process isolation and SSE gate. The event array still supplies lan-status. | None |
| `test/desktop/serverHost.test.ts:1259-1282`, `test/desktop/serverHost.test.ts:1305-1321` | keep | Hold enrollment or refresh and inject PATCH failure for `src/electron/desktopSession.ts:272-310,326-344`. | 1258,1304 require deterministic release and cancellation. | None |
| `test/desktop/serverHost.test.ts:1342-1392`, `test/desktop/serverHost.test.ts:1437-1483`, `test/desktop/serverHost.test.ts:1500-1504` | keep | Simulate transient health, expired streams, changed identity and blocked revalidation. | 1341,1436 verify proof renewal and no LAN writes to another database. | None |
| `test/desktop/serverHost.test.ts:1534-1593`, `test/desktop/serverHost.test.ts:1651-1666` | keep | Chunked SSE, held PATCH and forbidden stream drive `src/electron/desktopSession.ts:131-254`. | 1533 and 1650 require reconnect and stop observations. | None |
| `test/desktop/serverHost.test.ts:1692-1713` | keep | Fetch OAuth state through `src/server/routes/accounts.ts:249` and exercise desktop status, concurrent and serial visibility and close. | 652 and 805 exercise both server modes. | None |
| `test/e2e/electron-smoke.spec.ts:42-65`, `test/e2e/electron-smoke.spec.ts:68-104` | keep | Resolve binaries and canonical paths, reject repo homes and scrub launch env for `src/electron/main.ts:49-52,635-641`. | Preflight, launchWithOAuth, second-instance, CDP and failed startup still need isolation. | None |
| `test/e2e/electron-smoke.spec.ts:106-181` | keep | Allocate loopback ports and bound child exit, PID death and writer-lock polling. | 595,729,1162,1285 retain exit bounds. 729 still awaits server death. | None |
| `test/e2e/electron-smoke.spec.ts:183-257` | keep | Separate workspace and tray from LAN with `src/shared/lanAccess.ts:22` and detect early exit. | 549,595 need LAN open and close waits. 729 and downloads still need workspace discovery. | None |
| `test/e2e/electron-smoke.spec.ts:259-308` | keep | Show tray and inspect native BaseWindow state for `src/electron/main.ts:114-131,437-462`. | 549 checks menu dimensions, 595 checks LAN focus and 729 checks title and visibility. | None |
| `test/e2e/electron-smoke.spec.ts:310-365` | keep | Poll CDP endpoint, detect child death and locate two renderer targets independently of ElectronApplication. | 1162 launches a second profile with remote debugging. | None |
| `test/e2e/electron-smoke.spec.ts:367-402`, `test/e2e/electron-smoke.spec.ts:1330-1337` | keep | Seed Fake Drive account and temporary OAuth client, fetch state through `src/server/routes/accounts.ts:249`. | 729 needs display name and auth payload. prepareDownloads needs real callback state. | None |
| `test/e2e/electron-smoke.spec.ts:405-502` | keep | Track app, child, browser and server PID lifetimes, check artifacts, reset Fake Drive and clean temp roots. | Seven declarations include failed startup and multiple concurrent processes. | None |
| `test/e2e/electron-smoke.spec.ts:504-547` | tighten | No launchWithOAuth caller passes options.userDataDir. Remove that optional input at 506 and fallback branch at 513. | Keep allocated and returned userDataDir for 595,729 and homeDir reuse on restart at 711. | unused option |
| `test/e2e/electron-smoke.spec.ts:606-622`, `test/e2e/electron-smoke.spec.ts:653-673` | keep | Inspect server status and lease, assert focus and hidden state, launch second process and close LAN. | 595 proves `src/electron/main.ts:596-606` leaves the hidden workspace untouched. | None |
| `test/e2e/electron-smoke.spec.ts:786-786`, `test/e2e/electron-smoke.spec.ts:878-882`, `test/e2e/electron-smoke.spec.ts:934-948` | keep | Inspect native title, debug state and hide the workspace for `src/electron/main.ts:494-496`. | 729 checks release, browser preemption and tray restore. | None |
| `test/e2e/electron-smoke.spec.ts:978-1007`, `test/e2e/electron-smoke.spec.ts:1028-1028` | keep | Override Save As to a temporary attempt path, authenticate, upload via `src/server/routes/files.ts:118` and collect updates. | 1009,1056 verify actual files. 1009 also checks IPC events. | None |
| `test/e2e/electron-smoke.spec.ts:1077-1089`, `test/e2e/electron-smoke.spec.ts:1122-1122` | keep | Observe tickets from `src/server/routes/items.ts:245-284`, hold Drive reads and measure pill caps. | 1056 still needs both barriers, fresh ticket and representative widths. | None |
| `test/e2e/site-demo.spec.ts:17-21`, `test/e2e/site-demo.spec.ts:63-78` | keep | Require initialized preview and isolated outDir and retain script path and storage keys. | 399 still runs CLI and compares isolated output. Browser tests use preview origin. | None |
| `test/e2e/site-demo.spec.ts:80-101` | keep | Locate iframe, wait for cover removal and a non-inert, non-busy grid with error guards. | 425,453,609,660,771,851 use the live embedded workspace. | None |
| `test/e2e/site-demo.spec.ts:103-119` | tighten | Remove literal border RGB comparison at 116-117 and its conjunction at 115. `site/src/components/SiteHeader.tsx:113-144` uses theme tokens. | 202,262,310 and pointer matrix retain settled theme, no transition, focus release, neutral transform, background match and cleared attributes. | None |
| `test/e2e/site-demo.spec.ts:121-156` | keep | Dispatch related pointer events in the same task before `site/src/useThemeToggleInteraction.ts:111-123` commits. | Consolidated pointer matrix still checks pending visibility and storage. | None |
| `test/e2e/site-demo.spec.ts:158-200` | keep | Skip absent checkout, build isolated Vite output, preview and close processes before deleting temp output. | All 13 source declarations use this suite setup. The skip directive counts only here. | None |
| `test/e2e/site-demo.spec.ts:208-219`, `test/e2e/site-demo.spec.ts:250-254` | keep | Observe rotation when `site/src/themeTransition.ts:140-147` starts capture. | 202 proves rest at capture, beyond final settled state. | None |
| `test/e2e/site-demo.spec.ts:426-449` | keep | Hold the iframe response and release in finally to expose `site/src/components/DemoWindow.tsx:174-195` before load. | 425 checks both prepaint themes. | None |
| `test/e2e/site-demo.spec.ts:23-43`, `test/e2e/site-demo.spec.ts:464-552` | tighten | Only fired is asserted for the 250 ms timers. Remove fields 31-33, initializer 486-488, ID assignment 495 and clearTimeout interception 477,502-509. | 453 retains native timer IDs for cancellation, firing flag, ready source, origin and cover timing. | nativeClearTimeout, record id, scheduledAt, cleared |
| `test/e2e/site-demo.spec.ts:45-61`, `test/e2e/site-demo.spec.ts:669-685`, `test/e2e/site-demo.spec.ts:692-754` | tighten | Keep cross-frame listener and assertSyncedTheme. Trim the duplicate snapshot reads and assertions per 660. | 660 still verifies parent and origin, message count and applied themes. | Remove rootShell, duplicate snapshot fields, the `storageKey` parameter at 735 and the `DEMO_THEME_STORAGE_KEY` argument at 744. |
| `test/e2e/site-demo.spec.ts:785-812`, `test/e2e/site-demo.spec.ts:827-837` | tighten | Drop two host class flags 801-802 per 771. `site/src/global.css:150-154` supplies the computed masking effect. | Preserve computed stacking, suppressed pseudo-element and iframe pointer behavior. | two class flags |
| `test/e2e/site-demo.spec.ts:865-877` | tighten | Drop computedHeight 872 per 851. `site/src/components/DemoWindow.tsx:35-40` specifies the rendered size. | Bounding rectangle and overflow measurements remain. | computedHeight |

## Totals and dependencies

| Unit | keep | cut | tighten | consolidate | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Desktop declarations | 50 | 3 | 24 | 4 | 81 |
| Electron smoke declarations | 3 | 0 | 4 | 0 | 7 |
| Site declarations | 4 | 0 | 6 | 3 | 13 |
| All declarations | 57 | 3 | 34 | 7 | 101 |
| Helper and step groups | 54 | 0 | 12 | 0 | 66 |

Seven declarations become three, leaving 94 source declarations after three cuts. No helper functions become unused. Named fields, imports and constants in the orphan column are local cleanup. Repeated entries in the helper table describe the same edits. Both shared helper modules remain in use.

- Split I owns scripts and configs. Keep `package.json:19-22`, `scripts/check-site.mjs:5-11` and `scripts/check-guardrails.mjs:621-690` as explicit checks. `test:desktop-build` has no pretest. Running it alone would lose compiler and live scan coverage. Flag the multi-tsconfig description at `README.md:99` for alignment if applied.
- Split G can rely on `test/e2e/electron-smoke.spec.ts:756,760-762,770,799` for Electron identity, absence of Node require and presence of theme and LAN subscriptions, closeWindow and tray dismiss. Lines 788-870 exercise title, theme read/write, elevation and OAuth. Tray theme updates and Show/Quit at 820-835,955-967,1262-1265 exercise onState and invokeAction through `src/electron/trayMenuTemplate.ts:268-275`. Lines 1012-1053,1105-1159 exercise all seven download methods, including UI controls via `src/client/features/items/useElectronDownloads.ts:92-115`.
- Keep both site suites in the verification sequence. The desktop suite owns direct redirect checks after the proposed trim at site line 851. Running site E2E alone would lose that check. Its CLI parity test still detects a stale mirror without rebuilding it. No shared API or fixture changes outside F.
- Manual overlap in `.agents/skills/verify-tsubasa/features/07-desktop-ipc-and-site-demo.md:30-58` includes lease preemption, LAN focus, download retry, startup flags, theme controls and ready timing. Preserve distinct OS tooltip hover, Save As cancellation, successful folder reveal, attached-server LAN survival, mobile sessions, real dev rebuild and embedded reset checks. The smoke test sets a save path and only exercises unsuccessful reveal. The script tests substitute reporting children for the development build.

## Baseline and post-change checks

The coordinator reported passing `npm run typecheck:all`, `npm run lint`, `npm run check:deps` and `npm run check:guardrails`. This pass used source and caller inspection only. No local builds, tests or runtime verification ran.

For a later trim, run this sequence before and after in a disposable Windows checkout with dependencies, a mounted disposable site worktree, Chromium and an interactive Electron desktop. Stop on failure. Keep real data and credentials outside the checkout. The desktop suite reads repository DB and WAL metadata at `scripts.test.ts:1839-1842,1930-1931` and invokes `sync:demo` at `build-and-site.test.ts:288`, which replaces the site mirror. Build web first because it owns the root output. Run suites serially.

```powershell
npm run typecheck:all
npm run lint
npm run check:deps
npm run check:guardrails
npm run build:web
npm run build:server
npm run build:cli
npm run build:electron
npm run test:desktop-build
npm run test:e2e:desktop
node scripts/sync-demo.mjs --check
npm run test:e2e:site
```

For a standalone site run, use an already synced disposable pair or run `npm run sync:demo` there before the last two commands. Without the worktree, omit the final two commands and record site checks as skipped. Non-Windows runs skip the ZIP and process-tree cases at 1202, 1242 and 1264.

## Existing gaps outside the trim

- `serverHost.test.ts:382` exercises a free preferred port only. The occupied case at 555 has no alternate live writer. Neither covers attachment through a different lock port when the preferred port is occupied at `src/electron/serverHost.ts:177-192`.
- `site-demo.spec.ts:453` observes a successful ready signal. It cannot establish fallback reveal when ready or theme acknowledgement never arrives at `site/src/components/DemoWindow.tsx:97-110,130-148,170-172`. The timer probe would also count unrelated 250 ms callbacks. No new cases proposed.
