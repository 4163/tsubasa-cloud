# H helper audit

This audit covers 21 declarations across the two helper suites, both shared helper modules, and their inline fixtures. No test or production changes are applied.

### `test/helpers/fakeDriveServer.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 73 | keep | `src/server/drive/core/endpoint.ts:46-67` rewires four OAuth endpoints. Real `google-auth-library` exchange, refresh, tokeninfo, and revoke catch wire incompatibilities. | This declaration independently proves rotated tokens and revoked-token 401, beyond auth callers' happy paths. | None. |
| 123 | keep | `src/server/drive/core/remoteTree.ts:73`, `sync/cold.ts:189`, `sync/delta.ts:461`, `core/crossAccountCopy.ts:237-306` use query filtering, change tokens, and inherited ACLs. Fake implementations at `fakeDriveServer.ts:574-905,2461-2919` must fail on malformed queries and inaccessible files. | Retain query rejection cases, pagination, metadata deletion, grant/revoke, copy isolation, and expired-token 410. Downstream suites alone can pass against an over-permissive fake. | None. |
| 365 | keep | Upload clients use `src/server/drive/core/endpoint.ts:70-75`; `fakeDriveServer.ts:2214-2459` implements byte parsing, 308 offsets, probes, completion, cancellation, and expiry. | Retain binary MD5/content checks and both injected 308 forms. They distinguish fake protocol behavior from production recovery tests. | None. |
| 547 | keep | `src/server/drive/transfers/streaming.ts:508` downloads from the configured endpoint; `fakeDriveServer.ts:2792-2868` implements byte ranges. | Retain 200, exact single/suffix ranges, multipart byte slices, and 416. This verifies the server that downstream range tests trust. | None. |
| 597 | keep | `scripts/verify-env.mjs:1045-1053` calls `/_control/state`; `fakeDriveServer.ts:1790-2003,2963-3023` exposes controls and injects transport faults. | Retain HTTP control dispatch, live faults, barrier blocking/release, mutation, and reset. Helper behavior has runtime consumers. | None. |
| 735 | keep | `fakeDriveServer.ts:355-530,1632-1669,2926-2933` validates untyped JSON and rejects rules that would silently match too broadly. TypeScript cannot validate HTTP bodies, regex syntax, or callers bypassing types. | Retain direct invalid-rule cases and malformed HTTP body/400 cases. This is the negative path for controls trusted by every fault/barrier suite. | None. |
| 854 | keep | `src/server/drive/core/auth.ts:914-958` classifies real HTTP probe redirects and HTML; `extractEmailFromIdToken:46-57` reads the returned JWT. | Retain desktop, web, and deleted-client outcomes plus exchanged-token email. CLI auth flow is complementary. | None. |
| 895 | keep | `src/server/drive/core/errors.ts:393-524` parses SDK errors, records retry events, and aborts backoff. | Retain 429 then 403 recovery, Retry-After parsing, retry-scale effect, one-attempt abort, and latency bound. These exercise real SDK error shapes and cancellation. | None. |
| 965 | tighten | `src/server/routes/debug.ts:50-68` directly includes `getDriveDebugState()`, whose `src/server/drive/debugState.ts:163-203` returns the outbox snapshot. Assertion 1005 compares an unmodified default outbox with the same getter, without exercising outbox work. | Delete assertion 1005 and its unused getter binding/assignment at 805 and 837. Shorten the test name to match HTTP state/reset. Keep populated error/cache/retry state through HTTP and emptied state after `resetDriveRuntimeStateForTests:206-230`. No independent default-outbox equality check is needed. | No helper. Local getter alias loses its only call. |

### `test/helpers/serverTestEnv.test.ts`

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| 22, 57 | keep | `test/helpers/serverTestEnv.ts:61-108` saves environment key presence, handles deletion, and restores after synchronous success/throw. | Both normal-return and exception branches are distinct. They protect real path/env callers across CLI, desktop, and server suites. | None. |
| 73 | tighten | Promise cleanup in `serverTestEnv.ts:100-103` depends on settlement, not ten elapsed milliseconds. Both timers at test lines 79 and 90 only force an async boundary. | Replace each existing timer await with `await Promise.resolve()`. Keep inside-callback values, returned value, resolved restoration, rejected restoration, and try/finally. | None. |
| 105 | keep | `src/server/index.ts:350-360,373-374,423-427` must load cwd dotenv only for standalone entry. Import side effects would poison helper isolation before env setup. | Retain the fresh child process and sentinel `.env`; existing architecture checks cannot prove module execution order. | None. |
| 169 | cut | Delete declaration 169-172. It repeats `initializeDatabase`'s `user_version` result, `src/server/db/init.ts:13-49`. | A retains `test/server-core/db-schema-migrations.test.ts:135-147`, including the same runtime value at 143-146. Local declaration 225 retains schema restoration after reset. | None. `CURRENT_SCHEMA_VERSION` remains used by 225. |
| 174 | keep | `src/server/routes/instance.ts:197-207` serializes health identity and SQLite mode. `src/server/db/index.ts:10-25` binds the fingerprint and WAL state. | Retain JSON health contract, service identity, timestamp, fingerprint, and journal mode. Other clients' fabricated health responses do not prove the producer. | None. |
| 194 | tighten | Debug-route mounting is the `TSUBASA_DEBUG === '1'` branch at `src/server/app.ts:307-309`. Payload assertions 216-222 duplicate the separate state tests. | Keep unset and `0` returning 404 and `1` returning 200. Drop enabled payload capture/parsing and assertions 216-222. Local 225 proves server-core state and fake suite 965 proves populated Drive state. | None. |
| 225 | tighten | `src/server/routes/debug.ts:50-76` composes resettable state. `serverTestEnv.ts:250-274` clears SQLite and runs the optional reset callback. | Delete only repeated pre-reset schema assertion 258 and Drive shape assertions 262-263. Retain debug JSON WAL assertion 259, populated-to-empty state transitions, callback invocation/type rejection, schema version after reset, empty accounts, default pool, and fresh quota read. Fake suite 965 retains Drive state. | None. |
| 300 | tighten | `serverTestEnv.ts:221-247` passes `closeDbOnClose:false`; `src/server/index.ts:145-164` releases the lock and conditionally closes SQLite. | Drop first health body parsing/assertions 312-319, already owned by 174. Keep actual HTTP 200 on both starts, writer metadata, lock removal, shared SQLite still open, and second successful bind. | None. |
| 353 | tighten | `src/server/routes/shared.ts:171-173` must log an unknown error's stack while returning HTTP 500. Logger invocation count and this test's filename are implementation details. | Drop `loggedCalls.length === 1` at 373 and filename assertion 377. Build logged text from all captured calls, preserving message and stack-frame checks 375-376 plus 500/body checks. Remove now-unused `fileURLToPath` import only. | None. `path` and `pathToFileURL` remain used. |
| 382, 394 | keep | `serverTestEnv.ts:130-169,197-210` rejects repository paths, escaping custom DB paths, and a previously cached DB pointing at a different home. `src/server/db/index.ts:10-17` opens SQLite once at module evaluation. | Retain both rejection declarations, all four cached-import variants, and escaping custom path. These fail before helper reset can delete shared tables. | None. |

### Helpers and embedded fixtures

Counts here are audit units, separate from declaration counts. No shared helper removal is proposed.

| Lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `test/helpers/fakeDriveServer.ts:1-354` | keep | Public account/file/fault/barrier types and private state define the single fake used by production SDK clients. | All nine local declarations and downstream callers use these contracts. | None. |
| `test/helpers/fakeDriveServer.ts:355-545` | keep | Runtime rule validation and JSON parsing reject broad or malformed fault controls. | Local declaration 735, including HTTP input that types cannot constrain. | None. |
| `test/helpers/fakeDriveServer.ts:546-918` | keep | Token fixtures, query grammar, fields projection, and byte-body reader support real SDK serialization. | Local 73, 123, 854 and sync/copy callers. | None. |
| `test/helpers/fakeDriveServer.ts:919-1023` | keep | Binary multipart parser and byte-range parser drive transfers. | Local 365, 547 and resumable/download suites. | None. |
| `test/helpers/fakeDriveServer.ts:1025-1234` | keep | Account state, serialization, change recording, inherited ACLs, and HTTP error payloads determine downstream test realism. | Local 123 plus cross-account jobs, sync, and quota suites. | None. |
| `test/helpers/fakeDriveServer.ts:1236-1788` | keep | Fault/barrier matching, token expiry, seed/mutate helpers, request history, and reset are active integration controls. | Local 597, 735, 895 and downstream fault/race suites. | None. |
| `test/helpers/fakeDriveServer.ts:1790-2003` | keep | HTTP control router includes `/_control/state`, actively read by `scripts/verify-env.mjs:1045`. | Local 597, 735 and I's retained doctor checks. | None. |
| `test/helpers/fakeDriveServer.ts:2005-2459` | keep | OAuth and upload routes exercise SDK refresh/exchange and actual byte/probe state. | Local 73, 365, 854 and production transfer callers. | None. |
| `test/helpers/fakeDriveServer.ts:2461-3106` | keep | Drive routes, fault injection, loopback HTTP bind, and connection cleanup serve every real integration request. | Local 123, 547, 597, 895 and downstream suites. | None. |
| `test/helpers/serverTestEnv.ts:1-157` | keep | Environment restoration, temp creation/removal, and canonical isolation checks prevent suite pollution and repository DB writes. | Local 22, 57, 73, 382, 394; direct path/env users across CLI and desktop. | None. |
| `test/helpers/serverTestEnv.ts:159-248` | keep | Environment-before-import ordering, cached DB validation, and tracked servers are runtime isolation contracts. | Local 225, 300, 394 and all DB-backed suites. | None. |
| `test/helpers/serverTestEnv.ts:250-316` | keep | Table truncation restores schema and foreign keys; cleanup closes tracked resources and restores environment. | Local 225, 300 plus beforeEach/after callers. | None. |
| `test/helpers/fakeDriveServer.test.ts:32-56` | keep | `md5Hex` and `buildMultipartBody` create independent expected hashes and real binary multipart fixtures. | Local 123, 365, 597 retain callers. No on-disk fixtures. | None. |
| `test/helpers/fakeDriveServer.test.ts:58-71,800-852` | tighten | Setup assertions 820-827 duplicate `createServerTestEnv`'s mandatory `assertIsolatedPath`, checked before returning at helper line 205. | Delete only 820-827. Keep both servers, hooks, reset, and cleanup. Local isolation rejection tests 382/394 remain. Remove unused `path`, `canonicalizePathForFingerprint`, and `getPackageRootDir` imports from this test file. | None. |
| `test/helpers/serverTestEnv.test.ts:105-134` | keep | Generated sentinel `.env` and child command exercise fresh module initialization in a separate cwd. | Local 105 remains. Temp fixture is removed in finally. | None. |
| `test/helpers/serverTestEnv.test.ts:137-167` | keep | Suite setup imports production modules only after the isolated DB exists, preserving `src/server/db/index.ts:10-17`'s evaluation-time binding. | Surviving schema/debug/reset/lifecycle/error tests retain these imports and cleanup. | None. |

All other account, file, binary-buffer, rule, and request fixtures are inline inside the retained declarations. None has a separate file or zero-call factory after these edits. The `getDriveDebugState` alias and unused imports listed above are the only binding cleanup.

### Caller inventory

Repository import and call searches covered every direct consumer below. This records helper dependencies, not additional owned test verdicts. No helper API or behavior changes are proposed, so no downstream setup is removed.

| Consumers | Verified dependency |
| --- | --- |
| `test/server-core/{db-schema-migrations,storage-quota-placement,routes-tier1,server-http-lifecycle}.test.ts` | Isolated SQLite, reset callbacks, schema setup, HTTP servers. Routes/lifecycle also use fake accounts, files, faults, and barriers. |
| `test/server-core/lock-and-paths.test.ts` | Temp homes and synchronous environment overrides for actual path/lock checks. |
| `test/drive/{outbox,sync-delta-mirror,resumable-upload,persisted-jobs,discrepancies,zip64-archive}.test.ts` | Shared isolated DB and fake Drive, reset/teardown hooks, mutation/expiry/fault/barrier controls. |
| `test/cli/{transport-and-locks,automation-and-contracts,transfers-and-jobs}.test.ts` | HTTP server or local CLI against temp SQLite and fake Drive; auth, transfer, race, and lock fixtures. |
| `test/cli/extensions.test.ts` | Temp homes and a real isolated HTTP backend at 584-585, cleaned at 124. |
| `test/client/demo-server-parity.test.ts` | Real server comparison uses fake accounts/files plus DB reset. Caller retained; no demo changes. |
| `test/desktop/{paths,serverHost,scripts,build-and-site}.test.ts` | Temp directory cleanup and environment isolation. serverHost also uses fake credentials. |
| `test/e2e/web-live.spec.ts` | Server env at 445, real server at 462, reset at 479, cleanup at 470/493, and fake transfer barriers. |
| `test/e2e/electron-smoke.spec.ts` | Temp homes, fake Drive at 450, credential fixtures, streaming barriers. |
| `test/e2e/site-demo.spec.ts` | Temp home/removal imports only. Caller inventoried; site behavior is outside H. |
| `scripts/verify-env.mjs` | Dynamic helper imports 572-575, fake server 577, isolated env 579, HTTP server 596 with `closeDbOnClose:true`, seeded accounts 611. `env.sqlite` at 541-542, 640, 658, 722-723; `env.dbPath` at 670; `env.dbFingerprint` at 661, 673; `fakeDrive.port` at 683; `fakeDrive.url` at 583, 688, 701; `fakeDrive.close` at 549, 730. Server/SQLite/fake teardown at 528-561 and 722-733; control-state doctor at 1045. |

Other test files have no direct import of either owned helper. The two owned helper test files also cross-use `serverTestEnv`; both retain it. No on-disk fixture imports exist in either owned suite.

### Counts and checks

Declarations: cut 1, tightened 6, consolidated 0, kept 14. Proposed surviving declarations 20. Helpers removed 0. Helper/fixture audit units: kept 15, tightened 1, cut 0, consolidated 0. Proposed removals are exactly the ranges/assertions above, with no new coverage.

The coordinator reports baseline `typecheck:all`, `lint`, `check:deps`, and `check:guardrails` passed. H ran no tests or builds and did not rerun those gates.

Before and after a later approved edit, run `npm run test:helpers` and `npm run test:server-core`. After test edits, run `npm run typecheck:all`, `npm run lint`, `npm run check:deps`, and `npm run check:guardrails`. These scripts exist at `package.json:19-22,34-35`. There is no `pretest` script. No command in this paragraph was run by H, so test baseline and post-change status remain unmeasured. Shared helper behavior stays unchanged.

Any later shared helper edit requires caller checks agreed with their owners: `npm run test:drive`, `npm run test:cli`, `npm run test:client`, `npm run test:desktop-build`, `npm run test:e2e:web`, `npm run test:e2e:desktop`, and `npm run test:e2e:site`, in addition to helper/server-core checks. `verify-env` lifecycle is covered by `test/desktop/scripts.test.ts:1838`. These broader checks are conditional, not instructions to run them during this read-only pass.

### Dependencies

- A confirms retention of `test/server-core/db-schema-migrations.test.ts:135-147`, including `user_version`. The health/debug/reset survivors cited above remain in H's suites; A's server-core proposal preserves that retained proof.
- I clears `SEAM-HI-1` for this proposal. Both shared helpers retain every export, route, and runtime behavior required by `verify-env`.

### Real gaps, outside this trim

The local suite does not directly prove `cleanup()` automatically closes an unclosed tracked server or handles a second cleanup call. `serverTestEnv.ts:278-298` owns these behaviors; test declaration 300 explicitly closes both servers. Existing suite teardown exercises cleanup, but gives no focused assertion for these two contracts. Record only; add no test in this trim.

### Consensus

[Agreed] H's 21 declaration verdicts and 16 helper/fixture rows retain observable state, HTTP, error, protocol, and isolation contracts. I verified the removals, unused bindings, retained proof, and shared-helper callers. A confirms the schema cut's retained proof at `db-schema-migrations.test.ts:135-147`.
