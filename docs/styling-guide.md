# Tsubasa~ Cloud styling and design guide

## 1. Visual direction

Tsubasa pairs dense desktop file management with flat 1px structural borders and light texture. It draws its cool slate neutrals and gold highlights (`#deb76c` / `#d4a13c`) from Hanekawa, its sage-mint surfaces and 6px scrollbars from QuiviT, its partitioned workspace chrome from Dropbox, and its 64px mobile rows from MEGA.

Google Drive styling (bulky row padding, rounded pastel chips, low-density search bars) is excluded. Primary, secondary, and status text pairings on `surface` and `canvas` target WCAG AAA contrast (7:1 minimum).

## 2. Layout and breakpoints

| Query | Controls |
| --- | --- |
| `max-width: 768px` | Page layout reflow, sidebar collapse to a left `<dialog>`, top-sheet drawers, and table column visibility |
| `@media (pointer: coarse)` | Touch tap physics, touch targets, split ActionPortal banners, width-based table tiers, and fullscreen drawers at `<= 768px` |

### Desktop (`> 768px`)

Fixed `100vw` by `100dvh` flex shell (`display: flex`, `overflow: hidden`) in `src/client/shell/App.tsx` with isolated internal scroll containers:

- **Tracks.** `280px` sidebar beside a `1fr` flex-column workspace (`56px` header, `48px` fine-pointer action portal, `1fr` content canvas, conditional bottom transfer bar when active or failed transfers exist).
- **Sidebar (`src/client/features/sidebar/Sidebar.tsx`).**
  - Brand wordmark and version badge, pools section (`SidebarPoolSection`, including Share Pool), and `<nav>` with All files and Trash.
  - Connected-accounts header with `Select`/`Done` toggle, above scrollable account cards with status and evacuation pills.
  - Conditional `BulkAccountBar` during selection mode, above bottom-pinned `SidebarAccountSearch` (`32px` desktop and `44px` coarse input height, inside a wrapper with a `1px` top border) when accounts exist.
  - Bottom-anchored pool quota and 24-hour transfer gauges.
- **Header (`src/client/shell/Header.tsx`).** Search input (`max-width: 520px`, `height: 36px`) on the left; 3-way theme selector (Auto, Light, Dark) and GitHub link (or external demo link and `Reset demo` in demo builds) on the right.
- **Action portal (`src/client/shell/ActionPortal.tsx`).** Fine pointers above `768px` keep a single `48px` row with breadcrumbs on the left and workspace actions and selection commands on the right. Buttons collapse to `32px` icons and account or share badges truncate down to `3.5ch` before horizontal scrolling starts. Coarse pointers use the split portal described below and retain the desktop sidebar above `768px`.
- **Content canvas.** Flex column hosting the virtualized TanStack `FileTable`.
- **Table header and rows.** Fine pointers keep the `16px` marquee gutter and horizontal scrolling. Coarse pointers hide the gutter, use `44px` rows, and fit the workspace across three width tiers without horizontal overflow. See Section 6 for exact grid tracks and Account control sizes.

### Mobile (`<= 768px`)

| Surface | Mobile behavior (`<= 768px`) |
| --- | --- |
| **Header** (`Header.tsx`) | `min-height: 56px` with compact padding and gaps; search keeps a `72x36px` (`2:1`) floor. Standard widths keep actions flush-right on one row; ultra-narrow widths wrap and center actions below search while the menu button (`44px` coarse) stays vertically centered beside both rows. Icon-only theme, GitHub or external demo, and `Reset demo` controls are `28px` fine (`36px` coarse), and coarse search text is `16px`. |
| **Action portal** (`ActionPortal.tsx`) | Uses the split layout at `<= 768px` or with `pointer: coarse`. See Split action portal below. The touch drop strip appears only at `<= 768px`. |
| **Table header and rows** (`FileTableHeader.tsx`, `FileTable.tsx`, `FolderRow.tsx`) | `FileTableHeader` stays visible for select-all and sorting (`44px` 5-track grid at `380-768px`; `84px` wrapped 3-track grid at `<= 379px`). Rows stay `64px` tall (`36px minmax(0, 1fr) auto`) with account, size, and date columns hidden and inline row actions (`FolderRow` omits an `Open folder` chevron; `MemoParentRow` keeps `Open parent folder`). |
| **Navigation drawer** (`Sidebar.tsx`) | Left `<dialog>` with a pinned brand header (`min-height: 48px`, subtitle hidden) and Close button (`32px` fine, `44px` coarse). One scroll body holds `SidebarPoolSection`, a 2-column `All files` / `Trash` nav row (`44px` coarse, `3px` bottom active bar), sticky `Connected accounts` heading, and account cards above pinned `BulkAccountBar`, `SidebarAccountSearch`, and a compact `Pooled storage` footer. |
| **Transfer activity bar** (`TransferActivityBar.tsx`) | Single-row horizontal snap strip (`scroll-snap-type: x proximity`) with pill max-width `min(280px, calc(100vw - 24px))`, shrinkable metadata, and `36px` coarse icon actions. |
| **Drawers and modals** (`DrawerPrimitives.tsx`, `ModalDialog.tsx`) | Fine-pointer narrow windows render `drawer-sheet` overlays as top sheets (`max-height: 92dvh`). Coarse mobile expands `drawer-left` and `drawer-sheet` to `100vw` by `100dvh` (with safe-area padding on `drawer-sheet`); modals stay centered bordered cards with `12px` minimum clearance per edge. See Section 6 for bounds and Section 7 for target sizes. |

The mobile Light/Dark toggle switches to the opposite resolved theme without overwriting a stored `auto` choice on resize.

### Split action portal

Active at `<= 768px` or with `pointer: coarse` (`ActionPortal.tsx`, `ActionPortalBars.tsx`, `useActionPortalLayout.ts`, `actionPortalLayout.ts`):

- **Primary bar.** Uses `height: auto`, `min-height: 48px`, and `overflow-x: clip`. Breadcrumbs keep `data-drop-path` targets outside Trash and Share Pool; long paths wrap the command group onto a centered second row without collapsing labels.
- **Bar-width label collapse.** Primary buttons collapse to icons only when their expanded width exceeds the primary bar's inner width; `selection-actions` measures its own banner independently. Collapsed labels expand after `8px` of spare width (`ACTION_PORTAL_EXPAND_HYSTERESIS_PX`). Command buttons set label `title` attributes only while their labels are hidden (selection badges and transfer-blocked disabled commands keep contextual titles).
- **Contextual banners.** Banners stack below the primary bar (`data-action-portal-banner`):
  - `selection-summary` (`surfaceAlt`): centered, wrapping account pills. Below `600px`, flex layout reserves room for `Clear`. At `>= 600px`, a `64px minmax(0, 1fr) 64px` grid centers pills over the actions banner while `Clear` stays vertically centered in column 3.
  - `selection-actions` (`surface`): centered, wrapping commands that keep full labels until the banner's own width requires icons.
  - `clipboard` (`brandAccentSurface`): centered cut or copy status beside full-label `Paste (N)`.
- **Touch drop strip (`<= 768px`, outside Trash).** `:root[data-touch-dragging="true"]` overlays `[data-touch-drop-strip="true"]` (`min-height: 56px`, `1px` bottom border) below the primary bar without shifting `FileTable`, offering `Trash` and, outside Share Pool, `All files`.

## 3. Color tokens

Canonical definitions live in `src/client/tokens.stylex.ts`. Primary, secondary, and status text pairings on `surface` and `canvas` meet 7:1+ WCAG AAA. Hover states, `surfaceElevated`, `surfaceAlt` badge pairings, and `brandAccentHover` / `dangerHover` sit at >= 5.5:1. `disabledText` is reserved for disabled controls.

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
| **Selection bg** | `#dcebe2` | `#1b3b32` | Selected table rows, selected account cards, and active nav items |
| **Success** | `#116329` | `#2dd4bf` | Operational badges |
| **Warning** | `#6b3e00` | `#f7d154` | Pending sync, near-limit quota |
| **Danger** | `#82071e` | `#ff9492` | Buffer breach, errors, purge actions |

Paired tinted surfaces (`brandAccentSurface`, `successSurface`, `warningSurface`, `dangerSurface`) back status pills, inline error banners, and drag-over highlights with their matching semantic foregrounds.

### Gold usage rule

Never render gold (`#deb76c` / `#d4a13c`) as text on light surfaces (under 2:1 contrast). Use gold for:

1. Focus outlines (`2px solid`).
2. Selected table row, selected account card, and active nav left bars (`3px solid`).
3. Solid badge pills and checked account-selection boxes carrying dark text (`#111d18`, `accentGoldText`).
4. Folder icons and drag/marquee accents.

## 4. Typography

- **Brand and display:** `Pixelify Sans` (`src/client/assets/fonts/Pixelify_Sans/PixelifySans-VariableFont_wght.woff2`), used for the sidebar wordmark, version badge, and empty-state or drop-zone headings.
- **UI body and controls:** `Montserrat` (`src/client/assets/fonts/Montserrat/Montserrat-VariableFont_wght.woff2`).
- **Numeric columns:** `font-variant-numeric: tabular-nums` on sizes, dates, and transfer readouts.

| Level | Family | Size | Weight | Line height | Tracking |
|---|---|---|---|---|---|
| **Brand wordmark** | Pixelify Sans | `20px` | `600` | `1.2` | `0.02em` |
| **Page title** | Montserrat | `18px` | `600` | `1.3` | `-0.01em` |
| **Section heading** | Montserrat | `13px` | `600` | `1.4` | `0.04em` |
| **Body / Table row** | Montserrat | `13px` | `400` | `1.4` | `0` |
| **Table header** | Montserrat | `11px` | `600` | `1.3` | `0.05em` |
| **Metadata** | Montserrat | `11px` | `400` | `1.3` | `0` |
| **Status badge** | Montserrat | `10px` | `600` | `1.2` | `0.02em` |

## 5. Atmosphere, motion, borders, and scrollbars

- **Grain overlay (`src/client/global.css`).** Fixed `pointer-events: none` layer (`z-index: 9999`) applied via `.grain-overlay` and `dialog:modal::after`. Light mode uses a 128x128 pre-attenuated PNG tile (`opacity: 0.8`); dark mode uses a 256px SVG `feTurbulence` tile (`opacity: 0.35`).
- **Flat elevation.** No drop shadows or blurry card shadows. Define structure with 1px borders, distinct surface values, and 3px gold selection bars.
- **Dither dividers (`src/client/primitives/DitherDivider.tsx`).** A `<div aria-hidden="true">` tiled with inline `crispEdges` SVG data URIs (`6px 4px` vertical, `4px 6px` horizontal, `6px` strip width/height) separates the sidebar from the workspace on desktop and hides at `<= 768px`.
- **Radius scale.** `0px` (table rows, nav rows, dividers, drawers), `4px` (`radius.compact`: inputs, selects, badges, checkboxes, modal/drawer buttons), `8px` (`radius.button` / `radius.card`: Action Portal buttons, cards, `ModalDialog` surfaces), `12px` (`radius.modal`: `ErrorBoundary` card), `9999px` (avatars, pills). `radius.sheet` (`16px`) is defined in `tokens.stylex.ts` and currently unused.
- **Scrollbars.** `6px` width/height, transparent track, pill thumb (`#8ea194` hover `#2d453b` light; `#2d453b` hover `#a6c2b5` dark).
- **Motion and loading feedback.** Tokenized transitions run at `150ms` fast, `200ms` normal, and `100ms` tap. Window resizing applies `.resize-animation-stopper` for `150ms`, and `@media (prefers-reduced-motion: reduce)` collapses transitions and animations. Table loading uses `<progress data-loading-spinner="true">` with a `150ms` fade-in delay so fast local SQLite reads never flash a spinner.

## 6. Core component contracts

### Virtualized file table (`src/client/features/table/FileTable.tsx`)

- **Row heights.** `36px` fine desktop (`> 768px`), `44px` coarse (`> 768px`), `64px` mobile (`<= 768px`). (`tableRowHeightCompact` `32px` is used only in `ExternalChangesDrawer`; `tableRowHeightComfort` is unused.)
- **Fine-pointer grid (`> 768px`).** Header tracks are `16px 40px minmax(240px, 3fr) 160px 110px 156px 124px`; row grids omit the `16px` marquee gutter track (rendered as a sibling cell). Searching outside Trash when `onOpenFileLocation` is available widens Actions to `154px`. Body minimum widths of `863px` (`893px` while searching) preserve horizontal scrolling in narrow desktop windows.
- **Coarse grid (`> 768px`).** Hides the `16px` marquee gutter and removes the body minimum width (`min-width: 0`). Name uses `minmax(0, 1fr)`; searching outside Trash when `onOpenFileLocation` is available widens Actions from `116px` to `152px` on rows and 6-track headers (`>= 900px`).
- **Row states.** Transparent idle, `rowHover` on hover, `selectionBg` + `3px` left `accentGold` border when selected (`selectionBorder` token is unused), and `2px` `focusRing` (`outline-offset: -2px`) on keyboard-focused row controls (checkbox, account select, row buttons, sort headers).

| Coarse width (`> 768px`) | Row tracks | Header tracks | Account controls (`AccountCell.tsx`) |
| --- | --- | --- | --- |
| `>= 1080px` | `40px minmax(0, 1fr) 148px 84px 112px 116px` | Same six tracks | Full `136x36px` pills, selects (`10px` text), and progress chips |
| `900-1079px` | `40px minmax(0, 1fr) 72px 80px 108px 116px` | Same six tracks | `36x36px` square pills, selects, and progress chips |
| `769-899px` | `40px minmax(0, 1fr) 48px 116px` | `40px minmax(0, 1fr) minmax(0, 1.1fr) minmax(0, 0.8fr) minmax(0, 1.45fr)` | `36x36px` square pills, selects, and progress chips |

At `769-899px` coarse, row cells hide Size and Modified while the 5-track header stays unchanged during search to keep Size and Modified / `Date trashed` sorts available.

**Account controls (`AccountCell.tsx`, `rowStyles.ts`).**

- Fine pointers use `136x22px`; account cells hide at `<= 768px` for both pointer types.
- Square selects (`769-1079px` coarse, `layout.tableRowActionSizeCoarse`) layer a transparent `16px` native `<select>` over `IconUser` and `IconChevronDown`.
- Square static pills use `surfaceAlt`, one icon (`IconUser`, `IconFolderFilled`, or `IconChevronUp`), a masked email or folder `aria-label`, and no dropdown chevron.
- Square progress chips show short counts (up to 4 characters) or a status icon and open move progress.

### Overlays (`src/client/primitives/ModalDialog.tsx`, `DrawerPrimitives.tsx`, `ModalChrome.tsx`)

All modals and drawers render as native Top-Layer `<dialog>` elements (`data-tsubasa-dialog="modal" | "drawer-left" | "drawer-sheet"`). `global.css` drives `@starting-style` and `allow-discrete` transitions with `overscroll-behavior: contain`. Modals fade for `160ms` and scale from `0.97`; drawers slide from their edge for `250ms`. Transforms require `prefers-reduced-motion: no-preference`.

| Dialog kind | Components | Desktop (`> 768px`) | Narrow fine (`<= 768px`, `pointer: fine`) | Mobile coarse (`<= 768px`, `pointer: coarse`) |
| --- | --- | --- | --- | --- |
| `drawer-left` | Mobile `Sidebar` | Docked `280px` `<aside>` | `300px` (`max-width: 85vw`) left sheet, `1px` right border | `100vw` by `100dvh`, `border: 0` |
| `drawer-sheet` | `UploadDrawer`, `ExternalChangesDrawer` | `460px` right sheet (`100dvh`, `1px` left border) | `100vw` top sheet (`height: auto`, `max-height: 92dvh`, `1px` bottom border) | `100vw` by `100dvh`, `border: 0`, safe-area padding |
| `modal` | All `ModalDialog` consumers, including Share, Move files, conflicts, bulk actions, LAN access, and confirmations | Centered (`max 100vw - 32px` by `100dvh - 32px`), `8px` radius, `1px` border | Same as desktop | Centered (`max 100vw - 24px` by `100dvh - 24px`), `8px` radius, `1px` border; no edge slide or safe-area expansion |

- **Shared modal chrome.** Modals share `ModalDialog` (`radius.card` `8px`, `1px` border), `ModalHeader` (`min-height: 48px`), scrollable `modalChromeStyles.body` (`flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain`) above pinned footers, and `modalChromeStyles.form` for form-backed modals.
- **Width and badges.** `ShareModal`, `BulkMovePoolModal`, and `BulkRemoveAccountsModal` share `layout.shareModalWidth` (`540px`) on desktop. Bulk account modals mark search-hidden selections with `accentGold` / `accentGoldText` pills.
- **Viewport crossings.** `UploadDrawer` and `ExternalChangesDrawer` stay open across `768px` viewport crossings; only the mobile navigation drawer closes when returning to desktop width.

During external drags onto `UploadDrawer`:

- **Dragover outline:** The scroll list draws a `2px dashed` `accentGold` outline (`outline-offset: -2px`) while files hover over the drawer.
- **Ghost drop tray:** `UploadDropTray` (`src/client/features/upload/UploadDropTray.tsx`) renders below existing rows while hovering or extracting, showing up to 8 blurred (`blur(1.5px)`, `opacity: 0.65`), `inert`, `aria-hidden="true"` placeholder cards.
- **Live status:** `UploadDropTray` pairs those cards with a visually hidden `role="status"` live region.

### Ghost workspace backdrop (`src/client/shell/GhostWorkspaceBackdrop.tsx`)

One blurred, non-interactive workspace shell backs duplicate-tab blocking, pairing, connection errors, and loopback `/lan` controls via `LanAccessModal`. It also backs the demo loading or reset placeholder in `src/client/demo/backdrop.ts`, which standard builds strip. The backdrop reuses `headerLayout`, `useActionPortalLayout`, `actionButtonStyles`, `AccountPill`, and `rowStyles` to match idle chrome, and mirrors the `Select` toggle chip from `Sidebar.tsx` and the bottom `Find accounts...` bar from `SidebarAccountSearch.tsx`.

Leave the backdrop alone during work-in-progress UI edits, and align it once idle chrome settles or before running `npm run sync:demo`. `scripts/sync-demo.mjs` (`CHROME_SOURCE_FILES`) tracks drift for the shell, sidebar, and table chrome, but skips `SidebarAccountSearch.tsx`, so check the backdrop by hand when that file changes.

### Electron tray popup (`src/electron/trayMenu.ts`, `src/electron/trayMenuTemplate.ts`)

The `224x99` tray popup includes a `Mobile browser access` menu item that opens or focuses the secondary LAN window. While LAN is on, the item shows a right-aligned `Active` indicator and `src/electron/main.ts` sets the tray tooltip to `Tsubasa~ Cloud · Mobile browser access on`.

### Buttons and account meters

- **Primary button:** `32px` height (`26px` in `DrawerPrimitives`), `brandAccent` background (`#135349` light, `#35c4a8` dark), `brandAccentText` (`#ffffff` light, `#111d18` dark), and `brandAccentHover` on hover. Uses `8px` (`radius.button`) in Action Portal and `4px` (`radius.compact`) in modals and drawers.
- **Secondary button:** `32px` height with transparent or `surface` background (`26px` on `surface` in `DrawerPrimitives`), `1px` `border`, `rowHover` background on hover. Action Portal secondary buttons also shift border and text to `brandAccent` on hover.
- **Quota gauges:** Pool meter isolates Tsubasa usage from external Drive items. Account cards show headroom, total Drive usage, and 24-hour upload totals. When `quotaUsedBytes > usableLimitBytes`, cards switch the bar fill to `danger`, replace `Active` with a `Full` pill on enabled accounts, and show an inline `danger` breach notice when `tsubasaUsedBytes > 0`.
- **Selection mode:** `SidebarAccountCard` renders as a `<button role="checkbox">` with a `16px` checkbox, hides per-card action buttons, sync/filter icons, and authorize controls, and switches to `selectionBg` with a `3px` `accentGold` left border when checked.
- **Bulk bar:** `BulkAccountBar` sits above `SidebarAccountSearch` with a 2-column action grid whose buttons match the sidebar mini button height on desktop (`18px`) and use a `36px` minimum height on coarse pointers.
- **Evacuation pills:** Active account evacuations show a `brandAccentSurface` pill (`Evacuating...` or `Moving files <N>%`), and paused evacuations show a `warningSurface` pill (`Evacuation paused`) with the pause reason and an inline `Resume` button outside selection mode.
- **Email masking:** Workspace surfaces mask emails 1:1 with monospace dots (`arg•••••••••••ra@gmail.com`) via `RedactedEmail` to prevent layout shift on hover while keeping text selectable. Hover unmasking is gated on `pointerType === 'mouse'` so touch taps never stick unmasked. Modals and drawers show full emails.

### Interaction boundaries

- **No right-click or overflow context menus.** Action Portal and inline row buttons expose every single-item and batch command.
- **No toast notifications.** Show feedback in place (button state swaps like `Copied` or `Fetching...`, optimistic rows, drawer progress bars, inline modal and workspace error banners).
- **No app-level undo stack (`Ctrl+Z`).** Use Trash Restore for deletes and direct rename/move controls to reverse edits.

### Native `title` tooltip rules

Native `title` tooltips appear only on desktop pointer hover (never touch or keyboard focus). Use `title` only when hover needs hidden context:

- **Use `title` for:** icon-only controls, Action Portal buttons whose labels drop in compact overflow mode (set `title` only while the label is hidden), truncated single-line text (`scrollWidth > clientWidth`), non-obvious state/action chips (selection summary badges, drawer email context, `Full`/`Disabled` pills), and disabled buttons whose blocker is not shown beside the button.
- **Never use `title` for:** visible untruncated labels, keyboard shortcuts, narration or destructive warnings, self-evident disabled states (`Empty trash` when empty, busy controls, `0 B` cells), unmasking redacted workspace emails, or `<option>` elements (put short blockers in the option label text instead).

| Case | Rule | Example |
|---|---|---|
| **Hidden label** | Exact hidden label, sentence case, no period | `Upload file`, `Paste (2)`, `Download` |
| **Overflowing text** | Exact raw string, no prefix | `/Projects/2026/archive.tar.gz` |
| **Non-obvious state / blocker** | Short fragment, no `"Click to..."`, no period | `Move selected files to another account`, `512 MB buffer breached`, `No account with enough headroom` |

## 7. Touch physics (`@media (pointer: coarse)`)

- **Browser defaults.** Disable default tap highlights (`-webkit-tap-highlight-color: transparent`) and overscroll bounce (`overscroll-behavior: none`).
- **Hover gating.** Gate decorative `:hover` styles behind `@media (hover: hover) and (pointer: fine)` and omit unlayered `:hover` resets in `global.css` so `@layer` StyleX button backgrounds stay intact and never stick after touch taps.
- **Tap feedback (`100ms` coarse CSS default).** On coarse pointers, `button:active:not([data-releasing])`, `[role="button"]:active:not([data-releasing])`, and non-row `[data-pressed="true"]` apply `filter: brightness(90%)`; `img:active` applies `filter: brightness(85%)`; `a:active` underlines links. Table row press styling (`rowHover` background on the row wrapper) follows actual touch/pen input independently of primary pointer media.

### Tap activation (`useTapActivation.ts`, `DrawerPrimitives.tsx`)

| Mode | Controls | Behavior |
| --- | --- | --- |
| **Two-phase (default)** | Standard `useTapActivation` buttons (including active sort columns and the narrow Light/Dark toggle); unselected Files-view folder rows and `..` parent rows (see `FileTable` touch gestures below) | Buttons hold `data-pressed="true"` through press-in, clear `data-pressed`, set `data-releasing="true"`, and activate after returning to rest. Folder and `..` row taps animate the row wrapper through press and release without `data-releasing`. |
| **Press-in only (`pressInOnly: true`)** | Controls with persistent active or selected styling: 3-way theme segments (`Header.tsx`), sidebar `All files` / `Trash` nav and `Select`/`Done` toggle (`Sidebar.tsx`), account filter funnels (`SidebarAccountCard.tsx`), Share drive rows (`ShareDrivePicker.tsx`), upload conflict options (`UploadDrawer.tsx`, `UploadDrawerCards.tsx`), and inactive sort columns (`FileTableHeader.tsx`) | Holds `data-pressed="true"` for any remaining press-in time, clears `data-pressed`, and activates with no `data-releasing` phase. Holding past press-in activates on lift. |
| **Immediate selection** | Selectable table rows during active selection or in Trash view, and row checkboxes | Toggles selection on tap without waiting for release. |
| **Bypass conditions** | Mouse input, keyboard (`event.detail === 0`), `immediate: true`, `DrawerButton` `type="submit"`, `prefers-reduced-motion: reduce`, `.resize-animation-stopper` | Runs immediately with no tap delay. |
| **Not on the hook** | Native file pickers, clipboard writes, downloads, and `<a>` links | Uses direct click or link activation to preserve user-gesture requirements. |

### `FileTable` touch gestures

| Gesture and state | Behavior |
| --- | --- |
| Short tap on folder (Files view, no selection) or `..` (any selection state) | Navigates after press-and-release animation |
| Short tap on file row (Files view, no selection) | Plays press feedback only; no download or selection |
| Short tap on any selectable row (selection active, or Trash view) | Toggles row selection immediately |
| `400ms` hold on selectable row | Arms selection; releasing before drag starts toggles that row (deselects if already selected) |
| `800ms` hold or `8px` movement after arming (Files view, eligible item) | Starts touch drag with floating chip following pointer; `[data-touch-drop-strip="true"]` appears at `<= 768px` |

### Coarse target sizing

| Size | Controls |
| --- | --- |
| `56px` min-height (`layout.mobileTouchTarget`) | Share modal footer buttons (`ShareModal`, `ShareResultView`) and drive rows (`ShareDrivePicker`, rendered at `58px` coarse desktop / `72px` coarse mobile) |
| `44px` min-height | Primary and secondary buttons, text inputs (outside the `36px` header search), full-width `<select>` fields (`SelectField`, `SidebarPoolSection`, `ExternalChangesDrawer`), sidebar nav items, auth link copy boxes (`SidebarAccountCard`, `LanAccessModal`), Share auto-select/copy/URL controls (`ShareDrivePicker`, `ShareResultView`), modal and drawer close buttons, `ErrorBoundary` buttons |
| `36px` min-height | Compact header actions, transfer pill icon actions, sidebar mini and bulk buttons, table row controls, inline account `<select>` controls (`FileTable` rows, `UploadDrawerCards`) |
| `16px` font size | All coarse-pointer text inputs, full-width or drawer `<select>` fields, and square table account selects at `769-1079px`. Full table account selects at `>= 1080px` keep `10px` text and `36px` height; account cells hide at `<= 768px`. |

## 8. StyleX and theme hydration

1. **Compile-time StyleX only.** No Tailwind or runtime CSS-in-JS.
2. **Tokens in `src/client/tokens.stylex.ts`.** Reference `stylex.defineVars` tokens rather than hardcoded hex values or pixel margins.
3. **Flat `stylex.create` objects** and `stylex.createTheme` bound to `data-theme="light"` / `data-theme="dark"`.
4. **Zero-flash boot script (`index.html`).** An inline `<head>` script resolves theme choice before first paint from Electron (`window.tsubasaDesktop.getThemeChoice()`, backed by `data/desktop-prefs.json`) or `localStorage` (`tsubasa-theme-choice`), falling back to `prefers-color-scheme`.
5. **Segmented control stability.** Active segmented options pin background and text colors on hover to prevent dark-mode contrast inversions.
