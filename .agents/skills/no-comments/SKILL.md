---
name: no-comments
description: Audit and remove unnecessary comments and lint or type suppressions across Tsubasa~ Cloud using a strict 3-bucket pass aligned with scripts/check-guardrails.mjs.
argument-hint: "<file paths, directories, or git range>"
---

# No comments

Keep Tsubasa~ Cloud code self-documenting with zero narration comments, zero decorative banners, zero suppressions, and zero unallowlisted comment blocks.

## Enforcement split

- `scripts/check-guardrails.mjs` (`npm run check:guardrails`) enforces comment hygiene deterministically across `src/**`, `site/src/**`, and `scripts/**` (excluding `*.d.{ts,mts,cts}`, leading `#!` shebangs, and `test/**`). Stage 2 `no-unallowlisted-comment` counts contiguous comment blocks with no JSDoc loophole and zero inline escape tags.
- `.oxlintrc.json` (`npm run lint`) bans `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, and explicit `any`.
- This skill owns baseline sweeps, deep audits, and reshaping code or encoding invariants so comments can be deleted permanently.

## Scope

Trigger manually on explicit files, directories, or `git diff main...HEAD` plus the working tree. Never widen edits outside the requested scope.

How Stage 2 counts contiguous comment blocks:

- Adjacent standalone `//` lines with no intervening code or blank line count as 1 block.
- Each `/* ... */` or `/** ... */` block counts as 1 block.
- Each trailing inline `//` comment on a code line counts as 1 block.

## Fresh-eyes read-only pass

Run a fresh read-only review pass (via a read-only subagent when available, or an isolated enumeration pass before editing) over every comment block and suppression (`@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable`, `oxlint-disable`, `biome-ignore`, `prettier-ignore`, `as any`) in scope.

Sort every hit into exactly 3 buckets:

1. **Delete.** Narration comments restating code, stale comments, decorative section banners (`// ---`, `// ===`), obvious file headers or JSDoc restating TypeScript signatures, and workaround comments whose underlying issue can be fixed cleanly inside the current diff. Delete them without changing behavior.
2. **Encode-then-Delete.** Constraint comments (`do not remove`, `must stay in sync`, `keep in sync`, `IMPORTANT`, `never import X`) describing an internal Tsubasa~ Cloud invariant. Propose the cheapest concrete encoding: a shared TypeScript constant or type in `src/shared/`, an `oxlint` or `.dependency-cruiser.cjs` rule, a `scripts/check-guardrails.mjs` AST check, or a focused test in an existing `test/` suite. Wait for user approval in interactive sessions, encode the invariant, and delete the comment.
3. **Keep-with-Proof.** Only comments documenting external API, browser, or OS boundaries we cannot change, plus verified `better-sqlite3` async-to-sync race guards:
   - External Drive API rules (124-byte `appProperties` cap, 0-byte `Range` HTTP 416).
   - OS or filesystem quirks (Windows `fs.renameSync`, UIPI, drive-letter rules, `EACCES` socket binds).
   - Browser platform quirks (Chromium Top-Layer `<dialog>` WAAPI behavior, `sendBeacon`/`keepalive` on `pagehide`, cross-origin `window.top.location`, IndexedDB `deleteDatabase` blocked fallback).
   - Verified `better-sqlite3` async-to-sync race guards.

Delete ambiguous keeps. Every surviving Bucket 3 comment must:

- Pass `.agents/skills/unslop/SKILL.md` (concise, concrete, zero puffery or AI phrasing).
- Contain zero Stage 1 banned patterns (`eslint-disable`, `oxlint-disable`, `biome-ignore`, `prettier-ignore`, `---`, `===`, `workaround`, `hack`, `band-aid`, `quick fix`, `kludge`, `FIXME`, `XXX`, `must stay in sync`, `keep in sync`, `do not remove`, `don't remove`, `never import`).
- Be registered in `scripts/check-guardrails.mjs` `RULE_ALLOWLISTS['no-unallowlisted-comment']` with exact `{ count, reason }` (never inline escape comments).

## Guardrails

- Never widen edits beyond the requested scope.
- Never bolt on symptom guards or leave silent catch blocks just to silence a check.
- Re-run `npm run typecheck:all`, `npm run lint`, `npm run check:deps`, and `npm run check:guardrails` after edits.
- Always report exact counts at the end: `deleted`, `encoded`, `kept-with-proof`, `suppressions-removed`, and `open-constraints`.
