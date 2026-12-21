# Frontend audit capture and annotator

Local screenshot capture via `scripts/capture-frontend-audit.mjs` and review UI via `.agents/frontend-audit/server.mjs` for inspecting frontend states, drawing numbered marquee regions, and exporting markdown feedback.

## Prerequisites

- **Node.js 22+.** Required by both scripts.
- **Playwright Chromium.** Run `npm install` and `npx playwright install chromium`. If bundled Chromium is missing, capture falls back to local `chrome` or `msedge` channels.
- **Target app.** Run `npm run build:demo` for the default `dist/demo/` target, or pass `--url` for a running dev, demo, or `TSUBASA_DEBUG=1` app.

## Capturing screenshots

Run commands from the repository root. By default, `scripts/capture-frontend-audit.mjs` serves `dist/demo/` on an ephemeral `127.0.0.1` port and writes 12 PNGs across 3 surfaces, 2 viewports, and 2 themes into `.agents/frontend-audit/`.

```powershell
npm run build:demo
node scripts/capture-frontend-audit.mjs
```

| Flag | Default | Purpose |
| --- | --- | --- |
| `--url <url>` | None, serves `--dist` | Target a running dev, demo, or `TSUBASA_DEBUG=1` app that exposes `window.__tsubasaDebug` |
| `--dist <dir>` | `dist/demo` | Static bundle directory served when `--url` is omitted; resolved from repo root and requires `index.html` |
| `--out <dir>` | `.agents/frontend-audit` | Output directory for `<SurfaceName>/` folders; resolved from repo root |
| `--surfaces <list>` | All built-in surfaces | Comma-separated subset of `Workspace/main`, `Trash/view`, `NewFolder/modal`; matches `<Surface>` or `<Surface>/<state>` case-insensitively |

The run aborts before writing the current screenshot on any `pageerror`, `console.error`, or HTTP `>= 500` response.

## Output conventions

Captures follow the layout and naming contract that `.agents/frontend-audit/server.mjs` scans:

```text
<outDir>/
  <SurfaceName>/
    <state>--desktop-16x9.png
    <state>--desktop-16x9--dark.png
    <state>--mobile.png
    <state>--mobile--dark.png
```

- `desktop-16x9`: `1366x768`, desktop `> 768px`
- `mobile`: `390x844`, mobile `<= 768px`

Only PNGs inside subdirectories matching `*--desktop-16x9.png` or `*--mobile.png` appear in the annotator sidebar. The annotator ignores files placed directly in the audit root and swaps in matching `*--dark.png` variants when you switch to `Theme: Dark`.

## Handoff to the annotator

With the default `.agents/frontend-audit` output path, start the annotator with no extra flags:

```powershell
node .agents/frontend-audit/server.mjs
```

Open `http://localhost:28309` in a browser. The server binds to `127.0.0.1` and uses Node built-in modules only.

When capturing into a custom `--out` directory, pass the same path via `--dir` or `AUDIT_ROOT`, and optionally change the port with `--port` or `PORT`:

```powershell
node scripts/capture-frontend-audit.mjs --out tmp/audit
node .agents/frontend-audit/server.mjs --dir tmp/audit --port 28310
```

Reload the annotator tab after re-capturing so `/api/screenshots` refreshes the file list. Saved notes in `audit-notes.json` stay linked to matching `<SurfaceName>/<state>--<breakpoint>` keys.

## Reviewing and annotating

1. Pick a screenshot from the left sidebar, or toggle `Breakpoint: desktop-16x9 (1366x768)`, `Breakpoint: mobile (390x844)`, `Theme: Light`, and `Theme: Dark` in the top bar.
2. Drag across the screenshot canvas to draw a numbered marquee box. The canvas ignores drags smaller than 1.5% in width or height so accidental clicks do not create empty boxes.
3. Type feedback for each numbered box in the right panel, along with per-screen general notes or global notes that apply across the pass.
4. Click `Copy Markdown Summary` to copy the markdown report with notes and box coordinates to the clipboard.

## Persistence and cleanup

Notes save automatically on input and marquee changes to `audit-notes.json` inside the active audit directory, keyed by `<SurfaceName>/<state>--desktop-16x9` and `<SurfaceName>/<state>--mobile`. Delete generated screenshot subdirectories and `audit-notes.json` once an audit pass ends.
