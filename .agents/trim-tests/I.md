# Split I ledger

Owner: I (Helium, `Standard`). Read-only audit covering `scripts/**` (19 files), configs outside `playwright.config.ts` (16 files), `verify-tsubasa` playbooks, `.agents/frontend-audit/`, verification steps in active docs/skills, and read-only debug hook infrastructure.

## Scripts and static checks

| Path and lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `scripts/check-deps.mjs:1-34` | keep | Runs `dependency-cruiser` with `.dependency-cruiser.cjs` over `src`, `scripts`, `vite.config.ts`, and `site/src` (`L15-18`). | `npm run check:deps`; `test/desktop/scripts.test.ts:2158-2235`. | None |
| `scripts/check-guardrails.mjs:1-695`, `scripts/check-guardrails.d.mts:1-14` | keep | AST checker for import boundaries, `process.cwd()`, route `sqlite.prepare()`, inline `<style>`, UI timers, and `no-unallowlisted-comment` with exact `RULE_ALLOWLISTS`. | `npm run check:guardrails`; `test/desktop/scripts.test.ts:2081-2145, 2237-2342` (see `SEAM-FI-1`). | None |
| `scripts/check-site.mjs:1-12` | keep | Runs `tsc --noEmit -p site/tsconfig.json` only when `site/package.json` exists. | `npm run typecheck:all`; `test/desktop/scripts.test.ts:2147-2156`. | None |
| `scripts/page-error-guards.mjs:1-77`, `scripts/page-error-guards.d.mts:1-24` | keep | Shared Playwright guard for `pageerror`, `console.error`, and HTTP `>= 500`. Imported by `scripts/capture-frontend-audit.mjs:6` and re-exported by `test/e2e/helpers.ts:10`. | `SEAM-GI-1`, `scripts/capture-frontend-audit.mjs`, E2E specs. | None |
| `scripts/capture-frontend-audit.mjs:1-307`, `scripts/capture-frontend-audit.d.mts:1-44` | keep | Captures 12 desktop/mobile light/dark PNGs from `dist/demo` or `--url` using `attachPageErrorGuards` (`L6, L252`) and `window.__tsubasaDebug` (`L154`). | `test/client/debug-hooks.test.ts:170-227` (`SEAM-EI-1`); `test/e2e/web-demo.spec.ts:366-386` (`SEAM-GI-1`). | None |
| `scripts/verify-env.mjs:1-1174`, `scripts/verify-env.d.mts:1-129` | keep | Isolated loopback daemon (`up`, `doctor`, `down`) with Fake Drive, temp SQLite, HMAC shutdown, writer-lock PID checks, and optional CDP check. Dynamically imports `test/helpers/fakeDriveServer.ts` and `test/helpers/serverTestEnv.ts` at `L573-574` and writes `run.json` at `L706`. | `test/desktop/scripts.test.ts:1713-2078` (`SEAM-FI-3`); `.agents/skills/verify-tsubasa/SKILL.md`. | None |
| `scripts/sync-demo.mjs:1-448`, `scripts/sync-demo.d.mts:1-68` | keep | Atomic demo bundle copy, SHA-256 parity check (`--check`), and `GhostWorkspaceBackdrop.tsx` drift warning (`CHROME_SOURCE_FILES` at `L14-30`). | `npm run sync:demo`; `node scripts/sync-demo.mjs --check`; `test/desktop/scripts.test.ts:1434-1702`; `test/e2e/site-demo.spec.ts:399-419`. | None |
| `scripts/package-win.mjs:1-445`, `scripts/package-win.d.mts:1-37` | keep | Backs up/restores system-Node `better-sqlite3`, invokes `electron-builder`, injects `.portable`, and exports `terminateChildTree` (reused by `test/helpers/buildProcesses.ts:2` and `test/helpers/sitePreview.ts:5`). | `test/desktop/scripts.test.ts:1201-1432` (`SEAM-FI-3`). | None |
| `scripts/start.mjs:1-192`, `scripts/start.d.mts:1-21` | keep | Serves compiled `dist/` with `TSUBASA_SERVE_STATIC=1`, forwards `--lan`, and relays shutdown IPC with 5 s `SIGKILL` fallback. | `test/desktop/scripts.test.ts:956-1199` (`SEAM-FI-3`). | None |
| `scripts/dev.mjs:1-236` | keep | Spawns `dev:server` (`tsx watch`) and `dev:web`, handles `--lan` build into `.build/lan-web`, and tears down child trees. | `test/desktop/scripts.test.ts:717-750` (`SEAM-FI-3`). | None |
| `scripts/dev-lan.mjs:1-232` | keep | Loopback LAN discovery, identity check, `/api/lan/config` enablement, desktop window open, and browser fallback. Imported by `scripts/dev.mjs:5`. | `test/desktop/scripts.test.ts:546-954` (`SEAM-FI-3`). | None |
| `scripts/lanWebBuild.mjs:1-25` | keep | Spawns Vite build into `.build/lan-web`. Imported by `scripts/dev.mjs:4` and `scripts/dev-lan.mjs:12`. | `test/desktop/scripts.test.ts:661-750, 816`. | None |

## Configs

| Path and lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `package.json:1-77` | keep | Defines `typecheck`, `typecheck:all` (`L19`), `lint` (`L20`), `check:deps` (`L21`), `check:guardrails` (`L22`), build targets, and the 9 test/E2E scripts. | Invoked directly by all CLI and npm checks. | None |
| `site/package.json:1-26` | keep | Standalone orphan-branch `site/` manifest. Its presence gates `check-site.mjs`, `build-and-site.test.ts:161-174`, and `site-demo.spec.ts:159`. | `scripts/check-site.mjs`; `test/desktop/build-and-site.test.ts:161-174`. | None |
| `.oxlintrc.json:1-36` | keep | Enforces `correctness: error`, `typescript/ban-ts-comment: error`, `typescript/no-explicit-any: error`, and `react/rules-of-hooks: error`. | `npm run lint`. | None |
| `.dependency-cruiser.cjs:1-756` | keep | 64 `forbidden` rules covering layer boundaries, demo isolation, Drive L0-L5 DAG, Electron preload isolation, CLI/ext boundaries, and site isolation. | `npm run check:deps`; `test/desktop/scripts.test.ts:2158-2235`. | None |
| `tsconfig.json:1-24`, `tsconfig.server.json:1-19`, `tsconfig.cli.json:1-18`, `tsconfig.electron.json:1-18`, `tsconfig.electron.preload.json:1-17`, `tsconfig.test.json:1-23`, `site/tsconfig.json:1-19` | keep | Each tsconfig covers a distinct build or test target. | `npm run typecheck:all` (`package.json:19`). | None |
| `test/tsconfig.json:1-11` | keep | Extends `../tsconfig.test.json` with `baseUrl: ".."` and `@/*` paths. Root `tsconfig.json` includes only `["src", "vite.config.ts"]`, so editors rely on this file for `test/` IntelliSense. | Editor/tsserver resolution (not invoked by `typecheck:all`). | None |
| `vite.config.ts:1-288`, `site/vite.config.ts:1-104` | keep | `vite.config.ts` owns demo stripping, `FORBIDDEN_STANDARD_BUILD_MARKERS`, `resolveDebugFlag`, and `transformDemoIndexHtml` (imported by `test/client/build-demo-isolation.test.ts:11-18`). `site/vite.config.ts` owns `VITE_SITE_ORIGIN` rewriting and `/data-policy` / `/demo/` routes. | `npm run build`, `npm run build:demo`, `test/client/build-demo-isolation.test.ts`, `test/e2e/site-demo.spec.ts`. | None |
| `drizzle.config.ts:1-12`, `electron-builder.yml:1-50` | keep | `drizzle.config.ts` is read-only schema-tooling config (`db:generate`/`db:migrate`, targets `./data/tsubasa.db`; not executed). `electron-builder.yml` defines packaging inputs checked by `test/desktop/build-and-site.test.ts:251-284`. | `test/desktop/build-and-site.test.ts:251-284` for `electron-builder.yml`. | None |

## Active verification playbooks (`verify-tsubasa`)

| Path and lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `SKILL.md:29-69` | keep | Stage 1 Launch contract: `verify-env.mjs up`, env stripping, and debug/CLI/Electron build prerequisites. | Consumed by features 01 through 07. | None |
| `SKILL.md:71-84` | keep | Stage 2 Doctor preflight: PID liveness, `dbFingerprint`, zero leaked reservations, pool count, Fake Drive `/_control/state`, optional `--cdp-port`. | `scripts/verify-env.mjs:925-1074`. | None |
| `SKILL.md:86-92` | keep | Stage 3 Drive rules for Playwright, CLI subprocesses, and Electron CDP. | Features 01 through 07. | None |
| `SKILL.md:94-103` | keep | Stage 4 Evidence output under `.agents/verification-evidence/` outside `$RUN_DIR`. | Protects proof from teardown deletion. | None |
| `SKILL.md:105-118` | keep | Stage 5 Cleanup contract: `verify-env.mjs down` authenticated shutdown and lock removal. | `scripts/verify-env.mjs:1076-1130`. | None |
| `features/01-pooled-files-and-crud.md:13-30` | keep | Build/launch setup and live ARIA handles for sidebar, action portal, search, table, and alerts. | Checked against live client components. | None |
| `features/01-pooled-files-and-crud.md:34-39` | keep | Readiness wait, baseline `poolRevisions`, folder create, rename/cut/paste, search, and trash/restore/empty steps. | Drives live CRUD and outbox drain. | None |
| `features/01-pooled-files-and-crud.md:40-43, 45` | keep | Side-effect proof and evidence capture across `/api/items/stat`, `/api/debug/state`, `/api/sync/outbox`, Fake Drive `/_control/state`, and desktop/mobile screenshots. | Confirms SQLite and Fake Drive parity. | None |
| `features/01-pooled-files-and-crud.md:44, 47-56` | tighten | `scripts/verify-env.mjs:607-645` seeds accounts only, with zero folders, while `L44` references demo folders `Media`, `Photos`, and `Projects` for selection checks. Tighten `L44` to: "Use three folders created in this isolated run, for example `Media`, `Photos`, and `Projects`, using step 3." (`L36`). | Viewport/pointer matrix checks at `L47-56` stay intact (`SEAM-FGI-1`). | None |
| `features/01-pooled-files-and-crud.md:60-65` | keep | Gotchas for virtualization, touch tap rules, `pressInOnly`, outbox drain polling, `MoveConflictModal`, and trashed aria labels. | Prevents false failures during live drives. | None |
| `features/02-upload-placement-and-conflicts.md:12-24` | keep | Setup and `UploadDrawer`, drop tray, bulk conflict, and per-file drive picker ARIA handles. | Matches `UploadDrawer` / `UploadDropTray`. | None |
| `features/02-upload-placement-and-conflicts.md:28-34` | keep | Filechooser upload, drawer drop append/dedup, chunked `> 5 MiB` transfer bar, and conflict resolution steps. | Live XHR upload flow. | None |
| `features/02-upload-placement-and-conflicts.md:35-40` | keep | Side-effect proof across `/api/items/stat`, `transfer_logs`, `inFlightAccountReservations`, and `/_control/state`. | Catches leaked reservations and MD5 drift. | None |
| `features/02-upload-placement-and-conflicts.md:44-49` | keep | Gotchas for raw XHR, leading-slash picker key, `/_control/faults`, drop cancellation, and Share Pool block. | Prevents Playwright interception mistakes. | None |
| `features/03-pools-accounts-and-sync.md:14-33` | keep | Setup and ARIA handles for pool switcher, account search, selection mode, bulk actions, sync, and rebalance modals. | Matches sidebar and modal components. | None |
| `features/03-pools-accounts-and-sync.md:37-42` | keep | Pool CRUD, external Drive mutation + discrepancy resolution, and NDJSON rebalance streaming check. | Exercises live delta sync and streaming. | None |
| `features/03-pools-accounts-and-sync.md:43-49` | keep | Account search, selection count, enable/disable, move-pool, and remove with/without eligible receivers. | Covers evacuation receiver-exclusion rules. | None |
| `features/03-pools-accounts-and-sync.md:50-55` | keep | Side-effect proof across `/api/files`, `appProperties`, outbox drain, `transfer_jobs`, and `doctor`. | Verifies zero split-brain after sync/evacuation. | None |
| `features/03-pools-accounts-and-sync.md:59-65` | keep | Gotchas for 30 s discrepancy cache, pool/evacuate/DELETE preconditions, 2 s polling, and live region placement. | Prevents stale-cache and HTTP 400/409 surprises. | None |
| `features/04-share-pool-and-downloads.md:12-19` | keep | Setup and ARIA handles for share/download triggers, `ShareDrivePicker`, and `ShareResultView`. | Matches share and table components. | None |
| `features/04-share-pool-and-downloads.md:23-33` | keep | Single/ZIP64 download checks, Share Pool wizard, HTTP 403 write guard, and clear share pool steps. | Exercises live streaming and read-only guard. | None |
| `features/04-share-pool-and-downloads.md:34-38` | keep | Side-effect proof across `/api/share/links`, byte/CRC32 parity, and `anyone:reader` permission cleanup. | Confirms link and permission lifecycle. | None |
| `features/04-share-pool-and-downloads.md:42-44` | keep | Gotchas for empty-account eligibility, ticketed compress bypass, and reserved Share Pool ID `1000000`. | Matches server routes and download pipeline. | None |
| `features/05-cli-transfers-and-automation.md:14-25` | keep | CLI build, `up --no-serve-static`, stripped spawn env, and short key-commands list. | Matches `src/cli/lib/helpSchema.ts` and `src/cli/README.md`. | None |
| `features/05-cli-transfers-and-automation.md:29-32` | keep | HTTP auto-discovery, masked emails, and fast/chunked/stdin upload JSON checks. | Verifies compiled `dist/cli/index.js` contract. | None |
| `features/05-cli-transfers-and-automation.md:33-39` | keep | `.part` Range resume, retry drop exhaustion, `--verify-only`, `--stdin` directory target, `hashAlgorithm`, and stdout `-`. | Covers resumable CLI download behavior. | None |
| `features/05-cli-transfers-and-automation.md:40-47` | keep | Catalog export (`json`/`jsonl`/`csv`) and exit-code safety matrix (`2`, `4`, `5`, `6`). | Matches `src/cli/README.md:50-64`. | None |
| `features/05-cli-transfers-and-automation.md:48-51` | keep | Side-effect proof for single-object stdout, NDJSON stderr, `/_control/state`, and saved transcripts. | Catches stray log lines on stdout. | None |
| `features/05-cli-transfers-and-automation.md:52-57` | keep | Account pool move checks: hydrate, `--dry-run`, `--evacuate`, `--with-files`, conflicts, and Share Pool block. | Verifies live `account move-pool` modes. | None |
| `features/05-cli-transfers-and-automation.md:61-64` | keep | Gotchas for `npm run tsubasa` banners, PowerShell quoting, `--local audit` ordering, and stdout `-` constraints. | Prevents false CLI parser failures. | None |
| `features/06-extensions-isolation.md:12-21` | keep | CLI build, isolated `$EXT_HOME`, fixture layout (`node`/`python`/`exec`/invalid), and live `ext` commands. | Matches `extensions/README.md:9-17`. | None |
| `features/06-extensions-isolation.md:25-34` | keep | Zero-DB/zero-writer-lock isolation, invalid manifest/symlink checks, and HTTP callback execution. | Verifies subprocess isolation contract. | None |
| `features/06-extensions-isolation.md:35-38` | keep | Side-effect proof: no `data/tsubasa.db` created, exit codes `2`/`6`, saved transcripts. | Proves isolation invariant. | None |
| `features/06-extensions-isolation.md:42-44` | keep | Gotchas for global flags before `ext`, `TSUBASA_CLI_BIN`, and Windows symlink `EPERM`. | Matches `extensions/README.md`. | None |
| `features/07-desktop-ipc-and-site-demo.md:12-22` | keep | Build commands, `up`/`doctor`, and ARIA/DOM handles for multi-tab, theme, tray LAN, `/lan`, and site iframe. | Matches client, Electron, and `site/`. | None |
| `features/07-desktop-ipc-and-site-demo.md:26-29` | keep | Multi-tab lease and `GhostWorkspaceBackdrop` `<= 1px` geometry parity. | Live layout check across desktop and mobile. | None |
| `features/07-desktop-ipc-and-site-demo.md:30-39` | keep | Electron CDP IPC, downloads, lease preemption, tray LAN toggle (incl. manual OS tooltip hover check at `L36`), `--lan` handoff, hide-to-tray, and teardown. | Exercises desktop runtime paths not covered in browser E2E. | None |
| `features/07-desktop-ipc-and-site-demo.md:40-54` | keep | Loopback `/lan` checks and dev/start/dev:lan command table plus `.build/lan-web` rerun rule. | Matches `scripts/dev.mjs`, `start.mjs`, `dev-lan.mjs`. | None |
| `features/07-desktop-ipc-and-site-demo.md:55-58` | keep | Site preview, `sync-demo --check`, `tsubasa:demo-ready`, theme sync, and toggle hover/focus checks. | Matches `site/README.md` when `site/` exists. | None |
| `features/07-desktop-ipc-and-site-demo.md:59-66` | keep | Side-effect proof: `desktop-prefs.json`, `ownerKind`, `/api/lan/status`, and SHA-256 parity. | Verifies persisted desktop and site state. | None |
| `features/07-desktop-ipc-and-site-demo.md:70-73` | keep | Gotchas for `BaseWindow` CDP, origin/pathname matching, `TSUBASA_ELECTRON_USER_DATA`, and optional `site/`. | Prevents targeting wrong window or live tray app. | None |

## Frontend audit, active docs, and debug infrastructure

| Path and lines | Verdict | Live reason | Remaining proof | Orphans |
| --- | --- | --- | --- | --- |
| `.agents/frontend-audit/server.mjs:1-742`, `.agents/frontend-audit/README.md:1-75` | keep | Standalone manual screenshot annotator (`GET /`, `/api/screenshots`, `/api/notes`, `POST /api/notes`, `/images/*`) matching `capture-frontend-audit.mjs` filenames. | `test/client/debug-hooks.test.ts:171-202` (`SEAM-EI-1`). | None |
| `README.md:80-115` | keep | Static checks (`L83-87`), test table (`L92-102`), and site worktree setup (`L108-115`). Verified `L100` (`test:e2e:web` requires `build:web` and `build:demo`): `web-live.spec.ts:437-466` checks `dist/index.html` and starts Hono in-process via `env.startServer` (no `build:server` needed), while `web-demo.spec.ts:354` calls `startDemoPreviewServer()` (`test/e2e/helpers.ts:808-812`), requiring `dist/demo/index.html`. Dependent doc note (not a trim verdict): if `SEAM-FI-2` lands, drop "Multi-tsconfig checks" from the `test:desktop-build` scope label at `README.md:99`. | Matches `package.json:18-42` and live E2E specs. | None |
| `site/README.md:16-26` | keep | Documents `npm run sync:demo` and `node scripts/sync-demo.mjs --check` SHA-256 parity check. | Matches `scripts/sync-demo.mjs`. | None |
| `extensions/README.md:9-17` | keep | Documents `tsubasa ext list`, `--dry-run --json`, and zero-DB/lock boundary checks. | Matches `features/06`. | None |
| `src/cli/README.md:6-17, 134-147` | keep | Documents `npm run --silent tsubasa` for strict JSON and `download --verify-only --json`. | Matches `features/05`. | None |
| `.agents/skills/no-comments/SKILL.md:13-14, 51`, `.agents/skills/align-documentation/SKILL.md:32` | keep | Accurately cites `check-guardrails.mjs`, `.oxlintrc.json`, `typecheck:all`, `lint`, and `check:deps`. | Live scripts in `package.json:19-22`. | None |
| `src/server/routes/debug.ts:1-82` | keep | Read-only production evidence: `buildDebugState()` (`L50`), `resetServerCoreStateForTests()` (`L71`), `GET /api/debug/state` (`L78`). Called by `test/helpers/serverTestEnv.ts:45-46, 217, 272, 309-310`, `test/drive/resumable-upload.test.ts` (14 `buildDebugState(` calls), `test/server-core/server-http-lifecycle.test.ts` (7 `buildDebugState(` calls), `test/server-core/{db-schema-migrations,routes-tier1}.test.ts`, and `scripts/verify-env.mjs`. | Required for state assertions and isolation. | None |
| `src/server/drive/debugState.ts:1-230` | keep | Read-only production evidence: `getDriveDebugState()` (`L163`, re-exported at `src/server/drive/index.ts:120`) and `resetDriveRuntimeStateForTests()` (`L206`). Called across `test/cli/`, `test/client/demo-server-parity.test.ts:279-280`, and `test/drive/*.test.ts`. | Required for Drive isolation and `verify-env.mjs` doctor checks. | None |
| `src/client/utils/debugHook.ts:1-102`, `src/client/main.tsx:279-286`, `src/client/shell/useDemoCrossTabSync.ts:304-310` | keep | Read-only production evidence: installs `window.__tsubasaDebug` only when `__TSUBASA_DEBUG__` is true. Used by `scripts/capture-frontend-audit.mjs:154`, `test/client/debug-hooks.test.ts:7-11`, `test/client/build-demo-isolation.test.ts:130, 186-190`, and E2E specs. | Stripped from plain `npm run build:web`. | None |

## Cross-split seam decisions

| ID | Files and lines | Decision and status | Signers | Evidence |
| --- | --- | --- | --- | --- |
| `SEAM-FI-1` | `test/desktop/scripts.test.ts:2344-2348` | `cut` duplicate live-repo `runGuardrails(REPO_ROOT)` test (1 declaration, counted under F). Keep `scripts.test.ts:2081-2145` and `2237-2342`. Arbitrary `result.checkedCount > 200` floor at `L2346` is intentionally dropped. `[Agreed]` conditional on retaining explicit `npm run check:guardrails` (no pretest hook). | F, I | `npm run check:guardrails` already runs `runGuardrails(rootDir)` over the live repo. |
| `SEAM-FI-2` | `test/desktop/build-and-site.test.ts:144-174` | `cut` `passes tsc --noEmit across all 6 root tsconfigs` (`L145`) and `passes tsc --noEmit for site/tsconfig.json` (`L161`) (2 declarations, counted under F). Dependent doc note: remove "Multi-tsconfig checks" from `README.md:99` if this cut lands. `[Agreed]` conditional on retaining explicit `npm run typecheck:all` (no pretest hook). | F, I | `npm run typecheck:all` (`package.json:19`) plus `scripts/check-site.mjs` already runs `tsc --noEmit` across the same 6 root tsconfigs and `site/tsconfig.json`. |
| `SEAM-FI-3` | `test/desktop/scripts.test.ts:546-2235` | `keep` script contract suites for `dev-lan`, `dev`, `start`, `package-win`, `sync-demo`, `verify-env`, `check-site`, and `check-deps`. `[Agreed]`. | F, I | Target scripts are live; `L2147-2156` checks `check-site.mjs` absent/missing-tsconfig failures not hit by `typecheck:all`. |
| `SEAM-EI-1` | `test/client/debug-hooks.test.ts:170-227` | `keep` `capture-frontend-audit` filename and CLI arg helper tests; drop only direct `VIEWPORTS` equality (`L172-175`, E's `E-03`). E's corrected ledger also retains `build-demo-isolation.test.ts:243, 344` (`keep 75 / cut 3 / tighten 5`). `[Agreed]`. | E, I | Filename/path contract consumed by `.agents/frontend-audit/server.mjs:29` remains intact. |
| `SEAM-GI-1` | `scripts/page-error-guards.mjs:7-77`, `scripts/capture-frontend-audit.mjs:6, 239-290`, `test/e2e/helpers.ts:10`, `test/e2e/web-demo.spec.ts:5, 366-386` | `keep` shared error guards and `runCapture` reuse. `[Agreed]`. | G, I | Both Playwright E2E and screenshot capture reuse `attachPageErrorGuards` (`onResponse` `L38-50`), and `web-demo.spec.ts:366-386` is the sole runtime HTTP 503 fail-closed test of `runCapture` before creating `outDir`. |
| `SEAM-FGI-1` | `.agents/skills/verify-tsubasa/features/01..07-*.md` vs `test/e2e/*.spec.ts` | `keep` playbooks as isolated runtime checklists; apply `01:44` tightening while keeping `L47-56` intact. `[Agreed]`. | F, G, I | Playbooks cover live CLI subprocess isolation, manual OS tooltip (`07:36`), and visual evidence capture not run by automated specs. |
| `SEAM-HI-1` | `scripts/verify-env.mjs:573-574, 579-600, 1045` | `[Agreed]` cleared. Both `fakeDriveServer.ts` and `serverTestEnv.ts` keep every export, route, and runtime behavior required by `verify-env`. H's ledger also cites A retaining `db-schema-migrations.test.ts:135-147`. | H, I | Dynamic imports (`L573-574`), server setup (`L579-600`), and doctor `/_control/state` check (`L1045`) confirm zero helper changes. |

## Counts

- Total rows owned by I: **70** (12 script/check, 8 config, 41 playbook step-group, 9 frontend audit / active docs / debug-infra)
  - `keep`: **69**
  - `tighten`: **1** (`features/01-pooled-files-and-crud.md:44, 47-56`)
  - `cut`: **0** (3 cross-split cut declarations in `SEAM-FI-1` and `SEAM-FI-2` are counted under F)
  - `consolidate`: **0**
  - `helpers-removed`: **0**
- Automated `it`/`test` cases directly owned by I: **0**
- Dependent doc alignment note (not a trim verdict): `README.md:99` removes "Multi-tsconfig checks" from the `test:desktop-build` label if `SEAM-FI-2` lands.

## Baseline and post-change verification commands

Not executed during this read-only audit. There is no `pretest` hook: run `npm run typecheck:all` and `npm run check:guardrails` explicitly because `SEAM-FI-2` and `SEAM-FI-1` move live checks out of `test:desktop-build`. Build prerequisites for `npm run test:desktop-build` (documented at `README.md:99`): `npm run build:web` and `npm run build:server`.

```powershell
npm run build:web
npm run build:server
npm run typecheck:all
npm run lint
npm run check:deps
npm run check:guardrails
npm run test:desktop-build
npm run test:client
node scripts/sync-demo.mjs --check   # only when site/ worktree is mounted
```

## Real coverage gaps (recorded only; no tests or fixes added)

1. **Path prefix check in `.agents/frontend-audit/server.mjs:726`.** `!full.startsWith(path.resolve(AUDIT_ROOT))` omits `+ path.sep`, unlike `scripts/capture-frontend-audit.mjs:119`.
2. **Missing drift entry in `scripts/sync-demo.mjs:14-30`.** `CHROME_SOURCE_FILES` omits `src/client/features/sidebar/SidebarAccountSearch.tsx` (also noted in `docs/styling-guide.md:160`).
3. **Static check scan omissions.**
   - `package.json:20` (`oxlint`) omits `vite.config.ts`, `site/vite.config.ts`, `drizzle.config.ts`, `.dependency-cruiser.cjs`, and `.agents/frontend-audit/server.mjs`.
   - `scripts/check-deps.mjs:15-18` omits `test/`, `site/vite.config.ts`, and `.agents/frontend-audit/server.mjs`.
   - `scripts/check-guardrails.mjs:622` omits `test/`, `vite.config.ts`, `site/vite.config.ts`, `playwright.config.ts`, and `.agents/frontend-audit/server.mjs`.
