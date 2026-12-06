# Refactor-branch execution playbook

Operational runbook for executing the 18 refactor units in [architecture-refactor/plan.md](architecture-refactor/plan.md) one unit per session. Exact verification gate commands stay single-owned in [architecture-refactor/plan.md](architecture-refactor/plan.md).

## How to run

Open a fresh chat on `Gemini 4 Neon High`, run `/familiarize`, then run:

```text
/orchestrate @[.agents/execution-playbook.md]
```

Optional overrides: append `<unit>` (such as `U1-A`, `U1-B`, or `U2-D2`) to target one unit, or `fix <unit>` to fix a regression after a checkpoint. Without arguments, run the next unfinished unit (`[ ]` or `[~]`) in [architecture-refactor/plan.md](architecture-refactor/plan.md).

## Orchestrator procedure

1. **Pick one unit per session.** Execute strictly sequentially (`U0-S` -> `U0-A` -> `U0-B` -> `U1-A..F` -> `U2-D1..D5` -> `U3-A..C` -> `U3-V`) even across parallel DAG edges so commits stay linear and quota stays bounded.
2. **Load minimal unified context.** Run `git status --short`. Resume a `[~]` unit on a dirty tree; stop and ask the user if the tree is dirty with no `[~]` unit. Read **[architecture-refactor/plan.md](architecture-refactor/plan.md)** + **[architecture-refactor/guardrails.md](architecture-refactor/guardrails.md)** (~150 lines combined, giving every session the unified soul, shipped Phase 0 state, active guardrails, and locked decisions), PLUS ONLY the active unit's slice of its owning doc (`e2e-specs.md` via its top unit-lookup index, `architecture.md`, or `verification.md`). Load `reference/splits/split-*.md` only on demand when a slice needs deeper `file:line` context, and load [architecture-refactor/philosophy.md](architecture-refactor/philosophy.md) only when weighing architecture, boundary, or YAGNI trade-offs. Skip `/orchestrate` Step 1 split-charter consensus and never re-litigate the 4 locked decisions or ratified audits unless live code contradicts them.
3. **Execute by phase.**
   - **Phases 0, 1, and 3:** Use Direct mode or Pre-Chartered Consensus (Steps 2 to 4) across 1 to 3 file-disjoint `slice-*` workers (`Neon Low` for mechanical edits, `Neon Medium` default, `Neon High` only on cited high-risk slices). A fresh `verify-1` runs the unit gate commands from [architecture-refactor/plan.md](architecture-refactor/plan.md) and the unit's `Agent runtime verification` check from the dispatch table (plus a before/after `data/tsubasa.db` and `data/tsubasa.db-wal` stat check on every test-running unit), audits `git diff` and `git status`, and marks the unit `[x]` in [architecture-refactor/plan.md](architecture-refactor/plan.md).
   - **Phase 2 (`U2-D1`..`U2-D5`) 3-step guard:**
     - **Baseline-Before:** Run `npm run lint`, `npm run check:deps`, `npm run check:guardrails`, `npm run typecheck:all`, and the unit's Phase 1 suite before any edits.
     - **Execute:** Run Pre-Chartered Consensus on shared seams plus file-disjoint `slice-*` workers, locking the unit's new `dependency-cruiser` and `scripts/check-guardrails.mjs` rules.
     - **Parity-After:** Fresh `verify-1` (plus adversarial `verify-2` on `U2-D1`, `U2-D2`, `U2-D3`, or any L2/L3-amended unit) re-runs all unit gates, runs the unit's `Agent runtime verification` check (with the repo DB stat check), and audits [AGENTS.md](AGENTS.md) / `validate-changes` compliance until unanimous `[Agree]`, then marks `[x]`.
4. **Commit handoff.** Report the unit status (`[x]` or `[~]`), exact gate commands with pass/fail counts, executed runtime verification proof (including before/after `data/tsubasa.db` untouched stats when tests ran), `git status --short`, and Parity/Resolution summary (`None` if clean). Agents own Layer 2 (static checks and tests) and Layer 3 (runtime verification) and never defer runnable smoke checks to the user; reserve human review for product or API choices, diff sign-off, and commit approval.

## Parity, issue resolution, and checkpoint fixes

- **L1 (local factual drift):** Worker posts `@coordinator [finding]` with live `file:line`; an adjacent slice or `verify-1` confirms it without spawning extra workers.
- **L2 (cross-slice clash, regression, internal architecture trade-off, or doc contradiction):** Agents resolve internal engineering decisions by unanimous consensus among owning slices plus a fresh read-only `Neon High` `arbiter-1` (or active `verify-1`), or escalate to the coordinator after round 2, rather than punting them to the user. Update the present-state doc line (never add history logs) and add a regression test.
- **L3 (user-facing behavior change, open product/API choice, or hard external/quota/tool blocker):** Prefer an L2 behavior-preserving fix. Pause and ask the user only when user-facing behavior must change, a product or API choice is genuinely open, or an external blocker (such as live user OAuth) or quota limit prevents agent execution.
- **`fix <unit>`:** Reproduce first with a failing targeted `tsx --test --test-reporter=spec` or Playwright test, route the fix to disjoint workers, add a regression test, re-run the affected unit gate through `verify-1`, and flip `[~]` to `[x]`.

## Guardrails

- **One unit per session:** Never chain into the next unit automatically.
- **Protect upfront inference:** Load `plan.md` + `guardrails.md` + the active unit slice only; never ingest `reference/` wholesale or re-audit settled decisions.
- **Test DB isolation (`45b3ecf`):** Every test file must isolate via `createServerTestEnv()` / temp `TSUBASA_HOME` and never statically import `src/server/db/index.ts` before setting `TSUBASA_HOME`, backed by `verify-1`'s before/after `data/tsubasa.db` + `-wal` stat check.
- **Strict author/verifier separation:** The coordinator never edits repository files; `verify-*` workers never edit `src/`, `scripts/`, `site/`, or `test/`.
- **Tier discipline:** Use Neon tiers for implementation, verification, and arbiter workers (`Neon Medium` minimum for verifiers and `[Block]` fixes); never switch a working slice's model mid-run; on quota 429, mark the unit `[~]` in [architecture-refactor/plan.md](architecture-refactor/plan.md) and pause cleanly.
- **Commit approval and committer workflow:** Never run `git commit` or `git push` automatically. `[x]` means agent-verified complete (Layer 2 + Layer 3 passed). Wait for explicit user approval to commit (and push); when approved, run a dedicated `committer` worker following [commit-pipeline/SKILL.md](skills/commit-pipeline/SKILL.md) with unbiased factual context so it decides staging and message details itself, using `Claude Sonnet 5.5 (Medium)` by default or swapping to `Gemini 4 Neon (Low)` if Sonnet Medium quota is constrained.

## Unit dispatch table

| Unit | Owning doc (and on-demand split archive) | High-risk `Neon High` slices | Agent runtime verification |
| --- | --- | --- | --- |
| `U0-S` | [guardrails.md](architecture-refactor/guardrails.md) | None | Run `npm run lint`, `npm run check:deps`, `npm run check:guardrails`, `npm run typecheck:all` |
| `U0-A` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-1-server-core.md](architecture-refactor/reference/splits/split-1-server-core.md)) | `server/index.ts` lifecycle and `routes/debug.ts` | Start isolated server (`TSUBASA_DEBUG=1`) and assert 200 JSON from `GET /api/debug/state` |
| `U0-B` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-2-drive-engine.md](architecture-refactor/reference/splits/split-2-drive-engine.md)) | Fake Drive resumable/ACL server + `drive/endpoint.ts` | Exercise fake Drive `/_control/*` fault injection and assert populated and reset `getDriveDebugState()` |
| `U1-A` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-1-server-core.md](architecture-refactor/reference/splits/split-1-server-core.md)) | `lock.ts` concurrency, `init.ts` migration, `quota.ts` 24h boundary | Run `npm run test:server-core` cleanly twice on Windows |
| `U1-B` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-2-drive-engine.md](architecture-refactor/reference/splits/split-2-drive-engine.md)) | Outbox overlap/leapfrog, delta folder rename, conflict split-brain | Run outbox, sync/delta/mirror, and discrepancy suites |
| `U1-C` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-2-drive-engine.md](architecture-refactor/reference/splits/split-2-drive-engine.md)) | Resumable 308/MD5, ZIP64 >4 GiB layout, job crash windows | Run upload, ZIP64 archive, and persisted-jobs suites |
| `U1-D` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-4-cli-ext.md](architecture-refactor/reference/splits/split-4-cli-ext.md)) | `transport.ts` lock/re-probe, resumable `.part` 206, `ext` isolation | Run `node dist/cli/index.js status --json` and `ext list --json` against an isolated temp `TSUBASA_HOME` |
| `U1-E` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-3-client-web.md](architecture-refactor/reference/splits/split-3-client-web.md)) | `stripDemoModulePlugin`, `useTabLock.ts` `seq` dedupe | Scan `dist/assets/*.js` for zero demo markers and verify generated `.agents/frontend-audit/` PNGs exist |
| `U1-F` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-5-desktop-site-build.md](architecture-refactor/reference/splits/split-5-desktop-site-build.md)) | `serverHost.ts` IPC + `package-win.mjs` tree-kill | Assert `dist/electron/{main.js,preload.cjs,trayPreload.cjs}` exist (CJS preloads valid) and `site/` preview returns 200 on `/data-policy` |
| `U2-D1` | [architecture.md](architecture-refactor/architecture.md) (on-demand: [split-1-server-core.md](architecture-refactor/reference/splits/split-1-server-core.md)) | `src/shared/` contracts, `tsconfig.electron.preload.json`, SQL extraction from routes | Confirm `npm run typecheck:all` and zero `sqlite.prepare` in `routes/` |
| `U2-D2` | [architecture.md](architecture-refactor/architecture.md) (on-demand: [split-2-drive-engine.md](architecture-refactor/reference/splits/split-2-drive-engine.md)) | 9-domain acyclic Drive DAG, `uploadCommit` unification, 8 monolith splits | Confirm `npm run check:deps` enforces all 10 intra-drive bans with 0 `any` |
| `U2-D3` | [architecture.md](architecture-refactor/architecture.md) (on-demand: [split-3-client-web.md](architecture-refactor/reference/splits/split-3-client-web.md)) | `features/` + `primitives/` + `shell/` moves, 5 React timers, `demo/handlers/` split | Verify web and demo builds serve cleanly (zero `pageerror` or `console.error` in headless check) and `check:guardrails` enforces zero `.tsx` timers |
| `U2-D4` | [architecture.md](architecture-refactor/architecture.md) (on-demand: [split-4-cli-ext.md](architecture-refactor/reference/splits/split-4-cli-ext.md)) | `transport.ts` server-access seams, `uploadEngine`/`downloadEngine` extraction | Run compiled CLI upload, download, export, and `ext` smoke against isolated temp `TSUBASA_HOME` + Fake Drive |
| `U2-D5` | [architecture.md](architecture-refactor/architecture.md) (on-demand: [split-5-desktop-site-build.md](architecture-refactor/reference/splits/split-5-desktop-site-build.md)) | `electron/main.ts` + `serverHost.ts` splits, `site/` 33-token trim | Verify `dist/electron/{main.js,preload.cjs,trayPreload.cjs}` and `site/` build cleanly, `check:deps` and `check:guardrails` lock Electron/Site bans, and headless `site/` preview renders light/dark themes (isolated live Electron CDP launch runs in `U3-B`) |
| `U3-A` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-3-client-web.md](architecture-refactor/reference/splits/split-3-client-web.md)) | Playwright Mode A + Mode B (`useTabLock` 409, XHR, `axe-core`) | Inspect Playwright report for 0 `pageerror`, 0 `console.error`, 0 `>= 500` |
| `U3-B` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-5-desktop-site-build.md](architecture-refactor/reference/splits/split-5-desktop-site-build.md)) | Isolated Electron CDP (`BaseWindow` + `WebContentsView` + tray IPC) | Verify isolated launch does not disturb a live tray instance and leaves no `writer.lock` |
| `U3-C` | [e2e-specs.md](architecture-refactor/e2e-specs.md) (on-demand: [split-5-desktop-site-build.md](architecture-refactor/reference/splits/split-5-desktop-site-build.md)) | None | Verify synced `/demo/` iframe posts `tsubasa:demo-ready` before 250ms cover fallback and syncs theme via Playwright |
| `U3-V` | [verification.md](architecture-refactor/verification.md) | `verify-tsubasa` prove gate + `.agents/AGENTS.md` prose trim | Verify `.agents/verification-evidence/` survives cleanup and `git status` stays clean |
