# Tsubasa extensions

Subprocess runner for local companion tools under `<home>/extensions/<name>/`. Extensions read catalog data through `tsubasa export` and run mutations through `tsubasa` CLI commands.

> **Home directory:** `<home>` resolves from `--home` or `TSUBASA_HOME`, defaulting to the package root and never `process.cwd()`.

## Running extensions

```bash
tsubasa ext list                     # List valid and invalid extensions
tsubasa ext list --json
tsubasa ext <name> [args...]         # Run an extension
tsubasa --dry-run --json ext <name>  # Validate manifest and print resolved env without spawning
```

- Global flags before `ext` or between `ext` and `<name>` configure Tsubasa (`ext list` also accepts global flags after `list`). Every token after `ext <name>` passes verbatim to the child process.
- `tsubasa ext` only probes `/api/health`. It never opens SQLite or holds `data/tsubasa.writer.lock`, so extensions can invoke `tsubasa` read and write commands without lock conflicts.

> **Database boundary:** Extensions must never open or write `data/tsubasa.db` directly.

## Manifest contract

Each extension requires a JSON object in `extensions/<name>/manifest.json`:

```json
{
  "name": "my-tool",
  "description": "Short summary of what this extension does",
  "entry": "main.py",
  "runtime": "python",
  "minSchemaVersion": 1
}
```

- `name`: matches `^[a-z0-9][a-z0-9-]*$` and the directory name (`list` is reserved).
- `description`: non-empty string shown by `tsubasa ext list`.
- `entry`: non-empty relative path resolving to a regular file inside `extensions/<name>/` (rejects absolute paths, drive prefixes, `..` escapes, non-files, and external or dangling symlinks).
- `runtime`: `node` (runs `process.execPath`), `python` (probes Python 3), or `exec` (spawns `entry` directly with `shell: false`).
- `minSchemaVersion`: optional positive integer declaring the minimum `tsubasa export` schema version (currently `1`).

`tsubasa ext list` scans subdirectories (including directory symlinks) under `<home>/extensions/` and reports both valid extensions and `invalid` entries with their validation errors.

## Child environment variables

| Variable | Value |
|---|---|
| `TSUBASA_CLI_COMMAND_JSON` | JSON array containing the executable, any required loader flags (such as `--import` for `tsx` in dev), and the resolved CLI entrypoint. Run these argv tokens directly with `shell: false` instead of assuming `node "$TSUBASA_CLI_BIN"` works in dev. |
| `TSUBASA_CLI_BIN` | Resolved CLI entrypoint script (kept for compatibility; resolves to `src/cli/index.ts` under `npm run tsubasa` and `dist/cli/index.js` in compiled builds). |
| `ELECTRON_RUN_AS_NODE` | Set to `1` when spawned from Electron so `TSUBASA_CLI_COMMAND_JSON` runs the CLI in Node mode instead of launching the desktop app. |
| `TSUBASA_SCHEMA_VERSION` | Current export schema version (`1`). |
| `TSUBASA_TRANSPORT` | `http` when connected to a running server, or `local` in standalone mode. Child CLI callbacks inherit `local` and stay standalone unless passed explicit `--server` (combining `TSUBASA_TRANSPORT=local` with `TSUBASA_API_URL` exits `2`). |
| `TSUBASA_HOME` | Resolved Tsubasa home directory. |
| `TSUBASA_POOL` | Set when `--pool` or `TSUBASA_POOL` is active. |
| `TSUBASA_API_URL` | Set only in `http` mode; unset in `local` mode. |

## Execution, Python 3 detection, and exit codes

- **Subprocess execution.** Children spawn with `shell: false` in the caller's working directory, inherit stdio, and receive forwarded `SIGINT` and `SIGTERM`.
- **Python 3 detection.** For `runtime: "python"`, Tsubasa probes `--version` (`shell: false`) in order: `TSUBASA_PYTHON` if set, then `py -3`, `python3`, `python` on Windows (`python3`, `python` on POSIX). Only exit `0` printing `/^Python 3\.\d+/` matches.
- **Pre-spawn errors.** Validation, lookup, Python 3 probe, and spawn failures write the standard CLI error format to stderr (or `{ ok: false, error: ... }` with `--json` before `<name>`). Once the child starts, stdio passes through unchanged.

| Condition | Exit code |
|---|---|
| Child process exited normally | Child exit code |
| Child terminated by `SIGINT` / `SIGTERM` / other signal | `130` / `143` / `1` |
| Missing Python 3 interpreter or spawn error (`RUNTIME_ERROR`) | `1` |
| Invalid name, manifest, `minSchemaVersion`, `entry` (`VALIDATION_ERROR`), or `--server`/`TSUBASA_API_URL` with `--local` | `2` |
| Explicit `--server` or `TSUBASA_API_URL` unreachable (`SERVER_UNREACHABLE`) | `5` |
| Missing `manifest.json` (`NOT_FOUND`) | `6` |

## Bundled extensions

| Extension | What it does |
|---|---|
| [`monochrome-export`](./monochrome-export/README.md) | Grants a service account Editor access to Drive folders and writes an archive manifest for Miss Monochrome. |
| [`nicotine-export`](./nicotine-export/README.md) | Grants a service account Viewer access to Drive folders and writes a share manifest for [Nicotine+ Cloud](https://github.com/4163/nicotine-plus-cloud). |
| [`snap-export`](./snap-export/README.md) | Exports a pool or directory as a ZIP of data and HTML outputs for the three [snap](https://github.com/4163/snap) variants. |
