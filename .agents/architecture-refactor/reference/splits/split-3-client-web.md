# Split 3 audit: web client, demo engine, and frontend audit tooling

- **Scope:** `src/client/` (88 files: root 7, `components/` 31, `hooks/` 20, `utils/` 15, `demo/` 11, `assets/` 4), `index.html`, `public/`, `vite.config.ts`, `.agents/frontend-audit/`.
- **Peers:** `plan-2` (Peer A, UI state and interaction lens) and `s3-harness` (Peer B, browser test runner, observability, visual/a11y, and demo isolation lens).
- **Status:** `[Agreed]` by both peers on all findings, specs, rejections, and cross-split seams.

## Current baseline

The web client has zero automated tests, zero linters, and no browser test runner (`package.json:10-55`). Verification today stops at `tsc --noEmit` and `vite build`. `.agents/frontend-audit/server.mjs` is a manual local screenshot annotator for `1366x768` (`desktop-16x9`) and `390x844` (`mobile`) light and dark captures, with no automated capture runner. `.agents/frontend-audit/audit-notes.json:3-203` catalogs 24 error-banner states that agents had to capture by hand.

## Verified fragile paths and blind spots

### 1. Multi-tab and Electron lease state machine (`src/client/utils/useTabLock.ts`)

`useTabLock.ts` holds a module-realm singleton (`SINGLETON_KEY = Symbol.for('tsubasa.tabLockSingleton')`, `:27`) with a one-way `started` flag (`:222-224`). It coordinates four layers: Web Locks (`:410-435`) or a `localStorage` lease (`15s` TTL, `5s` heartbeat, `:24-25`), `BroadcastChannel` (`PING`, `PONG`, `AUTH_COMPLETED`, `:299-329`), server `/api/instance/{claim,heartbeat,release}` calls using `sendBeacon`/`keepalive` (`:197-216`, `:331-407`), and `window.tsubasaDesktop?.onAuthCompleted` (`:238-250`).

Fragile runtime failures missed by `tsc`:
- Mid-session `409` heartbeat preemption (`:341-345`, such as Electron preempting a browser tab) must clear timers, release local locks, and render `TabBlockedModal`.
- Non-409 claim failures and network errors silently fall back to the local lock and mark the tab active (`:389-396`).
- OAuth redirect tabs (`?auth=success&account=...&poolId=...&conflicts=...`) must broadcast `AUTH_COMPLETED` (`:110-139`), strip OAuth query params, and remain blocked without breaking the active tab's lease.
- If `preload.cjs` fails to load in Electron, `window.tsubasaDesktop` is undefined and `useTabLock.ts:51-55` silently downgrades the window to `ownerKind: 'browser'`.

### 2. Pool-switch races, module caches, and StrictMode deduplication (`src/client/utils/queryCache.ts`, `src/client/hooks/useWorkspaceData.ts`)

Four module-level caches persist across component unmounts: `poolCache` (LRU max 16), `discrepancyCache` (60s TTL), `shareInspectCache` (15s TTL), and `inFlightReads` (`queryCache.ts:40-43`), plus `lastDiscrepancyScanByPool` (60s cooldown, `useWorkspaceData.ts:30-31`).

Fragile runtime failures:
- Rapid pool switching relies on monotonic sequence refs (`filesRequestSeqRef`, `clusterRequestSeqRef`, `discrepancyRequestSeqRef`, `useWorkspaceData.ts:88-95,286-287,394-395`) to drop stale responses so they never overwrite the active pool.
- `dedupeInFlight` (`queryCache.ts:217-300`) ref-counts subscribers on a shared `AbortController` and aborts the underlying fetch only when every subscriber aborts. `useWorkspaceData.ts:144-152` defers unmount aborts with `setTimeout(..., 0)` so React StrictMode remounts reuse live requests.
- `dedupeInFlight('files:' + reqPoolId, ...)` (`useWorkspaceData.ts:355-356`) keys by `poolId` without `path`, assuming the server returns the full pool listing.
- `trashStaleRef` and `markPoolTrashStale` (`useWorkspaceData.ts:131-137`) must invalidate cached trash across pool switches after mutations.

### 3. Upload staging, conflict hashing, and concurrency-3 XHR runner (`uploadQueueModel.ts`, `useUploadQueue.ts`, `useUploadRunner.ts`)

- `useUploadQueue.ts:218-312` re-posts `/api/storage/placement/batch` on every `conflictActions` change and aborts prior in-flight requests. Lines `:158-216` hash same-size conflicting files sequentially with `AbortController` and `verifiedHashCacheRef` (skipped in `__DEMO_MODE__`).
- `useUploadRunner.ts:328-397` bypasses the typed Hono RPC `client` and sends raw `XMLHttpRequest` requests to `/api/files/upload?...`. TypeScript does not check query-param or error-body drift against `src/server/routes/files.ts`.
- `useUploadRunner.ts:181-224` runs round-robin per-account scheduling across `MAX_CONCURRENT_UPLOADS = 3` workers. Empty folders run sequentially first and treat `409 FOLDER_EXISTS` as success (`:113-150`). Aborting mid-batch (`handleAbortUpload`, `:470-487`) and retrying failed files (`retryFailed`, `:462-468`) after partial success must keep completed items intact.
- `computeFolderSummaries` and `computeBatchFit` (`uploadQueueModel.ts:322-537`) compute `replace` freed headroom and `keep_both` 24-hour transfer eligibility locally, which can drift from server placement rules.

### 4. Optimistic CRUD rollback, move conflicts, NDJSON streams, and external changes (`useItemCrudAndTransfer.ts`, `useSyncAndRebalance.ts`, `useExternalChanges.ts`)

- Optimistic folder creation (`useItemCrudAndTransfer.ts:158-230`) and batch trash (`runWithConcurrency(..., 6)`, `:775-896`) roll back either live React state or `poolCache` if the user switches pools mid-request (`:188-197,861-873`).
- `MOVE_CONFLICT` (`409`) resolution (`useItemCrudAndTransfer.ts:715-773`) calls `applyMoveResultsToClipboard` (`workspaceHelpers.ts:53-100`) to remap cut/copy clipboard paths and `${poolId}:${path}` folder IDs.
- `useSyncAndRebalance.ts:70-168,588-689` parses chunked NDJSON from `/api/sync/rebalance/batch/stream` (`readNdjsonEvents`), marks unfinished items failed if the stream closes without a `complete` event (`markRemainingMoveItemsFailed`, `:669-678`), locks busy source/target accounts, and auto-dismisses finished jobs only when not open in the modal (`:684-686`).
- `useExternalChanges.ts:192-300` handles `409` on `accept` and `skippedConflicts` on `accept-all` by invalidating `discrepancyCache`, forcing `?refresh=1`, and dropping stale scans via `scanSeqRef`.

### 5. Virtualized table, marquee, keyboard navigation, drag-drop, and native dialogs (`FileTable.tsx`, `useMarqueeSelection.ts`, `useTableKeyboardNav.ts`, `useSelectionAndClipboard.ts`, `useExternalDropUpload.ts`, `useDialogLifecycle.ts`, `virtualPath.ts`, `dataTransfer.ts`)

- `useDialogLifecycle.ts:93-273` manages `showModal()`, `closedby="none"|"any"`, reopening locked dialogs via `queueMicrotask` (`:220-227`), Web Animations API `getAnimations()` exit timing (`data-closing`), focus restoration, and backdrop pointer fallback.
- `useTableKeyboardNav.ts:68-100` and `useSelectionAndClipboard.ts:236-248` attach global `window` keydown listeners that must yield when `dialog[open]`, `[role="dialog"]`, `[popover]:popover-open`, `[inert]`, or inputs are active.
- `useMarqueeSelection.ts:102-234` couples RAF auto-scroll with `top / rowHeight` index math across 36px (desktop), 44px (coarse pointer), and 64px (mobile) rows (`FileTable.tsx:62-64`).
- Drag-drop uses a `handledDropEvents` WeakSet (`virtualPath.ts:10-23`, `useExternalDropUpload.ts:83`) to stop duplicate handling between table rows and `window`, `canDropInternalItemsToPath` (`virtualPath.ts:73-95`) to reject dropping a folder into itself or a descendant, and a `dirReader.readEntries()` loop (`dataTransfer.ts:100-128`) to read folders with over 100 entries and detect empty folders.

### 6. Demo isolation, route parity, theme hydration, and runtime observability (`vite.config.ts`, `demo/transport.ts`, `index.html`, `main.tsx`, `tokens.stylex.ts`, `GhostWorkspaceBackdrop.tsx`)

- **Demo strip leak gap (`vite.config.ts:30-67,88-90`):** `stripDemoModulePlugin` only intercepts relative imports resolving to `demo/index` or `demo/backdrop`. It misses `@/client/demo/...` alias imports (`vite.config.ts:89`) and direct subpath imports (`./demo/handlers.js`, `./demo/seed.js`, `./demo/quota.js`). Either mistake bundles 4,715-line `handlers.ts` and `hocchanSnapshot.ts` into `dist/`.
- **Untyped demo routing and dual code paths (`demo/transport.ts:142-658`, `api.ts:5`):** `createDemoFetch()` is typed as `typeof fetch` and matches `/api/*` with manual regexes, returning `404 Unhandled demo endpoint` on drift. Four flows also branch on `__DEMO_MODE__` and skip `fetch`/XHR: upload (`useUploadRunner.ts:244,328-331`), single download (`useItemCrudAndTransfer.ts:248,272`), archive download (`:285,308`), and OAuth (`useAccountLifecycle.ts:166,259`).
- **Theme flash and chrome drift (`index.html:17-66`, `tokens.stylex.ts:17,23,76,81`, `theme.ts:53-54`, `GhostWorkspaceBackdrop.tsx:798`, `FileTable.tsx:173`):** `index.html` hardcodes `#12211d`/`#f7faf5` and `#e5f2eb`/`#111d18` for pre-React paint, and `GhostWorkspaceBackdrop.tsx` (1,330 lines) duplicates live table geometry (`124px` actions track; `docs/styling-guide.md:91` is already stale at `96px`).
- **Missing error boundary and debug visibility (`main.tsx:86-101`, `workspaceHelpers.ts:19-23`):** No React `ErrorBoundary` wraps `<App />` or `<TabLockGate />`, so a render crash leaves `#root` blank. `reportDevError` only logs when `import.meta.env.DEV` is true, and background discrepancy/tab-lock failures stay silent in built bundles. Browser tests also lack an idle/state hook (`pendingOpsCount`, `inFlightReads.size`, `accountMoveJobs`, cache reset) to avoid fixed sleeps.

## Agreed verification and debugging plan

### `[Agreed]` S3-1: Build and demo-isolation gates

1. Extend `stripDemoModulePlugin` (`vite.config.ts:30-67`) to catch `@/client/demo/*` alias imports and any subpath under `src/client/demo/` in non-demo builds (failing the build or replacing with noops).
2. Add a post-build check after `npm run build:web` and `npm run build:demo`:
   - Scan `dist/assets/*.js` and fail if demo markers (`tsubasa-demo-v1`, `createDemoFetch`, `DEMO_ROSTER`, `HOCCHAN_SNAPSHOT_FILES`) appear in standard builds.
   - Scan `dist/demo/index.html` and assert `'tsubasa-demo-theme-choice'` replaced `'tsubasa-theme-choice'` (`vite.config.ts:21`) and `/favicon*` plus font preload links were stripped (`:19-20`).
   - Verify `index.html:36-37,49-60` inline boot colors match `tokens.stylex.ts` (`surface`, `primaryText`) and `theme.ts:53-54`.

### `[Agreed]` S3-2: Demo-vs-server route and payload contract test

Run a fast Node contract test (no browser needed) that:
1. Extracts every `/api/...` route invoked by `src/client/` (Hono RPC `client.api.*` calls plus raw XHR/download URLs) and sends representative requests through `createDemoFetch()` to fail immediately on `404 Unhandled demo endpoint`.
2. Compares HTTP status codes and top-level JSON/NDJSON shapes between `createDemoFetch()` and Split 1's in-process `createApp().request()` for core mutations and reads (pools, storage overview, placement batch, folders, files, move conflict `409`, trash/restore/purge, rebalance NDJSON stream, share inspect/validate/execute, external changes).

### `[Agreed]` S3-3: Pure-logic unit tests (Node, zero DOM mocking)

Target only stateful client algorithms with high regression risk:
- `queryCache.ts`: `dedupeInFlight` ref-counted subscriber abort (partial abort keeps fetch alive, last abort cancels signal, settled cleanup) and LRU eviction.
- `uploadQueueModel.ts`: `computeFolderSummaries` and `computeBatchFit` for `replace` freed-headroom vs `keep_both` 24h transfer budget across eligible/disabled accounts.
- `workspaceHelpers.ts`: `applyMoveResultsToClipboard` remapping cut vs copy items, nested folder prefixes, and `${poolId}:${path}` IDs.
- `virtualPath.ts`: `canDropInternalItemsToPath` and `filterMovableItemsToPath` rejecting self-drops, descendant drops, and same-parent no-ops.
- `useSyncAndRebalance.ts`: `readNdjsonEvents` and `applyMoveProgressEvent` on chunk-split lines, malformed lines, duplicate events, and truncated streams without `complete`.

### `[Agreed]` S3-4: Two-mode Playwright browser E2E suite

Use Playwright (with `axe-core` for critical/serious accessibility checks) across two modes, failing any test on uncaught `pageerror`, unexpected `console.error`, or unexpected HTTP `>= 500`:

- **Mode A: Demo build (`dist/demo` via `vite preview`, deterministic IndexedDB seed + reset):**
  - Virtualized `FileTable`: scroll through the seeded Hocchan Union dataset and assert DOM row count stays flat; verify 36px (`1366x768`), 44px (`pointer: coarse`), and 64px (`390x844`) row heights.
  - Interactions: marquee drag-select with auto-scroll, Shift/Arrow/Home/End/PageUp/PageDown/type-ahead keyboard navigation, internal drag-drop (valid move + blocked drop onto self/child), external file/folder drop staging.
  - Native `<dialog>` lifecycle: open/close animations (`data-closing` cleared), `isLocked` blocking Escape/backdrop and reopening if forced closed, focus restoration on close, `prefers-reduced-motion: reduce`, and global `window` shortcuts staying silent while any dialog or popover is open.
  - Complex drawers/modals: UploadDrawer conflict switching + abort + retry, MoveConflictModal resolution, ExternalChangesDrawer accept/409-rescan, ShareModal wizard.
  - Theme, contrast, and layout invariants: light and dark themes meet 7:1 WCAG AAA contrast on `surface`/`canvas`, zero gold text on light surfaces, `grain-overlay` and `dialog:modal::after` keep `pointer-events: none`, `ActionPortal` buttons do not clip horizontally, and `GhostWorkspaceBackdrop` computed geometry (sidebar width, header/portal heights, table grid tracks) matches live `FileTable`.
- **Mode B: Live build (`dist/` served against Split 1 local server on `127.0.0.1:0` + temp `TSUBASA_HOME`):**
  - Multi-tab `useTabLock`: second tab lands on `TabBlockedModal`, simulated `409` heartbeat preempts active tab, `?auth=success` tab broadcasts `AUTH_COMPLETED` and strips query params.
  - Real wire protocols bypassed in demo mode: raw XHR `/api/files/upload` with progress/abort/retry, single-file and archive download ticket redirect, NDJSON `/api/sync/rebalance/batch/stream` incremental updates under `compress()`, and mocked `window.tsubasaDesktop` (`isElectron`, `isElevated` banner, theme sync) vs browser fallback.

### `[Agreed]` S3-5: Agent debugging hooks and automated `.agents/frontend-audit/` capture

1. Wrap `<App />` and `<TabLockGate />` (`src/client/main.tsx:86-101`) in a React `ErrorBoundary` that renders a visible `[role="alert"]` fallback with the error message and stack (in dev/test) instead of a blank `#root`.
2. Expose a dev/test-only `window.__tsubasaDebug` inspector (stripped from production builds) reporting `pendingOpsCount`, `inFlightReads` keys, `accountMoveJobs`, `tabLock` state, and a cache/singleton reset helper so Playwright waits on deterministic idle state instead of sleeps.
3. Add a Playwright capture script (`scripts/capture-frontend-audit.mjs` or npm script) that renders target views at `1366x768` (`--desktop-16x9`) and `390x844` (`--mobile`) in light and dark (`--dark`) modes directly into `.agents/frontend-audit/<SurfaceName>/` so agents can run automated captures and open them in `.agents/frontend-audit/server.mjs`.

## Explicitly `[Dropped]` low-value tests

- Static StyleX style-object or generated class-name assertions.
- Full-DOM or component-tree snapshots (brittle and miss real geometry/contrast regressions).
- Shallow hook-mock unit tests that only confirm mocked return values.
- Client-side RPC type assertions already enforced by `tsc` via `hc<AppType>`.

## Cross-split seam alignment

- **Split 1 (`server-core`, `#20`):** Mode B Playwright tests reuse Split 1's `startTsubasaServer({ port: 0, hostname: '127.0.0.1', homeDir, skipBackgroundStartup: true })` and verify raw XHR `/api/files/upload` plus NDJSON `/api/sync/rebalance/batch/stream` under `compress()`. S3-2 compares `createDemoFetch()` against Split 1's `createApp().request()`.
- **Split 5 (`desktop-site-build`, `#18`, `#21`):** Shared string-literal contract between Split 3 (`main.tsx:74`, `useResolvedTheme.ts:95`, `theme.ts:4`, `vite.config.ts:21`) and `site/src/components/DemoWindow.tsx` (`tsubasa:demo-ready`, `tsubasa:site-theme-sync`, `tsubasa-demo-theme-choice`). Split 3 Mode B covers browser fallback when `window.tsubasaDesktop` is absent or mocked; Split 5 Tier 2 covers real Electron `preload.cjs` injection and `BaseWindow`/`WebContentsView` IPC.
