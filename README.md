# Codex plugin for Claude Code (maintained fork)

Use Codex from inside Claude Code for code reviews, to delegate tasks, or to run Codex as a parallel engineer that Claude leads.

This plugin is for Claude Code users who want an easy way to start using Codex from the workflow
they already have.

> **A maintained fork.** This is ApexAiOfficial's maintained fork of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc), the Codex plugin for Claude Code, released under the Apache License 2.0. It is not an OpenAI product, and OpenAI does not endorse or support it. As of December 2026, upstream's last change was on 2026-07-08, and it has a large open backlog of issues and pull requests. This fork keeps the plugin working and fixes defects from that backlog: [`docs/UPSTREAM_AUDIT.md`](./docs/UPSTREAM_AUDIT.md) records each upstream issue checked, how it was resolved, and the fix's commit and regression test. It also adds a way for Claude to run Codex as a parallel engineer: durable tickets, isolated worktrees with a safe merge-back, independent evidence checks and capacity telemetry (see [Fork: Codex as a parallel engineer](#fork-codex-as-a-parallel-engineer)). Its marketplace is `codex-plugin-cc` and its plugin is `codex`, the same plugin name as upstream, so it has the same `/codex:*` commands: enable either upstream or the fork, not both (see [Moving from upstream](#moving-from-upstream)). [`NOTICE`](./NOTICE) lists the upstream files this fork has changed, and each changed source file says so in its first lines. Report problems in this repository's [Issues](https://github.com/ApexAiOfficial/codex-plugin-cc/issues).

## What You Get

- `/codex:review` for a normal read-only Codex review
- `/codex:adversarial-review` for a steerable challenge review
- `/codex:rescue`, `/codex:transfer`, `/codex:status`, `/codex:result`, and `/codex:cancel` to delegate work, hand off sessions, and manage background jobs
- `/codex:setup` and `/codex:doctor` to check the install and diagnose problems

## Fork: Codex as a parallel engineer

Claude stays the lead engineer. It decides when a substantial, repo-local part of a task can run in parallel, hands it to Codex as a **ticket**, keeps working, and verifies and integrates the result from evidence. You do not drive this with commands. Claude uses it through the `codex-delegation` skill, and `/codex:status` shows open tickets.

- **Durable tickets.** Each ticket is a named work package bound to one persistent Codex thread, with a role (`implement`, `investigate`, `review`), declared file ownership, and acceptance checks. Workers run detached with their own Codex app-server, so they survive `/clear`, compaction, and the end of the Claude session. Their state survives restarts.
- **Evidence over claims.** Every turn is snapshotted before and after. Claude sees which files changed, ownership violations, and whether Codex's claimed test runs match what it actually ran. Acceptance checks run independently, outside Codex's sandbox.
- **Isolation.** A ticket edits the shared checkout (with disjoint ownership) or an isolated worktree created from your current, uncommitted state. Worktrees integrate back with a per-file three-way merge that never touches your git index, aborts atomically on conflict, and recovers safely after a crash.
- **Honest capability routing.** Codex's sandbox has no network and a read-only `.git`. Preflight measures what it can run, and installs, network, credentials, and deployment stay with Claude.
- **Notification instead of polling.** A plugin monitor tells Claude when a ticket turn finishes. The session start lists open tickets after compaction or a restart.
- **Codex capacity telemetry.** Codex's own account rate limits (every native bucket, with real window durations and reset times) and each running ticket's active context usage. They are persisted to one machine-readable file and shown in `/codex:status` (`--json` for tools). Context occupancy follows Codex's own definition (the latest request, not the cumulative thread total). Missing data is shown as unknown, never as 0%.

Behavior changes compared with upstream:

- Ending a Claude session no longer cancels or deletes Codex jobs. Background jobs finish and keep their results.
- Every Codex turn sends an explicit sandbox policy. A resumed thread can no longer keep write access you did not ask for.
- Hangs are bounded: JSON-RPC requests time out, and a quiet turn is checked with the app-server instead of waiting forever.

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_COMPANION_CODEX_BIN` | `codex` | Codex executable to run, for when several installs coexist |
| `CODEX_COMPANION_RPC_TIMEOUT_MS` | `120000` | Per-request app-server timeout (`0` disables) |
| `CODEX_COMPANION_TURN_PROBE_MS` | `120000` | Quiet period before the turn watchdog checks on a turn |
| `CODEX_COMPANION_BROKER_IDLE_MS` | `1800000` | Idle time after which the shared broker exits |
| `CODEX_COMPANION_CAPACITY_FILE` | `<plugin data>/state/capacity.json` | Where capacity telemetry is persisted |

Diagnose runtime health (Codex version skew, broker, workers, tickets, worktrees) with `/codex:doctor`. The maintainers' operating and recovery procedures are in [`docs/maintainers/RUNBOOK.md`](./docs/maintainers/RUNBOOK.md).

To try the fork without replacing an installed upstream plugin, run `claude --plugin-dir /path/to/codex-plugin-cc/plugins/codex`.

## Requirements

- **ChatGPT subscription (incl. Free) or OpenAI API key.**
  - Usage will contribute to your Codex usage limits. [Learn more](https://developers.openai.com/codex/pricing).
- **Node.js 18.18 or later**

## Install

Add the marketplace in Claude Code, pinned to a release:

```bash
/plugin marketplace add ApexAiOfficial/codex-plugin-cc#v1.1.6
```

Without `#v1.1.6` the marketplace follows the repository's default branch, which carries unreleased changes. To change releases later, or go back, see [Upgrade or roll back](#upgrade-or-roll-back).

If upstream's plugin (`codex@openai-codex`) is installed, read [Moving from upstream](#moving-from-upstream) first.

Install the plugin:

```bash
/plugin install codex@codex-plugin-cc
```

Reload plugins:

```bash
/reload-plugins
```

Then run:

```bash
/codex:setup
```

`/codex:setup` will tell you whether Codex is ready. If Codex is missing and npm is available, it can offer to install Codex for you.

If you prefer to install Codex yourself, use:

```bash
npm install -g @openai/codex
```

If Codex is installed but not logged in yet, run:

```bash
!codex login
```

After install, you should see:

- the slash commands listed below
- the `codex:codex-rescue` subagent in `/agents`

One simple first run is:

```bash
/codex:review --background
/codex:status
/codex:result
```

### Moving from upstream

Upstream's plugin and the fork are both named `codex` and define the same `/codex:*` commands, so keep only one of them enabled. Each keeps its data in its own directory: upstream's in `~/.claude/plugins/data/codex-openai-codex`, the fork's in `~/.claude/plugins/data/codex-codex-plugin-cc`. Nothing is copied between them.

**Uninstalling upstream deletes its data.** `/plugin uninstall codex@openai-codex`, or removing the `openai-codex` marketplace, deletes upstream's data directory: Codex job history and stored results, the review-gate setting and the shared broker's record. Let running jobs finish and save any result you still need first, or uninstall from a terminal with `claude plugin uninstall codex@openai-codex --keep-data`.

1. Let running Codex jobs finish (`/codex:status`).
2. Disable upstream: `/plugin disable codex@openai-codex`.
3. Add the fork's marketplace and install `codex@codex-plugin-cc` as described in [Install](#install), then `/reload-plugins` and `/codex:setup`.
4. When you no longer need upstream's job history, uninstall it (`/plugin uninstall codex@openai-codex`) and remove its marketplace (`/plugin marketplace remove openai-codex`).

The new install is for your user unless you choose another scope, even if upstream was installed for a project.

### Upgrade or roll back

A pinned install stays on its tag: `/plugin marketplace update codex-plugin-cc` fetches the same tag again and does not move it. The pin is recorded in `~/.claude/settings.json` under `extraKnownMarketplaces` → `codex-plugin-cc` → `source` → `ref`, and Claude Code refuses to add the marketplace at another tag while that entry names the old one. To move to another release, newer or older, run these in a terminal (they keep the plugin's data directory):

1. Let running Codex jobs finish (`/codex:status`).
2. In `~/.claude/settings.json`, change that `"ref"` to the tag you want, for example `"v1.1.4"`. The [changelog](./plugins/codex/CHANGELOG.md) lists the releases.
3. Re-add the marketplace at that tag: `claude plugin marketplace add ApexAiOfficial/codex-plugin-cc#v1.1.4`
4. Switch the plugin to it: `claude plugin update codex@codex-plugin-cc` (it also goes back to an older version).
5. Restart Claude Code. Running sessions keep the version they loaded until then.

Never uninstall the plugin or remove the marketplace to change versions: both delete `~/.claude/plugins/data/codex-codex-plugin-cc`, with every job, result and ticket in it. These steps were checked with Claude Code 2.1.332 in a user-scope install, from 1.1.2 to 1.1.3 and back.

**Back to upstream.** If you kept upstream's plugin disabled, disable the fork and enable upstream: `/plugin disable codex@codex-plugin-cc`, `/plugin enable codex@openai-codex`, then `/reload-plugins`. If you uninstalled upstream, add its marketplace and install it again (`/plugin marketplace add openai/codex-plugin-cc`, `/plugin install codex@openai-codex`); its earlier job history is gone unless you uninstalled it with `--keep-data`. The fork's data stays in its own directory while the fork is disabled.

**Earlier fork installs.** Releases up to 1.1.1 used upstream's marketplace name, so a fork install from before 1.1.2 is `codex@openai-codex` and its tickets live in upstream's data directory. To keep its tickets and ticket worktrees, follow [Move an install from `openai-codex` to `codex-plugin-cc`](./docs/maintainers/RUNBOOK.md#move-an-install-from-openai-codex-to-codex-plugin-cc) before you uninstall it.

## Usage

### `/codex:review`

Runs a normal Codex review on your current work. It gives you the same quality of code review as running `/review` inside Codex directly.

> [!NOTE]
> Code review especially for multi-file changes might take a while. It's generally recommended to run it in the background.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`

Use `--base <ref>` for branch review. It also supports `--wait` and `--background`. It is not steerable and does not take custom focus text. Use [`/codex:adversarial-review`](#codexadversarial-review) when you want to challenge a specific decision or risk area.

Examples:

```bash
/codex:review
/codex:review --base main
/codex:review --background
```

This command is read-only and will not perform any changes. When run in the background you can use [`/codex:status`](#codexstatus) to check on the progress and [`/codex:cancel`](#codexcancel) to cancel the ongoing task.

### `/codex:adversarial-review`

Runs a **steerable** review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/codex:review`, including `--base <ref>` for branch review.
It also supports `--wait` and `--background`. Unlike `/codex:review`, it can take extra focus text after the flags.

Use it when you want:

- a review before shipping that challenges the direction, not just the code details
- review focused on design choices, tradeoffs, hidden assumptions, and alternative approaches
- pressure-testing around specific risk areas like auth, data loss, rollback, race conditions, or reliability

Examples:

```bash
/codex:adversarial-review
/codex:adversarial-review --base main challenge whether this was the right caching and retry design
/codex:adversarial-review --background look for race conditions and question the chosen approach
```

This command is read-only. It does not fix code.

### `/codex:rescue`

Hands a task to Codex through the `codex:codex-rescue` subagent.

Use it when you want Codex to:

- investigate a bug
- try a fix
- continue a previous Codex task
- take a faster or cheaper pass with a smaller model

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, and `--fresh`. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest rescue thread for this repo.

Like every `/codex:*` command, `/codex:rescue` runs only when you type it: Claude does not invoke `/codex:rescue` or `/codex:setup` by itself, so their command permissions apply only to runs you started. Claude can still hand work to the `codex:codex-rescue` subagent, whose commands go through your normal permission rules.

Examples:

```bash
/codex:rescue investigate why the tests started failing
/codex:rescue fix the failing test with the smallest safe patch
/codex:rescue --resume apply the top fix from the last run
/codex:rescue --model gpt-5.4-mini --effort medium investigate the flaky integration test
/codex:rescue --model spark fix the issue quickly
/codex:rescue --background investigate the regression
```

You can also just ask for a task to be delegated to Codex:

```text
Ask Codex to redesign the database connection to be more resilient.
```

**Notes:**

- if you do not pass `--model` or `--effort`, Codex chooses its own defaults.
- if you say `spark`, the plugin maps that to `gpt-5.3-codex-spark`
- follow-up rescue requests can continue the latest Codex task in the repo

### `/codex:transfer`

Creates a persistent Codex thread from the current Claude Code session and prints a `codex resume <session-id>` command.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that same context directly in Codex.

Examples:

```bash
/codex:transfer
/codex:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
```

The plugin's existing `SessionStart` hook supplies the current transcript path automatically; `--source` is available as a manual override. The transfer uses Codex's external-agent session importer, so it follows the same conversion rules as importing Claude history in the Codex App and creates visible turns that can be continued in the App or TUI. The source must be under `~/.claude/projects`, and older Codex versions that do not expose session import must be upgraded before using this command.

### `/codex:status`

Shows running and recent Codex jobs for the current repository, open tickets, and Codex's account limits.

Examples:

```bash
/codex:status
/codex:status task-abc123
/codex:status --refresh-capacity
```

`--refresh-capacity` asks Codex for the current account limits first. That runs no model and uses no quota.

Use it to:

- check progress on background work
- see the latest completed job
- confirm whether a task is still running

### `/codex:result`

Shows the final stored Codex output for a finished job.
When available, it also includes the Codex session ID so you can reopen that run directly in Codex with `codex resume <session-id>`.

Examples:

```bash
/codex:result
/codex:result task-abc123
```

### `/codex:cancel`

Cancels an active Codex job.

It asks Codex to end the turn and those of its subagents, stops what is left of the job, and says "Cancelled" only once that has really ended.
If the end cannot be confirmed (for example, because a process cannot be verified as the job's own), it says "Not cancelled yet" with the reason, leaves that process alone, and keeps the request open so you can run the command again. If that process has gone by then but what it had started is not known, the job is closed as failed, not as cancelled.
The answer names the process and how to look at it. If it is not the job's work, `/codex:cancel <job-id> --close-record` closes the job as failed. That stops nothing.
`/codex:status` shows such an open request. If the job's own process is gone by then, the job is listed as failed. A ticket can be cancelled again by its name, and takes no follow-up until then.

A review or task that runs in the foreground ends with its command: if the command is stopped, its Codex turn is interrupted too. The job is then listed as failed (phase `interrupted`). `/codex:rescue --resume` goes on with a task in the same Codex session; a review has to be run again. Use `--background` for work that should go on.

Examples:

```bash
/codex:cancel
/codex:cancel task-abc123
/codex:cancel task-abc123 --close-record
```

### `/codex:setup`

Checks whether Codex is installed and authenticated.
If Codex is missing and npm is available, it can offer to install Codex for you.

You can also use `/codex:setup` to manage the optional review gate, and `/codex:setup --max-parallel <n>` to set how many Codex tickets may run at once (1 to 16, default 3).

#### Enabling review gate

```bash
/codex:setup --enable-review-gate
/codex:setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Codex review based on Claude's response. If that review finds issues, the stop is blocked so Claude can address them first.

> [!WARNING]
> The review gate can create a long-running Claude/Codex loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

### `/codex:doctor`

Checks the health of the plugin in this repository: the Codex version, stored state and locks, the shared broker, workers, tickets and their worktrees.
Each finding is OK, WARN or FAIL, with a hint how to fix it. It changes nothing.

Examples:

```bash
/codex:doctor
/codex:doctor --json
```

## Typical Flows

### Review Before Shipping

```bash
/codex:review
```

### Hand A Problem To Codex

```bash
/codex:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

```bash
/codex:adversarial-review --background
/codex:rescue --background investigate the flaky test
```

Then check in with:

```bash
/codex:status
/codex:result
```

## Codex Integration

The Codex plugin wraps the [Codex app server](https://developers.openai.com/codex/app-server). It uses the global `codex` binary installed in your environment and [applies the same configuration](https://developers.openai.com/codex/config-basic).

### Common Configurations

If you want to change the default reasoning effort or the default model that gets used by the plugin, you can define that inside your user-level or project-level `config.toml`. For example to always use `gpt-5.4-mini` on `high` for a specific project you can add the following to a `.codex/config.toml` file at the root of the directory you started Claude in:

```toml
model = "gpt-5.4-mini"
model_reasoning_effort = "high"
```

Your configuration will be picked up based on:

- user-level config in `~/.codex/config.toml`
- project-level overrides in `.codex/config.toml`
- project-level overrides only load when the [project is trusted](https://developers.openai.com/codex/config-advanced#project-config-files-codexconfigtoml)

Check out the Codex docs for more [configuration options](https://developers.openai.com/codex/config-reference).

### Moving The Work Over To Codex

Delegated tasks and any [stop gate](#what-does-the-review-gate-do) run can also be directly resumed inside Codex by running `codex resume` either with the specific session ID you received from running `/codex:result` or `/codex:status` or by selecting it from the list.

This way you can review the Codex work or continue the work there.

## FAQ

### Do I need a separate Codex account for this plugin?

If you are already signed into Codex on this machine, that account should work immediately here too. This plugin uses your local Codex CLI authentication.

If you only use Claude Code today and have not used Codex yet, you will also need to sign in to Codex with either a ChatGPT account or an API key. [Codex is available with your ChatGPT subscription](https://developers.openai.com/codex/pricing/), and [`codex login`](https://developers.openai.com/codex/cli/reference/#codex-login) supports both ChatGPT and API key sign-in. Run `/codex:setup` to check whether Codex is ready, and use `!codex login` if it is not.

### Does the plugin use a separate Codex runtime?

No. This plugin delegates through your local [Codex CLI](https://developers.openai.com/codex/cli/) and [Codex app server](https://developers.openai.com/codex/app-server/) on the same machine.

That means:

- it uses the same Codex install you would use directly
- it uses the same local authentication state
- it uses the same repository checkout and machine-local environment

### Will it use the same Codex config I already have?

Yes. If you already use Codex, the plugin picks up the same [configuration](#common-configurations).

### Can I keep using my current API key or base URL setup?

Yes. Because the plugin uses your local Codex CLI, your existing sign-in method and config still apply.

If you need to point the built-in OpenAI provider at a different endpoint, set `openai_base_url` in your [Codex config](https://developers.openai.com/codex/config-advanced/#config-and-state-locations).

## Maintenance, license and credit

This fork is maintained by [ApexAiOfficial](https://github.com/ApexAiOfficial). Report bugs and ask questions in [Issues](https://github.com/ApexAiOfficial/codex-plugin-cc/issues); pull requests are welcome. Report a security problem privately, as [`SECURITY.md`](./SECURITY.md) says. Maintainer notes (project status, the runbook, checkpoint records) are in [`docs/maintainers/`](./docs/maintainers/).

The plugin was created by OpenAI and is licensed under the [Apache License 2.0](./LICENSE); see [`NOTICE`](./NOTICE). OpenAI and Codex are trademarks of OpenAI; this fork uses the names only to say what it works with.
