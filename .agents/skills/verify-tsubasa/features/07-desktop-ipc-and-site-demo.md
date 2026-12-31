# 07 Desktop, LAN and site demo

## Handles and entry points

| Area | Entry point |
| --- | --- |
| Browser tabs | Open two tabs in one context before launching Electron. Look for `Tsubasa~ Cloud is already open` in the second tab or `Account linked` after a successful OAuth callback. |
| Electron | Launch `npx electron dist/electron/main.js --remote-debugging-port=<port>` with the isolated child environment and a free loopback port. Rerun `doctor` with `--cdp-port <port>`. |
| Desktop controls | `[aria-label="Theme mode"]`, `Light mode`, `Dark mode`, `Transfer activity`, `Show <filename> in folder` |
| LAN controls | Open `/lan` on loopback or choose `Mobile browser access` in the tray. |
| Site | If `site/package.json` exists, follow the [site guide](../../../../site/README.md) to sync, build and preview. Run `node scripts/sync-demo.mjs --check` from the repository root. |

## Checks and side-effect proof

- Behind `TabBlockedModal`, check that `GhostWorkspaceBackdrop` has `aria-hidden="true"` and `pointer-events: none`. The blocked tab must leave the active workspace usable.
- Connect with `chromium.connectOverCDP` and verify `window.tsubasaDesktop.isElectron`. Show Electron and check `serverCore.activeInstanceLease.ownerKind` for `electron`. The preempted browser heartbeat should return `409`. Hide to tray during a chunked upload and verify it pauses before the workspace releases its lease.
- Change theme and inspect `data/desktop-prefs.json` under `TSUBASA_HOME`. Cancel a ZIP save, retry and reveal the finished download to verify the destination.
- Quit Electron through the tray. After `before-quit`, an Electron-owned server should leave no orphan processes or writer lock. An attached server keeps its process and lock until `down`.

### LAN pairing

1. Opening controls alone must leave LAN state and the workspace lease unchanged. Choose `Turn on`, then `Generate code`. The plain network addresses must stay visible alongside the single-use `XXXX-XXXX` code.
2. Release the desktop lease. Open a displayed address in a fresh mobile browser, paste the formatted code into `Pairing code` and select `Pair device`. Check that a second fresh browser can't reuse the code.
3. Close the LAN window. The paired browser should still work. Reopen controls, choose `Revoke devices` and reload the mobile browser to check that it asks for a new code. Turn LAN off after the check.

### Site preview

- Check `GET /data-policy` for `200`. Change the theme there, return to `/` and compare the host and iframe `data-theme` values.
- Watch for `tsubasa:demo-ready` from `iframe[title="Tsubasa~ Cloud interactive demo"]` and confirm `[data-demo-cover]` disappears. A timer can hide the cover even when the message never arrives. Make a visible demo change and check that `Reset demo` restores the fixture.

## Gotchas

- Keep `TSUBASA_ELECTRON_USER_DATA` and `TSUBASA_NO_ERROR_DIALOG=1` to avoid the user's single-instance lock and blocking startup dialogs.
- Select the workspace `WebContentsView` by origin and path. `/lan` exposes the same bridge. Ignore the tray's `data:` page.
- Hover the native tray icon while LAN is on to check `Tsubasa~ Cloud · Mobile browser access on`. CDP can't read the OS tooltip.
