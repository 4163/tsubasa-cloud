# Tsubasa CLI experience report

Use this template to record how the CLI handles real file organization tasks. Each entry answers two questions.

1. How was the experience as an agent?
2. How would end-users fare?

## Reviewing findings

Start with the open entries in `.agents/cli-experience-report.local.md`. Group repeated observations across runs and perspectives. Keep private examples in the local file.

Focus on how people and agents use existing CLI workflows. Leave requests for new product capabilities or changes to storage and account rules in the local report for separate work, even when they appear alongside a CLI issue.

Have reviewers independently check each finding against current behavior, help, and tests. Agree on whether to improve the workflow, keep the current behavior, or dismiss a stale or unsupported finding. Give the evidence for each decision in the handoff.

Implement only the agreed changes. After independent verification, remove resolved observations from both perspectives using the cleanup rules below. Keep any unresolved or deferred items open.

## How to log an entry

- Write entries to `.agents/cli-experience-report.local.md`, creating it if it does not exist yet, and append new entries at the bottom in chronological order. Keep this template file free of logged runs. Git ignores `.agents/cli-experience-report.local.md` so account emails, pool slugs, and local file paths stay local.
- Keep entries observational. Describe what worked, what failed, and what surprised you without proposing fixes or implementation details.
- Open each section with a short paragraph on what went smoothly, followed by bold-lead-in bullets that end in a period for concrete friction points.
- Name exact commands, flags, exit codes, and observed output where relevant.

```markdown
## Entry N: <task>, YYYY-MM-DD

### How it went as an agent

<Short paragraph describing what worked smoothly during the run.>

<Count> friction points came up during this run:

- **<Short friction label>.** <What happened, which command or flag was run, and what extra work it forced.>
- **<Short friction label>.** <What happened, which command or flag was run, and what extra work it forced.>

### How end-users would fare

<Short paragraph describing the happy path for end-users.>

<Count> rough edges will catch end-users off guard:

- **<Short rough-edge label>.** <Concrete outcome that surprises or confuses an end-user.>
- **<Short rough-edge label>.** <Concrete outcome that surprises or confuses an end-user.>
```

## Removing addressed items

Keep `.agents/cli-experience-report.local.md` scoped to open friction, not a changelog:

- Delete a friction point or rough edge outright once a fix lands. Do not strike items through or leave resolution notes behind.
- Update the section's count line to match the remaining bullets, or drop the count line when a section has no open items left.
- Delete the entire entry once neither section has open items remaining, then renumber the remaining `Entry N` headings sequentially starting at `Entry 1`.
