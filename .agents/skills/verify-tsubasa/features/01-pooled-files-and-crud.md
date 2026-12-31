# 01 Pooled files and Trash

## Handles and entry points

| Area | Controls |
| --- | --- |
| Navigation | `Main Navigation`, `All files`, `Trash`, `Breadcrumb`. On mobile, use `Toggle navigation drawer` and `Close navigation drawer`. |
| Search | `Search pooled files and directories`, `Clear search` |
| Grids | `Files`, `Trash files`, `Select all files in current folder`, buttons starting with `Sort by` |
| Folders | `New folder`, `Select folder <name>`, `Open parent folder`, `Delete folder` |
| Files | `Select file <name>`, `Move to trash`, `Select trashed file <name>`, `Restore to original location`, `Delete permanently from Google Drive` |
| Selection | `Rename item`, `Cut selected items`, `Copy selected items`, `Paste <N> item(s)`, `Clear selection` |
| Bulk deletion | `Delete selected items`, `Restore selected items`, `Purge selected items`, `Empty trash` |
| Workspace errors | `[role="alert"]`, `Dismiss error` |

## Checks and side-effect proof

- Start with a known upload. Create `docs`, rename the file to `report.txt` and move it into `docs`. Search for the new name. Reload, open `docs` and compare the breadcrumb and row with `GET /api/items/stat?poolId=1&path=/docs/report.txt`.
- Copy the file into another folder. Verify distinct Drive IDs and matching bytes. Cut the original and paste it into the folder holding the copy to trigger `Conflicting files`. Use `Close dialog` to cancel the move.
- Trash one copy. Its catalog path should return `404` while the item remains in `Trash files`. Restore it and check its original parent. Purge a trashed copy and confirm Fake Drive no longer holds its ID.
- Compare `serverCore.poolRevisions` in `GET /api/debug/state` before and after the changes. The affected pool's revision should increase. After sync, check `GET /api/sync/outbox` for stuck `entries` and compare names, parents and trash state with Fake Drive.

## Gotchas

- The grid only mounts nearby rows. Scroll `[data-file-table-viewport="true"]` or search first. On desktop, double-click the folder row to open it.
- In `Files` with no selection, a short touch opens a folder but leaves a file unselected without downloading it. Hold a file for 400 ms and release before dragging to select it. With selection active or in Trash, tap another selectable row to toggle it.
