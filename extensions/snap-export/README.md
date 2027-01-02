# Snap export

Export a pool or directory as a ZIP of searchable [snap](https://github.com/4163/snap) file lists. The ZIP omits file contents and Drive links.

```bash
tsubasa ext snap-export --pool "Media Archive"
tsubasa ext snap-export archive:/Pictures/Photobooks --variant single-file_dom
```

Use Python 3.7 or later. No pip packages are required. Run `tsubasa ext snap-export --help` for all flags.

The extension reads the catalog through `tsubasa stat` and `tsubasa export` without opening SQLite directly or scanning Drive.

## Choose a pool and directory

Pass a directory path or `<slug>:/path`. The listing starts at that directory, defaults to `/` and excludes trashed files.

Tsubasa selects the pool in this order.

1. The path prefix or `--pool` after `snap-export`. If you use both, they must select the same pool.
2. Global `--pool`, then `TSUBASA_POOL`.
3. The first standard pool by sort order and ID.

`--pool` checks numeric ID, then slug, then unique exact name. Slug and name matching ignores case.

## Name the ZIP and page

The examples above use "Media Archive" with slug `archive`. Both write to the current directory by default.

| Default | Pool root | Photobooks directory |
|---|---|---|
| ZIP | `snap-archive.zip` | `snap-archive-pictures-photobooks.zip` |
| Heading | Media Archive | Media Archive/Pictures/Photobooks |

- `-o` or `--output` sets a `.zip` path in an existing directory. Use `--force` to replace an existing file.
- `--title` sets the page title and heading. By default, the path follows the pool name except at `/`.

Default filenames follow `snap-<pool-slug>[-<path-slug>].zip`. The filename uses up to 48 characters of the pool slug and 96 of the path slug.

The exporter lowercases the path and joins groups of ASCII letters and digits with hyphens. If none remain, it uses `directory`.

## Filter by account

```bash
tsubasa ext snap-export archive:/Pictures --include-account acc_1234abcd -o pictures.zip
```

Repeat `--include-account` to keep files from any selected account, or `--exclude-account` to omit them. The flags are mutually exclusive.

Tsubasa checks `acc_<8-hex>`, then exact ID or email, then a unique email prefix. Matching ignores case across all pools. The account must belong to the selected pool.

| Selection | Result |
|---|---|
| No filter | Keep empty folders |
| Any filter | Keep only folders on paths to retained files |
| No files after filtering | Exit `4` without writing a ZIP |
| Only some included accounts match | Warn once per unmatched account on stderr, even with `--json` |

> Listings omit account attribution. Check file and folder names and the title before sharing. Any email addresses there remain visible.

## Open the listing

Extract the ZIP and open the folder for your variant. Use `--variant` to select one or keep the default `all`.

| Variant | Open | Directory data |
|---|---|---|
| `single-file_dom` | `snap.html` offline | Embedded with all assets |
| `multi-page_dom` | `index.html` directly | Embedded in the page |
| `multi-page_json` | `index.html` over HTTP | Fetches `directories.json` |

- Every ZIP includes `README.txt` and the MIT license in `LICENSE-snap.txt`.
- Keep `snap-script.js`, `snap-style.css` and `icon-favicon.png` beside each `index.html`.
- Both multi-page variants include `snippet.html`, a fragment for updating an existing snap page.

The viewer can show sizes and dates next to names. Folder sizes include all listed files below them.

The header uses `exportedAt`. Entries use catalog `updatedAt`, which can differ from Drive modification time. Both use the export machine's local time.

## JSON and exit codes

Pass `--json` after `snap-export` for one result object. Add it before `ext` too for [runner errors](../README.md#execution-python-3-detection-and-exit-codes) once global flags parse.

```bash
tsubasa --json ext snap-export archive:/ --exclude-account scans@example.com --json -o filtered.zip
```

| Result | JSON fields |
|---|---|
| Success on stdout | `ok: true`, `output`, `variants`, `warnings` and the counts below |
| Listing totals | `fileCount`, `folderCount`, `totalBytes` |
| Failure on stderr | `ok: false` and `error`. Stdout stays empty. |
| `error` | `code`, `message`, `exitCode`, `details: null`, `hint` |

- `output` is the absolute ZIP path. `folderCount` excludes the root.
- `warnings` holds `{ code: "ACCOUNT_NO_MATCHES", accountRef }` entries. Warnings on stderr are plain text.
- The extension filters email patterns in messages and hints. `hint` is a string or `null`.

| Exit | Meaning |
|---|---|
| `0` | Export or help succeeded |
| `1` | Runtime or catalog error, including missing Python 3 |
| `2` | Invalid arguments, file target, cross-pool account, ambiguous or conflicting selectors |
| `3` | CLI quota error |
| `4` | Existing ZIP without `--force`, empty filtered result or CLI conflict |
| `5` | CLI authentication or upstream error, including an unreachable explicit server |
| `6` | Missing pool, target or account, including an account lost during export |

The extension passes through exit codes `1` to `6` from `stat` and `export`. Other nonzero callback codes become `1`.
