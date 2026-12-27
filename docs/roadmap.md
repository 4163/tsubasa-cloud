# Tsubasa~ Cloud technical roadmap

## 1. Architecture overview

Tsubasa is a local file manager that combines personal Google Drive accounts into storage pools backed by a local SQLite WAL index (`data/tsubasa.db`). Each pool syncs its folder structure with Google Drive, files stay intact on single accounts, and all navigation, search, and directory queries hit indexed local tables. One Desktop app OAuth client (`installed`) can authorize multiple accounts across pools using loopback redirects without pre-registered redirect URIs. See [README.md](../README.md#stack) for the full technology stack.

The `tsubasa` CLI routes to a running server over HTTP or falls back to in-process Hono, using `data/tsubasa.writer.lock` for standalone writes and migrations. `db backup` reads SQLite directly, and `ext` runs subprocesses that call back through `tsubasa` (see [src/cli/README.md](../src/cli/README.md)).

```mermaid
graph TD
    UI["Vite + React + StyleX (Virtualized DOM)"]
    Ext["Subprocess Extensions"]
    CLI["tsubasa CLI (HTTP or --local)"]
    RPC["Hono RPC Client (Type-Safe)"]
    Hono["Hono App (@hono/node-server / in-process)"]
    Cache[("SQLite WAL Index (Drizzle ORM)")]
    Engine["Storage Placement Engine (Folder-Cohesion Best-Fit)"]
    Stream["Zero-Copy Streaming Pipeline"]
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

## 2. Performance directives

1. **Local-first reads.** Navigation, listings, and searches query indexed SQLite tables in under 2 ms without hitting Google Drive.
2. **Zero-copy streaming.** Uploads and downloads stream through Hono without buffering whole files in memory or local disk, staying under 50 MB RAM on 14 GB transfers.
3. **SQLite-first virtual writes.** Folder renames, moves, and soft-trashes commit locally right away. `drive_outbox` pushes Drive updates and `appProperties` asynchronously. A dead entry blocks later operations on the same files or folders until you retry or drop it.
4. **Incremental delta sync.** After hydration, sync uses `drive.changes.list` with stored page tokens. SQLite records Drive folder IDs and their case-sensitive paths per account and root so sync can apply removals after a restart.
5. **Constant-time DOM rendering.** TanStack Virtual keeps DOM node counts flat regardless of folder size.

## 3. Storage, transfers, and recovery

### 3.1 Pools, headroom, and safety reserve

- **Multi-pool and Share Pool.** Standard pools mirror under `_Tsubasa~ Pool <N>` per account. The Share Pool uses reserved ID `1_000_000` and `_Tsubasa~ Pool share`, rejects direct uploads, and records public batch folders in `share_links`.
- **Per-account ceiling.** 14.5 GB usable on a 15 GB account. Subtracting 512 MiB from 15 GiB lands on 14.5 GiB exactly, giving clean half-GB increments for bulk planning with no binary rounding drift.
- **Safety reserve.** 512 MB, or 3.3% of a 15 GiB account, stays reserved per account for Gmail, Google Photos, and Drive quota reporting lag. Both the reserve and single-file cap are fixed constants so cold recovery and `overCeiling` validation stay deterministic across machines.
- **Formula.** $\text{Headroom}_i = \max(0, \text{limit}_i - 512\text{ MB} - \text{usage}_i)$
- **System storage.** Snapshots, manifests, and mirrors under `/.tsubasa` are counted in account and pool metrics.
- **Non-Tsubasa storage.** Sidebar cards show `(X GB already used in Drive)` when `quotaUsedBytes - tsubasaUsedBytes` exceeds 10 MiB. `quotaUsedBytes` stores Google's full `storageQuota.usage`, while `tsubasaUsedBytes` sums only active (`is_trashed = 0`) SQLite `files` rows in the account's current pool. Triage with `usage`, `usageInDrive`, and `usageInDriveTrash` from `drive.about.get`, or [one.google.com/storage](https://one.google.com/storage):
  - **Tsubasa exclusions.** Soft-trashed Tsubasa files until purged, unindexed external files, rejected `overCeiling` files, and leftovers in another `_Tsubasa~ Pool` folder on the same account count here.
  - **Google Drive.** Check [drive.google.com/drive/quota](https://drive.google.com/drive/quota) for owned files by size including post-June-2021 Docs, Sheets, Slides, Forms, Drawings, and Vids, [drive.google.com/drive/computers](https://drive.google.com/drive/computers) for Drive for desktop backups, and `is:unorganized owner:me` for orphaned files left after another owner removed their parent folder. Also check Drive Trash, [drive.google.com/drive/backups](https://drive.google.com/drive/backups) for Android or WhatsApp backups, Manage apps in Drive settings for hidden app data, and binary file revisions including "Keep forever" versions. Files in "Shared with me" owned by others do not count.
  - **Gmail.** Messages and attachments across Inbox, Sent, Drafts including inline images, Spam, and Trash count until purged. Search `in:anywhere has:attachment` or `in:anywhere larger:5M` so Spam and Trash are included. Drive links inserted into emails do not double-count.
  - **Photos and Recorder.** Check [photos.google.com/quotamanagement](https://photos.google.com/quotamanagement) for Original quality and post-June-2021 Storage Saver items, [photos.google.com/unsupportedvideos](https://photos.google.com/unsupportedvideos), backed-up Locked Folder items, Photos Trash, and [recorder.google.com](https://recorder.google.com) backups.
  - **Reporting lag.** `storageQuota.usage` settles in seconds to minutes after small purges, and up to 24 to 72 hours after bulk permanent deletions.

### 3.2 Folder-cohesion best-fit placement

```mermaid
flowchart TD
    Upload["Upload File or Folder"] --> SizeCheck{"File > 14.5 GB?"}
    SizeCheck -- Yes --> Reject["Reject: Exceeds 14.5 GB single-file ceiling"]
    SizeCheck -- No --> HasParent{"Parent folder exists on account with headroom?"}
    HasParent -- Yes --> PlaceAffinity["Place on sibling account (folder affinity)"]
    HasParent -- No --> BatchCheck{"Multi-file folder upload?"}
    BatchCheck -- Yes --> BottomUp["Size branches bottom-up; best-fit whole branches; split at subfolder level only when needed"]
    BatchCheck -- No --> SingleBestFit["Best-fit across accounts: min(Headroom - FileSize)"]
    BottomUp --> Mirror["Mirror path in _Tsubasa~ Pool N/"]
    SingleBestFit --> Mirror
    PlaceAffinity --> Mirror
```

1. **Single-file limit.** Any file over 14.5 GB fails validation immediately.
2. **Folder affinity.** If the parent directory already has files on an account with enough headroom and daily transfer quota, new files land on that account.
3. **Bottom-up branch sizing.** Folder uploads sum subtree sizes bottom-up, placing whole subfolders by best-fit and splitting at subfolder boundaries only when a branch exceeds single-account headroom.
4. **Physical mirroring.** Directories mirror inside each account's `_Tsubasa~ Pool <N>` folder, or `_Tsubasa~ Pool share` for the Share Pool.
5. **In-flight reservations.** Active uploads, copies, rebalances, and jobs reserve headroom and 24-hour transfer quota in memory before transfer and release them on finish, cancel, or failure. Chunked uploads deduct logged bytes to avoid double-counting, and resumed copies hold disk-only reservations until live Drive quota refreshes.

### 3.3 Transfers and persisted jobs

- **Daily upload cap.** Google enforces a 750 GB rolling 24-hour upload limit per account, tracked in `transfer_logs` and shown per account in the sidebar and CLI.
- **Upload paths.** Files up to 5 MiB use a verified single-shot multipart path with MD5 check before SQLite commit (`POST /api/files/upload`). Larger UI and CLI uploads use persisted chunked resumable sessions with MD5 verification and a `32 MiB` aggregate chunk cap (`POST /api/transfers/upload`, `PUT /api/transfers/:jobId/chunk`).
- **Downloads.** Downloads stream with HTTP `Range` support. The CLI adds `.part` resume and hash verification.
- **Persisted transfer jobs.** `upload`, `import_drive`, `cross_pool_move`, and `account_evacuate` jobs store state in `transfer_jobs`, `transfer_job_items`, and `transfer_job_shares`. `import_drive` pauses with `DAILY_TRANSFER_CAP` if all eligible accounts hit the 750 GB cap.
- **Startup and resume recovery.** On server startup, any `running` job pauses with `SERVER_RESTART_RECOVERY` and unrevoked temporary shares or copy permissions are revoked. Paused uploads resume via `GET /api/transfers/:jobId/probe` (checking local size and `mtimeMs`, re-acquiring reservations, and syncing Drive's `308` offset or restarting expired `404`/`410` sessions); copy and import items reset to `pending` and reuse verified remote copies on `tsubasa job resume`.

### 3.4 Lifecycle and discrepancy handling

- **Soft delete and purge.** Deleting marks files trashed in SQLite and enqueues `trashed: true` in `drive_outbox`. Quota reclaims only on permanent purge (`DELETE /api/trash/empty` or single-file purge).
- **External changes.** The discrepancy scanner classifies five states: `overCeiling`, `conflicts`, `unindexed`, `modified`, and `missingRemote`. You can accept valid changes, resolve path conflicts, rebuild via cold sync, or rebalance over-ceiling accounts via cloud-to-cloud copy (`drive.files.copy`).
- **Over-ceiling files.** The discrepancy scanner flags files over 14.5 GB inside `_Tsubasa~ Pool <N>` under `overCeiling`. Cold sync and delta sync skip them without indexing or throwing, while explicit acceptance and conflict resolution reject them with `FileExceedsCeilingError`. Resolve them with **Move to root** (`POST /api/sync/resolve/move-to-root`), which moves the file to `My Drive` root with zero extra bytes, clears its Tsubasa `appProperties`, and removes any SQLite row.

### 3.5 Cold recovery

Every managed file stores Drive `appProperties`:

```json
{
  "tsubasa_managed": "true",
  "tsubasa_virtual_id": "c4b9-...",
  "tsubasa_checksum": "<md5-hex>"
}
```

Virtual paths derive from the mirrored Drive folder tree and file names. On a new machine, import Desktop OAuth JSON or `.env` credentials via the sidebar, `.oauths/`, or `tsubasa auth add`, then run a cold sync to rebuild `data/tsubasa.db` from Drive folders and `appProperties`.

## 4. Static site and live demo

The public site ([tsubasa.moe.page](https://tsubasa.moe.page)) lives on the standalone orphan `site` branch, mounted locally at `site/` (gitignored on `main`), and builds two static pages: `/` (`HomePage`) and `/data-policy` (`DataPolicyPage`). See [site/README.md](https://github.com/4163/tsubasa-cloud/blob/site/README.md) for site scripts, layout, and host contracts.

- **Client-only demo runtime (`src/client/demo/`).** `npm run build:demo` compiles the main React client (`vite build --mode demo`, `base: './'`) into `dist/demo/`. `createDemoFetch()` intercepts Hono RPC calls in-browser with zero network requests and stores metadata-only state in IndexedDB (`tsubasa-demo-v1`), never saving real file bytes.
- **Build isolation.** Standard desktop and localhost builds (`npm run build:web`) strip demo modules via `stripDemoModulePlugin()` in `vite.config.ts`. Demo builds rewrite theme storage to `tsubasa-demo-theme-choice` and show `DemoWorkspaceBackdrop` while IndexedDB initializes or resets.
- **Responsive demo frame.** `DemoWindow` embeds `public/demo/index.html` in a `16:9` frame up to `1280px` wide (`min-height: 640px`) on desktop, switching to a full-width `540px` frame at `<= 768px`. It masks host grain (`.grain-masked-none`) to avoid double-graining and pins `color-scheme: light dark` on the iframe so `/demo/` `'auto'` mode follows OS `prefers-color-scheme`.
- **Ready gate and theme sync.** A themed `[data-demo-cover]` overlay covers the iframe until `DemoReadyGate` posts `tsubasa:demo-ready`, with a `250 ms` fallback timer starting on iframe `onLoad` or when a queued theme sync awaits ack. Home toggles send `tsubasa:site-theme-sync` to the iframe and update all demo tabs. Data Policy sets an iframe override. Opening Home or returning to its tab shares that choice with standalone demos. A direct demo choice clears the override and leaves the site theme unchanged. Pre-ready updates queue until `tsubasa:demo-ready`, resend `tsubasa:site-theme-sync`, and hold `[data-demo-cover]` until matching `tsubasa:site-theme-applied` or the `250 ms` fallback fires.
- **Static sync and deployment.** `npm run sync:demo` (`scripts/sync-demo.mjs`) builds `dist/demo/` and mirrors it into `site/public/demo/`, committed on `site` so static hosts deploy without checking out `main`. `VITE_SITE_ORIGIN` rewrites canonical links, `robots.txt`, `sitemap.xml`, and asset base paths at build time.

## 5. Mobile browser access

A mobile Electron port is YAGNI. Mobile browsers use the running desktop host through session-only LAN access and pairing, sharing one server and SQLite index.

- **Dual-listener networking and sessions.** Primary traffic stays on `127.0.0.1` for Electron and the CLI. Turning LAN on adds a second plain HTTP listener on its own port. LAN state, single-use pairing codes, and server-side mobile sessions stay in memory only and reset when the server stops, while paired mobile browsers hold an `HttpOnly` cookie for up to 24 hours.
- **Control route and desktop window.** Loopback `/lan` renders `LanAccessModal` over `GhostWorkspaceBackdrop` before `TabLockGate`, claiming no workspace lease. The tray opens or focuses a dedicated secondary `/lan` window, and closing that window leaves LAN on. Launching Electron with `--lan` brings the LAN window to the foreground, and a second `--lan` launch turns LAN on if needed and focuses only the LAN window while leaving a hidden main window hidden.
- **Development bundle.** Development serves mobile browsers from a one-shot Vite build in `.build/lan-web`, separate from `dist/`. `npm run dev:lan` locates a matching running server without opening SQLite, rebuilds `.build/lan-web` only for development targets, turns LAN on, and refreshes the bundle on rerun without restarting the server.
- **Lease handoff and limits.** Closing desktop browser tabs or hiding Electron to the tray releases the desktop lease for mobile, and reopening Electron reclaims it. Lease handoff pauses resumable uploads and aborts direct uploads. Interactive Google OAuth runs on desktop only, while mobile browsers can import pre-authorized credential JSON files.

## 6. Open roadmap (Phase 8+)

Remaining extension and export items after Phase 8:

- [ ] Add a thin client/server UI viewer hook so extensions can intercept file clicks in `src/client/`.
- [ ] Optionally add a web/UI entry field to `extensions/<name>/manifest.json` for serving extension bundles directly in the UI.
- [ ] Add `accounts.rootFolderId` to `standard` and `full` `tsubasa export` account records if extensions need account root Drive folder IDs.
- [ ] Sync Google Drive `modifiedTime` into `files.updatedAt` if downstream tools need upstream modification timestamps instead of local SQLite index time.

## 7. Completed milestones (Phases 1 to 9)

```mermaid
flowchart TD
    subgraph S1["Core engine"]
        direction LR
        P1["1. Foundations"] --> P2["2. Accounts & Sync"]
        P2 --> P3["3. Pool & Placement"]
    end

    subgraph S2["Transfers, UI & durability"]
        direction LR
        P4["4. Transfers & Discrepancies"] --> P5["5. React + StyleX UI"]
        P5 --> P6["6. Durability"]
    end

    subgraph S3["Desktop, CLI & site"]
        direction LR
        P7["7. Electron Desktop"] --> P8["8. CLI & Extensions"]
        P8 --> P9["9. Site & Live Demo"]
    end

    S1 --> S2
    S2 --> S3
```

| Phase | Shipped scope |
|---|---|
| **1. Foundations** | TypeScript, Vite, StyleX (`unplugin-stylex`), Hono (`@hono/node-server`), and SQLite WAL (`better-sqlite3`, Drizzle ORM, runtime migrations in `src/server/db/init.ts`). Tables include `pools`, `accounts`, `folders`, `files`, `drive_folder_paths`, `transfer_logs`, `share_links`, `pending_drive_sync`, `drive_outbox`, `transfer_jobs`, `transfer_job_items`, and `transfer_job_shares`. |
| **2. Accounts & sync** | `.oauths/` scanner, OAuth client pool with token refresh, `drive.about.get(fields="user,storageQuota")` hydration, `_Tsubasa~ Pool <N>` and `_Tsubasa~ Pool share` root folders, cold-start recovery from mirrored folders and `appProperties`, `drive.changes.list` delta sync, and Desktop app OAuth setup in `docs/oauth-setup/` covering Desktop app client type and production consent screen, linked from `README.md`. |
| **3. Pool & placement** | Dynamic 512 MB reserve headroom calculator, `/.tsubasa` system storage accounting, Folder-Cohesion Best-Fit placement with bottom-up branch sizing, Drive directory mirroring, and 24-hour rolling `transfer_logs` aggregation for the 750 GB daily cap. |
| **4. Transfers & discrepancies** | Streaming upload (`<= 5 MiB` verified single-shot multipart, `> 5 MiB` persisted chunked resumable sessions in both UI and CLI) with 14.5 GB rejection, `Range`-capable download proxy, soft-trash/restore/purge (`DELETE /api/trash/empty`), discrepancy scanner (`overCeiling`, `conflicts`, `unindexed`, `modified`, `missingRemote`), Move to root for over-ceiling files, and cloud-to-cloud account rebalance. |
| **5. React + StyleX UI** | Design teardowns (`docs/teardowns/`) and reference tokens (`docs/reference-tokens/`) for Google Drive, MEGA, Dropbox, Hanekawa, and QuiviT Sage Mint. Responsive workspace shell, multi-pool sidebar, Share Pool workflow, pooled storage and headroom cards with masked emails, 24-hour transfer gauges, TanStack Virtual file table, upload queue drawer, external changes drawer, buffer-breach alerts, and Trash view. |
| **6. Durability & tuning** | Benchmarked local SQLite query latency at 100,000 file records, verified cold recovery after wiping `tsubasa.db`, and verified expired tokens, revoked access, quota limits, and virtualized scrolling frame rates. |
| **7. Electron desktop** | Electron main process hosting local Hono and the compiled Vite bundle, `app.requestSingleInstanceLock()`, server-verified `electron > desktop-web > mobile` instance lease priority (separate origins isolate `BroadcastChannel` and `navigator.locks`), tray icon and custom tray menu, `Start with Windows` with NSIS uninstall cleanup, paired LAN browser access, upload pause and UI lease handoff on hide-to-tray, reclaim on show, native title bar theme, inset rounded window rim (`BaseWindow` + `WebContentsView`), dynamic window title, elevated-session UIPI drag-and-drop warning on Windows, and Windows NSIS installer plus portable `.zip` builds with `.portable` marker injection. |
| **8. CLI & extensions** | Headless `tsubasa` CLI, canonical `tsubasa export` (`GET /api/export`), HTTP `Range` downloads with `.part` resume, external Drive import (`copy` and `stream` modes), and the `extensions/<name>/manifest.json` subprocess runner (see [src/cli/README.md](../src/cli/README.md) and [extensions/README.md](../extensions/README.md)). |
| **9. Static site & live demo** | Standalone orphan `site` branch hosting `/` and `/data-policy` (`tsubasa.moe.page`) with `VITE_SITE_ORIGIN` URL rewriting, `DemoWindow` iframe host with grain masking, pre-load ready gate, and theme sync, client-only IndexedDB demo runtime (`src/client/demo/`, `tsubasa-demo-v1`) stripped from standard builds, and `npm run sync:demo` mirroring `dist/demo/` into `site/public/demo/` (see [site/README.md](https://github.com/4163/tsubasa-cloud/blob/site/README.md)). |
