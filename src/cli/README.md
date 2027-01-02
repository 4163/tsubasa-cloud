# Tsubasa CLI

Command-line interface for browsing, transfers, external Drive imports, and maintenance against the same SQLite index, placement engine, and Google Drive pool as the app.

## Install and run

```bash
npm run tsubasa -- status                  # Run from TypeScript in development
npm run --silent tsubasa -- status --json  # Suppress npm headers for JSON parsers
npm run build:cli && npm link              # Compile dist/cli/index.js and install `tsubasa` on PATH
tsubasa status
```

In PowerShell, use `npm.cmd` or quote `'--'` so `npm.ps1` forwards flags before the command:

```powershell
"/a.bin", "/b.bin" | npm.cmd run --silent tsubasa -- --pool "Archive Pool" download --stdin 'E:\Downloads' --json
npm run --silent tsubasa '--' --pool "Archive Pool" find --json
```

## Discovering commands

The CLI ships its own command reference and machine-readable schema:

```bash
tsubasa --help                         # Global flags, command groups, and exit codes
tsubasa <command> --help               # Command flags, behavior notes, and examples
tsubasa <command> <subcommand> --help  # Subcommand help (e.g. `tsubasa job status --help`)
tsubasa --help --json                  # Full JSON schema (add `--json` to any `--help` to scope it)
```

## Common workflows

### Browse, upload, and download

```bash
tsubasa ls archive:/Photos
tsubasa upload ./backup.tar archive:/Backups/backup.tar
tsubasa download archive:/Photos -o ./Photos --concurrency 4
tsubasa download archive:/Photos --zip -o ./photos.zip
```

- Files up to `5 MiB` upload in one verified multipart request; larger files use resumable chunks (`chunkSize * concurrency <= 32 MiB`).
- Only local-file uploads support `job resume`. For stdin (`-`), pass the exact `--size` and restart the stream on failure (the CLI attempts cancellation on stream failure).
- Downloads resume `.part` files with HTTP `Range` and hash checks, and support `--verify-only`, `--zip`, and stdout (`-o -`). Run `tsubasa download --help` or `tsubasa upload --help` for destination rules, collision checks, and NDJSON progress events.

### Grant Google Drive Viewer or Editor access

Pipe one JSON document to `share grant-viewer` or `share grant-editor`. A pool selector shares every physical folder backing a directory. An account selector limits the grant to that account. If both are present, the account must belong to the specified pool.

```json
{
  "serviceAccountEmail": "reader@example.iam.gserviceaccount.com",
  "targets": [
    { "pool": "archive", "path": "/Music" },
    { "account": "acc_1234abcd", "path": "/Recordings/Live" }
  ]
}
```

Choose one role for the service account. Both roles cover the whole Drive subtree, including unindexed and future files. The path `/` selects existing pool roots. Review the physical `folderIds` for each zero-based target `index` before granting access.

Viewer grants accept an optional `expectedPlanKey` from a Viewer preview.

```powershell
Get-Content -Raw selection.json | tsubasa share grant-viewer --stdin --json --dry-run
Get-Content -Raw selection.json | tsubasa share grant-viewer --stdin --json --yes
```

**Editors can modify the entire subtree.** Editor grants require a matching Editor preview key and `--yes`.

```powershell
$selection = Get-Content -Raw selection.json | ConvertFrom-Json
$preview = $selection | ConvertTo-Json -Depth 5 | tsubasa share grant-editor --stdin --json --dry-run | ConvertFrom-Json
$preview.targets
$preview.permissions
```

After checking the preview, add its key to the same selection and grant access.

```powershell
$selection | Add-Member -Force -NotePropertyName expectedPlanKey -NotePropertyValue $preview.planKey
$selection | ConvertTo-Json -Depth 5 | tsubasa share grant-editor --stdin --json --yes
```

Overlapping selections, pending Drive changes and stronger permissions block sharing. Editor grants reuse only direct Editor permissions without an expiry. For `ROLE_CONFLICT`, review the existing role in Drive or use another service account. The CLI never upgrades a Viewer. For `PLAN_CHANGED`, preview again and check the new folder IDs.

With `--json`, stdout carries the final result. Stderr emits `folder_viewer_progress` or `folder_editor_progress` NDJSON events. A `heartbeat: true` event reports unchanged counts and `idleMs` shows how long the CLI has waited on Drive. Use `--quiet` to hide progress.

Grants run locally or through a loopback server without notification emails. In HTTP mode, stopping the CLI may leave a grant running on the server. On `PARTIAL_GRANT`, check `error.details.permissions` for each folder's outcome. Confirmed grants remain in place and a retry reuses them.

### External Drive imports

```bash
tsubasa import auth --source-auth cred.json
tsubasa plan import-drive <folderIdOrUrl> --dest archive:/Imports --source-auth cred.json
tsubasa import drive <folderIdOrUrl> --dest archive:/Imports --source-auth cred.json --detach
tsubasa job status <job-id> --follow
```

- `plan import-drive` exits `0` even when `feasible` is `false`; check `feasible` before importing.
- After an interruption or pause, run `tsubasa job resume <job-id>` instead of rerunning `import drive`.
- On `SIGINT`/`SIGTERM`, `import drive` detaches cleanly in HTTP mode and pauses with best-effort share revocation in `--local` mode.

### Jobs and pool maintenance

- `mv --to-pool`, `cp --to-pool`, `account evacuate`, `account remove --evacuate`, `job resume`, and `import drive` wait by default.
- Pass `--detach` in HTTP mode to return `jobId` immediately (the CLI rejects `--detach` in `--local` mode and on upload resumes), then follow with `tsubasa job status <job-id> --follow` (`--limit 0` omits item rows).
- Pausing a live job from another terminal requires both commands to target the same HTTP server because standalone runs hold the writer lock.

### Flag gotchas

| Trap | Behavior |
|---|---|
| `audit` with `--local` | `tsubasa --local audit ...` forces standalone transport; `tsubasa audit --local` runs a local SQLite audit (works with `--server`). |
| `account move-pool` | Global `--pool` never triggers a pool-wide move. Pass `--from-pool <pool>` explicitly. |
| `mv` / `cp` onto an existing folder | Nests the source folder inside the destination by default unless you pass `--merge`. |
| `import drive --dest` | Copies the source folder's children directly into `--dest` rather than nesting under the source folder name. |
| Export lists in PowerShell wrappers | Quote `--include 'folders,files'` and `--fields 'id,name'`, or repeat `--include folders --include files`. |

## Selectors

| Selector | Resolution order and rules |
|---|---|
| **Remote paths** | `--pool <id\|slug\|name>` or `<slug>:/path`. Names with spaces need `--pool` or `TSUBASA_POOL`. Prefix matching requires 2+ characters so Windows drive letters (`C:\...`) never match; missing `/` after `:` exits `2`. |
| **Pools** | `<slug>:/path` or `--pool` -> `TSUBASA_POOL` -> first standard pool (`sort_order ASC, id ASC`). Matches numeric ID, case-insensitive slug, then unique exact case-insensitive name. `export --pool` follows the same matching and `TSUBASA_POOL` fallback (all pools when neither is set). |
| **Accounts** | `accountRef` (`acc_<8-hex>`) -> exact `id` or `email` -> unique case-insensitive email prefix. Ambiguous matches exit `2` with candidates. |

## Automation and scripting

- **JSON output (`--json`).** After global flags parse, `--json` formats CLI-managed output and errors. Stdout emits one JSON payload unless an explicit `--format jsonl` (`export`, `ls`, `find`) or `--format csv` (`export --entity`) takes precedence; progress writes NDJSON to stderr. Extension children own their stdio and exit codes.
- **Errors.** With valid global flags and `--json`, command failures and unsuccessful waited jobs write one `{ ok: false, error: { code, message, exitCode, details, hint } }` object to stderr and exit nonzero (plain text otherwise). Completed jobs with unrevoked temporary shares use `SHARES_NOT_REVOKED`, exit `4`. Run `tsubasa --help` for exit codes `0` through `6`.
- **Email redaction.** Emails mask deterministically by default (`a***e@g***.com`) alongside a non-PII `accountRef`. Only `--show-emails` unmasks them; no environment variable enables unmasking.
- **Non-TTY confirmations.** Without `--yes`, non-interactive runs of `rm --permanent`, `trash purge`, `pool delete`, `account remove`, `outbox drop`, `share clear`, live `share grant-viewer` and live `share grant-editor` exit `2`.

## Transport and locking

| Mode | Trigger | Behavior |
|---|---|---|
| **Auto-discovery** | Default | Probes `GET /api/health` (`250 ms` timeout) on the port in `data/tsubasa.writer.lock` and `http://127.0.0.1:${PORT:-28300}` (`PORT` checked first when set). Uses HTTP when `service === "tsubasa-backend"` and `dbFingerprint` matches the local DB, including Electron ephemeral ports. |
| **Explicit server** | `--server <url>` or `TSUBASA_API_URL` | Probes with a `2 s` timeout, skips `dbFingerprint`, and exits `5` if unreachable without local fallback. Cannot combine with `--local` (exits `2`). |
| **Standalone** | `--local` or `TSUBASA_TRANSPORT=local` | Skips HTTP probing and runs in-process against SQLite and Drive. `--local` conflicts with `--server` or `TSUBASA_API_URL` (exits `2`); `TSUBASA_TRANSPORT=local` conflicts with `TSUBASA_API_URL` (exits `2`), is overridden by explicit `--server`, and is compatible with `--local`. |
| **Home override** | `--home <dir>` or `TSUBASA_HOME` | Sets the root for `data/`, `.oauths/`, and `extensions/`. Defaults to the package root from `import.meta.url`, never `process.cwd()`. |

### Writer lock, backups, and outbox drain

- **Writer lock (`data/tsubasa.writer.lock`).** Standalone writes acquire the lock atomically and release it on exit (including `SIGINT`/`SIGTERM`), re-checking `/api/health` first unless `--local` or inherited `TSUBASA_TRANSPORT=local` is set. Live lock contention with no matching server exits `4` (`WRITER_LOCK_HELD`); the CLI removes stale locks from dead processes.
- **Reads vs downloads.** Standalone reads lock only when SQLite `user_version` needs a migration, then release before reading. Standalone downloads record transfer bytes so they take the lock; `--verify-only` and `--dry-run` stay read-only.
- **Database backup (`db backup <dest>`).** Runs locally as a read-only SQLite snapshot with no HTTP probe and no writer lock. Exits `2` with `--server`/`TSUBASA_API_URL` or if `<dest>` resolves to the active DB.
- **Outbox drain.** Before exiting, standalone writes drain newly queued `drive_outbox` rows for up to `30 s` unless `--no-wait-outbox` is passed or interrupted, warning on stderr if rows remain or go dead.
