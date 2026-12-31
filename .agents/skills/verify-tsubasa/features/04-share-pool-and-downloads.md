# 04 Share Pool and downloads

## Handles and entry points

Put two known files on `verify-1` and leave `verify-2` empty for the Share Pool.

| Area | Controls |
| --- | --- |
| File or folder row | `Share file <name>`, `Share folder <name>`, `Download file`, `Download folder <name>` |
| Selection | `Share selected items`, `Download selected items` |
| Share dialog | `Select empty drives for Share Pool` listbox, `Auto-select`, `Share`, `Share link for <email>` |
| Share Pool | `Select active storage pool`, `Copy share link for <name>` on a batch folder, `Clear share pool` |

## Checks and side-effect proof

- Share a file with the empty account. Save the displayed URL, reload and compare it with the `links` array from `GET /api/share/links` and `share_links.web_view_link` in SQLite. Check the batch folder's `anyone` permission with role `reader` in Fake Drive.
- Send a valid `POST /api/folders` targeting the Share Pool. Expect `403`.
- Clear the pool and check `GET /api/share/links` for `{"links":[]}`. Wait for the outbox to drain and confirm the public batch folder disappeared while the source files remain.
- Listen for Playwright's `download` event before clicking the download control. Compare a single file byte for byte. For a nonempty file, request a valid byte range from `GET /api/files/:id/download` and check `206` and `Content-Range`.
- For a folder or multiple items, follow `POST /api/items/download` through `GET /api/items/download/:ticket`. Check entry paths and extracted bytes with a ZIP64-capable reader. Recompute each file's CRC32 and compare it with the archive entry.

## Gotchas

- The Share Pool uses `SHARE_POOL_RESERVE_ID` = `1000000` and slug `share`. Filling both accounts can leave the drive picker empty.
- Binary downloads bypass `compress()` even with `Accept-Encoding: gzip`. Compare `Content-Length` with the bytes received. A successful ticket request only confirms that the server issued a ticket.
