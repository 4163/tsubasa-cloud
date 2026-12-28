# 01: Pooled files and CRUD

## Sub-features

- Sidebar navigation between active pool files and trash, plus mobile drawer toggle.
- Live search across pooled files and folders (`GET /api/files`, `GET /api/items/find`).
- Virtualized file and folder table (`FileTable`, `FileRow`, `FolderRow`) with row selection and select-all.
- Creating folders (`POST /api/folders`), renaming items (`POST /api/items/rename`), cut/copy/paste (`POST /api/items/move`, `POST /api/items/copy`), moving to trash (`POST /api/files/:id/trash`), restoring (`POST /api/files/:id/restore`), permanent delete (`DELETE /api/files/:id/permanent`), and emptying trash (`DELETE /api/trash/empty`).
- Workspace error banner (`[role="alert"]`) and asynchronous `drive_outbox` drain to Fake Drive.

## How to get to it (user POV)

1. Build the debug-enabled web bundle and server if `dist/` is missing or stale: `TSUBASA_DEBUG=1 npm run build:web && npm run build:server` (PowerShell: `$env:TSUBASA_DEBUG='1'; npm run build:web; npm run build:server`). Plain `npm run build:web` omits `window.__tsubasaDebug`; Vite dev and `demo` builds enable it automatically.
2. Start an isolated stack with `node scripts/verify-env.mjs up` and confirm `node scripts/verify-env.mjs doctor --run <runDir>` passes.
3. Open `urls.server` from `run.json` in Playwright (`1366x768` desktop and `390x844` mobile).
4. Live ARIA handles verified against the refactored client:
   - Navigation sidebar: `nav[aria-label="Main Navigation"]` and mobile close `button[aria-label="Close navigation drawer"]` (`src/client/features/sidebar/Sidebar.tsx`), mobile toggle `button[aria-label="Toggle navigation drawer"]` (`src/client/shell/Header.tsx`).
   - Breadcrumbs: `nav[aria-label="Breadcrumb"]` with `data-drop-path` targets outside Trash and Share Pool (`src/client/shell/ActionPortal.tsx`).
   - Mobile contextual banners and touch drop strip (`<= 768px`, `src/client/shell/ActionPortal.tsx`): `[data-action-portal-banner="selection-summary" | "selection-actions" | "clipboard"]` stacked under `[data-action-portal-bar="true"]`, plus centered `[data-touch-drop-strip="true"]` overlaying under the primary bar outside Trash (`Trash`, plus `All files` outside Share Pool).
   - Search bar: `input[aria-label="Search pooled files and directories"]` and `button[aria-label="Clear search"]` (`src/client/shell/Header.tsx`).
   - Table grids: `[role="grid"][aria-label="Files"]` and `[role="grid"][aria-label="Trash files"]` (`src/client/features/table/FileTable.tsx`).
   - Table header controls (`src/client/features/table/FileTableHeader.tsx`, visible on desktop and mobile): `[aria-label="Select all files in current folder"]` and `button[aria-label^="Sort by "]`.
   - Row controls: `[aria-label="Select file <name>"]`, `[aria-label="Select trashed file <name>"]`, `[aria-label="Move to trash"]`, `[aria-label="Restore to original location"]`, `[aria-label="Delete permanently from Google Drive"]` (`src/client/features/table/FileRow.tsx`), plus `[aria-label="Select folder <name>"]`, `[aria-label="Open parent folder"]`, `[aria-label="Delete folder"]` (`src/client/features/table/FolderRow.tsx`).
   - Top bar actions: `button[aria-label="New folder"]` and `button[aria-label="Empty trash"]` (`src/client/shell/ActionPortal.tsx`).
   - Selection and clipboard bar actions: `Rename item`, `Cut selected items`, `Copy selected items`, `Paste <N> item(s)`, `Delete selected items`, `Purge selected items`, `Restore selected items`, `Clear selection` (`src/client/shell/ActionPortalBars.tsx`).
   - Error banner: `[role="alert"]` and `button[aria-label="Dismiss error"]` (`src/client/shell/App.tsx`).

## Driving it with Playwright

1. Wait for workspace readiness: `[aria-label="Loading workspace"]` hidden, `[role="grid"][aria-label="Files"]:not([aria-busy="true"])` visible, and `window.__tsubasaDebug.getState().isIdle === true`.
2. Record initial `GET <urls.server>/api/debug/state` (`serverCore.poolRevisions`).
3. Click `button[aria-label="New folder"]`, submit a folder name (e.g. `verify-docs`), wait for `window.__tsubasaDebug.getState().isIdle === true`, and verify the folder row appears and `GET /api/items/stat?poolId=1&path=/verify-docs` returns HTTP 200.
4. Select a seeded or uploaded file via `[aria-label="Select file <name>"]`, test `Rename item`, then `Cut selected items`, open `/verify-docs`, and click `Paste 1 item(s)`.
5. Verify search by typing the renamed stem into `input[aria-label="Search pooled files and directories"]`, confirming the row matches, then click `button[aria-label="Clear search"]`.
6. Select the item, click `Delete selected items`, switch to Trash via `nav[aria-label="Main Navigation"]`, confirm `[role="grid"][aria-label="Trash files"]` lists the item, restore it via `Restore selected items`, then trash again and run `Empty trash`.
7. Concrete side-effect proof:
   - `GET /api/items/stat` reflects each create, rename, move, restore, and purge.
   - `GET /api/debug/state` shows `serverCore.poolRevisions["1"]` incremented, `drive.outbox.drainActive === false`, and `drive.pendingDriveSync` counts (`total`, `pending`, `failed`, `exhausted`) all `0` (and `GET /api/sync/outbox` shows zero stuck rows).
   - `GET <urls.fakeDrive>/_control/state` shows matching file names, parents, and trashed/deleted state.
8. Save desktop (`1366x768`) and mobile (`390x844`) screenshots plus `/api/debug/state` JSON to `.agents/verification-evidence/<run-id>-01-crud/`.

## Gotchas

- `FileTable` virtualizes rows with TanStack Virtual. Do not assume off-screen rows exist in the DOM; scroll `[data-file-table-viewport="true"]` or filter with search first.
- In Files view when nothing is selected, touch/pen short taps navigate only folders and `..` (after the press-and-release animation), and `..` still navigates on short tap while selection is active. Short-tapping an unselected file row plays press feedback without downloading or selecting; use `button[aria-label="Download file"]`, checkboxes, or hold for `400ms` and release before drag starts to toggle selection. Once selection is active (or in Trash view), short-tapping any selectable row toggles selection immediately.
- Virtual folder creation and renames commit to SQLite first and queue `drive_outbox` mutations asynchronously. Poll `/api/debug/state` until `drive.outbox.drainActive === false` and `drive.pendingDriveSync.total === 0` (plus `GET /api/sync/outbox`) before inspecting Fake Drive state.
- `MoveConflictModal` (`[aria-label="Conflicting files"]` in `src/client/features/items/MoveConflictModal.tsx`) opens if a paste collides with an existing item name.
- Trashed rows use `aria-label="Select trashed file <name>"` rather than `Select file <name>`.
