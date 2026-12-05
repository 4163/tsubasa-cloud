# Guidelines

Coding standards, architecture rules, and agent workflow for Tsubasa~.

## Code guidelines
- **Self-documenting code.** Write code that reads clearly on its own. Use descriptive names and flat control flow (early returns over multi-layer nesting). Keep comments minimal and concise. Reserve them for *why*, non-obvious constraints, and maintained module invariants. A short local heading is fine when a file needs to explain an ownership, lifecycle, or persistence rule. Do not add commentary that merely narrates the code.
- **Measure twice, cut once.** Read the surrounding code, verify assumptions, and trace downstream impact before editing so changes land cleanly on the first pass. Prefer small, deliberate changes over broad refactors.
- **Reuse existing helpers.** Before writing new logic, search the codebase for an existing helper that already does the job. Prefer intuitive shared helpers over inlining repeated lines of code for identical operations. If a change duplicates logic across callsites, extract it into a shared helper instead.
- **Work in logical slices.** Prioritize small, precise code changes rather than big blocks to prevent tooling and scope failures, especially during large refactors. Be surgical!
- **YAGNI.** Do not add abstractions, features, or complexity without a clear need.

### Performance first
Avoid dynamic evaluations and allocations in hot paths. Cache aggressively. The items below are illustrative examples, not an exhaustive list. Apply what fits the task and carry the same discipline to other hot paths. Exact storage limits and sync specs live in `docs/roadmap.md`.

1. **Local-first read path.** Frontend file listings, directory expansions, and searches hit indexed local SQLite tables rather than calling Google Drive directly.
2. **Zero-copy streaming pipeline.** Stream uploads and downloads directly through Hono without buffering full files in memory or writing temporary files to local disk.
3. **SQLite-first virtual writes.** Folder renames, virtual moves, and soft-trashes commit locally to SQLite right away, while `drive_outbox` pushes Google Drive updates and `appProperties` asynchronously.
4. **Incremental delta synchronization.** After initial hydration, sync uses Google Drive `changes.list` with stored page tokens instead of repeated full tree crawls.
5. **Constant-time DOM rendering.** Render large directories with viewport virtualization (TanStack Virtual) so DOM node count stays flat regardless of folder size.
6. **Storage placement and quota invariants.** Verify account headroom, single-file limits, path-affinity rules, and rolling 24-hour transfer limits (`transfer_logs`) before allocating writes.
7. **Indexed WAL-mode lookups.** Keep hot-path SQLite queries on indexed columns in WAL mode and avoid full-table scans or heavy multi-query loops (`better-sqlite3` runs synchronously by design).

## Agent behavior
- Read every rule and referenced skill(s) before proceeding with the session, then confirm adherence.
- Apply `.agents/skills/unslop/SKILL.md` to all writing: docs, prompts, comments, and user-facing copy.
- Keep documentation concise and current; follow `.agents/skills/align-documentation/SKILL.md` for any documentation edits.

### Guardrails
- **No automated git commits.** Never execute git commit commands or automate commits unless explicitly instructed. The user handles all commits manually or through the commit pipeline (`make push`).
- **Downstream safety.** When modifying shared code, schemas, configs, or interfaces, trace downstream callers and verify they still work with real checks (typechecks, targeted tests, or runtime runs) rather than speculation.
- **Keep modules decoupled.** Structure code around clean boundaries and extract a focused module when a file outgrows one responsibility rather than letting monoliths accumulate. Avoid unrelated file moves or renames outside the task scope.
- **Preserve behavioral contracts.** Refactors must not alter existing UX or functional behavior, return types, or persisted schemas without a clear UX or performance win. When a contract must change, update all callers and stored-data handling together.
- **Targeted testing.** Run only tests and fast type or syntax checks covering the changed surface during iteration, not the full suite. If no test covers the change, skip unrelated suites. Reserve full suite runs for final verification.
- **No new test harnesses during implementation.** Do not create new test suites or harnesses while implementation is in progress. Runtime tests carry higher value because harnesses written against incomplete code are fragile and waste time. Edit existing tests only when a change breaks them. Running existing test suites, typechecks, or ad-hoc runtime checks to debug active work is allowed.
- **No premature finalization.** Never declare work done, implemented, or complete until the user explicitly says so. Do not write completion summaries or treat a slice as finished on your own.

## Architecture rules

Order for UI work is structure, then presentation, then behavior. Visual tokens, contrast rules, native `<dialog>` overlays, and UI interaction boundaries live in `docs/styling-guide.md`; exact storage limits and sync specs live in `docs/roadmap.md`.

### Shared
- **One owner per concern.** Each responsibility has exactly one writer (e.g., account auth pooling, storage placement, SQLite schemas, streaming proxy, UI table virtualization).
- **Pure modules first.** Server and domain logic (placement, quota, sync, database models) has zero UI or DOM imports; UI consumes backend capabilities across the API boundary, never the reverse.
- **Typed RPC across the client/server boundary.** `src/client/` calls backend APIs through the Hono RPC client (`src/client/api.ts`, which uses type-only server imports). Client code never imports server runtime modules, and `src/server/` never imports client code.

### Frontend and StyleX styling
- **Compile-time CSS with StyleX.** Define styles with `@stylexjs/stylex`; avoid `<style>` tags, runtime CSS-in-JS, or utility-class frameworks. Reserve inline `style` props for dynamic virtualization or progress transforms.
- **Design tokens as source of truth.** Colors, spacing, typography, radii, and motion live in `src/client/tokens.stylex.ts`; components consume tokens rather than hardcoding values.

### Server and storage engine ownership
- **Server domain boundaries.** Keep backend concerns isolated by layer: `src/server/db/` owns SQLite/Drizzle schemas, WAL pragmas, and migrations; `src/server/drive/` is the sole Google Drive, OAuth, sync, and outbox layer (no other layer calls `googleapis`); `src/server/storage/` owns placement, headroom and quota math, 24-hour transfer accounting, and catalog export.
- **Thin HTTP/RPC routes and streaming.** `src/server/app.ts` wires middleware and mounts routers; `src/server/routes/` owns HTTP validation, typed RPC responses, and Web Streams (`ReadableStream`) transfer plumbing while delegating business logic to `db/`, `drive/`, and `storage/`.

### Runtime and surface boundaries
- **Demo build isolation.** `src/client/demo/` is stripped from standard web and Electron builds; keep demo mocking isolated behind `src/client/api.ts` and demo-gated entry points, never imported directly by standard client components.
- **Thin Electron shell with browser fallback.** `src/electron/` owns desktop window and tray lifecycle, local server hosting, and preload bridges without duplicating server or domain logic; `src/client/` accesses desktop APIs strictly through `window.tsubasaDesktop` while keeping browser mode working.
- **Centralized home and SQLite writer isolation.** Resolve `data/`, `.oauths/`, and `extensions/` through centralized `<homeDir>` helpers, never `process.cwd()`. `src/cli/` prefers HTTP against a healthy matching server and guards standalone SQLite writes with `data/tsubasa.writer.lock`; extensions run as subprocesses via `tsubasa` CLI/export and never open `data/tsubasa.db` directly (nor does `tsubasa ext` open SQLite or hold the writer lock).
