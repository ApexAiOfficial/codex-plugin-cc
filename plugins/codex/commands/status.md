---
description: Show active and recent Codex jobs for this repository, including review-gate status
argument-hint: '[job-id] [--wait] [--timeout-ms <ms>] [--all] [--refresh-capacity]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" status "$ARGUMENTS"`

If the user did not pass a job ID:
- Render the jobs as a single Markdown table for the current and past runs in this session.
- Preserve the actionable fields from the command output, including job ID, kind, status, phase, elapsed or duration, summary, and follow-up commands.
- If the output has an "Open tickets" table, show it as it is, before the jobs table.
- If the output has a "Codex capacity" section, show its lines as they are, after the jobs table.
- If the output has a line about the review gate being enabled, or says that the capacity could not be refreshed, keep it.
- Keep it compact. Leave out progress blocks, and add no prose of your own.

If the user did pass a job ID:
- Present the full command output to the user.
- Do not summarize or condense it.
