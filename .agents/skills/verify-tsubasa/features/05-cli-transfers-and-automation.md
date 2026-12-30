# 05: CLI transfers and automation

## Sub-features

- Compiled CLI execution (`node dist/cli/index.js`) across HTTP auto-discovery and standalone `--local` transport (`src/cli/transport.ts`).
- Uploads (`src/cli/commands/upload.ts`): single-shot fast path (`<= 5 MiB`), resumable chunked path (`> 5 MiB`, default `8 MiB` chunks), and single-file stdin (`-`) with `--size`.
- Downloads (`src/cli/commands/download.ts`): client-side `.part` + `.part.meta.json` HTTP 206 Range resume, bounded stream retries, verified destination skips, `--verify-only`, and stdout streaming (`-`).
- Canonical catalog export (`src/cli/commands/export.ts`) in `json`, `jsonl`, and `csv` with `--entity` and `--fields`.
- Non-TTY `--yes` destructive guards, writer-lock conflict handling, explicit `--server` failure, deterministic email masking (`--show-emails` opt-in), and exit codes `0..6`.
- Account move eligibility (`movePoolMode` alongside `canSwitchPool`), single and bulk pool moves (`<account...>`, `--from-pool`, `--stdin`) with `--with-files` folder pruning, and source-pool capacity checks with `--evacuate`.

## How to get to it (user POV)

1. Build the CLI bundle once: `npm run build:cli`.
2. Start an isolated stack with `node scripts/verify-env.mjs up --accounts 2 --no-serve-static` and run `node scripts/verify-env.mjs doctor --run <runDir>`.
3. Spawn `node dist/cli/index.js` as a child process with `stdin: 'ignore'` (non-TTY), inherited `TSUBASA_*` and `PORT` stripped, and `env` copied from `run.json` (`TSUBASA_HOME`, `TSUBASA_DRIVE_ENDPOINT`, `TSUBASA_DRIVE_RETRY_SCALE`).
4. Key commands and flags verified against `src/cli/lib/helpSchema.ts`:
   - `status --json`
   - `upload <local-path|-> <remote-path> [--size <bytes>] [--conflict <reject|replace|keep_both|skip>] [--chunk-size <bytes>] [--progress-interval <ms|s>]`
   - `download <remote-path> [local-path|-] [--verify-only] [--progress-interval <ms|s>]`
   - `export --format <json|jsonl|csv> [--entity <name>] [--fields <cols>] [--trashed <exclude|include|only>]`
   - `account list --json` / `account show <account> --json` (check `canSwitchPool` alongside `movePoolMode`)
   - `account move-pool <account...> | --from-pool <pool> | --stdin --to <pool> [--with-files|--evacuate] [--dry-run]`
   - `rm --permanent <path>` (requires `--yes` in non-TTY mode; exits `2` without it)
   - Global flags: `--pool <id|slug|name>`, `--server <url>`, `--local`, `--home <dir>`, `--json`, `--dry-run`, `--yes`, `--quiet`, `--show-emails`, `--no-wait-outbox`.

## Driving it with Node subprocesses

1. HTTP auto-discovery check: run `node dist/cli/index.js status --json` against the running `verify-env` server. Confirm exit `0`, single valid JSON object on stdout, `transport.mode === "http"`, and masked emails (`v***1@e***.com`) by default.
2. Upload fast path and chunked path:
   - Upload a small file (`<= 5 MiB`) and a chunked file (`> 5 MiB`, e.g. `6 MiB`) with `--json`, plus a stdin upload (`upload - /stdin.bin --size <n> --json`).
   - Verify every stderr line parses as valid NDJSON and stdout parses as one JSON document with `ok !== false`.
3. Download resume and stdout check:
   - Pre-seed a truncated `<dest>.part` and matching `.part.meta.json` (or interrupt and re-run) to confirm HTTP 206 resume completes with verified MD5 and removes `.part` on atomic rename.
   - Inject a Fake Drive stream drop and confirm `download_retry` resumes settled bytes, with at most three attempts. Exhaustion exits `5` and reports the preserved partial path and offset. Check that progress speed measures bytes since the previous emitted tick.
   - Re-run a completed download and confirm `skipped: true`, `hashVerified: true`, and no new media request. Run `--verify-only` against matching, corrupt, missing, and checksum-free files. Confirm no local files or sidecars change and no media request occurs.
   - Pipe one or more remote paths through `--pool <name> download --stdin <new-directory>` and confirm each destination is inside that directory. Duplicate pool names must exit `2` with candidate IDs and slugs.
   - Confirm `stat` and `find`/`ls` JSON label indexed checksums with `hashAlgorithm`. After a download, confirm `account show` reports downloaded bytes while upload quota reset fields remain unchanged.
   - Stream a file to stdout via `download /small.bin -` (without `--json`) and compare raw bytes.
4. Catalog export check: run `export --format json`, `export --format jsonl`, and `export --entity files --format csv --fields id,virtualPath,sizeBytes`, confirming matching file rows and default email masking (unmasked only with `--show-emails`).
5. Exit-code and safety matrix:
   - `rm --permanent /small.bin --json` without `--yes` (non-TTY) exits `2`.
   - `--server http://127.0.0.1:1 status --json` exits `5` (`SERVER_UNREACHABLE`) without creating or touching SQLite.
   - `--local mkdir /blocked --json` while the `verify-env` server holds `data/tsubasa.writer.lock` exits `4` (`WRITER_LOCK_HELD`).
   - An ordinary `--local download` also exits `4` while that lock is held. `--verify-only` remains a read and can check a local file against indexed metadata.
   - `stat /does-not-exist --json` exits `6`.
   - Every non-zero `--json` run writes `{ ok: false, error: { code, exitCode } }` as the final stderr line with `error.exitCode === processExitCode`.
6. Concrete side-effect proof:
   - Every `--json` stdout parses as one object with zero stray log lines, and every stderr line parses as JSON.
   - `GET <urls.fakeDrive>/_control/state` holds uploaded files with matching byte sizes and MD5 hashes.
   - Save command transcripts (argv, stdout, stderr, exit codes) and `/api/debug/state` JSON under `.agents/verification-evidence/<run-id>-05-cli/`.
7. Account pool moves
   - Before uploading, call `POST <urls.server>/api/accounts/hydrate/<seeded-account-id>` for each seeded account to establish its pool root. Use the returned `accountId`. Create a second standard pool. Upload two files to one source account (including one inside a nested folder) and trash one. Confirm `account list --json` and `account show <account> --json` report `canSwitchPool: false` alongside `movePoolMode: "with-files"`.
   - Preview each mode with `--dry-run --json`. Confirm both pools stay unchanged. A blocked plan exits `0` with `canMove: false` and a `blockedReason`.
   - For `--evacuate`, check `evacuation` for receiving accounts and daily budget. Insufficient capacity or targeting every active account in a populated source pool must block the move and set `willEvacuateFirst: false`. Check that human output explains where files stay and which account gets disabled.
   - For `--with-files`, check `fileCount`, `trashedFileCount` and `totalBytes`. A path conflict (single or cross-account batch via `--from-pool`, multi-positional, or `--stdin`) must leave both pools unchanged. Execute a valid move and verify Drive IDs, paths, bytes and trash state. Matching folders merge, emptied source-pool folders and nested subfolders are pruned while shared ancestors remain, managed empty folders and required ancestors appear in the destination catalog, and unmanaged empty folders stay unindexed.
   - Both flags together exit `2`. Either flag targeting the current pool returns `unchanged: true` without changing files or account status. A Share Pool destination remains blocked.

## Gotchas

- Never invoke `npm run tsubasa -- ... --json` when checking strict JSON stdout, because `npm` prints banner lines unless `--silent` is passed. Test the compiled `node dist/cli/index.js` binary directly.
- In PowerShell development runs, use `npm.cmd run --silent tsubasa -- ...` or quote the npm separator as `'--'` so `npm.ps1` forwards global flags before the command.
- Place global flags like `--local` before the command name when targeting `audit` (for example, `tsubasa --local audit --remote`), because `audit --local` selects a local SQLite audit rather than standalone transport.
- `download <remote-path> -` is incompatible with `--json`, folders, and multiple sources (exits `2`).
