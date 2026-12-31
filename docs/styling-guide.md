# Tsubasa~ Cloud styling and design guide

## 1. Visual direction

Tsubasa pairs dense desktop file management with flat 1px structural borders and light texture. It draws its cool slate neutrals and gold highlights (`#deb76c` / `#d4a13c`) from Hanekawa, its sage-mint surfaces and 6px scrollbars from QuiviT, its partitioned workspace chrome from Dropbox, and its 64px mobile rows from MEGA.

Exclude bulky Google Drive styling (tall desktop rows, pastel chips, low-density search bars). Primary, secondary, and status text pairings on `surface` and `canvas` target WCAG AAA contrast (`>= 7:1`).

## 2. Layout and breakpoints

Two orthogonal media queries control layout and input physics:

| Query | Controls |
| --- | --- |
| `max-width: 768px` | Layout reflow, sidebar collapse to a left `<dialog>`, top-sheet drawers, touch drop strip, and mobile table layout |
| `@media (pointer: coarse)` | Touch tap physics, touch target sizing, split ActionPortal banners, width-tiered coarse table without horizontal overflow, and fullscreen drawers at `<= 768px` |

### Desktop (`> 768px`)

Fixed `100vw` by `100dvh` flex shell (`overflow: hidden`) with isolated internal scroll containers:

- **Tracks.** `280px` sidebar beside a `1fr` workspace column (`56px` header, `48px` fine-pointer action portal, `1fr` virtualized `FileTable`, conditional bottom transfer bar while transfers are active or failed, or while completed or cancelled downloads remain undismissed).
- **Sidebar.** Brand wordmark and version badge, pools section (including Share Pool), `All files` / `Trash` navigation, scrollable connected-account cards, conditional `BulkAccountBar`, bottom-pinned account search, and bottom-anchored pool quota and 24-hour transfer gauges.
- **Connected accounts.** The button left of `Select`/`Done` cycles through `All`, `With files`, and `Empty` based on active files in the pool. It combines with account search and resets on pool switch. The heading keeps the total connected count.
- **Header.** Search input on the left; 3-way theme selector (Auto, Light, Dark) and GitHub link (or external demo link and `Reset demo` in demo builds) on the right.
- **Action portal.** Fine pointers keep a single `48px` row with breadcrumbs on the left and workspace/selection actions on the right, collapsing labels to icons before horizontal scrolling. Coarse pointers use the split portal below while keeping the desktop sidebar.

### Mobile (`<= 768px`)

- **Header.** Keeps search at least `72x36px`, wraps and centers icon-only actions below search on ultra-narrow widths, and switches the theme control to a Light/Dark toggle without overwriting a stored `auto` choice on resize.
- **Navigation drawer.** Left `<dialog>` with pinned brand header, one scroll body for pools, 2-column `All files` / `Trash` nav, and account cards above pinned bulk bar, search, and compact `Pooled storage` footer.
- **Table.** Header stays visible for select-all and sorting (wrapping to two lines below `380px`). Rows are `64px` tall with account, size, and date columns hidden and inline row actions visible.
- **Transfer activity bar.** Single-row horizontal snap strip (`scroll-snap-type: x proximity`).

### Split action portal (`<= 768px` or `pointer: coarse`)

- **Primary bar.** Auto height (`min-height: 48px`, `overflow-x: clip`) with `data-drop-path` breadcrumbs outside Trash and Share Pool; long paths wrap commands onto a centered second row before collapsing labels to icons. Command buttons set label `title` attributes only while their labels are hidden.
- **Contextual banners.** Stack below the primary bar (`data-action-portal-banner`) for `selection-summary` (`surfaceAlt`, account pills plus `Clear`), `selection-actions` (`surface`, measured independently from the primary bar), and `clipboard` (`brandAccentSurface`, status plus `Paste (N)`).
- **Touch drop strip (`<= 768px`, outside Trash).** `:root[data-touch-dragging="true"]` overlays `[data-touch-drop-strip="true"]` (`min-height: 56px`) below the primary bar without shifting `FileTable`, offering `Trash` and, outside Share Pool, `All files`.

## 3. Color tokens

Canonical definitions live in `src/client/tokens.stylex.ts`. Primary, secondary, and status text on `surface` and `canvas` target `>= 7:1` WCAG AAA; hover states and tinted surfaces stay at `>= 5.5:1`. Reserve `disabledText` for disabled controls.

| Role | Light | Dark | Notes |
|---|---|---|---|
| **Canvas** | `#eef2ec` | `#0b1412` | Base viewport canvas |
| **Surface container** | `#f7faf5` | `#12211d` | Primary card and table surface |
| **Surface elevated** | `#ffffff` | `#28443b` | Active segmented controls, elevated surfaces |
| **Surface alt / Hover** | `#e4ede7` | `#162d26` | Table headers and hover rows |
| **Primary text** | `#111d18` | `#e5f2eb` | Body text, headings, primary labels |
| **Secondary text** | `#2d453b` | `#a6c2b5` | Metadata, table headers, secondary labels |
| **Border / Subtle** | `#8ea194` / `#c2d1c7` | `#456659` / `#294138` | 1px structural and row dividers |
| **Brand accent** | `#135349` | `#35c4a8` | Primary CTA fill (`#ffffff` / `#111d18` text), active filters, account pills |
| **Gold accent** | `#deb76c` | `#d4a13c` | Focus rings, 3px selection bar, folder icons, dark-text pills |
| **Selection bg** | `#dcebe2` | `#1b3b32` | Selected table rows, selected account cards, active nav items |
| **Success** | `#116329` | `#2dd4bf` | Operational badges |
| **Warning** | `#6b3e00` | `#f7d154` | Pending sync, near-limit quota |
| **Danger** | `#82071e` | `#ff9492` | Buffer breach, errors, purge actions |

Paired tinted surfaces (`brandAccentSurface`, `successSurface`, `warningSurface`, `dangerSurface`) back status pills, inline error banners, and drag-over highlights with their matching semantic foregrounds.

### Gold usage rule

Never render gold (`#deb76c` / `#d4a13c`) as text on light surfaces (low contrast). Use gold only for:

1. Focus outlines (`2px solid`).
2. Selected table row, selected account card, and active nav left bars (`3px solid`).
3. Solid badge pills and checked account-selection boxes carrying dark text (`#111d18`, `accentGoldText`).
4. Folder icons and drag or marquee accents.

## 4. Typography

- **Brand and display:** `Pixelify Sans` for the sidebar wordmark, version badge, and empty-state or drop-zone headings.
- **UI body and controls:** `Montserrat` with `font-variant-numeric: tabular-nums` on sizes, dates, and transfer readouts.

| Level | Family | Size | Weight | Line height | Tracking |
|---|---|---|---|---|---|
| **Brand wordmark** | Pixelify Sans | `20px` | `600` | `1.2` | `0.02em` |
| **Page title** | Montserrat | `18px` | `600` | `1.3` | `-0.01em` |
| **Section heading** | Montserrat | `13px` | `600` | `1.4` | `0.04em` |
| **Body / Table row** | Montserrat | `13px` | `400` | `1.4` | `0` |
| **Table header** | Montserrat | `11px` | `600` | `1.3` | `0.05em` |
| **Metadata** | Montserrat | `11px` | `400` | `1.3` | `0` |
| **Status badge** | Montserrat | `10px` | `600` | `1.2` | `0.02em` |

## 5. Atmosphere, borders, scrollbars, and motion

- **Grain overlay (`src/client/global.css`).** Fixed `pointer-events: none` layer (`z-index: 9999`) on `.grain-overlay` and `dialog:modal::after`. Light mode tiles a `128px` pre-attenuated PNG (`opacity: 0.8`); dark mode tiles a `256px` SVG `feTurbulence` filter (`opacity: 0.35`).
- **Flat elevation.** No drop shadows or blurred card shadows. Define structure with `1px` borders, distinct surface values, and `3px` gold selection bars.
- **Dither dividers (`DitherDivider`).** `6px` `crispEdges` SVG dither strip separating the desktop sidebar from the workspace, hidden at `<= 768px`.
- **Radius scale.** `0px` (table rows, nav rows, dividers, drawers), `4px` (`radius.compact`: inputs, selects, badges, checkboxes, modal/drawer buttons), `8px` (`radius.button` / `radius.card`: Action Portal buttons, cards, modals), `12px` (`radius.modal`: `ErrorBoundary`), `9999px` (avatars, pills).
- **Scrollbars.** `6px` width/height, transparent track, pill thumb (`#8ea194`/`#2d453b` light; `#2d453b`/`#a6c2b5` dark).
- **Motion and loading.** Tokenized transitions run at `150ms` fast, `200ms` normal, and `100ms` tap. Window resizing applies `.resize-animation-stopper` for `150ms`, and `prefers-reduced-motion: reduce` collapses animations. Table loading uses `<progress data-loading-spinner="true">` with a `150ms` fade-in delay so fast local SQLite reads do not flash a spinner.

## 6. Core component contracts

### Virtualized file table (`src/client/features/table/FileTable.tsx`)

- **Row heights.** `36px` fine desktop (`> 768px`), `44px` coarse (`> 768px`), `64px` mobile (`<= 768px`).
- **Pointer layouts (`> 768px`).** Fine pointers keep a `16px` marquee gutter and horizontal scrolling in narrow desktop windows. Coarse pointers hide the marquee gutter and fit without horizontal overflow across responsive tiers (`>= 1080px` full account pills/selects, `900-1079px` square account controls, `769-899px` hides row Size and Modified while keeping sort headers). Account cells hide at `<= 768px` for both pointer types.
- **Row states.** Transparent idle, `rowHover` on hover, `selectionBg` with `3px` left `accentGold` border when selected, and `2px` `focusRing` (`outline-offset: -2px`) on keyboard-focused controls.

### Overlays (`ModalDialog`, `DrawerPrimitives`, `ModalChrome`)

All modals and drawers render as native Top-Layer `<dialog>` elements (`data-tsubasa-dialog="modal" | "drawer-left" | "drawer-sheet"`) with `overscroll-behavior: contain` and `@starting-style` / `allow-discrete` transitions (`160ms` modal fade/scale, `250ms` drawer slide under `prefers-reduced-motion: no-preference`).

| Dialog kind | Components | Desktop (`> 768px`) | Narrow fine (`<= 768px`, `pointer: fine`) | Mobile coarse (`<= 768px`, `pointer: coarse`) |
| --- | --- | --- | --- | --- |
| `drawer-left` | Mobile `Sidebar` | Docked `280px` `<aside>` | `300px` (`max-width: 85vw`) left sheet, `1px` right border | `100vw` by `100dvh`, borderless |
| `drawer-sheet` | `UploadDrawer`, `ExternalChangesDrawer` | `460px` right sheet (`100dvh`, `1px` left border) | `100vw` top sheet (`max-height: 92dvh`, `1px` bottom border) | `100vw` by `100dvh`, borderless, safe-area padding |
| `modal` | All `ModalDialog` consumers | Centered (`max 100vw - 32px` by `100dvh - 32px`), `8px` radius, `1px` border | Same as desktop | Centered (`max 100vw - 24px` by `100dvh - 24px`), `8px` radius, `1px` border |

- `UploadDrawer` and `ExternalChangesDrawer` stay open across `768px` viewport crossings; only the mobile navigation drawer closes when returning to desktop width.
- External drags over `UploadDrawer` draw a `2px dashed` `accentGold` outline (`outline-offset: -2px`) and render inert, blurred placeholder cards (`UploadDropTray`) paired with a visually hidden `role="status"` live region.

### Ghost workspace backdrop (`src/client/shell/GhostWorkspaceBackdrop.tsx`)

One blurred, non-interactive workspace shell backs duplicate-tab blocking, pairing, connection errors, loopback `/lan` controls, and demo loading or reset. Leave it alone during work-in-progress UI edits, and align it once idle chrome settles or before `npm run sync:demo` (`scripts/sync-demo.mjs` checks for chrome drift).

### Controls, meters, and email masking

- **Buttons.** Primary buttons use `brandAccent` / `brandAccentText` (`brandAccentHover` on hover); secondary buttons use transparent or `surface` fill with a `1px` border and `rowHover` on hover.
- **Account cards and meters.** Pool meters isolate Tsubasa usage from external Drive storage. When `quotaUsedBytes > usableLimitBytes`, cards switch the bar fill to `danger`, show a `Full` pill on enabled accounts, and show a breach notice when `tsubasaUsedBytes > 0`. In bulk selection mode, `SidebarAccountCard` becomes a `<button role="checkbox">` and hides per-card action controls.
- **Email masking (`RedactedEmail`).** Workspace surfaces mask emails 1:1 with monospace dots (`arg•••••••••••ra@gmail.com`) to keep text width stable. Click or tap a sidebar address to reveal it. It masks again when the mouse leaves or focus moves away. Selected text stays visible until you clear the selection. During bulk selection, addresses stay masked. File table addresses reveal on mouse hover or text selection. Modals and drawers show full emails.

### Interaction boundaries and native `title` tooltips

- **No right-click or overflow context menus.** Expose single-item and batch actions through Action Portal and inline row buttons.
- **No toast notifications.** Show feedback in place (button state swaps, optimistic rows, drawer progress, inline error banners).
- **No app-level undo stack (`Ctrl+Z`).** Use Trash Restore and direct rename/move controls.
- **Native `title` rules.** Desktop pointer hover only. Set `title` only for hidden labels (icon-only or collapsed Action Portal buttons, using exact sentence-case label without period), truncated single-line text (`scrollWidth > clientWidth`, raw string), or non-obvious state/blocker chips (short fragment, no `"Click to..."`, no period). Never set `title` on visible untruncated labels, keyboard shortcuts, self-evident disabled states, redacted workspace emails, or `<option>` elements.

## 7. Touch physics (`@media (pointer: coarse)`)

- **Browser defaults and hover gating.** Disable tap highlights (`-webkit-tap-highlight-color: transparent`) and overscroll bounce (`overscroll-behavior: none`). Gate decorative `:hover` styles behind `@media (hover: hover) and (pointer: fine)`, and never add unlayered `:hover` resets in `global.css` because they override `@layer` StyleX button backgrounds.
- **Tap feedback (`100ms`).** Coarse `:active:not([data-releasing])` and non-row `[data-pressed="true"]` apply `filter: brightness(90%)`; `img:active` uses `brightness(85%)`; `a:active` underlines links. Table row press styling follows actual touch/pen input regardless of primary pointer media.
- **Tap activation (`useTapActivation`).** Standard buttons use two-phase press-in and release (`data-pressed` -> `data-releasing`) before invoking; controls with persistent active/selected styling use `pressInOnly: true`; active selection rows and checkboxes toggle immediately; mouse, keyboard (`event.detail === 0`), `prefers-reduced-motion: reduce`, `.resize-animation-stopper`, and native picker/clipboard/download/link controls bypass tap delay.
- **`FileTable` touch gestures.** Short tap opens unselected folders (or `..`) after press-release, plays press feedback only on unselected files, and immediately toggles selection when selection is active or in Trash. Holding `400ms` on a selectable row arms selection (releasing before drag toggles it); holding `800ms` or moving `8px` after arming starts touch drag in Files view.
- **Coarse target sizing.** `56px` min-height for primary share modal/picker targets, `44px` for standard buttons, full-width inputs/selects, nav rows, copy boxes, and close buttons, `36px` for compact header/transfer/sidebar/row controls, and `16px` font size on coarse inputs and full-width/square selects to avoid iOS zoom.

## 8. StyleX and theme hydration

1. **Compile-time StyleX only.** No Tailwind or runtime CSS-in-JS.
2. **Tokens in `src/client/tokens.stylex.ts`.** Consume `stylex.defineVars` tokens rather than hardcoded hex values or margins.
3. **Flat `stylex.create` objects** and `stylex.createTheme` bound to `data-theme="light"` / `data-theme="dark"`.
4. **Zero-flash boot script (`index.html`).** An inline `<head>` script resolves theme choice before first paint from `window.tsubasaDesktop.getThemeChoice()` (backed by `data/desktop-prefs.json`) or `localStorage` (`tsubasa-theme-choice`), falling back to `prefers-color-scheme`.
5. **Segmented control stability.** Active segmented options pin background and text colors on hover to prevent dark-mode contrast inversions.
