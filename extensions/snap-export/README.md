# Snap export

Export a pool or directory as a ZIP of searchable [snap](https://github.com/4163/snap) file lists. The ZIP omits file contents and Drive links.

The extension requires Python 3.7 or later and uses only the standard library. It reads the catalog through `tsubasa stat` and `tsubasa export` without opening SQLite directly or scanning Drive.

```bash
tsubasa ext snap-export --help
tsubasa ext snap-export --pool "Media Archive"
tsubasa ext snap-export archive:/Pictures/Photobooks --variant single-file_dom
tsubasa ext snap-export archive:/Pictures --include-account acc_1234abcd --title "Picture archive" -o pictures.zip
```

## Target and output

Pass a directory path or `<slug>:/path`. The listing starts at that directory, defaults to `/`, and excludes trashed files.

- The pool prefix and `--pool` after `snap-export` override the inherited pool. If you supply both, they must select the same pool.
- With neither, Tsubasa uses the global `--pool`, then `TSUBASA_POOL`, then the first standard pool by sort order and ID.
- `--pool` checks numeric ID, then slug, then unique exact name. Slug and name comparisons ignore case.

| Option | Default | Override |
|---|---|---|
| `-o`, `--output` | `snap-<pool-slug>[-<path-slug>].zip` in the current directory | Choose a `.zip` file in an existing directory. |
| `--force` | Keep an existing ZIP and exit `4` | Replace the ZIP. |
| `--title` | Pool name alone at `/`, otherwise pool name followed by the path | Set the page title and heading. |

For a pool named "Media Archive" with the slug `archive`, exporting `archive:/Pictures/Photobooks` creates `snap-archive-pictures-photobooks.zip` with the heading "Media Archive/Pictures/Photobooks".

Default filenames use up to 48 characters for the pool slug and 96 for the path slug. The path slug joins runs of ASCII letters and digits with hyphens and falls back to `directory` if none remain.

## Opening the ZIP

Extract the ZIP first. It contains `README.txt`, the MIT license in `LICENSE-snap.txt`, and a directory for each selected variant. Use `--variant` to select one or keep the default `all`.

| Variant | Open | Directory data |
|---|---|---|
| `multi-page_json` | Serve `index.html` over HTTP | Fetches `directories.json` from the same directory |
| `multi-page_dom` | Open `index.html` directly | Embedded in the page |
| `single-file_dom` | Open `snap.html` offline | Embedded with all viewer assets |

Keep `snap-script.js`, `snap-style.css`, and `icon-favicon.png` beside each `index.html`. Both multi-page variants include `snippet.html`, a fragment for replacing blocks in an existing snap page.

The viewer lists names and can show sizes and dates. Folder sizes include all listed files below them. The header uses `exportedAt` and entries use catalog `updatedAt`. Both display in the export machine's local time. Catalog updates can differ from Drive modification times.

## Account filters

Repeat `--include-account` to keep files from any selected account or `--exclude-account` to omit them. The flags are mutually exclusive.

Tsubasa checks the account reference `acc_<8-hex>`, then exact ID or email, then a unique email prefix. Matching ignores case and spans all pools. The account must belong to the selected pool.

- Without filters, empty folders remain.
- With filters, only folders on paths to retained files remain. If no files remain, the extension exits `4` without writing a ZIP.
- On success, each included account with no matching files produces a plain-text warning on stderr, even with `--json`.

> Listings omit account attribution. Email addresses in names and the title remain visible. Check both before sharing.

## JSON and exit codes

Put `--json` after `snap-export` for one JSON result per export. Add it before `ext` as well for [runner errors](../README.md#execution-python-3-detection-and-exit-codes).

```bash
tsubasa --json ext snap-export archive:/ --exclude-account scans@example.com --json -o filtered.zip
```

| Result | Stream | JSON object shape |
|---|---|---|
| Success | stdout | `{ ok: true, output, variants, fileCount, folderCount, totalBytes, warnings }` |
| Extension error | stderr, stdout empty | `{ ok: false, error: { code, message, exitCode, details: null, hint } }` |

- `output` is the absolute ZIP path. Counts and bytes reflect the listing. `folderCount` excludes the root.
- The `warnings` array holds `{ code: "ACCOUNT_NO_MATCHES", accountRef }` entries.
- The extension redacts email addresses in error messages and hints. `hint` is a string or `null`.

| Exit | Extension | Tsubasa CLI |
|---|---|---|
| `0` | Export or help succeeded | Success |
| `1` | Runtime or catalog error | Runtime error, including missing Python 3 |
| `2` | Invalid arguments, file target, or account in another pool | Ambiguous or conflicting selectors |
| `3` | Propagated callback quota error | Quota error |
| `4` | Existing output without `--force` or empty filtered result | Conflict |
| `5` | Propagated callback authentication or upstream error | Authentication or upstream error, including an unreachable explicit server |
| `6` | Selected account disappeared from the catalog | Missing pool, target, or account |

The extension passes through exit codes `1` through `6` from `stat` and `export`. Other nonzero callback codes become `1`.
