# 07: Desktop IPC and site demo

## Sub-features

- Browser multi-tab lease coordination (`src/client/hooks/useTabLock.ts`), `TabBlockedModal` (`src/client/shell/TabBlockedModal.tsx`), and non-interactive `GhostWorkspaceBackdrop` geometry parity (`src/client/shell/GhostWorkspaceBackdrop.tsx`).
- Session-only LAN access, lease-free loopback `/lan` controls over `GhostWorkspaceBackdrop`, the Electron LAN window, and `npm run dev:lan` against a running server.
- Electron `BaseWindow` + `WebContentsView` shell (`src/electron/main.ts`, `src/electron/serverHost.ts`), sandboxed preloads (`dist/electron/preload.cjs`, `dist/electron/trayPreload.cjs`), `window.tsubasaDesktop` IPC (`getUiVisible`, `onUiVisibilityChanged`, `getThemeChoice`, `setThemeChoice` writing `desktop-prefs.json`, `setTitle`, `isElevated`, `onAuthCompleted`), `electron` lease preemption (HTTP 409 on browser), and clean `before-quit` teardown.
- Demo build theme switching and reset (`src/client/shell/Header.tsx`), plus static site `DemoWindow` sync, `tsubasa:demo-ready` cover unmount, `tsubasa:site-theme-sync`, and `/data-policy` route (`site/src/components/DemoWindow.tsx`, `scripts/sync-demo.mjs`).

## How to get to it (user POV)

1. Required builds:
   - Live web and Electron: `TSUBASA_DEBUG=1 npm run build:web && npm run build:server && npm run build:electron` (PowerShell: `$env:TSUBASA_DEBUG='1'; npm run build:web; npm run build:server; npm run build:electron`) so `dist/` exposes `window.__tsubasaDebug` (Vite dev and `demo` builds enable `__TSUBASA_DEBUG__` automatically).
   - Demo and site (only when `site/package.json` exists): `npm run sync:demo` followed by `node scripts/sync-demo.mjs --check`, then `npm --prefix site run build`.
2. Start an isolated backend for live browser or Electron checks: `node scripts/verify-env.mjs up` and `node scripts/verify-env.mjs doctor --run <runDir>`.
3. Live ARIA handles and DOM contracts verified against the refactored code:
   - Multi-tab modal headings: `"Tsubasa~ Cloud is already open"` and `"Account linked"` (`src/client/shell/TabBlockedModal.tsx`).
   - Theme controls in `Header`: desktop `[role="group"][aria-label="Theme mode"]` (`Auto mode`, `Light mode`, `Dark mode`), and mobile (`<= 768px`) single toggle `button[aria-label="Switch to light theme"]` / `button[aria-label="Switch to dark theme"]` (`src/client/shell/Header.tsx`).
   - Demo reset trigger: `button[aria-label="Reset demo"]` (switches to `Resetting demo`, `src/client/shell/Header.tsx`).
   - Electron tray LAN entry: `[role="menuitem"][data-action="open-lan"]`, with `aria-label` set to `Mobile browser access` or `Mobile browser access, active`. While LAN is on, the `224x99` `data:text/html` tray popup sets `[data-active="true"]` and displays right-aligned `Active` text.
   - Loopback `/lan` dialog in `src/client/shell/LanAccessModal.tsx`: `dialog[open]` named `Mobile browser access`, status headings `Mobile browser access is on` and `Mobile browser access is off`, action buttons `Turn on`, `Turn off`, `Retry`, `Generate code`, `New code`, `Revoke devices`, Electron-only `Close` and `Close dialog`, plus copy buttons `button[aria-label^="Copy pairing code "]`, `button[aria-label^="Copy pairing link "]` for multi-NIC hosts, and `button[aria-label^="Copy network address "]`.
   - Site demo iframe and cover: `iframe[title="Tsubasa~ Cloud interactive demo"]` and `[data-demo-cover]` (`site/src/components/DemoWindow.tsx`).

## Driving it with Playwright and CDP

1. Multi-tab lease and `GhostWorkspaceBackdrop` (live web):
   - Open two Playwright tabs in the same browser context against `urls.server`.
   - Confirm tab 1 acquires the lease (`window.__tsubasaDebug.getState().tabLock.status === 'active'`) and tab 2 renders `TabBlockedModal` (`"Tsubasa~ Cloud is already open"`).
   - Measure live shell geometry in tab 1 and `GhostWorkspaceBackdrop` behind `TabBlockedModal` in tab 2 at `1366x768` and `390x844`: verify `pointer-events: none` on the backdrop, `scrollWidth <= clientWidth`, and `<= 1px` geometry match across sidebar, header, action portal, table header tracks, and row heights.
2. Electron desktop IPC and teardown (isolated via CDP):
   - Launch `npx electron dist/electron/main.js --remote-debugging-port=<cdpPort>` on an unused loopback port with stripped `TSUBASA_*`/`PORT`/`ELECTRON_RUN_AS_NODE`/`NODE_OPTIONS` and `env` from `run.json` (`TSUBASA_HOME`, `TSUBASA_ELECTRON_USER_DATA`, `TSUBASA_NO_ERROR_DIALOG=1`, `TSUBASA_DRIVE_ENDPOINT`).
   - Run `node scripts/verify-env.mjs doctor --run <runDir> --cdp-port <cdpPort>`.
   - Connect via `chromium.connectOverCDP` to `BaseWindow`'s `WebContentsView`, confirm `window.tsubasaDesktop.isElectron === true`, toggle `Light mode` and `Dark mode` in `Header`, and assert `data/desktop-prefs.json` inside `TSUBASA_HOME` updates.
   - Electron downloads: download a file and a ZIP. In `Transfer activity`, pause and resume a download, cancel while paused, retry, show in folder, and dismiss; clear two finished downloads while active downloads stay. Confirm `startDownload`, `pauseDownload`, `resumeDownload`, `cancelDownload`, `revealDownload`, and `dismissDownload` use attempt IDs and `onDownloadUpdated` never exposes a local path. Cancel Save As and retry the ZIP with a fresh ticket. Browser downloads use browser controls.
   - Lease preemption: confirm an active browser tab receives HTTP `409` when the visible Electron renderer claims `/api/instance/claim` with its main-process proof, and that a browser-supplied `ownerKind` cannot grant Electron priority.
   - Tray LAN toggle: open `Mobile browser access` via `[data-action="open-lan"]` and confirm `/lan` opens or focuses without toggling LAN state. Click `Turn on`, verify pairing links use the separate LAN port, and assert `[data-action="open-lan"][data-active="true"]` and `aria-label="Mobile browser access, active"` over CDP. Verify the native `Tray` tooltip (`Tsubasa~ Cloud · Mobile browser access on`) via a manual OS hover check (unreadable over CDP).
   - Cold and second-instance `--lan`: launch Electron cold with `--lan` and confirm LAN starts on with the LAN window foregrounded. Hide the main window, launch a second instance with the same `TSUBASA_ELECTRON_USER_DATA` and `--lan`, and confirm only the LAN window focuses while the main window stays hidden. Close and reopen the LAN window and confirm LAN and existing mobile sessions stay active.
   - Hide-to-tray handoff: restore the main window, close it to the tray, and confirm uploads pause and its lease releases. Open the LAN window and confirm it neither reclaims the desktop lease nor preempts a mobile lease. Show the main window to reclaim ownership. Confirm `--autostart` alone leaves LAN off, while an autostart-hidden window with LAN explicitly enabled leaves LAN reachable.
   - Teardown: quit Electron cleanly. Against an Electron-owned server, confirm zero orphaned Electron or server PIDs and no `data/tsubasa.writer.lock`. Against an attached `verify-env up` server, confirm that server, its lock, and its LAN session stay running until `verify-env down`.
3. LAN control and development commands:
   - Open loopback `/lan` alongside an active workspace. Confirm `LanAccessModal` renders over `GhostWorkspaceBackdrop`, neither the live nor ghost workspace header shows a LAN button, `/lan` sends no `/api/instance/claim` or heartbeat requests, and the active lease is unchanged.
   - Verify isolated startup commands and bundle behavior:

     | Command | Expected behavior |
     | --- | --- |
     | `npm run dev`, `npm start` | Leave LAN off (`GET /api/lan/status` returns `enabled === false`); turning LAN on writes no preference file |
     | `npm run dev -- --lan` | Builds `.build/lan-web`, starts with LAN on, prints `LAN controls:` and `LAN URL:` without opening a browser tab |
     | `npm start -- --lan` | Turns LAN on |
     | `npm run dev:electron -- --lan` | Turns LAN on and focuses the Electron LAN window |
     | `npm run dev:lan -- --home <dir> --server <url> --no-open` (or `TSUBASA_NO_OPEN=1`, no Electron) | Never targets repo root or opens host browser; builds `.build/lan-web`, turns LAN on, prints control URL, exits while LAN stays on |
     | Same `dev:lan` command with Electron attached | `--no-open` suppresses only the browser fallback while still opening or focusing the Electron LAN window |

   - Do not overlap `dev:lan` and `dev -- --lan` runs because `.build/lan-web` is a single repo-root output directory. Confirm a temporary frontend edit refreshes `.build/lan-web` on rerun without restarting the server, then revert the edit.
   - Restart the server without `--lan` and confirm `GET /api/lan/status` returns `enabled === false`.
4. Site preview and demo sync (when `site/package.json` exists):
   - Run `npm run sync:demo` and confirm `node scripts/sync-demo.mjs --check` exits `0`.
   - Serve `site/dist` via Vite preview, verify `GET /data-policy` returns HTTP `200`, open `/`, and confirm `tsubasa:demo-ready` unmounts `[data-demo-cover]` before the `250 ms` fallback. Activate `[data-site-theme-toggle]` and poll for the expected site and iframe `data-theme` and settled toggle state, without a fixed sleep. Confirm `tsubasa:site-theme-sync` reaches the iframe, then click `button[aria-label="Reset demo"]` inside it.
   - Check `[data-site-theme-toggle]` on `/` and `/data-policy`. Mouse clicks release focus and keep hover off until pointer movement or mouse leave and re-entry. `Enter` and `Space` toggle immediately and keep focus. Touch taps leave no hover state behind.
5. Concrete side-effect proof:
   - `data/desktop-prefs.json` inside `TSUBASA_HOME` matches the selected theme choice.
   - `GET /api/debug/state` reports `serverCore.activeInstanceLease.ownerKind === "electron"` after Electron claim.
   - With `TSUBASA_DEBUG=1`, `instanceId` and `ownerKind` from `GET /api/debug/state` stay unchanged across `/lan` opening, ignoring heartbeat updates to `expiresAtMs`.
   - `GET /api/lan/status` returns `enabled === true` after closing the LAN window and `enabled === false` after a server restart without `--lan`.
   - Main and LAN window visibility checks confirm second-instance `--lan` focuses only the LAN window while the main window stays hidden.
   - `node scripts/sync-demo.mjs --check` passes with matching file count and SHA-256 digests.
   - Save desktop/mobile screenshots, `data/desktop-prefs.json`, LAN and lease snapshots, and CDP/site check logs under `.agents/verification-evidence/<run-id>-07-desktop-site/` before `verify-env down` removes the run directory.

## Gotchas

- `BaseWindow` renders the app inside a child `WebContentsView`, so Playwright's `_electron.launch().firstWindow()` misses the renderer. Always connect via `--remote-debugging-port=<port>` and `chromium.connectOverCDP`.
- Match the main renderer by renderer origin, which can be Vite `:28301` in dev-attached Electron runs, and workspace pathname. Match the LAN renderer by `/lan`, and ignore the `data:text/html` tray popup target. Both workspace and LAN views expose `window.tsubasaDesktop`, so taking the first page for an origin can target the wrong window.
- Always set `TSUBASA_ELECTRON_USER_DATA` to `$RUN_DIR/userdata` and `TSUBASA_NO_ERROR_DIALOG=1`; otherwise `app.requestSingleInstanceLock()` collides with a live desktop Tsubasa tray app and startup errors hang on native modal dialogs.
- `site/` is an optional orphan git worktree on the `site` branch. Guard site sync/preview steps on `site/package.json` existing on disk.
