# Refactor-branch kickoff prompt

Create a fresh git branch from `main`, open a fresh chat on `Gemini 4 Neon High`, run `/familiarize`, then invoke `/orchestrate @[.agents/execution-playbook.md]` with the goals below:

```text
Execute the Tsubasa~ Cloud refactor branch using `.agents/execution-playbook.md` (one unit per session against the 18-unit tracker and locked technical decisions in `.agents/architecture-refactor/README.md`).

Branch goals:
- Goal 1 (Whole-app decoupling and directory-as-context): Implement the `src/shared/` contract map, acyclic domain/feature layouts, monolith/move targets, and `oxlint`/`dependency-cruiser`/`scripts/check-guardrails.mjs` rules in `decoupling-and-quality-scope.md` and `static-guardrails-and-layout.md`.
- Goal 2 (`validate-changes` code and architecture quality): Fix all audited live bugs, eliminate cross-layer reach-ins, unify duplicated helpers, remove dead code and unused `site/` CSS/tokens, drive 48 `any` casts to 0, replace the 6 UI timing patches, encode and delete internal constraint comments, and land all 31 E2E specs (`S1-1`..`S5-6`) plus `.agents/skills/verify-tsubasa/` and `.agents/skills/no-comments/`.

Out-of-scope boundaries:
- Goal 3 (speculative micro-optimization) is out of scope.
- TLA+, Lean 4 (`statechart`), and Bombadil are YAGNI; reject all 19 `[Dropped]` test categories in `e2e-audit/README.md`.
- Never run `git commit` or `git push`; pause at each unit handoff for manual verification (`[-]` -> `[x]`).
```
