# 06: Extensions isolation

## Sub-features

- Extension discovery and manifest validation under `<home>/extensions/<name>/manifest.json` (`src/cli/commands/ext.ts`, `src/cli/lib/extensions.ts`).
- Supported runtimes (`node`, `python` requiring Python 3, `exec` with `shell: false`) and invalid-manifest rejection (reserved name `list`, `../` escape, external or dangling symlinks, missing or directory `entry`, unsupported `minSchemaVersion`).
- Zero-SQLite and zero-writer-lock isolation: `tsubasa ext` only probes `/api/health`, never opens `data/tsubasa.db`, and never acquires `data/tsubasa.writer.lock`.
- Child environment variable contract (`TSUBASA_CLI_BIN`, `TSUBASA_SCHEMA_VERSION`, `TSUBASA_TRANSPORT`, `TSUBASA_HOME`, optional `TSUBASA_POOL`, and `TSUBASA_API_URL` only in `http` mode) and verbatim trailing argument forwarding.

## How to get to it (user POV)

1. Build the CLI once: `npm run build:cli`.
2. Create an isolated temp `$EXT_HOME` (or use `homeDir` from `node scripts/verify-env.mjs up --no-serve-static` for the HTTP-mode test). Strip inherited `TSUBASA_*` and `PORT` before spawning `node dist/cli/index.js`.
3. Seed extension fixtures under `<home>/extensions/<name>/manifest.json`:
   - Valid `node` fixture printing `process.argv.slice(2)` and `TSUBASA_*` env vars, plus optionally calling `node "$TSUBASA_CLI_BIN" export --format jsonl`.
   - Valid `python` fixture (skip if no Python 3 is installed) and `exec` fixture.
   - Invalid fixtures: reserved directory name `list`, symlink escaping `extensions/<name>/`, or `entry: "../outside.js"`.
4. Live CLI commands verified against `src/cli/lib/helpSchema.ts` and `extensions/README.md`:
   - `node dist/cli/index.js ext list --json`
   - `node dist/cli/index.js --dry-run --json ext <name>`
   - `node dist/cli/index.js ext <name> --verbatim --flag --json --help`

## Driving it with Node subprocesses

1. Zero-DB and zero-lock isolation test (standalone mode):
   - Create a fresh empty temp `$LOCKED_HOME` with NO `data/tsubasa.db`, and acquire `data/tsubasa.writer.lock` from a helper holder process.
   - Run `node dist/cli/index.js --home "$LOCKED_HOME" ext <node-fixture> --flag --json --help`.
   - Assert exit `0`, verbatim argv `["--flag", "--json", "--help"]`, `TSUBASA_TRANSPORT === "local"`, `TSUBASA_HOME === $LOCKED_HOME`, `TSUBASA_CLI_BIN` ending in `dist/cli/index.js`, `TSUBASA_API_URL` unset (`undefined`), and `fs.existsSync(path.join(LOCKED_HOME, 'data', 'tsubasa.db')) === false`.
2. Manifest validation check:
   - Run `node dist/cli/index.js --home "$LOCKED_HOME" ext list --json` and confirm valid extensions appear as valid while `list`, escaping symlinks, and missing entries report validation errors.
   - Run `node dist/cli/index.js --home "$LOCKED_HOME" --dry-run --json ext <node-fixture>` and verify the resolved runtime, entry path, and env object print without executing the child.
3. HTTP-mode callback test:
   - Against a live `verify-env` run (`node scripts/verify-env.mjs up --no-serve-static`), place a `node` extension under `$RUN_DIR/home/extensions/export-probe/` that runs `node "$TSUBASA_CLI_BIN" export --format jsonl` and checks exit `0`.
   - Invoke `node dist/cli/index.js --home "$RUN_DIR/home" ext export-probe` and verify `TSUBASA_TRANSPORT === "http"`, `TSUBASA_API_URL === urls.server`, and the child callback returns valid JSONL catalog lines without hitting `WRITER_LOCK_HELD`.
4. Concrete side-effect proof:
   - `data/tsubasa.db` is never created in the lock-only standalone test.
   - Child exit codes pass through unchanged, and invalid extension names/manifests exit `2` (or `6` when `manifest.json` is missing).
   - Save command transcripts and directory listings under `.agents/verification-evidence/<run-id>-06-extensions/`.

## Gotchas

- Global Tsubasa flags (`--home`, `--pool`, `--server`, `--local`, `--dry-run`, `--json`) must appear BEFORE `ext`. Every token after `ext <name>` passes verbatim to the extension.
- `TSUBASA_CLI_BIN` points to the script file (`dist/cli/index.js` or `src/cli/index.ts`), not the `node` executable. Invoke it as `node "$TSUBASA_CLI_BIN"` in Node/shell extensions.
- On Windows, creating symlinks in temp test directories may require Developer Mode or elevated privileges; handle `EPERM` when creating symlink fixtures rather than silently passing without verifying symlink rejection.
