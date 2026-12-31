# 05 CLI transfers and automation

## Handles and entry points

Run `node dist/cli/index.js` directly so npm banners can't pollute stdout. Use `tsubasa --help` and the [CLI guide](../../../../src/cli/README.md) for syntax and exit codes.

| Probe | Expected result |
| --- | --- |
| `status --json` | `transport.mode` is `http` and `transport.serverUrl` matches `urls.server`. |
| `--local mkdir /blocked --json` while the daemon holds the lock | Exit `4` with `WRITER_LOCK_HELD`. |
| `--server <unreachable-loopback-url> status --json` | Exit `5` with `SERVER_UNREACHABLE` and no local fallback. |
| `rm --permanent /small.bin --json` with an existing fixture and no TTY | Exit `2` without `--yes`. The file remains. |

## Checks and side-effect proof

- Upload known files up to 5 MiB and above 5 MiB to exercise direct and resumable uploads. Pipe a third payload through `upload - /stdin.bin --size <bytes>`. Compare the catalog and Fake Drive sizes and hashes.
- Interrupt a file download after it writes bytes. Rerun it with the same destination and check for a `206` resume, matching final bytes and removal of `.part` and `.part.meta.json`. `--verify-only` must leave the destination and sidecars untouched.
- Compare file rows across `export --format json`, `export --format jsonl` and `export --entity files --format csv`. Check that `account list --json` masks fixture emails and `--show-emails` reveals them.
- Before uploading for a pool move, hydrate the fixture with `POST /api/accounts/hydrate/:id` and use the returned account ID. Preview `account move-pool` with `--with-files --dry-run`. After the move, check Drive IDs and trash state in both pools, including nested paths.
- Run a cross-pool `cp` and confirm the `cross_pool_copy` job leaves source files, quotas, and folders intact.

### Drive imports

Use a separate Fake Drive source as in [registerExternalSourceAccount](../../../../test/cli/transfers-and-jobs.test.ts). Only `import auth` should prompt for source authorization.

Check `feasible` and `canPack` in `plan import-drive --json` before copying. Start `import drive` with `--detach` over HTTP. Interrupt `job status <job-id> --follow` and reconnect to the same job. Check the exit code and `activeShareCount` in the job's JSON status. A completed job with unrevoked temporary shares fails the follow command.

## Gotchas

- Use a separate temporary home for successful standalone writes. Leave the daemon's writer lock in place.
- For commands with valid global flags and `--json`, parse the single success document on stdout unless an explicit output format overrides it. Parse each nonempty stderr line as JSON. On failure, match the final `error.exitCode` to the process exit code.
