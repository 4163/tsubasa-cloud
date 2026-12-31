# Tsubasa~ Cloud technical roadmap

## 1. Architecture overview

Tsubasa is a local file manager that pools personal Google Drive accounts behind a local SQLite WAL index (`data/tsubasa.db`). Each pool mirrors its folder structure on Google Drive, files stay intact on single accounts, and navigation, listings, and search hit indexed SQLite tables without calling Drive. One Desktop app OAuth client (`installed`) can authorize multiple accounts across pools using loopback redirects without pre-registered redirect URIs. See [README.md](../README.md#stack) for the technology stack.

The `tsubasa` CLI routes to a running server over HTTP or falls back to in-process Hono, guarding standalone writes and migrations with `data/tsubasa.writer.lock`. `db backup` reads SQLite directly without taking the lock, and `ext` spawns subprocesses that call back through `tsubasa` (see [src/cli/README.md](../src/cli/README.md) and [extensions/README.md](../extensions/README.md)).

```mermaid
graph TD
    UI["Vite + React + StyleX (Virtualized DOM)"]
    Ext["Subprocess Extensions"]
    CLI["tsubasa CLI (HTTP or --local)"]
    RPC["Hono RPC Client (Type-Safe)"]
    Hono["Hono App (@hono/node-server / in-process)"]
    Cache[("SQLite WAL Index (Drizzle ORM)")]
    Engine["Storage Placement Engine (Folder-Cohesion Best-Fit)"]
    Stream["Streaming Transfers"]
    Sync["Outbox, Delta Sync & Discrepancy Detector"]

    subgraph Google Accounts Pool
        Acc1["Account 1 (_Tsubasa~ Pool N/)"]
        Acc2["Account 2 (_Tsubasa~ Pool N/)"]
        AccN["Account N (_Tsubasa~ Pool N/)"]
    end

    UI --> RPC
    RPC --> Hono
    Ext -->|tsubasa CLI / export| CLI
    CLI -->|HTTP or in-process app.fetch| Hono
    CLI -.->|read-only db backup| Cache
    Hono <--> Cache
    Hono --> Engine
    Hono --> Stream
    Hono <--> Sync
    Sync <-->|changes.list & outbox| Acc1
    Sync <-->|changes.list & outbox| Acc2
    Sync <-->|changes.list & outbox| AccN
    Stream <-->|Resumable HTTP Stream| Acc1
    Stream <-->|Resumable HTTP Stream| Acc2
    Stream <-->|Resumable HTTP Stream| AccN
```

## 2. Storage, transfers, and recovery

### 2.1 Pools, headroom, and safety reserve

- **Multi-pool and Share Pool.** Standard pools mirror under `_Tsubasa~ Pool <N>` per account. The Share Pool uses reserved ID `1_000_000` and `_Tsubasa~ Pool share`, rejects direct writes with HTTP `403`, and records public batch folders in `share_links`.
- **Hard limits.** `src/shared/storageLimits.ts` enforces binary thresholds (`1024`-based) while UI and CLI copy displays short `MB`/`GB` labels: `512 MiB` (`SAFETY_BUFFER_BYTES`, labeled `512 MB`) stays reserved per 15 GiB account for Gmail, Photos, and Drive quota reporting lag, leaving a deterministic `14.5 GiB` usable ceiling and single-file upload limit (`MAX_SINGLE_FILE_BYTES`, labeled `14.5 GB`).
- **Headroom formula.** $\text{Headroom}_i = \max(0, \text{limit}_i - 512\text{ MiB} - \text{usage}_i)$
- **System storage.** Files under `/.tsubasa` count in account and pool metrics.
- **Non-Tsubasa storage.** Sidebar cards show `(X GB already used in Drive)` when `quotaUsedBytes - tsubasaUsedBytes` exceeds `10 MiB`, because `quotaUsedBytes` stores Google's full `storageQuota.usage` while `tsubasaUsedBytes` sums only active (`is_trashed = 0`) SQLite `files` rows in the current pool. Triage with `usage`, `usageInDrive`, and `usageInDriveTrash` from `drive.about.get`, or [one.google.com/storage](https://one.google.com/storage):

| Surface | What consumes quota outside active Tsubasa files |
|---|---|
| **Tsubasa exclusions** | Soft-trashed files until purged, unindexed external files, rejected `overCeiling` files, and leftovers in another `_Tsubasa~ Pool` folder on the same account. |
| **Google Drive** | Owned files by size at [drive.google.com/drive/quota](https://drive.google.com/drive/quota) (including post-June-2021 Docs/Sheets/Slides/Forms/Drawings/Vids), desktop backups at [drive.google.com/drive/computers](https://drive.google.com/drive/computers), orphaned files (`is:unorganized owner:me`), Drive Trash, device/WhatsApp backups at [drive.google.com/drive/backups](https://drive.google.com/drive/backups), hidden app data in Drive settings, and kept binary revisions. Files owned by others in "Shared with me" do not count. |
| **Gmail** | Messages and attachments across Inbox, Sent, Drafts, Spam, and Trash until purged (`in:anywhere has:attachment` or `in:anywhere larger:5M`). Drive links in emails do not double-count. |
| **Photos & Recorder** | Original quality and post-June-2021 Storage Saver items at [photos.google.com/quotamanagement](https://photos.google.com/quotamanagement), [photos.google.com/unsupportedvideos](https://photos.google.com/unsupportedvideos), backed-up Locked Folder items, Photos Trash, and [recorder.google.com](https://recorder.google.com). |
| **Reporting lag** | `storageQuota.usage` updates can take up to 72 hours after bulk permanent deletions. |

### 2.2 Folder-cohesion best-fit placement

```mermaid
flowchart TD
    Upload["Upload File or Folder"] --> SizeCheck{"File > 14.5 GiB?"}
    SizeCheck -- Yes --> Reject["Reject: Exceeds 14.5 GiB single-file ceiling"]
    SizeCheck -- No --> HasParent{"Eligible account with folder affinity?"}
    HasParent -- Yes --> PlaceAffinity["Place on sibling/ancestor account (folder affinity)"]
    HasParent -- No --> BatchCheck{"Multi-file folder upload?"}
    BatchCheck -- Yes --> BottomUp["Size branches bottom-up; best-fit whole branches; split at subfolder level only when needed"]
    BatchCheck -- No --> SingleBestFit["Best-fit across eligible accounts: min(Headroom - FileSize)"]
    BottomUp --> Mirror["Mirror path in _Tsubasa~ Pool N/"]
    SingleBestFit --> Mirror
    PlaceAffinity --> Mirror
```

- **Eligibility and folder affinity.** An account is eligible only when it is not over ceiling and has both enough headroom and remaining 24-hour transfer budget. Folder affinity checks the target directory and its ancestors using active files before falling back to best-fit.
- **Branch sizing and fallback.** Folder uploads size subtrees bottom-up and place whole branches by best-fit before splitting at subfolder boundaries. External Drive imports pack branch-first with Best-Fit Decreasing (BFD) fallback and gate transfers on pre-transfer packability with typed failure reasons (`INSUFFICIENT_STORAGE`, `DAILY_TRANSFER_CAP`, `TARGET_UNAVAILABLE`).
- **In-flight reservations.** Active uploads, copies, rebalances, and jobs reserve headroom and 24-hour transfer quota in memory before transfer and release them on finish, cancel, or failure. Chunked uploads deduct logged bytes to avoid double-counting, and resumed copies hold disk-only reservations until live Drive quota refreshes.

### 2.3 Transfers and persisted jobs

- **Daily upload cap.** Google publishes a 750 GB daily upload and server-side copy cap per account; Tsubasa enforces a `750 GiB` rolling 24-hour threshold (`DAILY_UPLOAD_LIMIT_BYTES`) tracked in `transfer_logs`.
- **Upload paths.** Files up to `5 MiB` use verified single-shot multipart uploads with MD5 check before SQLite commit (`POST /api/files/upload`). Larger UI and CLI uploads use persisted `256 KiB`-aligned chunked resumable sessions (`8 MiB` default chunk, `32 MiB` aggregate in-flight cap) with MD5 verification (`POST /api/transfers/upload`, `PUT /api/transfers/:jobId/chunk`). Downloads stream with HTTP `Range` support.
- **Persisted jobs.** `upload`, `import_drive`, `cross_pool_move`, and `account_evacuate` jobs store state in `transfer_jobs`, `transfer_job_items`, and `transfer_job_shares`. `import_drive` uses loopback PKCE source OAuth with identity pinning, persists pending share grants, bounds scan/copy concurrency across distinct target accounts, quiesces active jobs on server shutdown, and pauses with `DAILY_TRANSFER_CAP` if eligible accounts hit the `750 GiB` cap.
- **Startup and resume recovery.** On startup, any `running` job pauses with `SERVER_RESTART_RECOVERY` and reconciles live quota against recovery floors. Startup recovery attempts to revoke outstanding temporary shares and copy permissions, recording warnings when cleanup fails. Paused uploads resume via `GET /api/transfers/:jobId/probe` (checking local size and `mtimeMs`, re-acquiring reservations, and syncing Drive's `308` offset or restarting expired `404`/`410` sessions); copy and import items reset to `pending` and reuse verified remote copies on `tsubasa job resume`.

### 2.4 Sync, outbox, and discrepancy handling

- **Outbox and delta sync.** Virtual folder renames, moves, and soft-trashes commit to SQLite first while `drive_outbox` pushes Drive updates asynchronously. A dead outbox row blocks later operations on the same file or folder until retried or dropped. After hydration, delta sync uses `drive.changes.list` with stored page tokens and `drive_folder_paths` (recording Drive folder IDs and case-sensitive paths per account and root so removals apply after restart).
- **Soft delete and purge.** Deleting marks files trashed in SQLite and enqueues `trashed: true` in `drive_outbox`. Quota reclaims only on permanent purge (`DELETE /api/trash/empty` or single-file purge).
- **Discrepancies and conflict guards.** The discrepancy scanner classifies five states: `overCeiling`, `conflicts`, `unindexed`, `modified`, and `missingRemote`. Conflict resolution revalidates live Drive metadata, checksums, and fresh parent paths before trashing duplicates, blocks exact-match trashing on hashless or Google Workspace files, returns HTTP `409` on stale Trash requests, promotes accepted conflict targets to indexed, and pauses outbox retries while conflict locks are held.
- **Over-ceiling files.** Cold sync and delta sync skip files over `14.5 GiB` inside `_Tsubasa~ Pool <N>` without indexing or throwing; explicit accept and conflict resolution reject them with `FileExceedsCeilingError`. Resolve them with **Move to root** (`POST /api/sync/resolve/move-to-root`), which moves the file to `My Drive` root with zero extra bytes, clears its Tsubasa `appProperties`, and removes any SQLite row.

### 2.5 Cold recovery

Every managed file stores Drive `appProperties`:

```json
{
  "tsubasa_managed": "true",
  "tsubasa_virtual_id": "c4b9-...",
  "tsubasa_checksum": "<optional-md5-hex>"
}
```

`tsubasa_checksum` is optional (accepted external files omit it); cold recovery falls back to Drive's `md5Checksum`, `sha256Checksum`, or `null`. Virtual paths derive from the mirrored Drive folder tree and file names. On a new machine, import OAuth credentials via the sidebar, `.oauths/`, or `tsubasa auth add`, then run cold sync to rebuild `data/tsubasa.db` from Drive folders and `appProperties`.

## 3. Static site and live demo

The public site ([tsubasa.moe.page](https://tsubasa.moe.page)) lives on the standalone orphan `site` branch (mounted locally at `site/`, gitignored on `main`) and embeds the client compiled in browser-only demo mode (`src/client/demo/` intercepts Hono RPC calls in-browser with zero backend requests, while standard web and Electron builds strip all demo modules via `vite.config.ts`). See [site/README.md](https://github.com/4163/tsubasa-cloud/blob/site/README.md) for site scripts, demo sync, ready-gate, and cross-frame theme-sync contracts.

## 4. Mobile browser access

Mobile browsers share the running desktop server and SQLite index over session-only LAN access rather than shipping a separate mobile app.

- **Dual-listener networking and sessions.** Primary traffic stays on `127.0.0.1` for Electron and the CLI. Turning LAN on starts a second plain HTTP listener on its own port. LAN state, single-use 8-digit pairing codes (displayed as `XXXX-XXXX`), and server-side mobile sessions live in memory only and reset when the server stops; paired browsers hold an `HttpOnly` cookie for up to 24 hours.
- **Control route and dev bundle.** Loopback `/lan` renders `LanAccessModal` over `GhostWorkspaceBackdrop` before `TabLockGate`, claiming no workspace lease. Development serves mobile browsers from a one-shot Vite build in `.build/lan-web` via `npm run dev:lan` (separate from `dist/`).
- **Lease priority and limits.** Server-verified instance leases enforce `electron > desktop-web > mobile` priority. Closing desktop tabs or hiding Electron to the tray releases the desktop lease for mobile, and reopening Electron reclaims it; handoff pauses resumable uploads and aborts direct uploads. Interactive Google OAuth runs on desktop only, while mobile browsers can import pre-authorized credential JSON files.

## 5. Open roadmap

Remaining extension and export items:

- [ ] Add a thin client/server UI viewer hook so extensions can intercept file clicks in `src/client/`.
- [ ] Optionally add a web/UI entry field to `extensions/<name>/manifest.json` for serving extension bundles directly in the UI.
- [ ] Add `accounts.rootFolderId` to `standard` and `full` `tsubasa export` account records if extensions need account root Drive folder IDs.
