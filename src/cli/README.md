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
- **Account-scoped search.** `find --account <selector>` returns only files stored on that account and selects its pool automatically when `--pool` and `<slug>:/path` are omitted.
- **Checksums.** `stat` file metadata and `find`/`ls` JSON or JSONL items include `hash` and `hashAlgorithm`, labeled `md5`, `sha256`, or `null` when absent or unsupported.
- **Account transfer stats.** `account show` includes 24-hour downloaded bytes. Quota counts and reset timestamps describe uploads. Direct CLI downloads do not create persisted jobs.
- **Audits.** `audit --pool <id|slug|name>` isolates both `--local` and `--remote` checks to that pool. `--local` after `audit` selects local SQLite audit mode and works with `--server`; `--local` before `audit` (`tsubasa --local audit ...`) forces standalone transport.

### Inspect and pause jobs

`job list` shows `paused (<pauseReason>)` when the job has a reason. Use `job status <job-id>` for per-account totals and individual items. Filter with `--failed` or `--status`, page with `--limit` and `--offset`, or track progress with `--follow`.

`job pause <job-id>` sets `USER_PAUSED` on an active upload. It releases reserved capacity and the destination path but keeps the Drive session. To pause an upload from another process, run both commands against the same HTTP server. A standalone uploader holds the writer lock.

- Pausing an already paused or completed upload succeeds without changing it.
- Other job types exit `4` with `JOB_NOT_PAUSABLE`. Failed or cancelled uploads exit `4` with `JOB_NOT_ACTIVE`.
- `job resume <job-id>` retries failed or paused items. Uploads resume in the foreground from the original local file. Passing `--detach` for an upload exits `2`.

When a command waits for a job that pauses, its exit code and recovery hint depend on `pauseReason`.

| `pauseReason` | Exit | When to run `job resume <job-id>` |
|---|---|---|
| `USER_PAUSED` | `4` | Resume immediately. |
| `DAILY_TRANSFER_CAP` | `3` | Wait for the 24-hour transfer window to reset. |
| `SESSION_EXPIRED` | `4` | Resume to restart the Drive session. |

`mv --to-pool`, `account evacuate`, `account remove`, `job resume`, and `import drive` wait by default and stream progress to stderr. For server-run jobs, use `--detach` over HTTP to return the `jobId` immediately.

## Downloads

Use `-o` or `--output <path>` to specify the local destination. Every positional path then names a remote file or folder. Folders always download recursively.

```bash
tsubasa download archive:/Photos/cat.jpg -o ./cat.jpg
tsubasa download archive:/Photos archive:/Notes -o ./backup --concurrency 4 --keep-going
tsubasa download archive:/Photos archive:/Notes -o ./backup.zip --zip
tsubasa download --stdin -o ./backup --dry-run --json < paths.txt
```

Without `-o` or `--output`, the last of two or more paths is the local destination. `download /a /b` saves remote `/a` at local `/b`. To download both into the current directory, use `download /a /b -o .` or `download /a /b .`.

`--stdin` reads one remote path per line. Use `--stdin [destination]` or `--stdin -o <destination>`. Giving both a positional destination and `-o` exits `2`.

### Where files go

| Destination | Result for ordinary downloads |
|---|---|
| Omitted | `./<filename>`, `./<folder-name>/`, or `./<pool-slug>/` for the pool root `/` |
| Existing directory or path ending in `/` or `\` | Keep each source name under that directory |
| Multiple sources or `--stdin` | Treat the destination as a directory, even if it does not exist |
| Other path with one positional source | Rename the file or use that path as the folder's root |

Use `--dry-run --json` to inspect destinations, byte counts, and resume offsets before writing. Downloads preserve empty folders. `folderCount` includes the selected folders and their subfolders.

The CLI schedules each combination of `poolId`, `fileId`, and `destPath` once. Before writing, it checks for collisions across destinations and their `.part` and `.part.meta.json` files. It ignores case on Windows and macOS. Collisions exit `4` with `error.details.conflicts`.

### Queue order and failures

Set `--concurrency <n>` to run `1` to `8` files at once. The default is `1`. There is no `-j` alias.

The queue follows input order, with each folder's files in ascending virtual path order. As soon as a slot opens, the CLI dispatches the next file. Files can finish out of order, but `files[]` keeps queue order.

- By default, the CLI stops dispatching after a failure and lets active files finish. `--keep-going` continues with the remaining files and still exits nonzero on failure.
- A one-file queue preserves the original error details. For multiple files, the lowest failed `queueIndex` determines the exit code. `error.details` reports `requested`, `succeeded`, `skipped`, `failed`, `notStarted`, and a `failures` list in queue order.
- On `SIGINT` or `SIGTERM`, `download` stops dispatching, aborts active transfers, and waits for cleanup before exiting `130` or `143` respectively. A second signal forces exit.

### Resume or verify files

Rerun the same command to resume. The CLI skips a destination when its size and indexed MD5 or SHA-256 match. Otherwise it writes `<dest>.part` and records the file identity in `<dest>.part.meta.json`.

- Matching partial files resume with HTTP `Range`. The CLI checks `Content-Range` on `206` before appending. A `200` response restarts at byte `0`. Empty files need no range request.
- If the stream drops or the server becomes unreachable, the CLI retries after `250ms` and `500ms`. If both retries fail, the file reports `UPSTREAM_ERROR` with exit `5`. A one-file queue also reports the saved offset and a rerun hint.
- Before atomically replacing the destination, the CLI checks the size and stored hash. Without a hash it checks size alone. It downloads a corrupt full-length partial file again.

`--verify-only` checks existing files without fetching media or writing directories or sidecars. A missing file exits `6`. A missing or unsupported checksum, size mismatch, or hash mismatch exits `1`.

```bash
tsubasa download archive:/Photos archive:/Notes -o ./backup --verify-only --json
```

### ZIP archives and stdout

`--zip` streams one archive of files and folders from a single pool. The CLI rejects the pool root `/`, mixed pools, `--verify-only`, `--keep-going`, and `--concurrency` above `1` with exit `2`.

- `-o` accepts a filename even with multiple sources or `--stdin`. For the default name, use a directory or omit the destination.
- The server uses the same names as the frontend. It adds `.zip` to a single top-level file or folder unless the name already ends in `.zip`. Multiple items use `Tsubasa~ Download <timestamp>.zip`.
- `POST /api/items/download` issues a ticket. `GET /api/items/download/:ticket` streams the archive. `--dry-run` previews the targets without requesting a ticket, so `filename` and `contentLength` are `null`.
- On disk, the CLI writes a unique temporary file beside the destination, checks the byte count, then atomically replaces the destination. It removes the temporary file on failure.

Use `-o -` to stream one file or one ZIP to stdout. For a single file, the CLI checks size and any stored hash. ZIP and stdout streams never resume or retry.

Combining stdout with `--json` or `--verify-only` exits `2`. Writing ZIP bytes directly to a terminal also exits `2`. Redirect the stream to a file or pipe.

```bash
tsubasa download archive:/Photos --zip -o - > photos.zip
```

## Uploads and recovery

Files up to `5 MiB` use one `POST /api/files/upload` request. Larger files use resumable chunks with MD5 verification. `--chunk-size` defaults to `8 MiB` and accepts multiples of `256 KiB`. Keep `chunkSize * concurrency <= 32 MiB`.

For stdin uploads, pass `-` and the exact `--size <bytes>`. The CLI cancels the job on a stream failure. Stdin uploads cannot resume.

A failed chunk triggers automatic recovery on `UPLOAD_ABORTED` with HTTP `499`, `JOB_NOT_ACTIVE` with `409`, `UPLOAD_SESSION_EXPIRED` with `410`, or `SERVER_UNREACHABLE`.

1. The CLI checks `GET /api/jobs/:id` first. It calls `GET /api/transfers/:jobId/probe` only if the job is `running` or `paused` with `SESSION_EXPIRED`.
2. The probe reports the confirmed offset. An expired Drive session returning `404` or `410` restarts at byte `0`. The CLI rehashes the local prefix if the offset rewinds.

If the local size or `mtimeMs` changes on resume, or the file shrinks mid-upload, the CLI exits `4` with `LOCAL_FILE_CHANGED`. For resumable local failures, `error.details` includes `jobId`, `offsetBytes`, `totalBytes`, and `resumeCommand`.

## Transfer progress

`upload` and `download` accept `--progress-interval <ms|s>`. The default is `1000ms` with `--json` and `150ms` on a terminal. Set `0` to suppress intermediate updates or `--quiet` to hide progress. Concurrent downloads share one terminal progress line.

With `--json`, read NDJSON events from stderr. Each queued file has a zero-based `queueIndex` and a `queueTotal` count. Events from different files can interleave.

| Event | Meaning |
|---|---|
| `download_dispatched` | A worker took the next file. |
| `download_start` | `destPath`, `partPath`, and resume offset. |
| `download_progress` | `speedBytesPerSec` for the latest interval. |
| `download_retry` | Next attempt, delay, and resume offset. |
| `download_complete` | Final attempt's average speed, before verification. |
| `verify_start`, `verify_progress`, `verify_complete` | Local file checks. |
| `download_item_complete` | Final `status` of `downloaded` or `skipped`. |
| `download_item_failed` | File error with `code`, `exitCode`, and `message`. |
| `archive_start`, `archive_progress`, `archive_complete` | ZIP stream progress in bytes. |

The final JSON result on stdout depends on the selection.

- A single file returns one object with `skipped` and `hashAlgorithm`.
- Folders and multiple sources return `count`, `folderCount`, `totalBytes`, and `files[]` with one object per file.
- ZIP results report `fileCount`, `folderCount`, source `totalBytes`, archive `contentLength`, and `bytesWritten`.

## External Drive import

`tsubasa import drive` reads external Google Drive trees with `--source-auth <cred.json>` and caches source OAuth tokens in `data/source-tokens/` outside `.oauths/`.

The default `--mode copy` uses temporary folder-level reader shares. `--mode stream` uses the `drive.readonly` scope and less than 50 MB of RAM.

## Transport and locking

- **Auto-discovery.** Probes `GET /api/health` (250 ms timeout) on the port recorded in `data/tsubasa.writer.lock` and on `http://127.0.0.1:${PORT:-28300}` (`PORT` checked first when set). Routes over HTTP when `service === "tsubasa-backend"` and `dbFingerprint` matches the local DB path hash, including Electron servers on ephemeral ports.
- **Explicit server (`--server <url>` or `TSUBASA_API_URL`).** Probes with a 2 s timeout, skips `dbFingerprint`, and exits `5` if unreachable without local fallback. Cannot be combined with `--local` (exits `2`).
- **Standalone (`--local`).** Skips HTTP probing and runs in-process against SQLite and Drive. For `audit`, place `--local` before the command (`tsubasa --local audit`).
- **Home override (`--home <dir>` or `TSUBASA_HOME`).** Sets the root for `data/`, `.oauths/`, and `extensions/`. Defaults to the package root from `import.meta.url`, never `process.cwd()`.
- **Database backup.** `db backup` runs locally via a read-only SQLite snapshot without probing HTTP or taking the writer lock. It exits `2` if combined with `--server` or `TSUBASA_API_URL`, or if `<dest>` resolves to the active database.
- **Outbox drain and warnings.** Before exiting, standalone writes drain newly queued `drive_outbox` rows for up to `30 s` unless `--no-wait-outbox` is passed. If the drain times out or leaves dead rows, stderr emits a warning unless `--quiet` is set: a warning line pointing to `tsubasa outbox list`, or an `outbox_drain_warning` NDJSON event with `timedOut`, `remaining`, `pending`, `failed`, and `dead` counts under `--json`.

### Writer lock

Standalone writes acquire `data/tsubasa.writer.lock` atomically and release it on exit, including `SIGINT` and `SIGTERM`. Unless you pass `--local`, the CLI checks `/api/health` once more before writing.

- Standalone downloads record transferred bytes, so they take the writer lock. `--verify-only` and `--dry-run` are read-only.
- Standalone reads take the lock only when SQLite `user_version` requires a migration. The CLI repeats the server check unless you pass `--local`, runs migrations, then releases the lock before reading.
- If a live process holds the lock and no matching server answers, the command exits `4` with `WRITER_LOCK_HELD`. The CLI removes stale locks from dead processes.
