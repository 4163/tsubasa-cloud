# 03: Pools, accounts, and sync

## Sub-features

- Storage pool creation, switching, renaming, and deletion (`GET/POST /api/pools`, `PATCH/DELETE /api/pools/:id`, `POST /api/pools/reorder`).
- Importing OAuth credentials, authorizing accounts, and hydrating accounts (`POST /api/accounts/oauth/import`, `GET /api/accounts/auth-url/:id`, `GET /api/auth/callback`, `POST /api/accounts/hydrate/:id`).
- Triggering delta sync (`POST /api/sync/all`, `POST /api/sync/:id`, `POST /api/sync/:id/cold`) and inspecting external Drive discrepancies (`GET /api/sync/external-changes/:accountId`, `POST /api/sync/resolve/*`).
- Over-ceiling account rebalancing over streaming NDJSON (`POST /api/sync/rebalance/batch/stream`, `POST /api/pools/:id/rebalance`).
- Sidebar account search (`SidebarAccountSearch`), selection mode (`Select`/`Done`), bulk enable/disable (`POST /api/accounts/:id/enable`, `POST /api/accounts/:id/disable`), bulk empty-only pool moves (`POST /api/accounts/:id/pool`), and bulk account removal with receiver exclusion and credential-only preconditions (`POST /api/accounts/:id/evacuate/plan`, `POST /api/accounts/:id/evacuate`, `DELETE /api/accounts/:id`).
- Persisted `account_evacuate` job discovery, polling, and resume in the UI (`GET /api/jobs?kind=account_evacuate&status=running` and `GET /api/jobs?kind=account_evacuate&status=paused`, plus `GET /api/jobs/:id?itemsLimit=1` and `POST /api/jobs/:id/resume`).

## How to get to it (user POV)

1. Build `dist/` with `TSUBASA_DEBUG=1` (`TSUBASA_DEBUG=1 npm run build:web`, or PowerShell `$env:TSUBASA_DEBUG='1'; npm run build:web`) if driving `dist/` with `window.__tsubasaDebug` (Vite dev and `demo` builds enable it automatically).
2. Start an isolated stack with `node scripts/verify-env.mjs up --accounts 2` and run `node scripts/verify-env.mjs doctor --run <runDir>`.
3. Open `urls.server` in Playwright and wait for `[role="grid"]:not([aria-busy="true"])` and `window.__tsubasaDebug.getState().isIdle === true`.
4. Live ARIA handles verified against the refactored client:
   - Pool switcher section: `section[aria-label="Storage Pool Switcher"]` (`src/client/features/sidebar/SidebarPoolSection.tsx`).
   - Pool controls: `button[aria-label="Create new storage pool"]`, `[aria-label="Select active storage pool"]`, `button[aria-label="Rename storage pool"]`, `button[aria-label="Delete storage pool"]` (`src/client/features/sidebar/SidebarPoolSection.tsx`).
   - Sidebar drawer and account controls (`src/client/features/sidebar/Sidebar.tsx`): `Add account` button and its sibling `input[type="file"]`, mobile `button[aria-label="Close navigation drawer"]`, `Select`/`Done` toggle in the `Connected accounts` heading row, and inline `[role="alert"]` with `button[aria-label="Dismiss sidebar error"]`.
   - Account search: `input[aria-label="Find accounts"]` (placeholder `"Find accounts..."`) and `button[aria-label="Clear account search"]` (`src/client/features/sidebar/SidebarAccountSearch.tsx`).
   - Account card controls and badges (`src/client/features/sidebar/SidebarAccountCard.tsx`):
     - **Buttons:** `button[aria-label="Authorize account"]` (demo), `button[aria-label="Copy authorize link"]` (live), `button[aria-label="Fetch Drive changes for <displayName-or-id>"]` (switches to `Fetching Drive changes for <displayName-or-id>`), `button[aria-label="Filter files on <displayName-or-id>"]`, and `button[aria-label="Remove filter for <displayName-or-id>"]`.
     - **Selection checkbox:** `button[role="checkbox"][aria-label="Select <displayName-or-id>"]` with `aria-checked`.
     - **Evacuation pills:** running pills (`Evacuating...` or `Moving files <N>%`) and paused pill (`Evacuation paused`) with an inline `Resume` button outside selection mode.
   - Bulk account bar: `[role="region"][aria-label="Bulk account actions"]` with `[role="status"][aria-live="polite"]` count (`<N> selected` or `<N> selected (<M> hidden)`), `Select all` / `Deselect all`, `Move pool`, `Enable`, `Disable`, and `Remove` (`src/client/features/sidebar/BulkAccountBar.tsx`).
   - Bulk account modals and hidden-progress banner (`src/client/features/sidebar/BulkMovePoolModal.tsx`, `BulkRemoveAccountsModal.tsx`, `src/client/shell/App.tsx`):
     - **"Move accounts to pool" dialog:** `Destination pool` combobox, `ul[aria-label="Selected accounts"]`, and `Move <N> account(s)`.
     - **"Remove accounts" dialog:** `ul[aria-label="Selected accounts"]`, `Remove <N> account(s)`, `Hide progress`, `Stop after current`, `Retry failed`, and `Continue remaining`.
     - **Hidden-progress banner:** workspace `[role="status"]` banner with a `Show removals` button.
   - Sync trigger: `button[aria-label="Fetch Drive changes"]` (switches to `Fetching Drive changes` while running, `src/client/shell/ActionPortal.tsx`).
   - Discrepancy drawer account selector: `[aria-label="Select connected account"]` (`src/client/features/discrepancies/ExternalChangesDrawer.tsx`).
   - Rebalance progress modal lists and alerts: `[aria-label="Files to move"]`, `[aria-label="Files being moved"]`, `[role="alert"]` (`src/client/features/items/MoveFilesModal.tsx`).

## Driving it with Playwright

1. Pool CRUD: click `button[aria-label="Create new storage pool"]`, create a pool (e.g. `Archive`), switch to it via `[aria-label="Select active storage pool"]`, rename it via `button[aria-label="Rename storage pool"]`, then delete the empty pool via `button[aria-label="Delete storage pool"]` and confirm `GET /api/pools` returns to the expected pool count.
2. External Drive mutation and discrepancy resolution:
   - Mutate Fake Drive directly via `POST <urls.fakeDrive>/_control/mutate` (`action: "seed_file"` under the account's `rootFolderId` from `run.json` without Tsubasa `appProperties`, or rename/delete an existing file).
   - Click `button[aria-label="Fetch Drive changes"]` and wait for `GET /api/sync/external-changes/:accountId` or open `ExternalChangesDrawer`.
   - Select the mutated account in `[aria-label="Select connected account"]`, accept the unindexed file (or resolve the conflict), and wait for `window.__tsubasaDebug.getState().isIdle === true`.
3. Rebalance streaming check: trigger a batch rebalance (via UI `MoveFilesModal` or `POST /api/sync/rebalance/batch/stream` with `Accept-Encoding: gzip`) and confirm NDJSON progress events arrive cleanly and finish with a terminal event.
4. Sidebar account search and bulk account actions:
   - **Search:** Type into `input[aria-label="Find accounts"]` and confirm it filters sidebar account cards without changing `[role="grid"][aria-label="Files"]`.
   - **Selection:** Click `Select`, toggle accounts with `button[role="checkbox"][aria-label="Select <name>"]` or `Select all` in `[role="region"][aria-label="Bulk account actions"]`, and confirm `<N> selected (<M> hidden)` updates while searching.
   - **Enable / Disable:** Run `Disable` and `Enable` and confirm both keep the selection active.
   - **Move pool:** Confirm `Move pool` blocks populated accounts and moves empty accounts through `"Move accounts to pool"` via `POST /api/accounts/:id/pool`.
   - **Remove with no eligible receiver left:** With every selected account holding indexed files and no unselected eligible receiver, `"Remove accounts"` disables `Remove 0 accounts` and creates zero `account_evacuate` jobs. Empty accounts stay removable without receivers and return HTTP `200`.
   - **Remove with an eligible receiver left:** Select a populated account while an unselected eligible receiver has enough capacity to send `POST /api/accounts/:id/evacuate` with `removeAfter: true` and `excludeAccountIds` listing all selected accounts. The server returns HTTP `202` (`queued: true`, `jobId`). Selected accounts never appear in `transfer_job_items.target_account_id`, the UI supports `Hide progress` and `Show removals`, and the server removes credentials only after files move.
5. Concrete side-effect proof:
   - Accepted external files appear in `GET /api/files` and `GET /api/items/stat` and receive Tsubasa `appProperties` in `GET <urls.fakeDrive>/_control/state` with zero split-brain.
   - `GET /api/debug/state` shows `drive.outbox.drainActive === false`, `drive.pendingDriveSync` counts (`total`, `pending`, `failed`, `exhausted`) all `0`, and zero leaked `inFlightAccountReservations`.
   - `transfer_jobs` (`kind = 'account_evacuate'`) and `transfer_job_items` show evacuated files placed only on non-excluded active receivers, with `accounts` and `files` updated on completion.
   - Re-running `node scripts/verify-env.mjs doctor --run <runDir>` (after deleting any temporary extra pools, or passing `--expected-pools <n>`) passes.
6. Save screenshots of `ExternalChangesDrawer`, pool switcher, bulk account bar/modals, and `/api/debug/state` JSON under `.agents/verification-evidence/<run-id>-03-pools-sync/`.

## Gotchas

- `ExternalChangesDrawer` caches discrepancy scans for 30 seconds (`discrepancyCache`). Trigger a fresh scan or pass `refresh=1` when mutating Fake Drive immediately after an earlier scan.
- Deleting a pool fails with HTTP 409 (`POOL_NOT_EMPTY`) if it still has accounts, files, or folders, and deleting the last remaining standard pool fails (`LAST_POOL`).
- If you add an extra pool during verification and keep it, pass `--expected-pools <count>` to `doctor`, because `doctor` checks `/api/pools` length against `run.json`'s `expectedPoolCount`.
- `POST /api/accounts/:id/evacuate/plan` and `POST /api/accounts/:id/evacuate` return HTTP `400` if `targetAccountId` appears in `excludeAccountIds` or if `keepEnabled` is combined with removal. `POST /api/accounts/:id/evacuate` and `DELETE /api/accounts/:id` return HTTP `409` (`EVACUATION_IN_PROGRESS` with `jobId`) when a `pending` or `running` evacuation already exists; `/evacuate/plan` does not run that check.
- `DELETE /api/accounts/:id?credentialOnlyPoolId=<poolId>` rejects invalid `credentialOnlyPoolId` values with HTTP `400` and returns HTTP `409` (`CREDENTIAL_ONLY_PRECONDITION_FAILED`) if the unauthorized account is missing, moved pools, became authorized, or gained indexed files before deletion.
- Evacuation jobs poll every 2 seconds while the tab is visible and any evacuation job is active, using separate `status=running` and `status=paused` discovery requests and backing off up to 16 seconds on discovery errors (`src/client/hooks/useAccountOperationJobs.ts`).
- Sidebar live announcements wait until blocking `modal` or `drawer-sheet` dialogs close, and render outside `#mobile-sidebar-dialog` on mobile when the drawer is closed (`src/client/features/sidebar/Sidebar.tsx`).
