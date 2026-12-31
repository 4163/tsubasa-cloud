<p align="center">
  <img src="docs/banner-mono.png" alt="Tsubasa~ Cloud logo" />
</p>

# Tsubasa~ Cloud

<p>
  <img src="docs/svg-r44-readme.svg" alt="Tsubasa~ Cloud mark" align="left" width="67" />
  Tsubasa~ Cloud is a local file manager that combines personal Google Drive accounts into storage pools backed by a local index. Each pool syncs its folder structure with Google Drive so your files stay intact and browsable on drive.google.com. <em>See the static page and live demo at <a href="https://tsubasa.moe.page">tsubasa.moe.page</a>.</em>
</p>

## Features

- **Pooled storage.** Combine personal Google Drive accounts into separate storage pools.
- **Synced folder structure.** Files in the same folder stay grouped on one account when space allows, and folder structure syncs between Tsubasa and Google Drive for parity.
- **File manager interface.** Standard workspace with expected file actions (file and folder uploads, downloads, rename, move, copy, trash) and fine-grained control over files, accounts, and pools.
- **Public sharing.** Share individual files or batches of files publicly by copying them into shareable folders on a dedicated read-only Share Pool.
- **External Drive changes and recovery.** Detect edits made directly on drive.google.com to accept them, move over-limit files to Drive root, or rebalance files across accounts. On a new machine, Tsubasa rebuilds your file list directly from your Google Drive accounts.
- **Desktop app, localhost web app, and CLI.** Run the Windows desktop app, open it in a browser on localhost, or use the `tsubasa` CLI for resumable transfers, Google Drive folder imports, and extensions.

> **14.5 GB direct upload limit.** Free Google Drive accounts have 15 GB of storage, and Tsubasa reserves 512 MB for Gmail and Google Photos.

> **750 GB daily upload tracking.** Google Drive caps uploads and server-side copies at 750 GB per account every 24 hours, and Tsubasa tracks usage against that limit.

## Setup

1. **Install or run Tsubasa.**
   - **Windows desktop app:** Download the [latest release](https://github.com/4163/tsubasa-cloud/releases/latest), then install the app, or choose the portable `.zip` and launch the `.exe`.
   - **From source:** Run or build Tsubasa locally using [Node.js](https://nodejs.org/) and `npm`. See [Development](#development) for details.
2. **Set up Google Drive OAuth.** Create a Desktop app OAuth JSON file in Google Cloud Console with the Google Drive API enabled. You can reuse one OAuth JSON file across accounts or create a separate Cloud project per account. See [docs/oauth-setup/](docs/oauth-setup/) for the tradeoffs and full walkthrough with screenshots.
3. **Add Google accounts.** Click **Add account** or drag and drop the OAuth JSON file onto the sidebar, place it in `.oauths/`, or run:
   ```bash
   npm run tsubasa -- auth add <credentials.json>
   ```
   Complete [browser sign-in](docs/oauth-setup/README.md#5-sign-in-and-authorize-your-account) to write `<email>.json` and `<email>.tokens.json` to `.oauths/` and hydrate the account. If you reuse one JSON file across accounts, finish sign-in for each account before importing it again.

## CLI and extensions

The `tsubasa` CLI lets you manage pools, accounts, transfers, external Drive imports, and extensions from the terminal, whether the app is running or not.

```bash
npm run tsubasa -- status
npm run build:cli && npm link   # Install `tsubasa` globally on PATH
```

- CLI commands, flags, transfers, imports, and exit codes: [src/cli/README.md](src/cli/README.md)
- Subprocess extensions under `extensions/<name>/`: [extensions/README.md](extensions/README.md)

## Development

Requires [Node.js](https://nodejs.org/) with `npm`. Run `npm install` first.

```bash
npm run dev          # API (:28300) + Vite UI (:28301) via dev:server and dev:web
npm run dev:server   # Watch-mode Hono server on :28300
npm run dev:web      # Vite frontend dev server on :28301
npm run dev:lan      # Enable LAN access on a running server and open LAN controls
npm run dev:electron # Build web, server, and Electron shell, then launch desktop app
npm run build        # Typecheck src/ and vite.config.ts, build frontend, and compile server into dist/
npm start            # Serve compiled dist/ on :28300 in browser mode (requires build)
npm run preview      # Vite preview server for the built frontend
npm run package:win  # Typecheck, build web/server/electron/CLI, and package NSIS + portable zip in release/
npm run sync:demo    # Build demo bundle and mirror dist/demo/ into site/public/demo/
```

Individual build targets: `build:web`, `build:server`, `build:cli`, `build:electron`, and `build:demo`. Drizzle Kit scripts (`db:generate`, `db:migrate`) target `src/server/db/schema.ts`, while runtime DDL and migrations live in `src/server/db/init.ts`.

### Mobile browser access

LAN access is off by default and resets when the server stops. Controls live under **Mobile browser access** in the Tsubasa taskbar tray, at `http://localhost:28301/lan` under `npm run dev`, and at `http://localhost:28300/lan` under `npm start`. Startup scripts also accept `-- --lan`:

```bash
npm run dev -- --lan           # Build .build/lan-web and start development with LAN on
npm start -- --lan             # Serve dist/ with LAN on; requires npm run build
npm run dev:electron -- --lan  # Build and launch the desktop app with LAN on and the LAN window open
```

Single-use pairing codes authorize mobile browsers at the shown LAN addresses over plain HTTP on a separate port, for trusted networks only.

## Static checks

```bash
npm run typecheck        # TypeScript check for src/ and vite.config.ts (tsconfig.json)
npm run typecheck:all    # TypeScript check across all six root tsconfigs + site/tsconfig.json when present
npm run lint             # oxlint over src/, scripts/, site/src/, test/, configs, and the audit server
npm run check:deps       # dependency-cruiser layer boundaries (.dependency-cruiser.cjs)
npm run check:guardrails # AST guardrails (imports, process.cwd(), route SQL, inline styles, timers, comments)
```

### Tests

| Script | Scope | Prerequisites |
|---|---|---|
| `npm run test:helpers` | Fake Drive server and isolated SQLite/server test helpers (`test/helpers/`) | None |
| `npm run test:server-core` | SQLite schema/migrations, locks, paths, quota/placement, HTTP routes (`test/server-core/`) | None |
| `npm run test:drive` | Delta sync, outbox, discrepancies, resumable uploads, persisted jobs, ZIP64 (`test/drive/`) | None |
| `npm run test:cli` | CLI contracts, transfers, jobs, transport/locks, extensions (`test/cli/`) | `npm run build:cli` |
| `npm run test:client` | Pure client logic, demo/server parity, demo build isolation, tab locks (`test/client/`) | None |
| `npm run test:desktop-build` | Electron `.cjs` preloads, packaging inputs, scripts, `site/` build (`test/desktop/`) | `npm run build:web`, `npm run build:server` (`site/` checks require `site/` worktree) |
| `npm run test:e2e:web` | Demo and live-server browser E2E (`test/e2e/web-demo.spec.ts`, `web-live.spec.ts`) | `npm run build:web`, `npm run build:demo` |
| `npm run test:e2e:desktop` | Isolated Electron CDP smoke E2E (`test/e2e/electron-smoke.spec.ts`) | `npm run build:web`, `npm run build:server`, `npm run build:electron` |
| `npm run test:e2e:site` | Static site preview and synced demo iframe E2E (`test/e2e/site-demo.spec.ts`) | `site/` worktree, `npm run sync:demo` |

Playwright E2E suites require Chromium once via `npx playwright install chromium`.

### Site worktree

The static homepage lives on the standalone orphan `site` branch and is gitignored at `site/` on application branches. Mount it as a worktree before running `npm run sync:demo` (or `node scripts/sync-demo.mjs --check`), `npm run test:e2e:site`, or `site/` coverage in `typecheck:all`, `lint`, `check:deps`, `check:guardrails`, and `test:desktop-build`:

```bash
git worktree add site site
npm --prefix site install
```

Without `site/` mounted, static checks still cover the main repository, and the `site/` suites in `test:desktop-build` and `test:e2e:site` skip cleanly.

- Architecture and styling docs: [docs/roadmap.md](docs/roadmap.md), [docs/styling-guide.md](docs/styling-guide.md).
- Static site, embedded live demo, and `site` branch docs: [site/README.md](https://github.com/4163/tsubasa-cloud/blob/site/README.md).

## Data and OAuth locations

Each launch mode resolves one `<homeDir>` holding `.oauths/` and `data/tsubasa.db`:

| Launch mode | `<homeDir>` |
|---|---|
| **Windows NSIS installer** (release) | `%AppData%\Tsubasa~ Cloud\` |
| **Windows portable `.zip`** | Folder containing `Tsubasa~ Cloud.exe` |
| **CLI** (`tsubasa`, `npm run tsubasa`) | Package root from `import.meta.url` (never `process.cwd()`) |
| **Development** (`dev`, `dev:server`, `dev:electron`, `start`) | Repository root |
| **Override** (`TSUBASA_HOME` or CLI `--home <dir>`) | Resolved override path |

- Portable mode activates when `.portable`, `data/`, or `.oauths/` sits next to `Tsubasa~ Cloud.exe`, storing data there instead of `%AppData%\Tsubasa~ Cloud\`.

## Stack

| Layer | Technology | Role |
|---|---|---|
| **Frontend** | [React 19](https://react.dev) / [TypeScript](https://www.typescriptlang.org) | File explorer UI and client state |
| **Styling** | [StyleX](https://stylexjs.com) / [`unplugin-stylex`](https://github.com/eryue0220/unplugin-stylex) | Compile-time atomic CSS and light/dark tokens |
| **Virtualization** | [TanStack Virtual](https://tanstack.com/virtual) | Virtualized file table, drawers, and modal lists |
| **Build tool** | [Vite](https://vite.dev) | Dev server, HMR, `/api` proxy, web/demo/site bundles |
| **Backend** | [Hono](https://hono.dev) / [`@hono/node-server`](https://github.com/honojs/node-server) | Local and LAN HTTP API, streaming proxy, typed RPC |
| **Database** | [SQLite](https://www.sqlite.org) / [`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3) / [Drizzle ORM](https://orm.drizzle.team) | WAL-mode catalog, transfer ledger, outbox, jobs |
| **Google Drive** | [`googleapis`](https://github.com/googleapis/google-api-nodejs-client) | OAuth 2.0 pool and Drive v3 API |
| **Desktop** | [Electron](https://www.electronjs.org) / [`electron-builder`](https://www.electron.build) | Windows shell, tray menu, downloads, NSIS installer, portable zip |
| **Runtime / CLI** | [Node.js](https://nodejs.org) / [`tsx`](https://tsx.is) / [`dotenv`](https://github.com/motdotla/dotenv) | Server/CLI runtime, TypeScript dev runner, `.env` loading |
| **Static checks** | [Oxlint](https://oxc.rs/docs/guide/usage/linter) / [`dependency-cruiser`](https://github.com/sverweij/dependency-cruiser) | Linting and module boundary enforcement |
| **Testing** | [`node:test`](https://nodejs.org/api/test.html) / [Playwright](https://playwright.dev) / [`@axe-core/playwright`](https://github.com/dequelabs/axe-core-npm/tree/develop/packages/playwright) | Unit, integration, browser/Electron E2E, and accessibility tests |

## Project structure

```text
tsubasa-cloud/
├─ src/
│  ├─ client/             # React 19 + StyleX UI, virtualized table, Hono RPC client, demo runtime
│  ├─ electron/           # Electron main process, preload bridges, tray menu, downloads, server host
│  ├─ server/             # Hono app, LAN access, locks, paths
│  │  ├─ db/              # SQLite WAL connection, Drizzle schema, runtime migrations
│  │  ├─ drive/           # OAuth pool, delta sync, outbox, transfers, jobs, sharing, discrepancies
│  │  ├─ routes/          # Hono API route modules
│  │  └─ storage/         # Headroom math, folder-cohesion placement, catalog export
│  ├─ shared/             # Cross-layer types, storage limits, desktop/LAN contracts, redaction, slug helpers
│  └─ cli/                # tsubasa CLI commands, transport routing, extension runner (see src/cli/README.md)
├─ test/                  # Test helpers, tsx suites (server-core, drive, cli, client, desktop), and Playwright e2e/
├─ site/ (orphan branch)  # Static homepage, data policy, and live demo (see site/README.md)
├─ scripts/               # Dev/LAN/start runners, static checks, demo sync, Windows packaging, verification helpers
├─ build/                 # Desktop icons and NSIS installer include
├─ public/                # Web favicons and touch icons
├─ extensions/            # Extension contract docs and local subprocess extensions (see extensions/README.md)
├─ docs/                  # Roadmap, styling guide, OAuth setup, brand assets
├─ .oauths/               # OAuth client credentials and *.tokens.json (gitignored)
├─ data/                  # Local SQLite database and runtime state (gitignored)
└─ package.json
```

## Attributions

- Architecture: based off of Lauren Tan's [All Code Is Slop (Except Mine)](https://www.youtube.com/watch?v=O_zcc6Xl12g)
- Skills: adapted from [poteto - pstack](https://github.com/cursor/plugins/tree/main/pstack)
- Subdomain: [moe.page](https://moe.page) (see [moepage/subdomain](https://github.com/moepage/subdomain))
- Brand: filtered via [Vayce Comic Book Effect (Manga Ink)](https://vayce.app/tools/comic-book-effect/?profile=manga-ink&finish=0&str=0)
- Fonts: [Montserrat](https://fonts.google.com/specimen/Montserrat) and [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans)
- Icons: [Lucide](https://lucide.dev) and [Material Icons](https://fonts.google.com/icons)

## License

Licensed under [GNU GPL-3.0](LICENSE).
