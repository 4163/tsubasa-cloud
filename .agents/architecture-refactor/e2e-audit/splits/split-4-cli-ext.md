# Split 4 audit: CLI and extensions (`cli-ext`)

**Scope:** `src/cli/` (all 22 TypeScript files and `src/cli/README.md`) and `extensions/README.md`.
**Peers:** `s4-protocol` (transport, lock, and protocol lens) and `s4-harness` (harness, observability, and contract lens).
**Status:** Unanimous `[Agreed]` across Split 4, with Split 1 (`#34`) and Split 2 (`#40`, `#43`) seams synced.

## Executive summary

`src/cli/` currently has zero automated tests. Every CLI invocation runs `void main()` at import time (`src/cli/index.ts:307`) and interacts with SQLite, `data/tsubasa.writer.lock`, loopback HTTP, `process.stdin`, `process.stdout`, `process.stderr`, and child extension processes. Static typechecking (`tsconfig.cli.json`) catches compile errors, but it misses transport auto-discovery, writer-lock races, stdout pollution in `--json` mode, resumable transfer edge cases, extension symlink escapes, and exit-code mismatches.

Our independent passes uncovered 16 concrete bugs or contract gaps across transport, extensions, transfers, `jobWaiter`, and redaction. We recommend a 5-part verification spec (`S4-1` through `S4-5`) built around real subprocess execution of compiled `dist/cli/index.js` and `tsx src/cli/index.ts` against isolated temp `TSUBASA_HOME` directories, Split 1's local server, and Split 2's loopback Fake Drive + OAuth HTTP server (`TSUBASA_DRIVE_ENDPOINT`).

## Verified findings and live-code bugs

### 1. Transport, auto-discovery, writer lock, and outbox drain

- **`audit --local` global flag collision (`src/cli/context.ts:261-264`, `src/cli/commands/ops.ts:1095-1098`, `src/cli/lib/helpSchema.ts:224`).** `parseGlobalArgs` consumes `--local` as the global standalone transport flag before `handleAudit` runs. Running `tsubasa audit --local` silently bypasses HTTP auto-discovery and opens SQLite directly, and combining `tsubasa audit --local --server <url>` fails with exit `2`.
- **`--json` stderr pollution on outbox drain timeout or dead rows (`src/cli/transport.ts:439-450`).** When `drainOutbox` times out or leaves dead rows, `close()` writes plain text `Warning: outbox drain finished...` directly to `process.stderr` without checking `--json` or `--quiet`. That breaks the NDJSON-only stderr contract (`src/cli/README.md:44`). Fix: keep the warning non-fatal because stdout already emitted success (`src/cli/index.ts:296-298`), suppress it under `--quiet`, and emit a structured NDJSON `outbox_drain_warning` event in `--json` mode.
- **Hardcoded schema version and incomplete `migrationLock` lifecycle (`src/cli/transport.ts:368-395`).** Read-only standalone mode checks `userVersion < 6` (`transport.ts:371`) instead of importing `CURRENT_SCHEMA_VERSION` from `src/server/db/init.ts:10`. When `migrationLock` is acquired (`transport.ts:374`), it neither registers `process.once('exit')` cleanup nor re-probes `/api/health` on `WriterLockError` like `options.write` does at `transport.ts:329-334`.
- **Stale writer lock left on `SIGINT` or `SIGTERM` (`src/cli/transport.ts:309-325`).** Standalone writes only register `process.once('exit', onExit)`. Unhandled `SIGINT` or `SIGTERM` terminates Node without firing `'exit'`, leaving a stale `data/tsubasa.writer.lock` until the next process reaps it. Add signal cleanup in `transport.ts` to complement Split 1's stale-PID recovery in `src/server/lock.ts`.
- **Duplicate HTTP error parsers mismatch error code and exit code (`src/cli/context.ts:151-204`, `src/cli/transport.ts:111-164`, `src/cli/lib/errors.ts:69-91`).** Both `throwHttpError` and `parseResponseJsonOrThrow` assign `code: 'RUNTIME_ERROR'` to HTTP `429`, `507`, `502`, `503`, and `504` responses when the body omits a `code` field. `mapErrorCodeToExitCode` falls back to `httpStatus` and returns exit `3` or `5`, producing a contradictory envelope with `code: "RUNTIME_ERROR"` and `exitCode: 3` or `5`. Consolidate into one helper and map those statuses to `QUOTA_EXCEEDED` and `UPSTREAM_ERROR`.

### 2. Extension isolation, manifest validation, and runtime probing

- **Reserved name `list` is not rejected (`src/cli/lib/extensions.ts:77-90,151-163`, `src/cli/commands/ext.ts:86`, `extensions/README.md:33`).** `extensions/README.md` documents `list` as reserved, yet `validateExtensionName('list')` returns `{ ok: true }`. An extension at `extensions/list/manifest.json` shows up as valid in `tsubasa ext list`, even though `handleExt` intercepts `subcommand === 'list'` and makes it impossible to execute.
- **`discoverExtensions` misses missing entries, dangling symlinks, and directory entries (`src/cli/lib/extensions.ts:92-137,254-302,358-366`).** `resolveContainedEntryPath` only runs `fs.realpathSync` when `fs.existsSync(candidate)` is true (`:118`), so a dangling symlink pointing outside `extensionDir` passes `discoverExtensions`. `discoverExtensions` also skips the `fs.existsSync(entryPath)` check that `loadExtension` runs at `:358`, marking broken extensions as valid in `ext list`. Neither function checks `stat.isFile()`, so a directory `entry` passes validation and fails later with a raw spawn error (`exit 1`) instead of `VALIDATION_ERROR` (`exit 2`).
- **`probePythonInterpreter` accepts Python 2 (`src/cli/lib/extensions.ts:371-408`).** Line `397` only checks `result.status === 0 && !result.error` without verifying that `--version` output begins with `Python 3.`. On POSIX hosts where `python` is Python 2, this selects the wrong interpreter.
- **Opaque subprocess failure envelopes (`src/cli/lib/extensions.ts:448-453,493-505`).** Missing Python and child `spawn` errors throw `CliError` with `details: null`, hiding `command`, `argv`, `entryPath`, `err.code`, and probed Python candidates. Populating `details` makes CI and Windows failures diagnosable in one turn.

### 3. Chunked upload, stdin streaming, and resumable `.part` downloads

- **Unbounded RAM buffering in `uploadFromStdin` (`src/cli/commands/upload.ts:850-871`).** When piped stdin exceeds `--size`, `sentBytes + effectiveChunk < sizeBytes` turns false and `pendingBuffers` accumulates all remaining stdin in memory until EOF before throwing `VALIDATION_ERROR`. Fail fast as soon as `sentBytes + pendingLen > sizeBytes`.
- **Zero-copy violation doubles chunk upload RAM (`src/cli/commands/upload.ts:511,820`, `src/cli/lib/chunks.ts:3`).** `new Uint8Array(chunkBuf)` copies the `Buffer` instead of creating a view (`new Uint8Array(chunkBuf.buffer, chunkBuf.byteOffset, chunkBuf.byteLength)`), doubling peak in-flight memory past the 32 MiB budget.
- **Download HTTP 206 resume does not validate `Content-Range` (`src/cli/commands/download.ts:721-731`).** When `resumeOffset > 0` and the server returns `206`, the CLI appends bytes to `.part` without checking that `Content-Range` starts at `bytes ${resumeOffset}-`. If an upstream proxy returns a different offset, `.part` silently corrupts until hash verification fails, or succeeds silently if the file has no stored hash.
- **Single-folder download ignores `localLooksLikeDir` (`src/cli/commands/download.ts:963-990`, `src/cli/README.md:69`).** Downloading one folder to an existing directory or trailing slash writes its contents directly into `resolvedLocalBase` instead of `<dir>/<folder-name>/`, because line `988` checks `multipleSources` instead of `multipleSources || localLooksLikeDir`.

### 4. `jobWaiter`, redaction, and automation contracts

- **`account move-pool --evacuate` bypasses `jobWaiter` (`src/cli/commands/accounts.ts:1140-1156`).** Unlike `account evacuate`, `account remove`, `mv --to-pool`, `job resume`, and `import drive`, `handleAccountMovePool` posts `{ wait: true }` even in HTTP mode, skipping NDJSON progress polling, and throws hardcoded `RUNTIME_ERROR` (`exit 1`) on failure instead of calling `assertJobSucceeded`. That drops structured `failedItems`, email scrubbing, and quota or conflict exit-code classification.
- **Fragile substring failure classification in `jobWaiter` (`src/cli/lib/jobWaiter.ts:271-319`).** `classifyJobFailure` matches substrings such as `'google'`, `'drive'`, and `'quota'` across `lastError` and `failedItems[].lastError`. A file path containing `/quota/` or `google_drive_backup.zip` can misclassify a generic failure as exit `3` (`QUOTA_EXCEEDED`) or exit `5` (`UPSTREAM_ERROR`). Prefer structured server error codes with substring fallback only when no code is present.
- **Plain-text stderr and human-output redaction gaps (`src/cli/commands/auth.ts:398,423`, `src/cli/context.ts:429-444`, `src/cli/commands/ops.ts:937,956`).** `auth add` writes `Open this URL to authorize:` to `ctx.stderr` even with `--json` or `--quiet`. `emitSuccess` redacts `data` but does not scrub `humanText`, and `outbox drop` writes `res.warning` to `ctx.stderr` without `scrubEmailsInString`. Note: `AmbiguousAccountSelectorError.candidates` (`src/cli/lib/errors.ts:160`) was verified clean because `src/server/storage/redact.ts:196,239-242` already stores `{ accountRef, maskedEmail }`.

## Agreed verification spec (`S4-1` through `S4-5`)

All items below are `[Agreed]` by `s4-protocol` and `s4-harness`.

### `S4-1` Isolated CLI subprocess harness and compiled-vs-dev parity

- Spawn compiled `node dist/cli/index.js` as the primary target after `npm run build:cli`, with a targeted parity pass on `tsx src/cli/index.ts`.
- Strip inherited `TSUBASA_*` and `PORT` environment variables by default, passing an isolated temp `TSUBASA_HOME` and explicit `TSUBASA_DRIVE_ENDPOINT` or `TSUBASA_DRIVE_RETRY_SCALE` only when a test configures Split 2's fake Drive server.
- Enforce strict `--json` stream invariants on every JSON run: stdout contains exactly one valid JSON document with zero stray lines, including during fresh `--local` schema initialization when server modules are dynamically imported (`src/cli/transport.ts:359-365`), and every stderr line is either a valid NDJSON progress event or the `{ ok: false, error: { code, message, exitCode, details, hint } }` error envelope.

### `S4-2` Transport auto-discovery, writer lock, and outbox drain

- **Auto-discovery and `dbFingerprint` matching:** Start a real Split 1 server on an ephemeral port (`127.0.0.1:0`) recording its port in `data/tsubasa.writer.lock`. Verify `tsubasa status --json` routes over HTTP when `dbFingerprint` matches, and falls back to `--local` when another server on the default port has a different `dbFingerprint`.
- **Explicit server no-fallback and flag conflicts:** Verify `--server http://127.0.0.1:<dead-port>` and `TSUBASA_API_URL` exit `5` (`SERVER_UNREACHABLE`) without opening SQLite, and `--server` combined with `--local` exits `2`.
- **Writer lock contention and TOCTOU re-probe:** Hold `data/tsubasa.writer.lock` from a live child process and verify a standalone write exits `4` (`WRITER_LOCK_HELD`). Verify that if a server binds HTTP during lock contention, the CLI re-probes `/api/health` and forwards over HTTP. Verify `SIGINT`/`SIGTERM` cleanup and stale-lock recovery.
- **Outbox drain timing:** In `--local` mode with a queued `drive_outbox` row, verify default write waits for drain before exiting, `--no-wait-outbox` exits immediately leaving the row pending, and a drain timeout or dead row emits structured NDJSON `outbox_drain_warning` in `--json` mode instead of plain text.

### `S4-3` `tsubasa ext` zero-DB/zero-lock isolation and fixture runners

- Create temp `TSUBASA_HOME/extensions/` fixtures covering `node`, `python` (gated on Python 3 availability), `exec`, and invalid manifests: `../` path escape, external symlink, dangling external symlink, reserved name `list`, missing `entry`, directory `entry`, and `minSchemaVersion > 1`.
- **Zero-DB / zero-lock proof:** Hold `data/tsubasa.writer.lock` from another process on a temp home with no `data/tsubasa.db`, run `tsubasa ext <node-fixture> --flag --json --help`, and assert exit `0`, no `tsubasa.db` file created, verbatim argument forwarding after `ext <name>`, exact `TSUBASA_CLI_BIN`, `TSUBASA_SCHEMA_VERSION`, `TSUBASA_TRANSPORT`, `TSUBASA_HOME`, `TSUBASA_POOL`, and `TSUBASA_API_URL` unset in `local` mode and set in `http` mode.
- **Compiled callback and signal forwarding:** Run a compiled-CLI extension fixture that executes `node "$TSUBASA_CLI_BIN" export --format jsonl` and parses the catalog. Verify child non-zero exit passthrough and `SIGINT` (`130`) / `SIGTERM` (`143`) forwarding.

### `S4-4` Resumable transfer protocol and `jobWaiter`

Run against Split 1's ephemeral loopback server and Split 2's Fake Drive + OAuth HTTP server (`TSUBASA_DRIVE_ENDPOINT`):

- **Uploads:** Fast path (`<= 5 MiB` multipart) vs chunked resumable path (`> 5 MiB`), `UPLOAD_SESSION_EXPIRED` triggering `/probe` + local prefix MD5 rehash + completion (`src/cli/commands/upload.ts:536-555`), `LOCAL_FILE_CHANGED` (`exit 4`) when source shrinks mid-upload, and stdin `-` upload with `--size` match, short stream, and overflow fail-fast.
- **Downloads:** `.part` + `.part.meta.json` resume on HTTP `206` (including `Content-Range` start validation), HTTP `200` fallback truncating `.part` to `0`, 0-byte file skipping `Range`, corrupt `.part` failing MD5 and auto-recovering on retry (`src/cli/commands/download.ts:647-679`), single-folder `localLooksLikeDir` placement, stdout `-` byte/hash verification, and `--progress-interval 0` vs default NDJSON `download_*` / `verify_*` events.
- **`jobWaiter`:** Verify HTTP polling progress NDJSON events, non-zero exit codes on `failed`, `paused` (`DAILY_TRANSFER_CAP` -> exit `3`), and `cancelled` (`exit 4`), and `account move-pool --evacuate` parity with `jobWaiter`.

### `S4-5` Automation contract, export, redaction, non-TTY guards, Windows paths, and help schema

- **`tsubasa export`:** Verify JSON, streaming JSONL, and CSV parity across HTTP and `--local`, `--fields` projection preserving `_type` in JSONL and filling missing keys with `null`, RFC 4180 CSV escaping (commas, quotes, newlines), `--trashed` modes, and default email masking vs `--show-emails`.
- **Non-TTY `--yes` matrix:** Spawn all 6 destructive commands (`rm --permanent`, `trash purge`, `pool delete`, `account remove`, `outbox drop`, `share clear`) with `stdin: 'ignore'`. Assert each exits `2` (`CONFIRMATION_REQUIRED`) without `--yes`, succeeds with `--dry-run` without `--yes`, and executes with `--yes`.
- **Exit-code `0..6` contract matrix:** Assert live subprocess exit codes `0` (success), `1` (runtime), `2` (usage/validation/missing `--yes`/ambiguous account), `3` (quota/ceiling/24h cap), `4` (conflict/writer lock/Share Pool read-only), `5` (auth/upstream/unreachable explicit `--server`), and `6` (not found for path/pool/account/job/extension).
- **Redaction and Windows path boundaries:** Verify raw emails never appear in stdout, stderr, or error envelopes unless `--show-emails` is passed. Verify `C:\data\file.bin` and `C:/data/file.bin` parse as local (`isRemote: false`), `archive:/path` parses as remote (`isRemote: true`), and `resolveContainedEntryPath` rejects `C:foo.js` and `C:\foo.js`.
- **Help schema parity:** Assert `CLI_HELP_SCHEMA.commands` matches `COMMAND_HANDLERS` (`src/cli/index.ts:65-91`) 1:1 and `tsubasa [cmd] [sub] --help --json` emits valid JSON.

## Dropped items (`[Dropped]`)

- Pure unit tests mirroring `formatBytes`, `formatDuration`, or `renderTable` formatting arithmetic.
- Trivial flag-typo or static human help-text snapshot tests.
- Assertions duplicating TypeScript interfaces already enforced by `tsconfig.cli.json`.
- Mocking `fetch` inside individual CLI command handlers when real local HTTP + temp SQLite + Split 2's Fake Drive server exercises the full protocol cleanly.

## Cross-split seams (synced)

- **Split 1 (`#34`):**
  1. `src/server/db/init.ts:10` will export `CURRENT_SCHEMA_VERSION` so `src/cli/transport.ts:371` drops its hardcoded `< 6` check.
  2. `src/server/lock.ts` covers stale-PID recovery and PID reuse; Split 4 adds complementary `SIGINT`/`SIGTERM` lock release in `src/cli/transport.ts`.
  3. Confirmed `GET /api/sync/external-changes/:accountId?refresh=1` (`tsubasa audit --remote --refresh`) only reads SQLite and writes in-memory `discrepancyCache`, so `write: false` in `src/cli/index.ts:104` is safe.
  4. Split 1 owns `/api/export` (JSON/JSONL parity, `EXPORT_SCHEMA_VERSION = 1`) and `src/server/storage/redact.ts`; Split 4 owns CLI `--fields`, CSV formatting, streaming, and CLI error/human output redaction.
- **Split 2 (`#40`, `#43`):**
  1. Split 2 provides a loopback Fake Drive + OAuth HTTP server behind `TSUBASA_DRIVE_ENDPOINT` and `TSUBASA_DRIVE_RETRY_SCALE` with `/_control/*` fault injection.
  2. Split 4's `S4-1` subprocess harness forwards those env vars when configured so `dist/cli/index.js` runs `upload`, `download`, `import drive`, and `sync` end-to-end across both HTTP and `--local` modes without live Google OAuth.
