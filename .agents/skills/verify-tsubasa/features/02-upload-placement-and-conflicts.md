# 02: Upload placement and conflicts

## Sub-features

- File upload (`POST /api/files/upload` via XHR) and recursive folder upload from `ActionPortal`.
- Placement simulation and target drive assignment (`POST /api/storage/placement/file`, `POST /api/storage/placement/batch`, `POST /api/transfers/upload/plan`).
- `UploadDrawer` queue inspection, conflict resolution (`replace`, `keep_both`, `skip`), per-item target drive override, and direct drops onto the open drawer.
- Headroom accounting (`512 MiB` reserve, `14.5 GiB` single-file ceiling, rolling 24-hour `750 GB` cap) and in-flight account reservation release.

## How to get to it (user POV)

1. Build `dist/` with `TSUBASA_DEBUG=1` (`TSUBASA_DEBUG=1 npm run build:web`, or PowerShell `$env:TSUBASA_DEBUG='1'; npm run build:web`) if driving `dist/` with `window.__tsubasaDebug` (Vite dev and `demo` builds enable it automatically).
2. Launch an isolated environment with at least 2 accounts: `node scripts/verify-env.mjs up --accounts 2` and run `node scripts/verify-env.mjs doctor --run <runDir>`.
3. Open `urls.server` in Playwright and wait for `[role="grid"]:not([aria-busy="true"])` and `window.__tsubasaDebug.getState().isIdle === true`.
4. Live ARIA handles verified against the refactored client:
   - Upload triggers: `button[aria-label="Upload file"]` and `button[aria-label="Upload folder"]` (`src/client/shell/ActionPortal.tsx`).
   - Open upload drawer: `dialog[open][aria-label="Upload files"]` with headings `"Upload & allocation"` (staging) and `"Upload queue"` (committed transfers), plus `button[aria-label="Close upload drawer"]` (`src/client/features/upload/UploadDrawer.tsx`).
   - Drawer drop tray and feedback (`src/client/features/upload/UploadDropTray.tsx`, `UploadDrawer.tsx`, `useUploadDrawerDrop.ts`):
     - **Tray:** `[data-upload-ghost-tray="true"]` with up to 8 `[data-upload-ghost-card="true"]` placeholders (`aria-hidden="true"`, `inert`).
     - **Status:** `role="status"` live region (`"Drop items to add to upload"`, `"<N> item(s) ready to add to upload"`, or `"Reading dropped items"`) plus drawer `[role="status"]` notices (`"<N> already staged, skipped"`, `"<N> already staged, kept originals"`).
     - **Errors:** `[role="alert"]` drop errors.
   - Bulk conflict action selector inside `UploadDrawer`: `[role="group"][aria-label="Apply conflict action to all conflicting files"]` (`src/client/features/upload/UploadDrawer.tsx`).
   - Per-file target drive selector: `[aria-label="Select target drive for <virtualPath>"]` (`src/client/features/upload/UploadDrawerCards.tsx`).
   - Workspace error alert on placement rejection: `[role="alert"]` (`src/client/shell/App.tsx`).

## Driving it with Playwright

1. Intercept the native file chooser with `page.waitForEvent('filechooser')` while clicking `button[aria-label="Upload file"]`, and supply a known payload buffer (compute its expected MD5 before uploading).
2. In `UploadDrawer`, inspect the assigned drive on `[aria-label="Select target drive for /<filename>"]`, override it to the second fixture account if verifying manual placement, and test dropping additional external files onto `dialog[open][aria-label="Upload files"]`:
   - Hovering over the drawer renders `[data-upload-ghost-tray="true"]` below staged rows with up to 8 `[data-upload-ghost-card="true"]` cards (1 when item count is unknown) while keeping the table `"Drop files to upload"` heading hidden.
   - Dropping appends new files into the staging draft while keeping existing drive overrides, skips identical re-drops (`"<N> already staged, skipped"`), preserves existing entries on path or file-vs-folder collisions (`"<N> already staged, kept originals"`), and keeps `Start upload` / `Add to queue` disabled until extraction and placement planning finish.
3. Start the upload. `UploadDrawer` closes without aborting transfers; live progress and pause/resume/cancel controls stay in `[data-transfer-activity-bar="true"] [data-transfer-pill="upload"]`, clicking `[data-transfer-open="upload"]` reopens `"Upload queue"`, and picking or dropping more files onto `"Upload queue"` opens a staging draft with `Add to queue`. Files over 5 MiB use chunked resumable endpoints (`/api/transfers/upload`, `/chunk`, `/probe`, `/api/jobs/:id/pause`, `/cancel`).
4. Wait for the XHR `POST /api/files/upload` response to return HTTP 200/201 and `window.__tsubasaDebug.getState().isIdle === true`.
5. Upload a second file with the same name to trigger conflict detection. Use `[aria-label="Apply conflict action to all conflicting files"]` to test `keep_both` or `replace`, then confirm the upload completes.
6. Concrete side-effect proof:
   - `GET /api/items/stat?poolId=1&path=/<filename>` returns the stored file metadata with matching `sizeBytes` and MD5 `hash`.
   - `GET /api/storage/transfer-stats/<accountId>` (or SQLite `transfer_logs`) records the uploaded byte count.
   - `GET /api/debug/state` reports `serverCore.inFlightAccountReservations` returned to `{}` (zero leaked capacity reservations).
   - `GET <urls.fakeDrive>/_control/state` contains the uploaded file with matching `size`, `md5Checksum`, and `appProperties.tsubasa_managed === "true"`.
7. Save `UploadDrawer` action and completion screenshots plus `/api/debug/state` and `/_control/state` JSON under `.agents/verification-evidence/<run-id>-02-upload/`.

## Gotchas

- Browser uploads use raw `XMLHttpRequest` (`src/client/features/upload/useUploadRunner.ts`), not `fetch`. Watch network responses via Playwright `page.waitForResponse` rather than intercepting `window.fetch`.
- `UploadDrawerCards` keys its drive picker by the normalized `item.virtualPath` (leading slash included, e.g. `Select target drive for /report.txt`).
- To test transient network failure and retry without real delays, inject a one-shot fault against Fake Drive (`POST <urls.fakeDrive>/_control/faults`) and confirm `TSUBASA_DRIVE_RETRY_SCALE=0.01` keeps retries fast and `inFlightAccountReservations` still clears to `{}`.
- Drawer drops use the open draft's pool and `targetPath`, or fall back to the active pool and current path in transfer-only mode (`src/client/features/upload/useUploadSession.ts`).
- Closing, discarding, or committing the drawer cancels pending extraction and clears drop notices and errors. Switching pool, path, or Share Pool, or resetting or replacing the session does the same (`src/client/features/upload/useUploadDrawerDrop.ts`, `useUploadSession.ts`).
- Share Pool blocks drops with `dropEffect` `"none"` and renders no ghost tray.
