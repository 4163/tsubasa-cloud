---
name: verify-tsubasa
description: Run live end-to-end verification against an isolated Tsubasa~ Cloud stack (Fake Drive, temp SQLite, web UI, CLI, extensions, Electron, or static site) and save evidence outside the run directory.
argument-hint: "<feature number or area, e.g. 01, uploads, cli, electron>"
---

# Verify Tsubasa~ Cloud

Drive Tsubasa~ Cloud from the user's point of view against a real isolated runtime, inspect concrete side effects, save proof under `.agents/verification-evidence/`, and leave zero leftover processes or lockfiles.

## Feature map

Read only the feature guide(s) matching the change under test:

| # | Feature guide | Covers |
| --- | --- | --- |
| 1 | `features/01-pooled-files-and-crud.md` | Navigation, search, virtualized table, folder creation, rename, cut/copy/paste, trash, restore, purge, outbox drain |
| 2 | `features/02-upload-placement-and-conflicts.md` | File and folder uploads, `UploadDrawer`, conflict actions, per-file target drive picker, XHR upload, reservations, Fake Drive bytes/MD5 |
| 3 | `features/03-pools-accounts-and-sync.md` | Pool CRUD, account import/OAuth, `Fetch Drive changes`, `ExternalChangesDrawer`, conflict resolution, NDJSON rebalance stream |
| 4 | `features/04-share-pool-and-downloads.md` | `ShareModal`, empty drive picker, `share_links`, single-file and ZIP64 archive downloads, Share Pool HTTP 403 write guards |
| 5 | `features/05-cli-transfers-and-automation.md` | Compiled `dist/cli/index.js` over HTTP and `--local`, chunked uploads, `.part` resume downloads, `export`, non-TTY `--yes`, exit codes `0..6` |
| 6 | `features/06-extensions-isolation.md` | `tsubasa ext` discovery, manifest validation, zero-DB and zero-lock isolation, child env vars, subprocess callbacks |
| 7 | `features/07-desktop-ipc-and-site-demo.md` | Multi-tab `TabBlockedModal`, `GhostWorkspaceBackdrop`, Electron `BaseWindow` CDP and IPC, demo reset, `site/` sync and preview |

## Lifecycle

Every verification run follows five stages in order. Never target the user's live home directory, live port `28300`, repo `data/tsubasa.db`, or running desktop tray app.

### 1. Launch

Start an isolated loopback stack with `scripts/verify-env.mjs`:

```bash
node scripts/verify-env.mjs up
```

Optional flags:

- `--accounts <0..10>` sets how many authorized fixture accounts are seeded in Fake Drive, `$RUN_DIR/home/.oauths/`, and Pool 1 (default `2`).
- `--serve-static` forces serving `dist/` (fails if `dist/index.html` is missing). By default `up` serves `dist/` when present. Pass `--no-serve-static` for API-only or CLI-only runs.
- `--run-dir <path>` creates a new directory outside the repository. Its parent must exist. An existing path is rejected, even if empty.

What `up` guarantees before returning JSON on stdout:

- Strips inherited `TSUBASA_*`, `PORT`, `ELECTRON_RUN_AS_NODE`, and `NODE_OPTIONS`.
- Sets `TSUBASA_HOME=$RUN_DIR/home`, `TSUBASA_ELECTRON_USER_DATA=$RUN_DIR/userdata`, `TSUBASA_NO_ERROR_DIALOG=1`, `TSUBASA_DEBUG=1`, `TSUBASA_DRIVE_RETRY_SCALE=0.01`, and `TSUBASA_DRIVE_ENDPOINT=<fakeDriveUrl>`.
- Starts loopback Fake Drive + OAuth on `127.0.0.1:0` and a detached Tsubasa server on `127.0.0.1:0` with `skipBackgroundStartup: true`.
- Verifies `GET /api/health` returns `service === "tsubasa-backend"` with matching `dbFingerprint`, and `GET /api/debug/state` reports `serverCore.sqlite.userVersion === CURRENT_SCHEMA_VERSION` and a writer lock held by the new daemon.
- Writes exact PIDs, ports, URLs, paths, and seeded accounts to `$RUN_DIR/run.json`.

For CLI or extension drives, compile the CLI once first:

```bash
npm run build:cli
```

For Electron or live web UI drives that inspect `window.__tsubasaDebug` against `dist/`, build the web bundle with `TSUBASA_DEBUG=1` (Vite dev and `demo` builds enable `__TSUBASA_DEBUG__` automatically, while plain `npm run build:web` strips it):

```bash
# POSIX
TSUBASA_DEBUG=1 npm run build:web && npm run build:server
```

```powershell
# PowerShell
$env:TSUBASA_DEBUG = '1'; npm run build:web; npm run build:server
```

Add `npm run build:electron` when driving Electron.

### 2. Doctor

Run one read-only preflight before driving the app:

```bash
node scripts/verify-env.mjs doctor --run <path-to-run.json-or-runDir>
```

Optional flags:

- `--expected-pools <n>` overrides the expected pool count check (default from `run.json`, `1` on a fresh DB).
- `--cdp-port <port>` finds the renderer for this run's server origin over CDP and checks `window.tsubasaDesktop.isElectron === true`.

`doctor` confirms every recorded PID in `run.json` is alive, `/api/health` `dbFingerprint` matches `$RUN_DIR/home/data/tsubasa.db`, `/api/debug/state` reports zero leaked `inFlightAccountReservations`, `/api/pools` matches the expected count, and Fake Drive `/_control/state` responds. If `doctor` exits non-zero, stop immediately and do not drive that port.

### 3. Drive

Use the runner specified in the feature guide:

- **Web and site/demo.** Drive with Playwright against `urls.server` from `run.json` (or `vite preview` for `dist/demo` / `site/dist`). Use the live ARIA handles listed in the feature file. Wait for `[aria-label="Loading workspace"]` to hide, `[role="grid"]:not([aria-busy="true"])`, and `window.__tsubasaDebug.getState().isIdle === true` instead of fixed sleeps (requires `dist/` built with `TSUBASA_DEBUG=1`, or Vite dev/demo mode). Fail immediately on any `pageerror`, unexpected `console.error`, or HTTP status `>= 500`.
- **CLI and extensions.** Run `node dist/cli/index.js` in a subprocess with stripped `TSUBASA_*`/`PORT` and `env` from `run.json`. On `--json` runs, verify stdout parses as one JSON object (`doc !== null && typeof doc === 'object' && doc.ok !== false` on exit `0`), every non-empty stderr line parses as JSON, and non-zero exits emit `{ ok: false, error: { code, exitCode } }` matching the process exit code.
- **Electron.** Launch `npx electron dist/electron/main.js --remote-debugging-port=<port>` with `TSUBASA_HOME`, `TSUBASA_ELECTRON_USER_DATA`, `TSUBASA_NO_ERROR_DIALOG=1`, and `TSUBASA_DRIVE_ENDPOINT` from `run.json`. Connect over CDP to inspect `BaseWindow`'s `WebContentsView` and confirm `window.tsubasaDesktop.isElectron === true`.

### 4. Evidence

Write all proof under `.agents/verification-evidence/<YYYYMMDD-HHMMSS>-<feature>/`. Keep evidence outside `$RUN_DIR` so cleanup never deletes it (`.gitignore` already ignores `.agents/verification-evidence/`).

Save concrete artifacts matching the feature:

- UI flows: desktop (`1366x768`) and mobile (`390x844`) screenshots at key action and end states.
- Server state: `GET <urls.server>/api/debug/state` JSON and `GET <urls.fakeDrive>/_control/state` JSON.
- CLI and extension flows: exact command argv, stdout, stderr, and numeric exit code.
- Database proof: query results or `GET /api/items/stat` / `/api/export` output proving persisted side effects.

### 5. Cleanup

Stop the isolated stack and delete `$RUN_DIR` in a `finally` block or right after saving evidence:

```bash
node scripts/verify-env.mjs down --run <path-to-run.json-or-runDir>
```

What `down` does:

- Checks the manifest paths against the selected directory and authenticates the live daemon before cleanup. A stale or copied manifest fails without deleting the directory.
- Sends an authenticated shutdown request. The daemon closes the server, SQLite and Fake Drive, and forces its own exit if shutdown stalls.
- Removes `$RUN_DIR`, confirms `data/tsubasa.writer.lock` is gone, and leaves `.agents/verification-evidence/` untouched.
- Succeeds idempotently if `$RUN_DIR` is already removed, while refusing to delete directories with missing or corrupt `run.json`.

## Maintenance

When a drive hits a shifted ARIA handle, moved file path, changed route, or new CLI flag, update the affected `features/0N-*.md` file (or `scripts/verify-env.mjs`) in the same task. Add a new feature guide when a new user-facing workflow ships. Never weaken a failing assertion or hide an app bug in `Gotchas`.
