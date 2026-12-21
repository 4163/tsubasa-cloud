# Guidelines

Coding standards, architecture rules, and agent workflow for Tsubasa~.

## Code guidelines
- **Self-documenting code.** Write code that reads clearly on its own with descriptive names and flat control flow (early returns over multi-layer nesting). Do not write narration comments, decorative banners, or lint/type suppressions. Encode internal invariants in TypeScript types, static checks, or tests instead of constraint comments. Only keep comments documenting verified external API, browser, or OS boundaries we cannot change plus verified `better-sqlite3` async-to-sync race guards, registered in `scripts/check-guardrails.mjs` `RULE_ALLOWLISTS` with zero inline escape tags.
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
- **Extend existing test suites; no throwaway harnesses or shallow mocks.** Once behavior stabilizes, add or update focused regression and contract tests in existing `test/` suites, reusing `test/helpers/serverTestEnv.ts`, `test/helpers/fakeDriveServer.ts`, and Playwright. Always run `npm run typecheck:all` and `npm run lint` after test edits because `tsx --test` strips types. Write self-contained, fail-closed tests: no silent `if`-guarded assertions, no cross-test state coupling, `try/finally` teardown, and negative-path checks on helpers and scripts. Never build parallel mock stacks, mock `better-sqlite3`/`drive_v3.Drive`/`fetch`, write compiler-redundant assertions, or add StyleX/full-DOM/pixel snapshots. Always isolate SQLite via `createServerTestEnv()` or a temp `TSUBASA_HOME`; never touch repository `data/tsubasa.db`.
- **No premature finalization.** Never declare work done, implemented, or complete until the user explicitly says so. Do not write completion summaries or treat a slice as finished on your own.

## Architecture rules

Order for UI work is structure, then presentation, then behavior. Visual tokens, contrast rules, native `<dialog>` overlays, and UI interaction boundaries live in `docs/styling-guide.md`; exact storage limits and sync specs live in `docs/roadmap.md`.

Fix root causes in code and directory structure first. Enforce invariants through static checks and tests (`npm run check:deps`, `npm run check:guardrails`, `npm run lint`, `npm run typecheck:all`, and `test/`) covering layer import boundaries, demo isolation, `process.cwd()`, inline `<style>`, UI timers, `any`/suppressions, and comments. Prove user-facing runtime changes with `.agents/skills/verify-tsubasa/`, and keep this file thin by promoting recurring architectural patterns into static rules or tests.

### Shared
- **One owner per concern.** Each responsibility has one writer (for example, account auth pooling, storage placement, SQLite schemas, streaming proxy, UI table virtualization).
- **Pure modules first.** Keep server and domain logic (placement, quota, sync, database models) free of UI or DOM concerns; UI consumes backend capabilities through the typed Hono RPC client (`src/client/api.ts`).
- **Context through directory structure.** Put cross-layer constants, types, and pure helpers in `src/shared/` (never import types directly across layers except `AppType` in `src/client/api.ts`), group client UI under one folder per feature in `src/client/features/<feature>/`, and keep Drive subsystems layered under `src/server/drive/<domain>/`. Add matching boundary rules in `.dependency-cruiser.cjs` when introducing a new feature or domain folder.

### Frontend and StyleX styling
- **Compile-time CSS with StyleX.** Define styles with `@stylexjs/stylex` and consume tokens from `src/client/tokens.stylex.ts` rather than hardcoding visual values. Reserve inline `style` props for dynamic virtualization or progress transforms.

### Server and storage engine ownership
- **Server domain ownership.** `src/server/db/` owns SQLite/Drizzle schemas, WAL pragmas, and migrations; `src/server/drive/` owns Google Drive API access, OAuth, sync, and outbox processing; `src/server/storage/` owns placement, headroom and quota math, 24-hour transfer accounting, and catalog export.
- **Thin HTTP/RPC routes and streaming.** `src/server/app.ts` wires middleware and mounts routers; `src/server/routes/` owns HTTP validation, typed RPC responses, and Web Streams (`ReadableStream`) transfer plumbing while delegating business logic to `db/`, `drive/`, and `storage/`.

### Runtime and surface boundaries
- **Demo build isolation.** Standard web and Electron builds strip `src/client/demo/`; keep demo mocking wired through `src/client/api.ts` and demo-gated entry points.
- **Thin Electron shell with browser fallback.** `src/electron/` owns desktop window and tray lifecycle, local server hosting, and preload bridges without duplicating server or domain logic; `src/client/` reads desktop APIs through `window.tsubasaDesktop` while keeping browser mode working.
- **Centralized home and SQLite writer isolation.** Resolve `data/`, `.oauths/`, and `extensions/` through centralized `<homeDir>` helpers. `src/cli/` prefers HTTP against a healthy matching server and guards standalone SQLite writes with `data/tsubasa.writer.lock`; extensions run as subprocesses via `tsubasa` CLI/export and never open `data/tsubasa.db` directly.
