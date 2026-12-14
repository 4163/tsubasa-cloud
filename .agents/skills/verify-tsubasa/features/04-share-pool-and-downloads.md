# 04: Share pool and downloads

## Sub-features

- Opening `ShareModal` from selection bar or row actions, picking empty Google Drive accounts for the Share Pool, and executing copy/share (`POST /api/share/inspect`, `POST /api/share/validate`, `POST /api/share/execute`).
- Inspecting persisted Share Pool links (`GET /api/share/links`) and clearing the Share Pool (`POST /api/pools/:id/clear-share`).
- Single-file direct download (`GET /api/files/:id/download` with Range 200/206/416) and ticketed multi-item or folder ZIP64 streaming downloads (`POST /api/items/download`, `GET /api/items/download/:ticket`).
- Share Pool read-only write guards returning HTTP 403 on normal mutation routes.

## How to get to it (user POV)

1. Build `dist/` with `TSUBASA_DEBUG=1` (`TSUBASA_DEBUG=1 npm run build:web`, or PowerShell `$env:TSUBASA_DEBUG='1'; npm run build:web`) if driving `dist/` with `window.__tsubasaDebug` (Vite dev and `demo` builds enable it automatically).
2. Start an isolated environment with at least 2 accounts (`node scripts/verify-env.mjs up --accounts 2`) so one account holds source files in Pool 1 and at least one empty account can move to the Share Pool. Run `node scripts/verify-env.mjs doctor --run <runDir>`.
3. Open `urls.server` in Playwright and wait for `[role="grid"]:not([aria-busy="true"])` and `window.__tsubasaDebug.getState().isIdle === true`.
4. Live ARIA handles verified against the refactored client:
   - Selection bar actions: `button[aria-label="Share selected items"]`, `button[aria-label="Download selected items"]` (switches to `Preparing download` while building ticket), `button[aria-label="Clear share pool"]` (`src/client/shell/ActionPortalBars.tsx`).
   - Row-level triggers: `button[aria-label="Share file <name>"]`, `button[aria-label="Download file"]` (`src/client/features/table/FileRow.tsx`), `button[aria-label="Share folder <name>"]`, `button[aria-label="Copy share link for <name>"]`, `button[aria-label="Download folder <name>"]` (`src/client/features/table/FolderRow.tsx`).
   - Empty drive picker inside `ShareModal`: `[role="listbox"][aria-label="Select empty drives for Share Pool"]` with `[role="option"]` items (`src/client/features/share/ShareDrivePicker.tsx`).
   - Generated share link inputs/actions: `[aria-label="Share link for <email>"]` (`src/client/features/share/ShareResultView.tsx`).

## Driving it with Playwright

1. Upload or seed two files with known bytes into Pool 1 on `verify-1` (leaving `verify-2` empty for the Share Pool).
2. Single-file and archive downloads:
   - Select one file, click `button[aria-label="Download selected items"]`, capture the browser `download` event, read its bytes, and verify byte-for-byte equality with the uploaded payload.
   - Select multiple items (or a folder), click `button[aria-label="Download selected items"]`, capture the `.zip` download, and parse it with `yauzl` (or CRC32 check) to verify every entry name and byte payload matches Fake Drive.
3. Share Pool flow:
   - Select a file, click `button[aria-label="Share selected items"]` to open `ShareModal`.
   - Select the empty account inside `[role="listbox"][aria-label="Select empty drives for Share Pool"]` and complete the share wizard.
   - Confirm `[aria-label="Share link for <email>"]` renders in `ShareResultView`.
4. Read-only Share Pool guard:
   - Send a direct mutation request targeting the Share Pool (`poolId=1000000`, e.g. `POST /api/folders`) and assert HTTP `403`.
5. Switch to the Share Pool in `SidebarPoolSection`, click `button[aria-label="Clear share pool"]`, and confirm links clear.
6. Concrete side-effect proof:
   - `GET /api/share/links` returns the persisted `share_links` row before clear and `[]` after clear.
   - Downloaded single-file bytes and extracted ZIP64 entries match source MD5/CRC32.
   - `GET <urls.fakeDrive>/_control/state` shows public `anyone:reader` permissions created during share and cleaned up on clear.
7. Save `ShareModal` screenshots, `/api/share/links` JSON, and `/api/debug/state` JSON under `.agents/verification-evidence/<run-id>-04-share-downloads/`.

## Gotchas

- `ShareDrivePicker` only lists empty accounts (`quota_used_bytes` / zero indexed files). Upload fixture files to `verify-1` specifically (or pass `--accounts 3`) so at least one empty account remains eligible.
- Downloads use `POST /api/items/download` to mint a one-shot ticket followed by `GET /api/items/download/:ticket` (`src/server/routes/items.ts`). Do not pass `Accept-Encoding: gzip` expectations that conflict with binary streaming: `compress()` is bypassed on download routes so `Content-Length` and `Content-Range` stay intact.
- Share Pool always uses reserved ID `1000000` (`SHARE_POOL_RESERVE_ID`) and slug `share`.
