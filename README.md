# Tsubasa~ Cloud site

Static site for Tsubasa~ Cloud on the standalone orphan `site` branch, hosting the `/` homepage with an embedded interactive demo and `/data-policy`.

## Development

```bash
npm run dev        # Dev server from src/ with hot reload on http://localhost:28302
npm run build      # Static build to dist/
npm run preview    # Serve built dist/ bundle on http://localhost:28303
npm run typecheck  # TypeScript check without emitting files
```

- **Site URL (`VITE_SITE_ORIGIN`).** Defaults to `https://tsubasa.moe.page`. Builds derive the Vite asset base path from this URL (`/` for a root domain, or the URL path under a subpath) and rewrite canonical links in HTML, `robots.txt`, and `sitemap.xml`. Override it with `VITE_SITE_ORIGIN=https://example.com npm run build`.

## Demo bundle and sync

The homepage embeds the main React client compiled in demo mode. Run these commands from the `main` branch repository root with `site` mounted as a worktree at `site/`:

```bash
npm run sync:demo                  # Build dist/demo/ and mirror it into site/public/demo/
node scripts/sync-demo.mjs --check # Verify SHA-256 parity between dist/demo/ and site/public/demo/
```

- **Build isolation.** `npm run sync:demo` compiles the main React app in demo mode into `dist/demo/`, mirrors it into `site/public/demo/`, and warns if `src/client/shell/GhostWorkspaceBackdrop.tsx` lags behind recent workspace chrome commits. Demo builds use relative asset paths and a separate `tsubasa-demo-theme-choice` storage key. Standard desktop and localhost builds (`npm run build:web`) strip all demo code.
- **Parity check and deployment.** Keep `public/demo/` committed on this branch so static hosts deploy without checking out `main`. Run `node scripts/sync-demo.mjs --check` to verify every file, including `index.html`, matches `dist/demo/` by SHA-256, and re-run `npm run sync:demo` from `main` whenever demo-visible client code changes.

## Architecture and contracts

- **Pages and dither surfaces.** `SiteLayout` wraps `/` (`HomePage`) and `/data-policy` (`DataPolicyPage`) with `SiteHeader`, `RevealingFooter`, and `DitherCanvas` (`home-top` and `home-bottom` on `/`, `policy` on `/data-policy`). `ditherRenderer.ts` owns Bayer 4x4 palette selection, surface caching, and `ImageData` drawing. `ditherCursor.ts` owns the shared pointer listener that toggles the `text` cursor on transition pixels outside `header`, `footer`, `a`, `button`, and `[data-demo-window]`.
- **Responsive demo frame and grain exclusion.** `DemoWindow` embeds `public/demo/index.html` in a `16:9` frame up to `1280px` wide (`min-height: 640px`) on desktop, switching to a full-width `540px` tall frame at `<= 768px`. It masks host grain with `.grain-masked-none` to prevent double-graining while staying above `.grain-overlay` and below `SiteHeader`, and pins `color-scheme: light dark` on the iframe so `/demo/` `'auto'` mode follows OS `prefers-color-scheme`.
- **Ready gate and fallback.** `DemoWindow` holds a themed, grained `[data-demo-cover]` overlay over the iframe until `DemoReadyGate` (`useDemoReadySignal`) posts same-origin `tsubasa:demo-ready` on its first animation frame. A `250 ms` fallback timer starts on iframe `onLoad`, or on `tsubasa:demo-ready` when a theme sync is queued, and reveals the iframe if the ready signal or theme ack does not arrive in time.
- **Theme transitions and cross-frame sync.** Home and Data Policy share `tsubasa-site-theme`, falling back to the system theme. `useThemeToggleInteraction.ts` permits mouse hover only for actual mouse events matching `(hover: hover) and (pointer: fine)`. Pointer clicks release focus and wait for the toggle's return transition before requesting the radial reveal; keyboard activation runs immediately and preserves focus. Visible pages cross-fade changes received from another tab, and hidden pages defer them until visible. Reduced motion or unavailable View Transitions applies the theme directly.

  ```mermaid
  flowchart LR
      home["Home"] <--> policy["Data Policy"]
      policy --> frame["Demo iframe"]
      home --> frame
      home --> tab["Demo new tab"]
      tab <--> frame
  ```

  Data Policy sets `tsubasa-demo-embedded-theme` for the Home iframe. When you open Home or return to its tab, the iframe saves that choice to `tsubasa-demo-theme-choice` and clears the override. Existing and new demo tabs then share the theme. Going straight to a standalone demo leaves the override pending.

  Choosing a theme in either demo clears the override and updates both demos. Home and Data Policy keep their site theme.

  Home sends `tsubasa:site-theme-sync` to the iframe. If the iframe is still loading, `DemoWindow` resends the latest choice on `tsubasa:demo-ready` and waits for a matching `tsubasa:site-theme-applied` or the `250 ms` fallback.

- **Client-only demo runtime and shared backdrop.** Demo builds run without a backend. `createDemoFetch()` intercepts Hono RPC calls in-browser with zero network requests and stores metadata-only state in IndexedDB (`tsubasa-demo-v1`), never saving real file bytes. While IndexedDB initializes or resets, the demo renders `DemoWorkspaceBackdrop`, re-exported from the shared `GhostWorkspaceBackdrop` (`src/client/shell/GhostWorkspaceBackdrop.tsx`).

## Project structure

```text
tsubasa-site/
├─ index.html                # `/` entry HTML with pre-paint theme script and metadata
├─ data-policy/index.html    # `/data-policy` entry HTML
├─ vite.config.ts            # MPA config, VITE_SITE_ORIGIN substitution, clean route rewrites
├─ src/
│  ├─ entries/               # Page mount scripts (home.tsx, data-policy.tsx)
│  ├─ pages/                 # HomePage.tsx and DataPolicyPage.tsx
│  ├─ components/            # SiteLayout, SiteHeader, DemoWindow, DitherCanvas, BrandMark, RevealingFooter
│  ├─ ditherRenderer.ts      # Bayer 4x4 palettes, surface cache, and ImageData dither rendering
│  ├─ ditherCursor.ts        # Shared pointer listener for dither transition-pixel cursor state
│  ├─ theme.ts               # ThemeProvider, site theme storage and cross-tab sync, toggle pub-sub
│  ├─ themeTransition.ts     # View Transitions runner, radial clip animator, stale-transition cancel
│  ├─ useThemeToggleInteraction.ts # Fine-pointer hover gating and pointer-click rest-transition delay for theme toggle
│  ├─ tokens.stylex.ts       # Light and dark StyleX tokens and root theme colors
│  ├─ url.ts                 # siteUrl() helper honoring import.meta.env.BASE_URL
│  └─ global.css             # Fonts, grain overlay, demo cover, View Transition and reduced-motion rules
└─ public/
   ├─ assets/                # Banner images and SVG brand mark
   ├─ fonts/                 # Self-hosted Montserrat and Pixelify Sans woff2
   ├─ demo/                  # Synced static demo bundle (committed on this branch)
   ├─ robots.txt             # Template rewritten with VITE_SITE_ORIGIN on build
   └─ sitemap.xml            # Template rewritten with VITE_SITE_ORIGIN on build
```
