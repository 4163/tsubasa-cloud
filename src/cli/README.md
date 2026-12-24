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
| `job` | `list`, `status`, `resume`, `cancel` |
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
- **Job inspection and retry.** `job status <job-id>` prints per-target account totals, failed items, and paginated rows via `--limit`, `--offset`, `--status`, `--failed`, and `--follow`. Run `job resume <job-id>` to retry failed or paused items.
- **Account-scoped search.** `find --account <selector>` returns only files stored on that account and selects its pool automatically when `--pool` and `<slug>:/path` are omitted.
- **Checksums.** `stat` file metadata and `find`/`ls` JSON or JSONL items include `hash` and `hashAlgorithm`, labeled `md5`, `sha256`, or `null` when absent or unsupported.
- **Account transfer stats.** `account show` includes 24-hour downloaded bytes. Quota counts and reset timestamps describe uploads. Direct CLI downloads do not create persisted jobs.
- **Audits.** `audit --pool <id|slug|name>` isolates both `--local` and `--remote` checks to that pool. `--local` after `audit` selects local SQLite audit mode and works with `--server`; `--local` before `audit` (`tsubasa --local audit ...`) forces standalone transport.

## Transfers and external import

- **Uploads.** Files `<= 5 MiB` use single-shot `POST /api/files/upload`. Larger files upload in resumable chunks (default `8 MiB`, `--chunk-size` in `256 KiB` multiples, `chunkSize * concurrency <= 32 MiB`) with MD5 verification. Single files can stream from stdin (`-`) with exact `--size <bytes>`, cannot be resumed, and cancel their job on mid-stream failure.
- **Upload recovery.** On `UPLOAD_SESSION_EXPIRED`, `JOB_NOT_ACTIVE`, or `SERVER_UNREACHABLE`, chunked uploads probe `GET /api/transfers/:jobId/probe` to sync the Drive offset or restart an expired `404`/`410` session from byte `0`, re-hashing the local prefix when the offset rewinds. If the local file changes size or `mtimeMs`, or shrinks mid-upload, the command exits `4` with `LOCAL_FILE_CHANGED`. Resume interrupted local upload jobs in the foreground via `job resume <job-id>`; `--detach` exits `2`.
- **Downloads.** Omitting `[local-path]` writes `./<filename>` or `./<folder-name>/`. An existing directory, trailing slash, or `--stdin [local-dir]` writes into that directory. A full-sized destination with a matching MD5/SHA-256 skips the transfer. Other downloads write `<dest>.part` and `<dest>.part.meta.json`, resume matching partial files via HTTP `Range` (skipped for 0-byte files), verify size and hash, and atomically replace `<dest>`. `HTTP 206` validates `Content-Range` before appending. `HTTP 200` restarts from byte `0`. Corrupt full-sized partial files are re-downloaded.
- **Download retries.** Transient network or stream drops retry twice after `250ms` and `500ms`, resuming settled partial bytes. Exhaustion exits `5` with `UPSTREAM_ERROR`, preserved partial-file details, and a rerun hint. Single files can stream to stdout (`-`) with size and hash verification. Stdout never retries.
- **Local verification.** `download <remote-path> [local-path] --verify-only` checks existing local files without requesting media or writing directories or sidecars. It requires a supported indexed checksum. Missing local files exit `6`. Missing or unsupported checksums and size or hash mismatches exit `1`.
- **Transfer progress.** `--progress-interval <ms|s>` tunes `download` and `upload` ticks (default `1000ms` with `--json`, `150ms` on TTY; `0` disables intermediate ticks). Download `speedBytesPerSec` measures the latest emitted interval. `download_complete` reports the final attempt average. JSON downloads emit NDJSON `download_*` and `verify_*` events on stderr with `destPath` and `partPath`. `download_retry` includes attempt, delay, and resume offset. Results include `skipped` and `hashAlgorithm`.
- **External Drive import (`tsubasa import drive`).** Imports external Google Drive trees with `--source-auth <cred.json>` and caches source OAuth tokens in `data/source-tokens/` outside `.oauths/`. Default `--mode copy` uses temporary folder-level reader shares; `--mode stream` streams under 50 MB RAM with `drive.readonly` scope.

## Transport and locking

- **Auto-discovery.** Probes `GET /api/health` (250 ms timeout) on the port recorded in `data/tsubasa.writer.lock` and on `http://127.0.0.1:${PORT:-28300}` (`PORT` checked first when set). Routes over HTTP when `service === "tsubasa-backend"` and `dbFingerprint` matches the local DB path hash, including Electron servers on ephemeral ports.
- **Explicit server (`--server <url>` or `TSUBASA_API_URL`).** Probes with a 2 s timeout, skips `dbFingerprint`, and exits `5` if unreachable without local fallback. Cannot be combined with `--local` (exits `2`).
- **Standalone (`--local`).** Skips HTTP probing and runs in-process against SQLite and Drive. For `audit`, place `--local` before the command (`tsubasa --local audit`).
- **Download locking.** Standalone downloads take the writer lock because they record transferred bytes. `--verify-only` and `--dry-run` remain read-only.
- **Home override (`--home <dir>` or `TSUBASA_HOME`).** Sets the root for `data/`, `.oauths/`, and `extensions/`. Defaults to the package root from `import.meta.url`, never `process.cwd()`.
- **Write and migration locks.** Standalone writes acquire `data/tsubasa.writer.lock` atomically, re-probe `/api/health` once unless `--local` is set, and release the lock on exit, `SIGINT` (`130`), or `SIGTERM` (`143`). Standalone reads skip the lock unless SQLite `user_version` is behind the current schema version; when a migration is needed, they take the lock (re-probing HTTP first unless `--local` is set), run migrations, and release it before reading. Commands exit `4` with `WRITER_LOCK_HELD` when a live process holds the lock and no matching server answers, and reap stale locks from dead processes automatically.
- **Database backup.** `db backup` runs locally via a read-only SQLite snapshot without probing HTTP or taking the writer lock. It exits `2` if combined with `--server` or `TSUBASA_API_URL`, or if `<dest>` resolves to the active database.
- **Outbox drain and warnings.** Before exiting, standalone writes drain newly queued `drive_outbox` rows for up to `30 s` unless `--no-wait-outbox` is passed. If the drain times out or leaves dead rows, stderr emits a warning unless `--quiet` is set: a warning line pointing to `tsubasa outbox list`, or an `outbox_drain_warning` NDJSON event with `timedOut`, `remaining`, `pending`, `failed`, and `dead` counts under `--json`.

> **Waiting and detached jobs (`--wait` / `--detach`):** `mv --to-pool`, `account evacuate`, `account remove`, `job resume`, and `import drive` wait by default in both HTTP and local modes and stream progress to stderr. Pass `--detach` in HTTP mode to return `jobId` immediately.
