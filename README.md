# Tsubasa~ Cloud site

Static site for Tsubasa~ Cloud on the standalone orphan `site` branch, hosting `/` (`HomePage` with the embedded interactive demo) and `/data-policy` (`DataPolicyPage`).

## Development

```bash
npm run dev        # Dev server on http://localhost:28302
npm run build      # Static MPA build to dist/
npm run preview    # Preview built dist/ on http://localhost:28303
npm run typecheck  # TypeScript check without emitting files
```

`VITE_SITE_ORIGIN` defaults to `https://tsubasa.moe.page`. Builds derive the Vite asset base path from its pathname (`/` for a root domain, or `/<subpath>/`) and rewrite canonical links in HTML, `robots.txt`, and `sitemap.xml`.

## Demo bundle and sync

The homepage embeds the main React client compiled in demo mode. Run sync commands from the `main` repository root with `site` mounted as a worktree at `site/`:

```bash
npm run sync:demo                  # Build dist/demo/ and mirror into site/public/demo/
node scripts/sync-demo.mjs --check # Verify SHA-256 parity between dist/demo/ and site/public/demo/
```

- Keep `public/demo/` committed on `site` so static hosts deploy without checking out `main`. Re-run `npm run sync:demo` from `main` whenever demo-visible client code changes.
- `sync:demo` warns if `src/client/shell/GhostWorkspaceBackdrop.tsx` lags behind recent workspace chrome commits.
- Standard desktop and localhost builds (`npm run build:web`) strip all demo modules. Demo builds use relative asset paths, IndexedDB (`tsubasa-demo-v1`, metadata only), and the separate `tsubasa-demo-theme-choice` storage key.

## Host and demo contracts

- **Iframe isolation.** `DemoWindow` embeds `public/demo/index.html`, masks host grain (`.grain-masked-none`) to avoid double-graining, and pins `color-scheme: light dark` on the iframe so `/demo/` `'auto'` mode follows OS `prefers-color-scheme` instead of the host page's pinned theme.
- **Ready gate.** A themed `[data-demo-cover]` overlay covers the iframe until the demo posts same-origin `tsubasa:demo-ready`. A `250 ms` fallback timer starts on iframe `onLoad` (or when a queued theme sync awaits `tsubasa:site-theme-applied`) so the iframe never stays hidden.
- **Theme sync.** Home and Data Policy share `tsubasa-site-theme`. Pointer clicks wait for the toggle's rest transition before running the View Transitions radial reveal; cross-tab changes cross-fade when visible or defer until visible.

```mermaid
flowchart LR
    home["Home"] <--> policy["Data Policy"]
    policy --> frame["Demo iframe"]
    home --> frame
    home --> tab["Demo new tab"]
    tab <--> frame
```

- Home sends `tsubasa:site-theme-sync` to the iframe (queuing until `tsubasa:demo-ready` if still loading) and updates demo tabs.
- Data Policy writes `tsubasa-demo-embedded-theme` for the Home iframe. Opening Home or returning to its tab applies that override to `tsubasa-demo-theme-choice` and clears it; going directly to a standalone demo leaves it pending.
- Changing the theme inside either demo clears the override and updates both demos without changing `tsubasa-site-theme`.

## Layout

```text
site/
├─ index.html              # `/` entry HTML with pre-paint theme script
├─ data-policy/index.html  # `/data-policy` entry HTML
├─ vite.config.ts          # MPA config, VITE_SITE_ORIGIN rewrites, clean route middleware
├─ src/
│  ├─ entries/             # Page mount entrypoints (home, data-policy)
│  ├─ pages/               # HomePage and DataPolicyPage
│  ├─ components/          # SiteLayout, SiteHeader, DemoWindow, DitherCanvas, BrandMark, RevealingFooter
│  └─ ...                  # Dither renderer/cursor, theme & transition helpers, StyleX tokens, global CSS
└─ public/
   ├─ assets/              # Banner images and brand mark
   ├─ fonts/               # Self-hosted Montserrat and Pixelify Sans woff2
   ├─ demo/                # Synced static demo bundle (committed on site branch)
   ├─ robots.txt           # Rewritten with VITE_SITE_ORIGIN on build
   └─ sitemap.xml          # Rewritten with VITE_SITE_ORIGIN on build
```
