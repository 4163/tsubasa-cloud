---
name: trim-docs
description: Trigger only when explicitly asked to audit or trim documentation. Cut unnecessary technical detail, duplicated ownership, and low-value prose across user, developer, and agent docs without expanding scope.
argument-hint: "<paths, doc groups, or git range> [propose|apply]"
---

# Trim docs

Apply `.agents/skills/unslop/SKILL.md` and the rules and formatting in `.agents/skills/align-documentation/SKILL.md` to all edits. `.agents/skills/align-documentation/SKILL.md` can also run alongside this pass to verify surviving facts against current code.

Cut bloated, duplicated, and low-value documentation across user-facing, developer-facing, and agent-facing docs. Keep only details that earn their place for the target reader. Cut aggressively rather than keeping text "just in case." Rewriting a missing detail later is cheap, while carrying bloated docs taxes every reader and agent session.

## Targets

| Target | Audience | Owned purpose |
| --- | --- | --- |
| `README.md` | Users and contributors | Product overview, setup, dev/build/check/test commands, runtime paths, links to sub-READMEs |
| `src/cli/README.md` | CLI users and operators | Install/run basics, transport and locking model, automation contract, how to query CLI help |
| `extensions/README.md` | Extension authors | Running extensions, manifest contract, child env vars, SQLite isolation boundary |
| `site/README.md` | Site maintainers | Site dev/build/preview scripts, `VITE_SITE_ORIGIN`, `sync:demo` workflow, high-level layout |
| `docs/roadmap.md` | Agents and maintainers | Architecture spec, hard storage and transfer limits, recovery model, open roadmap |
| `docs/styling-guide.md` | Agents and UI maintainers | Visual direction, breakpoints, tokens, core layout and interaction contracts |
| `.agents/AGENTS.md` | Agents | Layering, module ownership, and core invariants not enforced statically |
| `.agents/skills/verify-tsubasa/SKILL.md` and `features/*.md` | Agents | Isolated live verification workflow via `scripts/verify-env.mjs` and high-signal runtime checks |

- **Scope.** Audit the requested files, doc groups, or git range, or the target table above when the user omits a target. Never edit files outside that scope.
- **Git-origin priority.** Always run the Stage 1 git-origin check on `.agents/skills/verify-tsubasa/SKILL.md` and `features/*.md` before proposing cuts or restructuring.
- **Skip by default.** Skip `docs/oauth-setup/`, `docs/teardowns/`, `docs/reference-tokens/`, `.agents/historical*/`, other `.agents/skills/` files, and internal audit reports unless explicitly asked.

Run the three stages below in order.

## Stage 1. Map purpose, ownership, and git origin

Understand what each document is for and why it exists before judging any section.

1. **Assign one audience and purpose per doc.** Classify each file as user-facing, developer-facing, or agent-facing, and write a one-sentence purpose for it.
   - READMEs orient users or developers to install, run, and navigate a tool or project. They are not code walkthroughs, architecture specs, or module maps.
   - Technical docs and agent skills may keep complex invariants, limits, and procedures, but only when an agent or maintainer genuinely benefits from having them written down.
2. **Trace git origin for living technical docs and skills.** Before trimming a technical doc or agent skill that has grown across many commits, inspect how it entered the repository. Check its introducing commit, companion files, commit message, and first-parent history, plus any referenced design plan or archived spec under `.agents/historical*/` when the introducing commit cites one:

   ```bash
   git log --first-parent --decorate --diff-filter=A --follow --stat -- <path>
   git show --diff-merges=first-parent <introducing-commit> -- <path>
   git log --first-parent --decorate --oneline -- <path>
   ```

   Compare the introducing version against `HEAD` and answer four questions:
   - What problem and structural shape was this doc or skill originally designed to provide (for example, an intentional user-POV feature map, runnable workflow, or reference contract)?
   - Which sections belonged to that original foundation versus what drifted in over later commits, such as copy-pasted specs, edge-case logs, or redundant checklists?
   - What value does each original section still provide today compared with current tests, static checks, and self-describing tooling?
   - Would cutting a foundational section break the intended workflow, or only remove accumulated bloat?
   Align your trim proposals with that original purpose and current value: cut accumulated drift aggressively while preserving foundational structure that still carries the doc's intended workflow.
3. **Map ownership splits.** List every topic documented in more than one file. Pick one canonical owner based on audience and purpose, and mark every duplicate copy for removal or a one-line link.
4. **Map self-describing workflows and tools.** Identify what the UI, CLI, scripts, and code already make clear on their own: interactive workflows, CLI `--help` output and schemas, runtime error hints, validators, TypeScript types, `package.json` scripts, and static checks. Docs should point to entry points instead of restating them.

## Stage 2. Audit content against value and live code

Read the live code, CLI help, or scripts alongside each document. Never judge a section from its heading or length alone.

Test every section, table, and bullet against five criteria:

- **Earned value.** Ask what concrete mistake, setup failure, or wrong engineering decision happens if you delete this passage today. If it only exists to document every detail of what was built, cut it.
- **Audience fit.** Flag internal implementation details, file-by-file module maps, private identifiers, and edge-case mechanics sitting inside user- or developer-facing READMEs. Cut them, or move only genuinely useful invariants to the owning technical doc.
- **Self-describing overlap.** Cut explanations, catalogs, and step-by-step walkthroughs for anything the UI, CLI, scripts, `--help`, error hints, schemas, or code already make obvious in use. Keep a brief entry pointer only when readers would not know where to look.
- **Ownership overlap.** Keep each topic in the single file whose audience needs it. Delete duplicates elsewhere and leave a link only when readers actually need a handoff.
- **Maintenance drag.** Cut prose that mirrors volatile code line by line, such as exact pixel grids, internal helper lists, or exhaustive test matrices that an agent or developer can read directly from the source.

## Verdicts

Assign every audited section, table, or module one of five verdicts.

| Verdict | Action |
| --- | --- |
| `keep` | High-signal content in the right file for its audience. Leave untouched. |
| `cut` | Delete unnecessary technical detail, repeats of self-describing workflows, filler, or obsolete sections and modules. |
| `tighten` | Compress verbose explanations, tables, or walkthroughs into the shortest useful form or a brief entry pointer. |
| `move` | Relocate content to the single doc that owns its audience and topic, leaving a short link only if readers need it. |
| `consolidate` | Merge overlapping sections or fragmented modules into one concise owner without adding new scope. |

Never expand documentation scope during a trim pass. Do not invent new guides, add speculative sections, or document extra features while trimming. If code inspection reveals factual drift or a real missing invariant, note it separately for an `align-documentation` pass.

## Stage 3. Propose edits

Default to a reviewable proposal before editing or deleting files in interactive sessions. Skip the proposal pause when the user asks to apply edits directly (`apply`). Make the call directly unless an unclear ownership or depth boundary blocks the cut.

Include two parts in the proposal:

1. **Audience and ownership summary.** State each file's audience, one-sentence owned purpose, and any git-origin findings.
2. **Proposal ledger.** Each ledger entry lists five fields:
   - File path and section or line range.
   - Verdict: `keep`, `cut`, `tighten`, `move`, or `consolidate`.
   - Audience and owner check.
   - Brief justification tied to live code, self-describing workflows, or git origin.
   - Replacement: nothing, a brief entry pointer, a link to the owning doc, or the condensed target.

## Guardrails

Follow these trim-specific rules alongside `.agents/skills/align-documentation/SKILL.md` writing and structuring guidelines:

- **Preserve real invariants.** Do not cut hard limits, isolation boundaries, non-obvious failure modes, or unencoded guardrails just to reduce line count.
- **Fix internal references.** Whenever you cut, move, or collapse a section or module, update or remove broken links and references across the remaining files in scope.
- **Verify after edits.** Confirm local Markdown links, referenced commands, and relevant repo checks still pass before finishing.

## Output summary

End every pass with a compact summary:

- Counts: `cut`, `tightened`, `moved`, `consolidated`, `kept`, and `files-removed`.
- Key ownership or structural changes applied, including any git-origin realignment.
- Separate notes for factual drift or missing documentation spotted during inspection, if any.
