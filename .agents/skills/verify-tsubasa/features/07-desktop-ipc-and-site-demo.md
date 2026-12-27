# 07: Desktop IPC and site demo

## Sub-features

- Browser multi-tab lease coordination (`src/client/hooks/useTabLock.ts`), `TabBlockedModal` (`src/client/shell/TabBlockedModal.tsx`), and non-interactive `GhostWorkspaceBackdrop` geometry parity (`src/client/shell/GhostWorkspaceBackdrop.tsx`).
- Electron `BaseWindow` + `WebContentsView` shell (`src/electron/main.ts`, `src/electron/serverHost.ts`), sandboxed preloads (`dist/electron/preload.cjs`, `dist/electron/trayPreload.cjs`), `window.tsubasaDesktop` IPC (`getUiVisible`, `onUiVisibilityChanged`, `getThemeChoice`, `setThemeChoice` writing `desktop-prefs.json`, `setTitle`, `isElevated`, `onAuthCompleted`), `electron` lease preemption (HTTP 409 on browser), and clean `before-quit` teardown.
- Demo build theme switching and reset (`src/client/shell/Header.tsx`), plus static site `DemoWindow` sync, `tsubasa:demo-ready` cover unmount, `tsubasa:site-theme-sync`, and `/data-policy` route (`site/src/components/DemoWindow.tsx`, `scripts/sync-demo.mjs`).

## How to get to it (user POV)

1. Required builds:
   - Live web and Electron: `TSUBASA_DEBUG=1 npm run build:web && npm run build:server && npm run build:electron` (PowerShell: `$env:TSUBASA_DEBUG='1'; npm run build:web; npm run build:server; npm run build:electron`) so `dist/` exposes `window.__tsubasaDebug` (Vite dev and `demo` builds enable `__TSUBASA_DEBUG__` automatically).
   - Demo and site (only when `site/package.json` exists): `npm run sync:demo` followed by `node scripts/sync-demo.mjs --check`, then `npm --prefix site run build`.
2. Start an isolated backend for live browser or Electron checks: `node scripts/verify-env.mjs up` and `node scripts/verify-env.mjs doctor --run <runDir>`.
3. Live ARIA handles and DOM contracts verified against the refactored code:
   - Multi-tab modal headings: `"Tsubasa~ Cloud is already open"` and `"Account linked"` (`src/client/shell/TabBlockedModal.tsx`).
   - Theme controls in `Header`: `[role="group"][aria-label="Theme mode"]`, `button[aria-label="Auto mode"]`, `button[aria-label="Light mode"]`, `button[aria-label="Dark mode"]` (`src/client/shell/Header.tsx`).
   - Demo reset trigger: `button[aria-label="Reset demo"]` (switches to `Resetting demo`, `src/client/shell/Header.tsx`).
   - Site demo iframe and cover: `iframe[title="Tsubasa~ Cloud interactive demo"]` and `[data-demo-cover]` (`site/src/components/DemoWindow.tsx`).

## Driving it with Playwright and CDP

1. Multi-tab lease and `GhostWorkspaceBackdrop` (live web):
   - Open two Playwright tabs in the same browser context against `urls.server`.
   - Confirm tab 1 acquires the lease (`window.__tsubasaDebug.getState().tabLock.status === 'active'`) and tab 2 renders `TabBlockedModal` (`"Tsubasa~ Cloud is already open"`).
   - Measure live shell geometry in tab 1 and `GhostWorkspaceBackdrop` behind `TabBlockedModal` in tab 2 at `1366x768` and `390x844`: verify `pointer-events: none` on the backdrop, `scrollWidth <= clientWidth`, and `<= 1px` geometry match across sidebar, header, action portal, table header tracks, and row heights.
2. Electron desktop IPC and teardown (isolated via CDP):
   - Pick an unused loopback CDP port and launch `npx electron dist/electron/main.js --remote-debugging-port=<cdpPort>` with stripped `TSUBASA_*`/`PORT`/`ELECTRON_RUN_AS_NODE`/`NODE_OPTIONS` and `env` from `run.json` (`TSUBASA_HOME`, `TSUBASA_ELECTRON_USER_DATA`, `TSUBASA_NO_ERROR_DIALOG=1`, `TSUBASA_DRIVE_ENDPOINT`).
   - Run `node scripts/verify-env.mjs doctor --run <runDir> --cdp-port <cdpPort>`.
   - Connect Playwright (`chromium.connectOverCDP`) to inspect `BaseWindow`'s `WebContentsView`, confirm `window.tsubasaDesktop.isElectron === true`, toggle `Light mode` / `Dark mode` in `Header`, and assert `desktop-prefs.json` inside `TSUBASA_ELECTRON_USER_DATA` updates.
   - Download a file and a ZIP in Electron. In `Transfer activity`, pause and resume a download, cancel while paused, retry, show in folder and dismiss. Clear two finished downloads and check that active downloads remain. Confirm `startDownload`, `pauseDownload`, `resumeDownload`, `cancelDownload`, `revealDownload` and `dismissDownload` use attempt IDs and `onDownloadUpdated` never exposes a local path. Cancel Save As and retry the ZIP with a fresh ticket. Browser downloads use the browser's own controls.
   - Confirm an active browser tab gets preempted with HTTP `409` when the visible Electron renderer claims `/api/instance/claim` with its main-process proof. A browser-supplied `ownerKind` cannot grant Electron priority.
   - Enable `Mobile browser access` in the tray. Confirm the checkbox follows server state and pairing links use the separate LAN port. Close the main window to the tray and confirm its lease releases after uploads pause. Show the window again and confirm it reclaims ownership. An autostart-hidden window must leave mobile access available.
   - Quit Electron cleanly and confirm zero orphaned Electron/server PIDs and zero leftover `data/tsubasa.writer.lock`.
3. Site preview and demo sync (when `site/package.json` exists):
   - Run `npm run sync:demo` and confirm `node scripts/sync-demo.mjs --check` exits `0`.
   - Serve `site/dist` via Vite preview, verify `GET /data-policy` returns HTTP `200`, open `/`, confirm `tsubasa:demo-ready` unmounts `[data-demo-cover]` before the `250 ms` fallback, toggle site theme to verify `tsubasa:site-theme-sync` updates the iframe `data-theme`, and click `button[aria-label="Reset demo"]` inside the demo frame.
4. Concrete side-effect proof:
   - `desktop-prefs.json` matches the selected theme choice.
   - `GET /api/debug/state` reports `serverCore.activeInstanceLease.ownerKind === "electron"` after Electron claim.
   - `node scripts/sync-demo.mjs --check` passes with matching file count and SHA-256 digests.
   - Save desktop/mobile screenshots, `desktop-prefs.json`, and CDP/site check logs under `.agents/verification-evidence/<run-id>-07-desktop-site/`.

## Gotchas

- `BaseWindow` renders the app inside a child `WebContentsView`, so Playwright's `_electron.launch().firstWindow()` misses the renderer. Always connect via `--remote-debugging-port=<port>` and `chromium.connectOverCDP`.
- Always set `TSUBASA_ELECTRON_USER_DATA` to `$RUN_DIR/userdata` and `TSUBASA_NO_ERROR_DIALOG=1`; otherwise `app.requestSingleInstanceLock()` collides with a live desktop Tsubasa tray app and startup errors hang on native modal dialogs.
- `site/` is an optional orphan git worktree on the `site` branch. Guard site sync/preview steps on `site/package.json` existing on disk.
