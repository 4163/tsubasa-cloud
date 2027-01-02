# Nicotine export

Grant a Google service account Viewer access to Drive folders and export a share manifest for [Nicotine+ Cloud](https://github.com/4163/nicotine-plus-cloud).

```powershell
tsubasa ext nicotine-export --dry-run `
  --pool-dir archive "/Music/Albums" `
  --account-dir acc_12345678 "/Books" "My books" `
  --service-account-email robot@example.iam.gserviceaccount.com
```

Use Python 3.8 or later in standalone mode or against a local Tsubasa server. No pip packages are required. Run `tsubasa ext nicotine-export --help` for all flags.

> **Google Drive shares the whole folder**, including subfolders, files outside Tsubasa, and future uploads. Selecting `/` shares every mapped root for that pool or account.

## Choose directories

Pass at least one `--pool-dir` or `--account-dir`. Repeat or combine them, and quote values with spaces.

| Flag | What gets shared |
|---|---|
| `--pool-dir POOL PATH [NAME]` | Every mapped Drive folder at `PATH` across the pool's accounts |
| `--account-dir ACCOUNT PATH [NAME]` | Only that account's mapped Drive folders at `PATH` |

- `POOL` accepts a standard pool's ID, slug, or name.
- `ACCOUNT` accepts `acc_<8-hex>`, an exact account ID, or a unique prefix. Hydrated accounts normally use their email as their ID.
- `PATH` is an absolute virtual path such as `/Music/Albums`. In Git Bash, set `MSYS_NO_PATHCONV=1` so it is not rewritten to a Windows path.
- `NAME` is the share name in Nicotine+ Cloud. It defaults to the folder name, is required for `/`, and must be unique ignoring case.

## Preview, grant, and import

1. Run with `--dry-run` first to review share names, visibility, warnings, and Drive folder counts.
2. Remove `--dry-run` to grant Viewer access and write `nicotine-drive-shares.json`.
3. In [Nicotine+ Cloud](https://github.com/4163/nicotine-plus-cloud), connect the same service account key, then open **Preferences > Shares > Google Drive > Import Google Drive Shares**.

| Option | Default | Effect |
|---|---|---|
| `--service-account-email EMAIL` | Required | `.gserviceaccount.com` Viewer recipient |
| `--visibility public\|buddy\|trusted` | `public` | Soulseek visibility in the manifest; Drive access stays Viewer |
| `-o`, `--output FILE` | `nicotine-drive-shares.json` | Destination `.json` path in an existing directory |
| `--force` | Off | Replace an existing manifest file; never changes Drive roles |
| `--dry-run` | Off | Preview the plan without granting access or writing a file |

- For `--pool-dir`, if another account later adds a folder under the same virtual directory, rerun with the same share name, `--visibility`, and `--force` or a new output path, then re-import.
- The manifest includes only the service account email and share mappings, with no Tsubasa account details, source paths, credentials, or file contents.
- If a grant fails partway through, confirmed grants stay in place and the destination stays unchanged; retry to reuse existing Viewer access.
- If grants succeed and writing the file fails with `OUTPUT_PUBLISH_FAILED`, move the prepared file from `error.details.recoveryPath` into place.

## JSON and exit codes

Put `--json` or `--dry-run` after `nicotine-export` for the extension. Putting them before `nicotine-export` applies to the Tsubasa launcher instead; add `--json` in both places for [runner errors](../README.md#execution-python-3-detection-and-exit-codes) too.

```powershell
tsubasa --json ext nicotine-export --pool-dir archive "/Music/Albums" --service-account-email robot@example.iam.gserviceaccount.com --json
```

| Result | Stream | Fields |
|---|---|---|
| Progress (`--json`) | stderr | `ts`, `event` (`folder_viewer_progress`), `step` (`preview` or `grant`), `phase` (`verifying` or `granting`), `dryRun`, `completed`, `total`, `failed`, `elapsedMs`, `idleMs`, optional `heartbeat: true` |
| Success | stdout | `ok: true`, `dryRun`, `output`, `shareCount`, `physicalFolderCount`, `warnings` |
| Preview only | stdout | Adds `shares` with `virtualName`, `visibility`, and `physicalFolderCount` |
| Failure | stderr | Final line is `ok: false` and `error`; stdout stays empty |
| `error` | stderr | `code`, `message`, `exitCode`, `details`, `hint` |

- Progress writes to stderr while scans and grants run. Human mode overwrites one line on a TTY or prints newline lines otherwise (`Preview:` for `--dry-run`, `Step 1 of 2 (preview):` and `Step 2 of 2 (grant):` for live exports).
- In `--json` mode, `folder_viewer_progress` NDJSON lines precede the final stdout JSON. On failure, any progress lines precede the single final `ok: false` envelope on stderr.
- A `heartbeat: true` event means folder counts have not changed and the command is still waiting on Drive (`idleMs` reports how long; `elapsedMs` resets for the `grant` step). In server mode, stopping the command may not stop a grant already in progress.
- `output` is the absolute manifest path.
- `warnings` holds `WHOLE_DRIVE_FOLDER`, plus `POOL_ROOT` when selecting `/`.
- Error messages, hints, and details redact email addresses.

| Exit | Meaning |
|---|---|
| `0` | Help, preview, or export succeeded |
| `1` | Runtime, I/O, response, or manifest publish error |
| `2` | Invalid arguments or validation error |
| `3` | CLI quota error |
| `4` | Existing output without `--force`, conflict, overlap, or held writer lock |
| `5` | Authentication, Drive permission, rate limit, or server error, including partial grants |
| `6` | Missing pool, account, or directory |
