---
name: verify-tsubasa
description: Verify user-facing changes on an isolated Tsubasa~ Cloud stack with Fake Drive, temporary SQLite, and live clients. Save evidence before teardown.
argument-hint: "<feature number or area, e.g. 01, uploads, cli, electron>"
---

# Verify Tsubasa~ Cloud

Choose the guide for the changed behavior. Use the control names with Playwright's role or label locators. Replace placeholders such as `<name>` with fixture values. Check the user's result against a second source, such as downloaded bytes or the persisted catalog.

## Feature map

| Guide | Live check |
| --- | --- |
| [01 Pooled files](features/01-pooled-files-and-crud.md) | Navigation, search, folders, clipboard and Trash |
| [02 Uploads](features/02-upload-placement-and-conflicts.md) | Drawer drops, placement, conflicts and resuming |
| [03 Pools and sync](features/03-pools-accounts-and-sync.md) | Pool controls, authorization, removal, conflicts and rebalance |
| [04 Sharing and downloads](features/04-share-pool-and-downloads.md) | Public copies, cleanup and ZIP contents |
| [05 CLI](features/05-cli-transfers-and-automation.md) | Transport, transfers, exports, pool moves and imports |
| [06 Extensions](features/06-extensions-isolation.md) | Discovery, runtime selection, isolation and CLI callbacks |
| [07 Desktop, LAN and site](features/07-desktop-ipc-and-site-demo.md) | Workspace leases, tray, pairing and demo preview |

## Start an isolated run

Never use the user's home, tray app, port `28300` or repository `data/tsubasa.db`. Site-only checks use the preview in guide 07 and need no backend.

Build only the clients you need, in this order. The web build clears `dist/`.

| Client | Build from the repository root |
| --- | --- |
| Web or Electron | Set `TSUBASA_DEBUG=1` for `npm run build:web` to include `window.__tsubasaDebug`. Setting it at server startup alone won't work. |
| Electron | Run `npm run build:server` and `npm run build:electron`. |
| CLI or extensions | Run `npm run build:cli`. |

Capture the JSON from `up`. Both `doctor` and `down` accept its `runJsonPath` or `runDir`.

```powershell
$run = node scripts/verify-env.mjs up --serve-static | ConvertFrom-Json
node scripts/verify-env.mjs doctor --run $run.runJsonPath
```

- Use `--no-serve-static` for API or CLI runs. Without either flag, `up` serves `dist/index.html` if present. `--serve-static` requires it.
- `--accounts` accepts 0 through 10 and defaults to two authorized accounts in Pool 1. `--run-dir` needs a new path outside the repository with an existing parent.
- Stop on a failed `doctor`. It checks the daemon, database fingerprint, schema, writer lock, empty reservations, pool count and Fake Drive. Rerun it after transfers settle. Pass `--expected-pools <n>` if the pool count changed.

## Run the check

Use `urls.server` for the app and `urls.fakeDrive` for Fake Drive. The daemon skips background startup, including recovery of interrupted jobs.

- For CLI and Electron subprocesses, use `buildIsolatedVerifyEnv(run.runDir, run.env)` from [verify-env.mjs](../../../scripts/verify-env.mjs) with the manifest as `run`. It strips inherited `TSUBASA_*`, `PORT`, `ELECTRON_RUN_AS_NODE` and `NODE_OPTIONS` before applying the manifest. Set the child's `PORT` to `String(run.ports.server)` to target this run.
- In Playwright, fail on `pageerror`, unexpected `console.error` or HTTP 5xx. In the active workspace, wait for `Loading workspace` to disappear, `[role="grid"]:not([aria-busy="true"])` to appear and `window.__tsubasaDebug.getState().isIdle` to turn true. Check transfer completion separately.
- For queued writes, poll `GET /api/sync/status` until every `counts` value and `pendingDriveSync.total` reach zero. Bound the wait and report `recentFailures` on timeout. Compare the result with `GET /_control/state` on Fake Drive.

## Save evidence and shut down

Save proof under `.agents/verification-evidence/<timestamp>-<feature>/` outside `runDir`. Capture the action and result on desktop and mobile for UI changes. Include relevant state from `GET /api/debug/state`, Fake Drive or the catalog. For subprocesses, record arguments, stdout, stderr and exit code. Omit secrets, including the manifest's shutdown token.

In `finally`, quit any clients or previews you started, then stop the daemon.

```powershell
node scripts/verify-env.mjs down --run $run.runJsonPath
```

Check `ok: true`, `writerLockExists: false` and either `removedRunDir: true` or `alreadyCleaned: true`. If `down` rejects a stale or copied manifest, report the failure. Never bypass daemon authentication or kill processes by name.

## Maintenance

Update changed handles, paths, routes and flags in the same task. Add a guide and a feature map link for each new user-facing workflow. Report product bugs directly. Never weaken a failing assertion or recast a bug as a gotcha.
