# Split 5 audit: desktop, site, and build

Status: `[Agreed]` by `s5-desktop` (Peer A, desktop lifecycle and IPC) and `s5-build` (Peer B, build, packaging, and site verification).
Cross-split seams synced with Split 1 (`s1-state`, #33) and Split 3 (`plan-2`, `s3-harness`, #19, #23, #35, #37).

## Scope

Assigned files: `src/electron/` (all 7 files), `scripts/` (all 4 files), `site/` (`site/src/`, `site/index.html`, `site/data-policy/index.html`, `site/package.json`, `site/vite.config.ts`, `site/tsconfig.json`, non-generated `site/public/` assets, `robots.txt`, `sitemap.xml`), and root build or packaging configs (`package.json`, `tsconfig*.json`, `electron-builder.yml`, `build/`, `Makefile`).

## Verified bugs and fragile paths

### Desktop lifecycle and IPC (`src/electron/`)

1. **Attached mode drops OAuth completion events (`src/electron/serverHost.ts:271-296`, `src/electron/main.ts:449-453`, `src/client/utils/useTabLock.ts:121-135,238-250`).**
   When Electron attaches to an already running backend (`mode: 'attached'`), `startServerHost` never wires `options.onAuthCompleted`. After OAuth finishes in the external browser, the server redirects to `clientOrigin/?auth=success`. Electron's `electron` lease priority (`src/server/routes/instance.ts:26-28`) blocks that browser tab, and the tab broadcasts `AUTH_COMPLETED` over `BroadcastChannel`. Because the external browser and Electron do not share a Chromium profile, Electron never receives `tsubasa:auth-completed`.

2. **Spawned dev server crashes go undetected after startup (`src/electron/serverHost.ts:205-209,238-242`).**
   Once `tsubasa-server-ready` arrives, `cleanupStartupListeners` removes the child's `error` and `exit` listeners. If the spawned Node server exits mid-session, Electron keeps displaying a dead renderer with no recovery or error banner.

3. **Startup failure leaks the server and blocks headless runs (`src/electron/main.ts:396-425,445-467`).**
   If `createTray` or `createMainWindow` throws after `startServerHost` resolves, the `.catch()` block shows a blocking `dialog.showErrorBox` modal and sets `teardownComplete = true` before calling `app.quit()`. That flag causes `before-quit` (`main.ts:398-400`) to return early without calling `serverHost.close()` or `trayMenu.destroy()`, leaving a spawned server running and holding `data/tsubasa.writer.lock`. In automated runs, the modal dialog hangs the process until a human clicks OK.

4. **Health probe timeout and `TSUBASA_DB_PATH` mismatch (`src/electron/serverHost.ts:41,51-92,269`, `src/server/paths.ts:88-100`, `src/server/routes/instance.ts:41-51`).**
   `PROBE_TIMEOUT_MS` is 350ms. Because `/api/health` calls synchronous `sqlite.pragma('journal_mode')` (`instance.ts:42`), a busy SQLite server can stall behind `busy_timeout = 5000` and exceed 350ms. `probeExistingBackend` catches `TimeoutError` and returns `{ status: 'free' }` (`serverHost.ts:72-75`), causing Electron to spawn a duplicate server that crashes with `WriterLockError`. Separately, `serverHost.ts:269` passes `options.homeDir` to `resolveDbPath(options.homeDir)`, which short-circuits before reading `TSUBASA_DB_PATH` (`src/server/paths.ts:88-92`), producing a fingerprint mismatch against any standalone server launched with `TSUBASA_DB_PATH`. Finally, `isHtmlEndpointAvailable` (`serverHost.ts:78-92`) uses a 350ms `GET`; slow Vite startup falls back to `staticRootUrl` (`serverHost.ts:94-110`), which returns 404 when `dev:server` does not serve static files.

5. **Single-instance lock blocks isolated agent runs (`src/electron/main.ts:41,382-385,430-436`, `src/electron/windowRim.ts:70-84`, `package.json:13`).**
   `app.requestSingleInstanceLock()` runs unconditionally at module load against the shared `%AppData%\Tsubasa~ Cloud` `userData` directory. If a user already has Tsubasa~ Cloud running in the tray, any agent or test launch quits immediately and focuses the user's live window. `main.ts` has no `TSUBASA_ELECTRON_USER_DATA` or `--user-data-dir` override before lock acquisition, and no `TSUBASA_NO_ERROR_DIALOG=1` guard. In addition, `windowRim.ts:70-84` uses `BaseWindow` with a child `WebContentsView` instead of `BrowserWindow`, so default Playwright `_electron.launch().firstWindow()` misses the main view unless tests query `webContents` via `electronApp.evaluate` or attach over `--remote-debugging-port`.

6. **Preload bridge failures silently downgrade Electron to `browser` (`src/electron/preload.ts:1-39`, `src/electron/main.ts:233-282,339-359`, `src/client/vite-env.d.ts:5-20`, `src/client/utils/useTabLock.ts:51-55`).**
   If `preload.cjs` fails to compile, rename, or run under `sandbox: true`, `window.tsubasaDesktop` is `undefined` and `useTabLock.ts:51-55` silently reports `ownerKind: 'browser'`, dropping lease preemption, theme sync, title sync, elevation warning, and auth IPC. Secondary IPC gaps: `preload.ts:19` uses blocking `sendSync('tsubasa:get-theme-choice')`, `main.ts:234-254` omits `event.sender` checks, `main.ts:346-358` leaves `shell.openExternal` rejections unhandled, `main.ts:268` runs `whoami /groups` with no timeout, and `main.ts:343-345` denies `window.open` to `/api/files/:id/download` and `/api/items/download/:id` without a `will-download` observer.

7. **Tray popup load-error latch and geometry limits (`src/electron/trayMenu.ts:28,317-342,437-441,480-482`, `src/electron/paths.ts:17-43,63-75`, `src/electron/windowRim.ts:23-24,32-42,128-129`).**
   `ensureWindow` starts `win.loadURL(this.htmlDataUrl)` without a `.catch()` handler; a load failure leaves `this.loadPromise` rejected until the window closes, causing every subsequent `toggle()` to reject unhandled. `computePopupBounds` (`trayMenu.ts:331`) clamps to `display.bounds` instead of `display.workArea`, which can overlap the taskbar, and `MENU_HEIGHT = 77` (`trayMenu.ts:28`) with `overflow: hidden` clips text under DPI scaling. `paths.ts` (`resolveElectronHomeDir`, `readDesktopPrefs`, `writeDesktopPrefs`, `resolveShellBackgroundColor`) and `serverHost.ts` are pure Node modules with zero automated tests today.

### Build, scripts, packaging, and site (`scripts/`, `site/`, root configs)

8. **Multi-tsconfig and `.cjs` preload rename blind spot (`package.json:17,21-25`, `tsconfig.electron.preload.json:1-19`, `electron-builder.yml:16-24`).**
   Root `npm run typecheck` checks only `tsconfig.json`. `npm run build` skips `build:electron` and `build:cli`. Because root `package.json:5` sets `"type": "module"`, `build:electron` compiles `preload.ts` and `trayPreload.ts` with `tsconfig.electron.preload.json` and runs an inline `node -e` rename to `.cjs`. Any broken rename, leftover `.js` file, or ESM syntax in those `.cjs` files breaks Electron preload at runtime without failing `tsc --noEmit`.

9. **Windows packaging signal cleanup race (`scripts/package-win.mjs:115-163,216-226,261-266`, `electron-builder.yml:29-37`, `build/installer.nsh:1-11`).**
   `handleTerminationSignal` (`package-win.mjs:216-226`) calls `activeChild.kill(signal)` on a Windows `cmd.exe` wrapper instead of terminating the child tree with `taskkill /PID /T /F` (as `scripts/dev.mjs:75` does), then immediately calls `restoreSqlite()`. If `electron-builder` is still holding or writing `node_modules/better-sqlite3/build`, restoration races against the live child. Meanwhile, `injectPortableMarkerIntoZip` (`package-win.mjs:115`) is already exported and ready for unit testing on a temp `.zip`.

10. **Production start wrapper IPC contract (`scripts/start.mjs:8-26,50-74`).**
    `scripts/start.mjs` spawns `dist/server/index.js` with `TSUBASA_SERVE_STATIC=1` and `ipc` stdio, sending `{ type: 'tsubasa-server-shutdown' }` on `SIGINT`/`SIGTERM` so Windows closes SQLite and releases `data/tsubasa.writer.lock`. If the server drops or renames that IPC message, `start.mjs` waits 5 seconds, sends `SIGKILL`, and leaves the writer lock behind.

11. **Demo sync missing-bundle and stale-file-list drift (`scripts/sync-demo.mjs:14-28,93-159`, `site/package.json:8`).**
    `site/` `npm run build` never verifies `site/public/demo/index.html` exists; deploying without running `npm run sync:demo` ships a broken `/demo/index.html` iframe. In `scripts/sync-demo.mjs:94-105`, `CHROME_SOURCE_FILES` hardcodes 10 file paths; renamed or deleted paths silently become no-ops in `git log -- ...`.

12. **Subpath CSS asset bug and origin-rewrite blind spot (`site/vite.config.ts:9-68`, `site/src/global.css:3,11,164`, `site/index.html:11-33,75-98`, `site/data-policy/index.html:11-33,75-83`, `site/public/robots.txt`, `site/public/sitemap.xml`).**
    `site/src/global.css:3,11,164` hardcodes root-relative `url('/fonts/...')` and `url('/assets/svg-r44.svg')`. When `VITE_SITE_ORIGIN` includes a subpath (such as `https://example.test/sub`), `siteBase` becomes `/sub/` (`site/vite.config.ts:14-17`) and `siteUrl()` prefixes JS URLs, but Vite CSS does not rewrite root-relative `public/` URLs. No build check currently asserts that `%VITE_SITE_ORIGIN%` placeholders are fully replaced across HTML, `robots.txt`, and `sitemap.xml`, or that clean routes (`/data-policy` returning 200, `/demo` redirecting 302 to `/demo/`) work in preview.

13. **Cross-build `DemoWindow` iframe and theme-sync contract (`site/src/components/DemoWindow.tsx:7-9,96-165`, `site/src/theme.ts:5`, `site/src/global.css:125-129,168-190`).**
    `DemoWindow.tsx` relies on untyped string literals shared with Split 3 (`src/client/demo/`): `'tsubasa:demo-ready'`, `'tsubasa:site-theme-sync'`, and `'tsubasa-demo-theme-choice'`. Neither root `tsc` nor `site` `tsc` catches drift in these event names, the 250ms ready-cover unmount, or the `grain-masked grain-masked-none` double-grain suppression.

## Verification plan (`[Agreed]`)

### Tier 1: pure Node unit, build, and contract checks (fast, no GUI)

- **S5-1: `src/electron/paths.ts` unit suite.**
  Test `resolveElectronHomeDir` precedence (`TSUBASA_HOME`, `!isPackaged`, portable markers `.portable`/`data`/`.oauths` vs `userDataPath`), `readDesktopPrefs` and `writeDesktopPrefs` roundtrip plus corrupt JSON fallback, and `resolveShellBackgroundColor`.
- **S5-2: `src/electron/serverHost.ts` integration suite.**
  Run against an ephemeral loopback HTTP stub and compiled `dist/server/index.js` in a temp `TSUBASA_HOME`: matching `dbFingerprint` attach, occupied-port fallback to ephemeral port, `TSUBASA_RENDERER_URL` and Vite-vs-static fallback, and `tsubasa-server-ready`, `tsubasa-auth-completed`, and `tsubasa-server-shutdown` IPC roundtrips verifying `data/tsubasa.writer.lock` release.
- **S5-3: Script contract checks (`scripts/start.mjs`, `scripts/package-win.mjs`, `scripts/sync-demo.mjs`).**
  Verify `scripts/start.mjs` exits 1 on missing build artifacts and exits cleanly in under 5s on `SIGINT` with `writer.lock` released. Unit-test `injectPortableMarkerIntoZip` on a temp `.zip` (confirming `.portable` creation/replacement without touching `release/win-unpacked/`). Assert every path in `CHROME_SOURCE_FILES` and `BACKDROP_FILE` (`scripts/sync-demo.mjs:93-105`) exists on disk.
- **S5-4: Multi-tsconfig, `.cjs` preload, packaging-input, and site build check.**
  Run typechecks across all 5 configs (`tsconfig.json`, `tsconfig.server.json`, `tsconfig.cli.json`, `tsconfig.electron.json`, `tsconfig.electron.preload.json`, plus `site/tsconfig.json`). Run `build:electron` and assert `dist/electron/{main.js,preload.cjs,trayPreload.cjs}` exist, `preload.js`/`trayPreload.js` are absent, and both `.cjs` files parse as valid CommonJS. Assert all `electron-builder.yml:16-24` required inputs (`dist/electron/main.js`, `dist/cli/index.js`, `dist/server/index.js`, `dist/index.html`, `build/icon.{ico,png}`) exist. Build `site/` with a custom `VITE_SITE_ORIGIN` and assert zero `%VITE_SITE_ORIGIN%` tokens remain in `site/dist/{index.html,data-policy/index.html,robots.txt,sitemap.xml}`, `site/dist/demo/index.html` exists after `sync:demo`, and `vite preview` returns 200 for `/data-policy` and 302 for `/demo` -> `/demo/`.

### Tier 2: live Electron and site/demo Playwright smoke (opt-in or CI)

- **S5-5: Isolated Electron smoke runner.**
  Requires small opt-in test hooks in `src/electron/main.ts`: read `TSUBASA_ELECTRON_USER_DATA` and call `app.setPath('userData', ...)` before `app.requestSingleInstanceLock()`, skip `dialog.showErrorBox` and exit non-zero when `TSUBASA_NO_ERROR_DIALOG=1`, and allow `--remote-debugging-port` for CDP inspection of `BaseWindow`'s child `WebContentsView`. Launch compiled `dist/electron/main.js` against a temp `TSUBASA_HOME` and assert:
  1. `window.tsubasaDesktop.isElectron === true` inside the main `WebContentsView` (proving `preload.cjs` ran under `contextIsolation: true, sandbox: true`).
  2. `setTitle`, `getThemeChoice`/`setThemeChoice` persistence to `desktop-prefs.json`, `isElevated`, and `onAuthCompleted` IPC roundtrips.
  3. `electron` lease preempting an active `browser` lease on `/api/instance/claim`.
  4. `TrayMenuController` loading `trayPreload.cjs` and responding to `tsubasa:tray-state` and `tsubasa:tray-action`.
  5. Clean `before-quit` teardown leaving no orphaned Node server and no `data/tsubasa.writer.lock`.
- **S5-6: Site preview plus synced demo Playwright smoke.**
  Load `site` preview with synced `demo/`, assert the iframe posts `tsubasa:demo-ready` and unmounts `[data-demo-cover]` before the 250ms fallback, toggling site theme posts `tsubasa:site-theme-sync` and updates iframe theme, and `grain-masked grain-masked-none` suppresses double grain.

## Explicitly dropped (`[Dropped]`)

- Static pixel or color snapshot tests on `windowRim.ts` and `trayMenu.ts`.
- Running the full NSIS installer/uninstaller in routine CI.
- Assertions that duplicate TypeScript checks already enforced by `tsconfig.electron.json` or `site/tsconfig.json`.

## Cross-split seams

- **Split 1 (`src/server/index.ts`, `src/server/paths.ts`, `src/server/routes/instance.ts`, synced in #33):**
  Split 1's Tier 2 suite (`S1-6`) preserves `tsubasa-server-ready`, `tsubasa-auth-completed`, and `tsubasa-server-shutdown` IPC messages when adding `skipBackgroundStartup?: boolean`. Split 1 confirmed the `resolveDbPath(homeDir)` vs `TSUBASA_DB_PATH` mismatch (`S1-3`) and the `/api/health` synchronous `sqlite.pragma('journal_mode')` stall against `serverHost.ts`'s 350ms probe (recommending a cached `journalMode` response). Both splits flagged attached-mode `onAuthCompleted` + `electron` lease preemption as an open cross-split gap for Stage 4/5.
- **Split 3 (`src/client/vite-env.d.ts`, `src/client/utils/useTabLock.ts`, `src/client/demo/`, `GhostWorkspaceBackdrop.tsx`, synced in #19, #23, #35, #37):**
  Split 3 covers browser-side `window.tsubasaDesktop` mocking, `isElevated` banner, `GhostWorkspaceBackdrop` geometry parity, `vite.config.ts` `stripDemoModulePlugin` hardening, and `dist/demo/index.html` `'tsubasa-demo-theme-choice'` rewrite; Split 5 owns the real Electron preload/IPC execution (`S5-5`), `scripts/sync-demo.mjs` drift check (`S5-3`), and the `site/` `DemoWindow` host contract (`S5-6`).
