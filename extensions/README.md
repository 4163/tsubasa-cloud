# Tsubasa extensions

Runner for local scripts and companion tools built on top of Tsubasa, such as custom catalog exporters, external image and video viewers, or custom file viewers. Extensions live in `<home>/extensions/<name>/` and run as external subprocesses through `tsubasa ext`.

> **Home directory:** `<home>` resolves from `--home` or `TSUBASA_HOME`, defaulting to the package root and never `process.cwd()`.

## Running extensions

```bash
tsubasa ext list                     # List valid and invalid extensions
tsubasa ext list --json
tsubasa ext <name> [args...]         # Run an extension
tsubasa --dry-run --json ext <name>  # Validate manifest and print resolved env without spawning
```

- Global flags placed before `ext` or between `ext` and `<name>` configure Tsubasa. Every token after `ext <name>` passes verbatim to the child process. `ext list` also accepts global flags after `list`.
- `tsubasa ext` only probes `/api/health`. It never opens SQLite or holds `data/tsubasa.writer.lock`, so extensions can run `tsubasa` read and write commands without lock conflicts.

## Manifest and entry validation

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

- `name`: lowercase alphanumeric with hyphens (`^[a-z0-9][a-z0-9-]*$`), matching the directory name. `list` is reserved.
- `description`: non-empty string shown by `tsubasa ext list`.
- `entry`: non-empty relative path inside `extensions/<name>/`. Rejects absolute paths, Windows drive prefixes (`C:`), leading `/` or `\`, lexical escapes (`..`), symlinks or symlinked parent directories resolving outside `extensions/<name>/`, dangling symlinks, missing files, and non-regular files such as directories.
- `runtime`: `node`, `python`, or `exec`. `node` runs `process.execPath`, `python` probes Python 3, and `exec` spawns `entry` directly with `shell: false` (native binary or `+x` script with a shebang on POSIX).
- `minSchemaVersion`: optional positive integer declaring the minimum `tsubasa export` schema version (currently `1`). Values above the current CLI schema version fail validation.
- `tsubasa ext list` scans subdirectories (including symlinks to directories) under `<home>/extensions/` and reports both valid extensions and `invalid` entries covering missing `manifest.json`, malformed JSON, invalid fields, unsupported `minSchemaVersion`, and invalid or missing entry files.

> **Database boundary:** Extensions must never open or write to `data/tsubasa.db` directly. Read catalog data via `tsubasa export` (JSON, streaming JSONL, or CSV) and run mutations through `tsubasa` CLI commands.

## Child environment variables

| Variable | Value |
|---|---|
| `TSUBASA_CLI_BIN` | Resolved CLI entrypoint script, not `node`. Run `node "$TSUBASA_CLI_BIN"` for compiled builds (`dist/cli/index.js`) when `tsubasa` is not on `PATH`; under `npm run tsubasa` it resolves to `src/cli/index.ts`. |
| `TSUBASA_SCHEMA_VERSION` | Current export schema version (`1`). |
| `TSUBASA_TRANSPORT` | `http` when connected to a running server, or `local` in standalone mode. |
| `TSUBASA_HOME` | Resolved Tsubasa home directory. |
| `TSUBASA_POOL` | Set when `--pool` or `TSUBASA_POOL` is active. |
| `TSUBASA_API_URL` | Set only in `http` mode; unset in `local` mode. |

## Runtime, Python 3 detection, and error contracts

- **Subprocess execution.** Children spawn with `shell: false` in the caller's working directory, inherit stdio, and receive forwarded `SIGINT` and `SIGTERM` signals.
- **Python 3 detection.** For `runtime: "python"`, Tsubasa probes candidates with `--version` (`shell: false`) in order: `TSUBASA_PYTHON` when set, then `py -3`, `python3`, `python` on Windows, or `python3`, `python` on POSIX. A candidate matches only when it exits `0` without a spawn error and prints a line matching `/^Python 3\.\d+/` on stdout or stderr; Tsubasa skips Python 2 binaries and non-Python shims.
- **Pre-spawn error contract.** Validation, lookup, Python 3 probe, and spawn failures, including synchronous `spawn()` throws and child `error` events such as `ENOENT` or `EACCES`, write the CLI error format to stderr, or `{ ok: false, error: { code, message, exitCode, details, hint } }` when `--json` precedes `<name>`. Missing Python 3 and spawn failures return `RUNTIME_ERROR` (exit `1`) with `details` fields `extension`, `runtime`, `command`, `argv`, `entryPath`, and `errorCode`. Failed Python 3 probes also include `probedInterpreters` with each attempted `command`, `args`, `status`, `errorCode`, and `version`. Once the child starts, stdio passes through unchanged.

| Condition | Exit code |
|---|---|
| Child process exited normally | Child exit code |
| Child terminated by `SIGINT` / `SIGTERM` / other signal | `130` / `143` / `1` |
| Missing Python 3 interpreter or spawn error (`RUNTIME_ERROR`) | `1` |
| Invalid name, malformed or invalid manifest, unsupported `minSchemaVersion`, invalid or missing `entry` (`VALIDATION_ERROR`), or `--server` / `TSUBASA_API_URL` with `--local` | `2` |
| Explicit `--server` or `TSUBASA_API_URL` unreachable (`SERVER_UNREACHABLE`) | `5` |
| Missing `manifest.json` (`NOT_FOUND`) | `6` |
