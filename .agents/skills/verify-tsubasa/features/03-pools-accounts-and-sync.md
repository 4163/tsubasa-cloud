# 03 Pools, accounts and sync

## Handles and entry points

| Area | Controls |
| --- | --- |
| `Storage Pool Switcher` | `Create new storage pool`, `Select active storage pool`, `Rename storage pool`, `Delete storage pool` |
| Credentials | On desktop, use `Add account` to open the file chooser and `Copy authorize link` for live OAuth. The demo uses `Authorize account`. |
| Selection | `Filter accounts by Tsubasa files` cycles through `All`, `With files`, `Empty`. Use `Find accounts`, `Select`, `Select <name>` checkboxes, `Bulk account actions`, `Done`. |
| Sync | `Fetch Drive changes` starts sync. The account's `Changes` button opens `External modifications` with `Select connected account` and `Rescan`. |
| Rebalance | Select two files on one account. Click the account button titled `Move selected files to another account`, select `Target storage account` and choose `Move files`. |

## Checks and side-effect proof

- Create, switch to, rename and delete an empty pool. Compare `GET /api/pools` with the switcher.
- Import a Fake Drive credential through the chooser. Watch `POST /api/accounts/oauth/import` and check that authorization survives reload after the OAuth callback.
- Filter after selecting accounts. Check the hidden count and unchanged file grid. `Move pool` in the sidebar only moves empty accounts.
- Remove populated accounts with one eligible receiver outside the selection. Hide progress and reopen it with `Show removals`. Only unselected accounts should receive files. Source credentials must survive until the move succeeds. With no receiver, removal must stay blocked.
- Watch `POST /api/sync/rebalance/batch/stream` for incremental NDJSON. Expect `file_done` before `complete` on a successful move. Check each file's new `account_id` in `files`.

### Conflicting copies

Before opening the workspace, send this body twice to `POST /_control/mutate` on Fake Drive. Use the same manifest account and parent both times.

```json
{"action":"seed_file","account":"verify-1","name":"same.txt","content":"same","parents":["root_verify-1"]}
```

- Open `Changes`. Compare the timestamps and Drive links for `Kept` and `Extra`. Accept the kept copy and check that it becomes `In pool`. Match its catalog ID to Fake Drive's `appProperties.tsubasa_virtual_id`. `Trash duplicate` should trash only the extra Drive ID.
- Repeat with a fresh pair. Rename the kept copy in Fake Drive after scanning, then try `Trash duplicate` without rescanning. Expect `POST /api/sync/resolve/conflict` to return `409`, the drawer to refresh and both Drive IDs to survive.

## Gotchas

- Use `Rescan` to bypass cached results after a deliberate mutation, except when testing a stale action.
- Files without checksums and Google Workspace documents must never qualify as identical copies.
