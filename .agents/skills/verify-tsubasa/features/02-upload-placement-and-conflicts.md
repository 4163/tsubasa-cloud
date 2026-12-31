# 02 Upload placement and conflicts

## Handles and entry points

| Area | Controls |
| --- | --- |
| File chooser | Listen for Playwright's `filechooser` event before clicking `Upload file` or `Upload folder`. |
| Staging | In the `Upload files` dialog, look for `Upload & allocation`, `Select target drive for /report.txt` and `Start upload`. |
| Conflicts | Under `Apply conflict action to all conflicting files`, choose `Skip all`, `Replace all` or `Keep both`. |
| Queue | In `Transfer activity`, use `Pause upload`, `Resume upload` or `Cancel upload`. `[data-transfer-open="upload"]` reopens `Upload queue`. |

## Checks and side-effect proof

- Stage known bytes on the second account. Drop a folder onto the open drawer. Check that the original drive choice survives and a repeat drop keeps the original entries.
- Close the drawer during a slow folder drop, then switch pools. No late files should appear in the new draft.
- Upload another file at the same path with different bytes. Check the chosen conflict action against the catalog. For `Keep both`, verify both names and hashes.
- Pause a file larger than one chunk, reopen the queue, stage another file with `Add to queue` and resume. Verify both payloads after the queue settles.
- Compare `item.accountId`, `item.sizeBytes` and `item.hash` from `GET /api/items/stat?poolId=1&path=/report.txt` with the intended account, bytes and Fake Drive `md5Checksum`. Check `transfer_logs.byte_count` for that account's uploads in the isolated database.
- After completion or cancellation, check `serverCore.inFlightAccountReservations` in `GET /api/debug/state` for `{}` and rerun `doctor`.
- Stage a file over 14.5 GiB. Expect a ceiling rejection before transfer, with no catalog row or uploaded bytes.

## Gotchas

- Include the leading slash in the target drive label. The UI displays the binary ceiling as `14.5 GB`.
- Watch responses with `page.waitForResponse`. Uploads up to 5 MiB use XHR at `POST /api/files/upload`. Larger uploads start with `POST /api/transfers/upload` via `fetch`, then send chunks by XHR.
