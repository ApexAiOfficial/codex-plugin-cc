# Ticket command reference

All commands: `node "$CODEX_COMPANION" <command> …` (or `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs"`). Every command accepts `--cwd <path>` and `--json`. State is per repository and is stored under the plugin data directory.

## delegate

Create a ticket and start its first turn in a detached, durable worker. Returns immediately.

| Flag | Meaning |
| --- | --- |
| `--ticket <name>` | Stable handle (lowercase, digits, `.`, `_`, `-`; ≤48). Derived from the brief when omitted. |
| `--role implement\|investigate\|review` | `implement` writes code (default); the others are read-only and report findings. |
| `--isolation shared\|worktree` | `shared` edits this checkout; `worktree` uses a private worktree created from the current state. |
| `--owns <path\|glob>` | Repeatable or comma-separated. Plain paths own their subtree; globs use `*`, `**`, `?`. |
| `--interface <contract>` | Repeatable. Logical contracts the ticket owns. |
| `--accept <command>` | Repeatable. Acceptance checks that `verify` runs outside the sandbox. |
| `--acceptance-notes <text>` | Extra definition of done. |
| `--network` | Grant network access to the sandbox (explicit and recorded). |
| `--read-only` | Force a read-only implement ticket (rare). |
| `--model <m>`, `--effort <e>` | Leave unset by default; the user's Codex config chooses. Both are checked against what Codex offers (`preflight` lists the models and their efforts), and an invalid choice is rejected before any turn runs. Only raise the effort for a hard or high-risk package, and name a model only when the user asks or the task clearly needs another tier. `ultra` makes Codex delegate to its own subagents and multiplies usage, so avoid it unless asked. |
| `--title <t>` | Short title; defaults to the first line of the brief. |
| `--brief-file <path>` / text / stdin | The brief. |

Refuses when the concurrent-ticket limit is reached. Warns about declared ownership overlap with open write tickets.

## wait [ticket|job]…

Block until a turn finishes, then print the completion card and mark it as surfaced. With no argument it waits for whichever running ticket finishes first. `--timeout-ms` (default: none) and `--poll-interval-ms`. Designed for `Bash(run_in_background: true)`. Killing the waiter never affects the ticket.

## steer <ticket> <message>

Deliver a message into the running turn via `turn/steer`. It waits up to 20s for the worker's acknowledgement: `delivered`, `queued` (held until the turn is active), `undelivered` (the turn already ended; use followup), or `failed`.

## followup <ticket> [feedback]

Start the next turn on the same Codex thread. The failing output of the latest `verify` for the last turn is attached unless `--no-verification`. `--model` and `--effort` override for this turn. Refuses while a turn is running (use steer) or after the ticket is closed.

## tickets [--all]

Ledger of open tickets (`--all` adds up to 30 closed ones): state, last outcome, kind, age, summary.

## show <ticket>

- default: completion card plus the full structured report (changes, verification, findings, blockers, risks, next steps), decisions, and verifications.
- running ticket: phase, elapsed time, heartbeat age, recent activity.
- `--turn <n>`: a specific turn.
- `--commands`: command trace (exit code, duration, command).
- `--command <n>`: full captured output of one command (up to 16 KB).
- `--prompt`: the exact prompt sent for the turn.

## verify <ticket>

Mechanical acceptance checks. It runs `--accept` commands (unless `--no-run`; `--timeout-ms` per command, default 20 min) in the ticket worktree before integration and in the checkout after. It flags non-`completed` outcomes, ownership violations across all turns, no attributable changes, writes by read-only tickets, and contradicted verification claims. Exit code 2 when problems are found. The result is recorded on the ticket and attached to the next followup.

## integrate <ticket>

Worktree tickets only. Per-file three-way merge (base = last integration point, ours = checkout, theirs = worktree) written to the working tree only; the index is untouched. Aborts with nothing written on any conflict (exit code 2). `--allow-conflicts` writes conflict markers into text files and lists them, but still aborts if any conflict cannot be expressed as markers: a binary file, a symlink, delete against modify, or a mode. One integration runs at a time per repository. Refused (exit code 1) while a shared write ticket is running that declared no ownership or owns one of the files; with other ownership declared it goes on with a note. Stops and undoes what it wrote if a file changes in the checkout meanwhile. Notes when HEAD moved since the ticket started. Re-integrating after a followup applies only the new delta.

## close <ticket> --accepted|--rejected|--abandoned

Records a decision with `--reason`. Accepting a worktree ticket with un-integrated changes is refused unless `--force`, also when an older version recorded a conflict as integrated without writing it. Accepting removes the worktree (`--keep-worktree` to retain it); rejecting or abandoning keeps it. `close <ticket> --purge` removes a retained worktree later.

## cancel <ticket|job> [--close-record]

Graceful: interrupt the live turn through the worker (partial evidence is recorded), then terminate the verified process tree only if it does not exit within about 10s. It says "Cancelled" only once the worker and its Codex process have ended. Otherwise it says "Not cancelled yet" with the reason, exits with code 1 and keeps the request open (`status` shows it; the job is listed as failed once its worker is gone); run it again, with the ticket or the job id. Until it is settled, `followup`, `integrate` and removing the worktree (also with `close --purge`) are refused. If a process that could not be verified is gone by the next cancel, the job is closed as failed ("could not be confirmed"), because what that process had started is not known. A job that has already ended is reported with its status, also with exit code 1.

`--close-record` closes a job whose cancel could not be confirmed, as failed. It stops nothing, so use it only after you have looked at the pid that `cancel` named, and it is not this job's process. It is refused before a first `cancel`, while a cancel is under way, and while a process proven to be the job's own still runs.

## preflight

Probe the Codex sandbox with the same policy a ticket uses, via app-server `command/exec` (no model involved). Reports runnable tools, workdir and `.git` writability, network, the Docker daemon, and host-vs-sandbox differences. Flags: `--network`, `--read-only`, `--check <command>` (repeatable; runs inside the sandbox and reports exit code and output tail). The base probe is cached for 30 minutes and reused by ticket workers. It also lists the models Codex offers this account, their supported efforts, and the model tickets use by default (from the user's Codex config).

## watch

Long-running event stream used by the plugin monitor. It prints one line per finished ticket turn. It is not normally run by hand.

## Outcomes

| Outcome | Meaning | Usual next step |
| --- | --- | --- |
| `completed` | Codex reports the objective met and verified | `verify`, read the diff, integrate |
| `partial` | Meaningful required work remains | `followup` with direction, or re-scope |
| `blocked` | Needs something only the lead can provide | Resolve it, then `followup "Unblocked: …"` |
| `failed` | Codex's approach did not work | Read the findings; replan or reclaim |
| `unstructured` | No parseable report | `show` the raw final message |
| `quota` / `transient` | Usage limit or infrastructure error | `followup` later; the thread persists |
| `context-window` | The thread is too long | Close it and open a fresh, narrower ticket |
| `worker-lost` | The worker process died | `followup` continues the thread |
| `cancelled` | Stopped by cancel | `followup` or close |
