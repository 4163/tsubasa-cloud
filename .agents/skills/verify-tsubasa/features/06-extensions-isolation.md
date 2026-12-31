# 06 Extension isolation

## Handles and entry points

Install fixtures under `extensions/<name>/` in the isolated home using the [extension guide](../../../../extensions/README.md). Run `node dist/cli/index.js` with global flags before `ext`.

| Command | Inspect |
| --- | --- |
| `ext list --json` | Valid fixtures in `extensions` and rejection reasons in `invalid` |
| `--dry-run --json ext <name>` | Runtime, entry path and child environment without executing the entry |
| `ext <name> --json --help` | The child receives both flags verbatim and owns stdout |

## Checks and side-effect proof

- Use a `node` fixture that prints its arguments and selected environment variables. Check that the launcher returns the child exit code.
- Exercise `python` with Python 3 and `exec` with a native executable or an executable script on POSIX.
- Add an extension named `list`, an entry pointing to `../outside.js` and a symlink to an outside file. Check the invalid entries in discovery. A rejected entry must never run.
- For standalone isolation, install the Node fixture in a fresh temporary home without a database. Hold its writer lock as in the [extension tests](../../../../test/cli/extensions.test.ts). Run `--home <temp-dir> --local ext <name> --json --help` without any child CLI callback.
- Verify that `TSUBASA_HOME` matches the temporary home, `TSUBASA_TRANSPORT` is `local` and `TSUBASA_API_URL` is absent. The lock must remain intact and `data/tsubasa.db` must stay absent.
- In the running stack, check `TSUBASA_TRANSPORT=http` and `TSUBASA_API_URL` against `urls.server`. Have the child run `node "$TSUBASA_CLI_BIN" export --format jsonl` and find a known catalog entry while the daemon holds the lock.

## Gotchas

- `TSUBASA_CLI_BIN` points to the CLI script. Extensions must never open SQLite directly.
- On Windows, `EPERM` during symlink creation means the fixture failed to start. Report the untested case or exercise a directory junction. A setup error cannot prove rejection.
- Release the test lock and remove the separate home in `finally`.
