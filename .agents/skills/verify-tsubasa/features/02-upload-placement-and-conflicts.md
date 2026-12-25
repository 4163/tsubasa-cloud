# 02: Upload placement and conflicts

## Sub-features

- File upload (`POST /api/files/upload` via XHR) and recursive folder upload from `ActionPortal`.
- Placement simulation and target drive assignment (`POST /api/storage/placement/file`, `POST /api/storage/placement/batch`, `POST /api/transfers/upload/plan`).
- `UploadDrawer` queue inspection, conflict resolution (`replace`, `keep_both`, `skip`), and per-item target drive override.
- Headroom accounting (`512 MiB` reserve, `14.5 GiB` single-file ceiling, rolling 24-hour `750 GB` cap) and in-flight account reservation release.

## How to get to it (user POV)

1. Build `dist/` with `TSUBASA_DEBUG=1` (`TSUBASA_DEBUG=1 npm run build:web`, or PowerShell `$env:TSUBASA_DEBUG='1'; npm run build:web`) if driving `dist/` with `window.__tsubasaDebug` (Vite dev and `demo` builds enable it automatically).
2. Launch an isolated environment with at least 2 accounts: `node scripts/verify-env.mjs up --accounts 2` and run `node scripts/verify-env.mjs doctor --run <runDir>`.
3. Open `urls.server` in Playwright and wait for `[role="grid"]:not([aria-busy="true"])` and `window.__tsubasaDebug.getState().isIdle === true`.
4. Live ARIA handles verified against the refactored client:
   - Upload triggers: `button[aria-label="Upload file"]` and `button[aria-label="Upload folder"]` (`src/client/shell/ActionPortal.tsx`).
   - Bulk conflict action selector inside `UploadDrawer`: `[role="group"][aria-label="Apply conflict action to all conflicting files"]` (`src/client/features/upload/UploadDrawer.tsx`).
   - Per-file target drive selector: `[aria-label="Select target drive for <virtualPath>"]` (`src/client/features/upload/UploadDrawerCards.tsx`).
   - Workspace error alert on placement rejection: `[role="alert"]` (`src/client/shell/App.tsx`).

## Driving it with Playwright

1. Intercept the native file chooser with `page.waitForEvent('filechooser')` while clicking `button[aria-label="Upload file"]`, and supply a known payload buffer (compute its expected MD5 before uploading).
2. In `UploadDrawer`, inspect the assigned drive on `[aria-label="Select target drive for /<filename>"]`, override it to the second fixture account if verifying manual placement, and start the upload. `UploadDrawer` can close without aborting the upload; live progress and pause/resume/cancel controls stay in `[data-transfer-activity-bar="true"] [data-transfer-pill="upload"]`, clicking `[data-transfer-open="upload"]` reopens the queue, and picking or dropping more files opens a staging draft with `Add to queue`. Files over 5 MiB use chunked resumable endpoints (`/api/transfers/upload`, `/chunk`, `/probe`, `/api/jobs/:id/pause`, `/cancel`).
3. Wait for the XHR `POST /api/files/upload` response to return HTTP 200/201 and `window.__tsubasaDebug.getState().isIdle === true`.
4. Upload a second file with the same name to trigger conflict detection. Use `[aria-label="Apply conflict action to all conflicting files"]` to test `keep_both` or `replace`, then confirm the upload completes.
5. Concrete side-effect proof:
   - `GET /api/items/stat?poolId=1&path=/<filename>` returns the stored file metadata with matching `sizeBytes` and MD5 `hash`.
   - `GET /api/storage/transfer-stats/<accountId>` (or SQLite `transfer_logs`) records the uploaded byte count.
   - `GET /api/debug/state` reports `serverCore.inFlightAccountReservations` returned to `{}` (zero leaked capacity reservations).
   - `GET <urls.fakeDrive>/_control/state` contains the uploaded file with matching `size`, `md5Checksum`, and `appProperties.tsubasa_managed === "1"`.
6. Save `UploadDrawer` action and completion screenshots plus `/api/debug/state` and `/_control/state` JSON under `.agents/verification-evidence/<run-id>-02-upload/`.

## Gotchas

- Browser uploads use raw `XMLHttpRequest` (`src/client/features/upload/useUploadRunner.ts`), not `fetch`. Watch network responses via Playwright `page.waitForResponse` rather than intercepting `window.fetch`.
- `UploadDrawerCards` keys its drive picker by the normalized `item.virtualPath` (leading slash included, e.g. `Select target drive for /report.txt`).
- To test transient network failure and retry without real delays, inject a one-shot fault against Fake Drive (`POST <urls.fakeDrive>/_control/faults`) and confirm `TSUBASA_DRIVE_RETRY_SCALE=0.01` keeps retries fast and `inFlightAccountReservations` still clears to `{}`.
