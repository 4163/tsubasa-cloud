---
name: align-documentation
description: "Use when the user asks to align README.md, src/cli/README.md, extensions/README.md, site/README.md, docs/roadmap.md, docs/styling-guide.md, or .agents/AGENTS.md with how the codebase currently works."
argument-hint: "<scope, diff, or subsystem>"
---

# Align documentation

Apply `.agents/skills/unslop/SKILL.md` to all edits. Keep everything concise, direct, and free of narration prose or conversational filler.

## Targets

| Target | Owned scope |
| --- | --- |
| `README.md` | Product overview, setup, runtime paths, dev/build/check/test scripts, stack, project layout, links to sub-READMEs |
| `src/cli/README.md` | CLI build, commands, flags, transfers, imports, transport routing, locking, automation output, exit codes |
| `extensions/README.md` | Running extensions, runtime setup, manifest schema, child env vars, SQLite isolation boundary |
| `site/README.md` | Static site dev/build/preview scripts, `VITE_SITE_ORIGIN`, `sync:demo` workflow, host/demo contracts, layout |
| `docs/roadmap.md` | Architecture spec, storage limits, and phase status (only when specs, limits, or phases change) |
| `docs/styling-guide.md` | Layout breakpoints, StyleX tokens, and UI component contracts (only when UI layout, tokens, or component contracts change) |
| `.agents/AGENTS.md` | Layering, module ownership, and core storage, streaming, SQLite, or sync invariants |
| `.agents/skills/verify-tsubasa/features/*.md` | User-POV UI handles, routes, CLI flags, or desktop and site verification contracts (only when those contracts change) |

- **Git scope.** Inspect the working tree, recent commits, current branch, or a user-specified range.
- **Skip by default.** Skip other `docs/` guides, teardowns, all other `.agents/skills/` files, `.agents/historical*/`, and internal audit or report files unless explicitly asked.

## Rules

- **Current state only.** Write direct facts. Never log change history, migrations, slice notes, or "we now..." commentary.
- **Keep docs lean.** Replace stale lines instead of appending clarifications. Trim, split, merge, or reshape sections when text grows dense.
- **Respect file ownership.** Keep `README.md` high-level and link to `src/cli/README.md`, `extensions/README.md`, and `site/README.md` rather than duplicating CLI, extension, or site details.
- **Edit `.agents/AGENTS.md` sparingly.** Only touch project-specific sections (`### Performance first` and `## Architecture rules`) when ownership, limits, or an invariant actually shifts. Delete redundant prose from `.agents/AGENTS.md` whenever an invariant moves into Layer 2 static checks (`npm run check:deps`, `npm run check:guardrails`, or `npm run lint`). Never modify `## Code guidelines`, `## Agent behavior`, or `### Guardrails`.

## Formatting

Match the Markdown object to the shape of the information instead of defaulting to prose or bullet lists. Wrap commands, flags, paths, env vars, and routes in backticks.

- **Tables** for structured comparisons or multi-column mappings. Keep cells short; do not force single-column prose into a table.
- **Mermaid diagrams** when directional flows, dependencies, or state transitions read faster visually than as text. Quote labels with special characters, avoid HTML tags, and skip diagrams for flat lists.
- **Fenced code blocks** with language tags for runnable commands, trees, and schemas aligned with `package.json` and code.
- **Blockquotes or GitHub alerts** sparingly for hard limits or non-obvious invariants. Never stack or nest them.
- **Short bullets or prose** for everything else.

## Steps

1. Check the diff or current code for changed behavior, contracts, dependencies, layout, or ownership rules.
2. Map each change to its owning file.
3. Update or tighten affected sections using the appropriate formatting objects and cut anything stale.
