# 03: Pools, accounts, and sync

## Sub-features

- Storage pool creation, switching, renaming, and deletion (`GET/POST /api/pools`, `PATCH/DELETE /api/pools/:id`, `POST /api/pools/reorder`).
- Importing OAuth credentials, authorizing accounts, and hydrating accounts (`POST /api/accounts/oauth/import`, `GET /api/accounts/auth-url/:id`, `GET /api/auth/callback`, `POST /api/accounts/hydrate/:id`).
- Triggering delta sync (`POST /api/sync/all`, `POST /api/sync/:id`, `POST /api/sync/:id/cold`) and inspecting external Drive discrepancies (`GET /api/sync/external-changes/:accountId`, `POST /api/sync/resolve/*`).
- Over-ceiling account rebalancing over streaming NDJSON (`POST /api/sync/rebalance/batch/stream`, `POST /api/pools/:id/rebalance`).

## How to get to it (user POV)

1. Build `dist/` with `TSUBASA_DEBUG=1` (`TSUBASA_DEBUG=1 npm run build:web`, or PowerShell `$env:TSUBASA_DEBUG='1'; npm run build:web`) if driving `dist/` with `window.__tsubasaDebug` (Vite dev and `demo` builds enable it automatically).
2. Start an isolated stack with `node scripts/verify-env.mjs up --accounts 2` and run `node scripts/verify-env.mjs doctor --run <runDir>`.
3. Open `urls.server` in Playwright and wait for `[role="grid"]:not([aria-busy="true"])` and `window.__tsubasaDebug.getState().isIdle === true`.
4. Live ARIA handles verified against the refactored client:
   - Pool switcher section: `section[aria-label="Storage Pool Switcher"]` (`src/client/features/sidebar/SidebarPoolSection.tsx`).
   - Pool controls: `button[aria-label="Create new storage pool"]`, `[aria-label="Select active storage pool"]`, `button[aria-label="Rename storage pool"]`, `button[aria-label="Delete storage pool"]` (`src/client/features/sidebar/SidebarPoolSection.tsx`).
   - Account import trigger: `Add account` button and its sibling `input[type="file"]` inside `Sidebar` (`src/client/features/sidebar/Sidebar.tsx`).
   - Unauthorized account actions: `button[aria-label="Authorize account"]` and `button[aria-label="Copy authorize link"]` (`src/client/features/sidebar/SidebarAccountCard.tsx`).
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
4. Concrete side-effect proof:
   - Accepted external files appear in `GET /api/files` and `GET /api/items/stat` and receive Tsubasa `appProperties` in `GET <urls.fakeDrive>/_control/state` with zero split-brain.
   - `GET /api/debug/state` shows `drive.outbox.drainActive === false`, `drive.pendingDriveSync` counts (`total`, `pending`, `failed`, `exhausted`) all `0`, and zero leaked `inFlightAccountReservations`.
   - Re-running `node scripts/verify-env.mjs doctor --run <runDir>` (after deleting any temporary extra pools, or passing `--expected-pools <n>`) passes.
5. Save screenshots of `ExternalChangesDrawer`, pool switcher, and `/api/debug/state` JSON under `.agents/verification-evidence/<run-id>-03-pools-sync/`.

## Gotchas

- `ExternalChangesDrawer` caches discrepancy scans for 30 seconds (`discrepancyCache`). Trigger a fresh scan or pass `refresh=1` when mutating Fake Drive immediately after an earlier scan.
- Deleting a pool fails with HTTP 409 (`POOL_NOT_EMPTY`) if it still has accounts, files, or folders, and deleting the last remaining standard pool fails (`LAST_POOL`).
- If you add an extra pool during verification and keep it, pass `--expected-pools <count>` to `doctor`, because `doctor` checks `/api/pools` length against `run.json`'s `expectedPoolCount`.
