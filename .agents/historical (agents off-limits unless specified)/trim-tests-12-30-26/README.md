# Test trim proposal

**Proposed change from 548 to 534 test declarations.** Cut eight cases, merge eleven into five and tighten 91 in place. Keep 438 unchanged. No trims have been applied. No builds or test suites ran. Before the audit, `check:deps`, `check:guardrails`, `lint` and `typecheck:all` passed.

The inventory covers main `eb21de4` and site `51a2893`. Line numbers refer to the audited checkout.

## Coverage and ownership

Each link gives the verdict, reason, remaining coverage and cleanup for every item in that area. The source inventory counts each `it` or `test` call once across 31 files, before loops expand. The Consolidate column counts original declarations. Support rows group related helpers, fixtures, imports, scripts, configs and verification steps separately.

| Owner and scope | Files with tests | Tests | Keep | Cut | Tighten | Consolidate | After | Support rows |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [A. Server core](A.md) | 5 | 93 | 79 | 1 | 13 | 0 | 92 | 39 |
| [B. Drive jobs, uploads and ZIP64](B.md) | 3 | 75 | 71 | 0 | 4 | 0 | 75 | 35 |
| [C. Drive discrepancies, outbox and sync](C.md) | 3 | 52 | 49 | 0 | 3 | 0 | 52 | 32 |
| [D. CLI, extensions and CLI runner](D.md) | 4 | 73 | 61 | 0 | 12 | 0 | 73 | 14 |
| [E. Client, builds and demo parity](E.md) | 5 | 83 | 75 | 3 | 5 | 0 | 80 | 27 |
| [F. Desktop, Electron smoke and site demo](F.md) | 7 | 101 | 57 | 3 | 34 | 7 | 94 | 66 |
| [G. Web demo, live web, Playwright config and helpers](G.md) | 2 | 50 | 32 | 0 | 14 | 4 | 48 | 10 |
| [H. Fake Drive and server test environment](H.md) | 2 | 21 | 14 | 1 | 6 | 0 | 20 | 16 |
| [I. Scripts, remaining configs, playbooks and audit tools](I.md) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 70 |
| **Total** | **31** | **548** | **438** | **8** | **91** | **11** | **534** | **309** |

## Eight proposed cuts

| Declaration | What would still catch a regression |
| --- | --- |
| [A](A.md) `lock-and-paths:197` | Lines 229 and 342 exercise stale writer recovery, PID checks and recovery file cleanup. |
| [E](E.md) `demo-server-parity:825` | Both modules export the same share slug binding. Share operations and pool validation stay at 1160, 1564 and 2128. |
| [E](E.md) `pure-logic:696` | The Node smoke check only reads optional environment data. Browser error guards still cover UI failures. |
| [E](E.md) `tab-lock-seq:396` | The case never changes state. Line 383 covers inactive ownership and lines 40-289 cover coordinator delivery. |
| [F](F.md) `build-and-site:145` | Run `npm run typecheck:all` explicitly for all six root configs. |
| [F](F.md) `build-and-site:161` | The same command checks the mounted site. `scripts:2147` retains missing worktree and config cases. |
| [F](F.md) `scripts:2344` | Run `npm run check:guardrails` explicitly. Injected rule cases stay. The arbitrary `checkedCount > 200` floor would go away. |
| [H](H.md) `serverTestEnv:169` | A keeps the live schema version at `db-schema-migrations:135`. H keeps restoration after reset at 225. |

The three F cuts depend on both explicit commands. `test:desktop-build` has no pretest hook. If the compiler cuts land, [I](I.md) would also remove "Multi-tsconfig checks" from the root `README.md:99` description.

## Five proposed merges

| Group | Cases to preserve |
| --- | --- |
| [F](F.md) `paths:33, 61` | Four combinations of environment override and development fallback. |
| [F](F.md) `paths:90, 127` | Separate roots for three portable markers and the installed fallback. |
| [F](F.md) `site-demo:339, 357, 381` | Four isolated pages covering repeat, blur, pointer cancellation and hide. |
| [G](G.md) `web-demo:2000, 2137` | Check nested portal layout, return to the root and wait for idle before selection and clipboard checks. |
| [G](G.md) `web-live:2092, 2180` | Keep a fresh context per LAN refresh race, covering both a faster success and a faster failure. |

## Suggested order and dependencies

1. **Record the baseline below.** Keep [I's checks and manual guides](I.md). In guide 01, use three folders created in the isolated run. Preserve the viewport and pointer checks.
2. **Apply [A](A.md) before [H](H.md), [D](D.md) and [G](G.md).** Keep error codes and job state while relaxing message wording. Preserve the schema check, cancelled upload pause rejection at `server-http-lifecycle:315` and raw GET and HEAD gzip checks at 524. H can then trim repeated health and debug payload checks. Both shared helpers stay intact for `verify-env`.
3. **Handle Drive and CLI by file owner.** [B](B.md) can replace upload sleeps with observed queue or stream state. [C](C.md) keeps the missing remote case at `outbox:986` before trimming `discrepancies:1255`. [D](D.md) can reduce CLI launches while keeping the 13-status table, exit codes, cancelled dry run and account move rollback checks.
4. **Keep [E](E.md) and [F](F.md) coverage in place before [G](G.md).** E waits for upload progress and keeps bundle isolation, account parity, drop handling and portal logic. F trims repeated timing and presence checks while preserving real Electron bridge calls, desktop redirect checks and site mirror comparison.
5. **Trim web repetitions last.** G keeps HTTP 503 capture failure before output, ZIP MIME and bytes, simulated elevation, browser fallback and visibility changes. Sampling distinct table, chip and tab-lock layouts would save a further 14 loop-generated browser runs without removing any additional source declarations. Repeat the checks below.

## Helper and fixture cleanup

Of 309 support rows, keep 277, tighten 27, cut four and consolidate one. Apply cleanup with its caller changes. The ledgers list unused imports and local bindings.

- [A](A.md) removes one synthetic formatter fixture and moves its path assertion to persisted job metadata returned by `getPersistedTransferJobDetails`.
- [C](C.md) replaces `listPoolFolders` with `listLocalFolderPaths`. [D](D.md) drops the local `getUnusedLoopbackUrl` in automation only. [G](G.md) replaces `createIsolatedContext` with direct Playwright calls. These are the three helper removals.
- [G](G.md) combines two desktop bridge stubs while preserving per-test elevation and visibility listeners.

## Baseline and post-change checks

Run from the root in a disposable Windows checkout with dependencies, Chromium, an interactive Electron desktop and a **disposable mounted site worktree**. Keep real data and credentials outside. `test:desktop-build` invokes `sync:demo` and replaces the site mirror.

Run serially before and after the proposed edits. Stop on failure. During edits use the affected ledger's focused checks plus lint and typechecking. Build web first because it clears `dist/`. Build the CLI before testing it.

```powershell
npm run check:deps
npm run check:guardrails
npm run lint
npm run typecheck:all
npm run test:helpers
npm run test:server-core
npm run test:drive
npm run test:client
npm run build:web
npm run build:demo
npm run build:server
npm run build:cli
npm run build:electron
npm run test:cli
npm run test:e2e:web
npm run test:desktop-build
npm run test:e2e:desktop
node scripts/sync-demo.mjs --check
npm run test:e2e:site
```

## Existing gaps outside this proposal

- [A](A.md) and [H](H.md) flag capacity release on disconnect, multiple legacy Share Pools and cleanup of open servers or repeated cleanup calls.
- [B](B.md) and [C](C.md) flag stale database-only uploads, archive auth and expiry, abort timing, automatic rebalance, deduplication and multi-page sync progress.
- [D](D.md) lists download interruption and filename collisions, recursive upload conflicts and commands without subprocess coverage.
- [E](E.md) and [G](G.md) flag stream reset timing, active tab reset and fallback, pool changes during drops, tray pausing, live drawers and bulk recovery controls.
- [F](F.md) and [I](I.md) flag alternate writer ports, missing demo acknowledgements, audit path checks, mirror drift and static scan omissions.
