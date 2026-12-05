# Tsubasa CLI

Headless CLI for automation, batch operations, agent workflows, and maintenance or destructive actions not exposed in the frontend. `tsubasa` operates on the same SQLite index, placement rules, and Google Drive engine as the app.

## Build and run

```bash
npm run tsubasa -- <command>           # Run from TypeScript in development
npm run --silent tsubasa -- <command>  # Omit npm script header lines (required for strict --json parsers)
npm run build:cli && npm link          # Compile dist/cli/index.js and install tsubasa on PATH
tsubasa <command>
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

Flags: `--json`, `--dry-run`, `--yes`/`-y`, `--quiet`/`-q`, `--show-emails`, `--no-wait-outbox`, `--pool <id|slug>`, `--server <url>`, `--local`, `--home <dir>`, `--help`/`-h`.

- **Remote paths.** Pass `--pool <id|slug>` or `<slug>:/path`. The prefix form requires 2+ characters so Windows drive letters (`C:\data\file.bin`) never match.
- **Pool resolution.** `<slug>:/path` or `--pool`, then `TSUBASA_POOL`, then the first standard pool (`sort_order ASC, id ASC`).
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
- **Job inspection and retry.** `job status <job-id>` prints per-target account totals, failed items, and paginated rows via `--limit`, `--offset`, `--status`, `--failed`, and `--follow`. Run `job resume <job-id>` to retry failed or paused items.
- **Account-scoped search.** `find --account <selector>` returns only files stored on that account and selects its pool automatically when `--pool` and `<slug>:/path` are omitted.
- **Scoped audits.** `audit --pool <id|slug>` isolates both `--local` and `--remote` checks to that pool.

## Transfers and external import

- **Uploads.** Files `<= 5 MiB` use single-shot `POST /api/files/upload`; larger files use resumable chunks (default `8 MiB`, `--chunk-size` in `256 KiB` multiples, `chunkSize * concurrency <= 32 MiB`) with MD5 verification. Single files can stream from stdin (`-`) with `--size <bytes>`.
- **Downloads.** Omitting `[local-path]` writes `./<filename>` (or `./<folder-name>/`); an existing directory or trailing slash writes `<dir>/<filename>`. Transfers resume via `<dest>.part` and `<dest>.part.meta.json`, verify byte count and MD5/SHA-256, and atomically rename to `<dest>` (overwriting existing files). Single files can stream to stdout (`-`).
- **Transfer progress.** `--progress-interval <ms|s>` tunes `download` and `upload` ticks (default `1000ms` with `--json`, `150ms` on TTY; `0` disables intermediate ticks). With `--json`, `download` emits NDJSON `download_*` and `verify_*` events on stderr with `destPath` and `partPath`.
- **External Drive import (`tsubasa import drive`).** Imports external Google Drive trees with `--source-auth <cred.json>` and caches source OAuth tokens in `data/source-tokens/` outside `.oauths/`. Default `--mode copy` uses temporary folder-level reader shares; `--mode stream` streams under 50 MB RAM with `drive.readonly` scope.

## Transport and locking

- **Auto-discovery.** Probes `GET /api/health` (250 ms timeout) on the port recorded in `data/tsubasa.writer.lock` and on `http://127.0.0.1:${PORT:-28300}` (`PORT` checked first when set). Routes over HTTP when `service === "tsubasa-backend"` and `dbFingerprint` matches the local DB path hash, including Electron servers on ephemeral ports.
- **Explicit server (`--server <url>` or `TSUBASA_API_URL`).** Probes with a 2 s timeout, skips `dbFingerprint`, and exits `5` if unreachable without local fallback. Cannot be combined with `--local` (exits `2`).
- **Standalone (`--local`).** Skips HTTP probing and runs in-process against SQLite and Drive.
- **Home override (`--home <dir>` or `TSUBASA_HOME`).** Sets the root for `data/`, `.oauths/`, and `extensions/`. Defaults to the package root from `import.meta.url`, never `process.cwd()`.
- **Write locking and outbox drain.** Standalone writes acquire `data/tsubasa.writer.lock` atomically, re-probe `/api/health` once (unless `--local`), and drain newly queued `drive_outbox` rows (up to 30 s) before exiting unless `--no-wait-outbox` is passed.

> **Waiting and detached jobs (`--wait` / `--detach`):** `mv --to-pool`, `account evacuate`, `account remove`, `job resume`, and `import drive` wait by default in both HTTP and local modes and stream progress to stderr. Pass `--detach` in HTTP mode to return `jobId` immediately.
