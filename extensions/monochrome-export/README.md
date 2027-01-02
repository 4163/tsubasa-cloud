# Monochrome export

Grant a Google service account Editor access to selected Drive folders and export an archive manifest for Miss Monochrome.

> **Editor access is persistent.** The service account can modify the whole Drive folder, including subfolders, unindexed files and future uploads. The manifest lists only active files in Tsubasa's catalog. Every live run requires `--yes`, even when all grants already exist.

Use Python 3.8 or later and a local Tsubasa server or standalone CLI. No pip packages are required. Run `tsubasa ext monochrome-export --help` for the command reference.

## Preview and grant access

Pass only the service account email to Tsubasa. This PowerShell example selects the pool's pictures and one account's recordings.

```powershell
$selection = @(
  '--pool-dir', 'archive', '/Pictures', 'photos',
  '--account-dir', 'acc_12345678', '/Recordings/Live', 'concerts',
  '--service-account-email', 'robot@example.iam.gserviceaccount.com'
)
tsubasa ext monochrome-export @selection --dry-run
```

Check the source names, file counts and physical Drive folder counts. Remove any unwanted sources, including empty ones, before granting access.

```powershell
tsubasa ext monochrome-export @selection --yes
```

Each live run rechecks the selected folders, grants access without notification emails and verifies the folder IDs before publishing the manifest.

- To refresh an existing manifest, sync Tsubasa, preview with `--dry-run --force`, then export with `--yes --force`.
- Removing a source leaves its Drive permission in place. To revoke access, remove the service account in each affected folder's **Share** dialog in Google Drive.

| Option | Effect |
|---|---|
| `--pool-dir POOL PATH [NAME]` | Select every mapped folder at `PATH` across a standard pool. Use its numeric ID, slug or unique name. |
| `--account-dir ACCOUNT PATH [NAME]` | Select only that account's mapped folders. Prefer the `acc_<8-hex>` reference from `tsubasa account list`. An exact account ID or unique prefix also works. |
| `--service-account-email EMAIL` | Required recipient ending in `.gserviceaccount.com`. |
| `--dry-run` | Check permissions, count active files and validate the destination without granting access or writing a manifest. |
| `--yes` | Confirm Editor access and write the manifest. Mutually exclusive with `--dry-run`. |
| `-o`, `--output FILE` | Defaults to `monochrome-drive-archive.json` in the current directory. Use a `.json` path in an existing directory. Symlinks are rejected. |
| `--force` | Allow an existing destination, including during preview. Only a live run replaces it. This flag never overrides Drive roles. |
| `--json` | Print a machine-readable summary and progress events. |

Repeat or combine the directory flags to select at least one directory. Selecting the same Drive folder twice or both a folder and its descendant on the same account fails with `OVERLAPPING_TARGETS`.

- `PATH` is an absolute virtual path. In Git Bash, set `MSYS_NO_PATHCONV=1` to preserve it. Selecting `/` shares all mapped roots in the selected pool or account and requires an explicit `NAME`.
- `NAME` is the source ID and defaults to the folder name. Names must be unique ignoring case and cannot contain `:`. Tsubasa reserves `drive` and `path` in any case.

Tsubasa reuses Editor grants without an expiry. Viewer, Commenter, expiring, inherited or mixed permissions cause `ROLE_CONFLICT`. If [nicotine-export](../nicotine-export/README.md) already granted Viewer access to the same folder, use a separate service account. Higher roles return `STRONGER_PERMISSION`.

## Archive manifest

The UTF-8 JSON manifest omits credentials, file contents, pool IDs and pooled account emails. Check names and paths for personal information before sharing.

```json
{
  "format": "miss-monochrome-archive",
  "version": 2,
  "exportedAt": "2026-01-02T03:04:05.000Z",
  "serviceAccountEmail": "robot@example.iam.gserviceaccount.com",
  "sources": [
    {
      "id": "photos",
      "rootPath": "/Pictures",
      "role": "writer",
      "folderIds": ["folderA", "folderB"],
      "directoryIds": {"Scans": "a1"},
      "directories": {
        "Scans": [
          {
            "id": "driveFile1",
            "itemId": 1,
            "name": "cover.jpg",
            "sizeBytes": 1234,
            "mimeType": "image/jpeg",
            "updatedAtMs": 1735689600000
          }
        ]
      }
    }
  ]
}
```

`exportedAt` is the latest catalog export time across sources, in UTC. Both `mimeType` and the catalog timestamp `updatedAtMs` in Unix milliseconds can be `null`.

`directoryIds` maps each path in `directories` to its Snap directory ID. Both maps use paths relative to `rootPath` and omit directories with no active files of their own. If the root contains files, `directoryIds` includes `"": ""`.

Each file has a Drive `id` and a Snap `itemId`, its 1-based position among files in that directory.

To match [`snap-export`](../snap-export/README.md) IDs, use the same pool, root and catalog snapshot after `tsubasa sync`.

| Source | Snap account filter | Directories counted for IDs |
|---|---|---|
| `--pool-dir` | None | All, including empty directories |
| `--account-dir` | One `--include-account` for that account | Only paths to that account's files |

Exporting a subtree separately, using `--exclude-account` or repeating `--include-account` can change IDs.

## JSON output and recovery

Put `--dry-run`, `--yes` and `--json` after `monochrome-export`. A global `--dry-run` previews only the launcher. For JSON [launcher errors](../README.md#execution-python-3-detection-and-exit-codes) too, use `tsubasa --json ext monochrome-export @selection --dry-run --json` in PowerShell.

| Result | Stream | Fields |
|---|---|---|
| Success | stdout | One object with `ok: true`, `dryRun`, absolute `output`, `shareCount`, `physicalFolderCount`, `fileCount`, `totalBytes`, `warnings` |
| Preview only | stdout | Adds `shares[]` with `name`, `physicalFolderCount`, `fileCount`, `totalBytes` in selection order |
| Progress | stderr | NDJSON with `ts`, `event: "folder_editor_progress"`, `step`, `phase`, `dryRun`, `completed`, `total`, `failed`, `elapsedMs`, `idleMs`, optional `heartbeat: true` |
| Failure | stderr | Final line contains `ok: false` and `error` with `code`, `message`, `exitCode`, `details`, `hint`. Stdout stays empty. |

`step` is `preview` or `grant`. Both start with `phase: "verifying"`. Only the grant step proceeds to `"granting"`. Progress counts refer to physical folders. On a heartbeat, `idleMs` measures the wait since the last progress update.

- With `--json`, stderr contains only NDJSON. The stdout `warnings` array includes `WHOLE_DRIVE_FOLDER`, plus `POOL_ROOT` for a root selection and `EMPTY_SOURCE` if some sources have no active files.
- Check `shares[].fileCount` for empty sources. Text mode names them on stderr. Empty sources still receive Editor access. If all are empty, `EMPTY_SELECTION` stops the export before any grant or publication.
- For `PLAN_CHANGED`, preview again. For `PARTIAL_GRANT`, check `error.details.permissions`. Confirmed grants remain and the destination stays unchanged. Retry to reuse confirmed grants.
- For `OUTPUT_PUBLISH_FAILED`, Editor access succeeded. Move the prepared file to the intended destination. Text mode prints the error code and a `Recovery file:` line on stderr. JSON mode reports the path in `error.details.recoveryPath` and sets `error.details.editorAccessGranted` to `true`.

| Exit | Meaning |
|---|---|
| `0` | Help, preview or export succeeded |
| `1` | Runtime or I/O error, `CLI_UNAVAILABLE`, `INVALID_CATALOG`, `UNSUPPORTED_SCHEMA`, `INVALID_RESPONSE` or `OUTPUT_PUBLISH_FAILED` |
| `2` | `USAGE_ERROR`, `VALIDATION_ERROR`, `CONFIRMATION_REQUIRED` or an ambiguous selector |
| `3` | CLI quota error |
| `4` | Conflict, including `OUTPUT_EXISTS`, `NAME_CONFLICT`, `EMPTY_SELECTION`, `OVERLAPPING_TARGETS`, permission conflicts, changed plans or a held writer lock |
| `5` | Authentication, Drive denial, rate limit, server error or partial grant |
| `6` | Missing pool, account or directory |

The extension passes through CLI exit codes `1` to `6` and maps other nonzero callback codes to `1`. A failed callback without a valid error response reports `CLI_FAILED`.
