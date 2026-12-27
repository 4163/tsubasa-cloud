# Tsubasa CLI

Headless CLI for automation, batch operations, agent workflows, and maintenance or destructive actions not exposed in the frontend. `tsubasa` operates on the same SQLite index, placement rules, and Google Drive engine as the app.

## Build and run

```bash
npm run tsubasa -- <command>           # Run from TypeScript in development
npm run --silent tsubasa -- <command>  # Omit npm script header lines (required for strict --json parsers)
npm run build:cli && npm link          # Compile dist/cli/index.js and install tsubasa on PATH
tsubasa <command>
```

In PowerShell, use `npm.cmd` or quote the npm argument separator so `npm.ps1` forwards flags before the command.

```powershell
"/file-a.bin", "/file-b.bin" | npm.cmd run --silent tsubasa -- --pool "Archive Pool" download --stdin 'E:\Downloads' --json
npm run --silent tsubasa '--' --pool "Archive Pool" find --json
```

## Commands

| Group | Subcommands / verbs |
|---|---|
| Top-level | `status`, `ls`, `stat`, `find`, `mkdir`, `mv`, `cp`, `rm`, `upload`, `download`, `export`, `audit`, `dupes` |
| `pool` | `list`, `show`, `create`, `rename`, `delete`, `reorder`, `rebalance` |
| `account` | `list`, `show`, `quota`, `enable`, `disable`, `evacuate`, `move-pool`, `remove` |
| `job` | `list`, `status`, `pause`, `resume`, `cancel` |
| `trash` | `list`, `restore`, `purge` |
| `share` | `list`, `clear` |
| `outbox` | `list`, `retry`, `drop` |
| `sync` | `delta`, `cold` |
| `auth` | `check`, `add` |
| `db` | `backup` |
| `ext` | `list`, `<name>` |
| `import` | `drive`, `tokens list`, `tokens clear` |
| `plan` | `upload`, `import-drive` |

> **Command help and schema.** Run `tsubasa <command> --help` or `tsubasa <command> <subcommand> --help` for flags, notes, and examples. Add `--json` to scope the JSON schema to that command or subcommand, or run `tsubasa --help --json` for the full schema.

## Global flags and selectors

Flags: `--json`, `--dry-run`, `--yes`/`-y`, `--quiet`/`-q`, `--show-emails`, `--no-wait-outbox`, `--pool <id|slug|name>`, `--server <url>`, `--local`, `--home <dir>`, `--help`/`-h`.

- **Remote paths.** Pass `--pool <id|slug|name>` or `<slug>:/path`. The prefix form requires 2+ characters so Windows drive letters (`C:\data\file.bin`) never match. Display names with spaces use `--pool`.
- **Pool resolution.** `<slug>:/path` or `--pool`, then `TSUBASA_POOL`, then the first standard pool (`sort_order ASC, id ASC`).
- **Pool names.** Selectors match an ID first, then a case-insensitive slug, then a unique exact case-insensitive display name. Duplicate names exit `2` with candidate IDs and slugs.
- **Account resolution.** `accountRef` (`acc_<8-hex>`), then exact `id` or `email`, then a unique case-insensitive email prefix. Ambiguous prefixes exit `2` with matching candidates.

## Automation and agent contract

- **Structured JSON (`--json`).** Stdout emits only the valid JSON payload. Progress writes NDJSON to stderr. Command failures and failed, paused, or cancelled waited jobs write one `{ ok: false, error: { code, message, exitCode, details, hint } }` object to stderr and exit non-zero.
- **Email redaction.** Emails mask deterministically by default (`a***e@g***.com`), and account records include a non-PII `accountRef` join key. Only `--show-emails` unmasks emails; no environment variable enables unmasking.
- **Non-TTY confirmations.** Destructive commands exit `2` without `--yes` in non-TTY mode: `rm --permanent`, `trash purge`, `pool delete`, `account remove`, `outbox drop`, `share clear`.

| Exit code | Name | Meaning |
|---|---|---|
| `0` | `success` | Completed without errors. |
| `1` | `runtime_error` | Internal or runtime failure. |
| `2` | `usage_or_validation_error` | Invalid arguments, ambiguous selector, or missing `--yes` in non-TTY mode. |
| `3` | `quota_or_ceiling_exceeded` | 512 MB reserve headroom, 14.5 GB file ceiling, or 750 GB 24-hour upload cap exceeded. |
| `4` | `conflict_or_lock_held` | Path conflict, writer lock held, pool not empty, or Share Pool read-only. |
| `5` | `auth_or_upstream_error` | OAuth failure, Drive upstream error, or unreachable explicit server. |
| `6` | `not_found` | Requested path, pool, account, job, or extension does not exist. |

## Operations and jobs

- **Folder moves.** `mv` nests a folder inside an existing destination folder by default. Pass `--merge` to merge a single folder into an existing destination folder, or target the parent folder. Pass `--dry-run` to preview descendant counts, resolved paths, headroom, collisions, and self-nesting warnings.
- **Account evacuation.** `account evacuate <account>` moves all files off an account and disables it by default. Pass `--to <account>` to target one active account in the same pool, `--keep-enabled` to keep the source enabled, or `--dry-run` to preview receiving headroom.
- **Account pool moves.** `account list` and `account show` report `canSwitchPool` for empty-only moves alongside `movePoolMode` (`empty`, `with-files`, `share-pool`, or `requires-auth`). For populated accounts, `--with-files` keeps files and trash on the same accounts, checks cross-account conflicts up front, and prunes emptied source-pool folders and nested subfolders. `--evacuate` moves files onto other active accounts in the source pool and blocks when no active receiver remains. Preview any mode with `--dry-run --json` to inspect `canMove` and `blockedReason`; blocked previews exit `0`.
- **Bulk pool moves.** `account move-pool` accepts `<account...>`, `--from-pool <pool>`, or `--stdin` with `--to <pool>`. Global `--pool` never triggers a pool-wide move. A single positional account preserves the single-account JSON shape. Bulk invocations return a batch summary and stop on the first runtime failure with `moved`, `failed`, and `remaining` details.
- **Job inspection, pause, and retry.** `job list` renders paused rows as `paused (<pauseReason>)`. `job status <job-id>` prints per-target account totals, failed items, and paginated rows via `--limit`, `--offset`, `--status`, `--failed`, and `--follow`. `job pause <job-id>` pauses active upload jobs (`USER_PAUSED`), frees capacity reservations and path claims, and preserves the Drive session URI; non-upload jobs exit `4` (`JOB_NOT_PAUSABLE`), failed or cancelled jobs exit `4` (`JOB_NOT_ACTIVE`), and already paused or completed uploads are idempotent. Run `job resume <job-id>` to retry failed or paused items. Paused errors distinguish `DAILY_TRANSFER_CAP` (exit `3`, 24h reset hint), `USER_PAUSED` (exit `4`, immediate resume hint), and `SESSION_EXPIRED` (exit `4`, session restart hint).
- **Account-scoped search.** `find --account <selector>` returns only files stored on that account and selects its pool automatically when `--pool` and `<slug>:/path` are omitted.
- **Checksums.** `stat` file metadata and `find`/`ls` JSON or JSONL items include `hash` and `hashAlgorithm`, labeled `md5`, `sha256`, or `null` when absent or unsupported.
- **Account transfer stats.** `account show` includes 24-hour downloaded bytes. Quota counts and reset timestamps describe uploads. Direct CLI downloads do not create persisted jobs.
- **Audits.** `audit --pool <id|slug|name>` isolates both `--local` and `--remote` checks to that pool. `--local` after `audit` selects local SQLite audit mode and works with `--server`; `--local` before `audit` (`tsubasa --local audit ...`) forces standalone transport.

## Transfers and external import

- **Uploads.** Files `<= 5 MiB` use single-shot `POST /api/files/upload`. Larger files upload in resumable chunks (default `8 MiB`, `--chunk-size` in `256 KiB` multiples, `chunkSize * concurrency <= 32 MiB`) with MD5 verification. Single files can stream from stdin (`-`) with exact `--size <bytes>`, cannot be resumed, and cancel their job on mid-stream failure.
- **Upload recovery.** On `UPLOAD_SESSION_EXPIRED` (`410`), `UPLOAD_ABORTED` (`499`), `JOB_NOT_ACTIVE` (`409`), or `SERVER_UNREACHABLE`, automatic recovery checks `GET /api/jobs/:id` before probing. It proceeds only when the returned status is `running` or `paused` with `SESSION_EXPIRED`, calling `GET /api/transfers/:jobId/probe`. Expired `404`/`410` sessions restart from byte `0` with local prefix re-hashing. Local file size or `mtimeMs` changes, or mid-upload shrinkage, exit `4` with `LOCAL_FILE_CHANGED`. Non-retryable local chunk failures attach `jobId`, `offsetBytes`, `totalBytes`, and `resumeCommand` in `error.details` when resumable. Resume interrupted local upload jobs in the foreground via `job resume <job-id>`; `--detach` exits `2`.
- **Downloads.** Prefer `-o`/`--output <path>` (including `-o -`). Without `-o`/`--output`, the last positional becomes the local destination whenever two or more positionals are passed (so `download /a /b` writes `/a` to local `/b`; pass `.` or `-o` for multiple sources). `--stdin [destination]` rejects combining `-o` with a positional destination. Omitted destinations write `./<filename>` or `./<folder-name>/`. For ordinary file downloads, an existing directory, trailing slash, multiple sources, or `--stdin` writes into that directory. Preflight planning checks destination collisions (including `.part` / `.part.meta.json` sidecars and case-folding on `win32`/`darwin`), rejects collisions with exit `4` and `details.conflicts`, deduplicates exact `(poolId, fileId, destPath)` entries, and creates empty remote folders (reported as `folderCount`). A full-sized destination with a matching MD5/SHA-256 skips the transfer. Other file downloads write `<dest>.part` and `<dest>.part.meta.json`, resume matching partial files via HTTP `Range` (skipped for 0-byte files), verify size and hash, and atomically replace `<dest>`. `HTTP 206` validates `Content-Range` before appending. `HTTP 200` restarts from byte `0`. Corrupt full-sized partial files are re-downloaded.
- **ZIP archives (`--zip`).** `POST /api/items/download` prepares a ticket and `GET /api/items/download/:ticket` streams the ZIP for one pool's selected files and folders without `Range` resume or retries. Rejects pool root `/`, `--verify-only`, `--keep-going`, and `--concurrency > 1` with exit `2`. Default names match the frontend (`<name>.zip`, `<folder>.zip`, or `Tsubasa~ Download <timestamp>.zip`). Unlike ordinary directory mapping, `--zip` accepts an explicit file destination even with multiple sources or `--stdin`. Disk writes stage into a unique sibling temp file and atomically rename over an explicit destination, deleting the temp file on failure. `--zip -` rejects TTY stdout and `--json` with exit `2`.
- **Download queues and retries.** `--concurrency <n>` (default `1`, max `8`, no `-j` alias) dispatches files in rolling FIFO order and returns `files[]` in input order. Default fail-fast stops admitting new items after a failure and settles active siblings. Multi-task failures exit with the lowest failed `queueIndex` code plus `details: { requested, succeeded, skipped, failed, notStarted, failures }`; single-task downloads preserve original per-file error details. `--keep-going` processes remaining independent items and still exits non-zero when any fail. Multi-worker TTY runs render one aggregate progress line. `SIGINT`/`SIGTERM` aborts cooperatively (`130`/`143`). Transient network or stream drops retry twice after `250ms` and `500ms`, resuming settled partial bytes. Exhaustion exits `5` with `UPSTREAM_ERROR`, preserved partial-file details, and a rerun hint. Single files can stream to stdout (`-`) with size and hash verification. Stdout never retries.
- **Local verification.** `download <remote-path> [local-path] --verify-only` checks existing local files without requesting media or writing directories or sidecars. It requires a supported indexed checksum. Missing local files exit `6`. Missing or unsupported checksums and size or hash mismatches exit `1`.
- **Transfer progress.** `--progress-interval <ms|s>` tunes `download` and `upload` ticks (default `1000ms` with `--json`, `150ms` on TTY; `0` disables intermediate ticks). Download `speedBytesPerSec` measures the latest emitted interval. `download_complete` reports the final attempt average before verification. JSON downloads emit NDJSON `download_dispatched`, `download_start`, `download_progress`, `download_retry`, `download_complete`, `verify_*`, `download_item_complete` (`status: 'downloaded' | 'skipped'`), and `download_item_failed` with zero-based `queueIndex` and `queueTotal` count. `--zip` emits `archive_start`, `archive_progress`, and `archive_complete`. Ordinary file results include `skipped` and `hashAlgorithm`; ZIP output reports `fileCount`, `folderCount`, `totalBytes`, `contentLength`, and `bytesWritten`.
- **External Drive import (`tsubasa import drive`).** Imports external Google Drive trees with `--source-auth <cred.json>` and caches source OAuth tokens in `data/source-tokens/` outside `.oauths/`. Default `--mode copy` uses temporary folder-level reader shares; `--mode stream` streams under 50 MB RAM with `drive.readonly` scope.

## Transport and locking

- **Auto-discovery.** Probes `GET /api/health` (250 ms timeout) on the port recorded in `data/tsubasa.writer.lock` and on `http://127.0.0.1:${PORT:-28300}` (`PORT` checked first when set). Routes over HTTP when `service === "tsubasa-backend"` and `dbFingerprint` matches the local DB path hash, including Electron servers on ephemeral ports.
- **Explicit server (`--server <url>` or `TSUBASA_API_URL`).** Probes with a 2 s timeout, skips `dbFingerprint`, and exits `5` if unreachable without local fallback. Cannot be combined with `--local` (exits `2`).
- **Standalone (`--local`).** Skips HTTP probing and runs in-process against SQLite and Drive. For `audit`, place `--local` before the command (`tsubasa --local audit`).
- **Download locking.** Standalone downloads take the writer lock because they record transferred bytes. `--verify-only` and `--dry-run` remain read-only.
- **Home override (`--home <dir>` or `TSUBASA_HOME`).** Sets the root for `data/`, `.oauths/`, and `extensions/`. Defaults to the package root from `import.meta.url`, never `process.cwd()`.
- **Write and migration locks.** Standalone writes acquire `data/tsubasa.writer.lock` atomically, re-probe `/api/health` once unless `--local` is set, and release the lock on exit, `SIGINT` (`130`), or `SIGTERM` (`143`). Pausing another active upload process requires HTTP server mode because standalone `--local` hits `WRITER_LOCK_HELD` while the lock is held. Standalone reads skip the lock unless SQLite `user_version` is behind the current schema version; when a migration is needed, they take the lock (re-probing HTTP first unless `--local` is set), run migrations, and release it before reading. Commands exit `4` with `WRITER_LOCK_HELD` when a live process holds the lock and no matching server answers, and reap stale locks from dead processes automatically.
- **Database backup.** `db backup` runs locally via a read-only SQLite snapshot without probing HTTP or taking the writer lock. It exits `2` if combined with `--server` or `TSUBASA_API_URL`, or if `<dest>` resolves to the active database.
- **Outbox drain and warnings.** Before exiting, standalone writes drain newly queued `drive_outbox` rows for up to `30 s` unless `--no-wait-outbox` is passed. If the drain times out or leaves dead rows, stderr emits a warning unless `--quiet` is set: a warning line pointing to `tsubasa outbox list`, or an `outbox_drain_warning` NDJSON event with `timedOut`, `remaining`, `pending`, `failed`, and `dead` counts under `--json`.

> **Waiting and detached jobs (`--wait` / `--detach`):** `mv --to-pool`, `account evacuate`, `account remove`, `job resume`, and `import drive` wait by default in both HTTP and local modes and stream progress to stderr. Pass `--detach` in HTTP mode to return `jobId` immediately.
