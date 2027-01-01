# Changelog

## 1.1.6 (2027-01-01): integrating a ticket loses no change, and a review without a verdict is a failed review

- **Fix: a review that ended without a verdict no longer counts as completed.** When Codex ended a review with no text, with its own line "Reviewer failed to output a response.", or, for `/codex:adversarial-review`, with an answer that is not the expected JSON or whose verdict is neither `approve` nor `needs-attention`, the job was "completed" with exit code 0 and could be read as a clean review. It is now failed, with exit code 1 and the reason, and says that there is no verdict.
- **Fix: a task that ended without a final answer is a failed task.** If Codex's last message was only a progress note, or there was none, that used to be given as the result. The note is still shown, after a line that says what it is. This covers `/codex:rescue`. A ticket's evidence is read with `show`, as before.
- **Fix: a turn ends when Codex says so, not a quarter of a second after its final answer.** Codex can go on working after a final answer (upstream #826), and then a job was reported as done while it still changed files. If the event that ends a turn does not arrive, the plugin now asks the app-server whether the turn has ended, and waits while it says no. A remark after the final answer no longer replaces it.
- Fix: a command no longer ends with a bare `write EPIPE` when its app-server dies just as the plugin writes to it. The job fails with the reason, as for any other end of the app-server. Seen on Windows. An app-server that only stops reading is stopped too, and so is one that never finishes starting.
- Fix: the Stop review gate names the reason when its review task failed. It used to print the task's raw JSON.
- `review --json` now also has these keys of `adversarial-review --json`: `format`, `rawOutput`, `parseError`, `failureKind` (`no-verdict`), and `result`, which is always null for Codex's own text review. `task --json` has the new `failureKind` (`no-final-answer`) and `errorMessage`.
- **Fix: `integrate --allow-conflicts` no longer loses Codex's version of a file.** It wrote conflict markers for text files, silently skipped every other conflict (a binary file, a file one side deleted or renamed and the other changed, a symlink), and still marked the ticket integrated. `close --accepted` then deleted the worktree with the only copy. Such a conflict now refuses the whole integration, with nothing written and the ticket unchanged. The answer names the files and how to go on: make both sides the same, or send the ticket back.
  - With only text conflicts, `--allow-conflicts` works as before. The output now lists those conflicts and says to resolve them first. It used to show them only when nothing was written.
  - `close --accepted` refuses to delete the worktree of a ticket that an older version integrated this way. `--force` accepts it anyway, and `--keep-worktree` keeps the worktree.
  - A changed file whose name is not valid UTF-8 was skipped and counted as integrated, too, or another file with a similar name was taken for it. It is now a conflict. So is a nested Git repository, which ended the command with an internal error.
  - `integrate --json` has the new field `unmergeable`, the paths that conflict markers cannot express.
- **Fix: two tickets integrated at the same time no longer overwrite each other.** The lock was per ticket, so both read the checkout, merged, and wrote, and one side of almost every shared file was lost. One integration now runs at a time per repository. A second one waits for it, up to two minutes. The lock of a command that died is taken over, like the other locks, and `/codex:doctor` shows it. Creating a ticket's worktree waits for the same lock, so it does not copy the checkout while an integration is writing to it.
- **Fix: a file you change while an integration runs is no longer overwritten.** Each file is compared with the version the merge was made from, directly before it is written or deleted: its content, its type and its mode. If it changed, the integration stops and undoes what it had written. If you also changed a file it had already written, that file is left as it is and named in the error, and its earlier version stays in the journal. One gap remains, because no file system call compares and replaces in one step: a save in the instant between the comparison and the replacement is lost.
- **Fix: an integration that was killed no longer gets stuck.** A file is now written beside its target and renamed over it, so a kill leaves the old version or the new one. Before, the file could be missing afterwards, and every later `integrate` of the ticket refused. A kill while the journal was still being written had the same effect. The next `integrate` now clears that up by itself, as nothing had been applied yet.
  - Recovery no longer undoes a `chmod` you made after the interrupted integration. It refuses and names the file, as for an edit.
  - When recovery refuses, the error says where the earlier versions are and how to go on.
  - A journal that 1.1.5 or older left behind is still recovered. Those versions refuse a journal of this one, so finish an interrupted integration before you go back.
  - The Windows side of this (a read-only file, a link, a file that another program has open) has not been run on Windows.
- **Fix: `integrate` refuses while a ticket that works in your checkout (`--isolation shared`) may still be writing the same files.** Such a ticket could save an older version of a file over the integrated one. If it declared ownership (`--owns`) of other files only, `integrate` goes on and says that the ticket was running. A new turn of such a ticket waits until a running integration is done. This covers tickets only, not `/codex:rescue` or your own programs.
- Fix: integration merges the executable bit. A `chmod +x` of yours was undone when Codex changed the same file, and Codex's was lost if both sides had made the same edit. A file that both sides added with different modes is a conflict.
- Fix: integration compares and writes files as Git checks them out. In a repository with CRLF line endings every file you both touched was a conflict, and a new Git LFS file arrived as its pointer text.
- Fix: a symlink whose target is not valid UTF-8 is integrated unchanged.
- Fix: several `delegate` commands at the same moment can no longer start more tickets than `setup --max-parallel` allows.
- Fix: `status --refresh-capacity` says when the refresh failed. It showed the older numbers without a word.
- Fix: a file or folder whose name starts with two dots (`..foo`) is no longer reported as outside the repository in a ticket's evidence.
- Fix: a broker lock whose owner could not be written (a full disk) is removed at once. It used to block other commands for up to 30 seconds.
- `/codex:status` shows open tickets and Codex's account limits, as the README says. The command had told Claude to leave them out.
- Docs: the help text lists every option, `/codex:doctor` and `setup --max-parallel` are in the README, and outdated maintainer notes are gone.
- Licence (Apache-2.0 §4(b)): both `NOTICE` files list `commands/cancel.md`, changed in 1.1.5, and `commands/status.md`. In a full clone, `tests/notices.test.mjs` now compares the list with upstream's own files.

## 1.1.5 (2026-12-24): cancel says "cancelled" only once the work has ended, and never stops another program

- **Fix: `/codex:cancel` no longer says "Cancelled" while Codex is still working.** It did so for a foreground command, which leads no process group of its own (upstream #786), for a process that ignored SIGTERM, and for a process whose identity could not be checked. Cancel now records the request, asks Codex to end the turn, waits for the job's own end, stops what is left and checks that it is gone. If any of that cannot be confirmed, the answer is "Not cancelled yet" with the reason and exit code 1. The request then stays open: `/codex:status` shows it, and you can run the command again, also with the name of a ticket. Until it is settled, that ticket takes no follow-up, is not integrated, keeps its worktree, and is not listed as cancelled.
  - The job stays active while its own process may still run. Once only something it started may, the job is recorded as failed (`worker-lost`), and it keeps the pids that still have to be checked.
  - What the job's processes started counts too. It is listed before anything is stopped, so an MCP server or a running command that outlives Codex is stopped, or named, also when the worker ends by itself. On Windows the list comes from PowerShell. If the list cannot be read, or the process it belongs to cannot be verified, the cancel is not confirmed. If everything that can be checked is gone by the next cancel, the job is closed as failed (`cancel-unconfirmed`), not as cancelled.
  - The turns of subagents count as well. Interrupting a turn does not end those it started, so on the shared runtime cancel ends them too and waits for them. It leaves the subagents of another job alone, also when that job has resumed the same thread.
  - A process that cannot be verified counts as "may still run", never as gone. That holds for every later status call as well. The answer names the pid and the command that shows what it is. If it is not the job's work, `/codex:cancel <id> --close-record` closes the job as failed. That stops nothing, and is refused while a process proven to be the job's own still runs. If the job's worker delivers a result after all, that result counts.
  - No job stays active because of a process that is gone, or whose pid another program has now: the next look at it closes it.
  - Two cancels of the same job, or a job that ends by itself during a cancel, each get the true answer. A finished job is never overwritten as cancelled.
  - Every wait has a limit, about 40 seconds in all at most on Linux and macOS (longer on Windows if PowerShell is slow). When the limit is what ended a cancel, the answer says so and after how many seconds.
  - A shared runtime that accepts connections but never answers no longer keeps cancel waiting for minutes: the answer comes in about 15 seconds, and the command exits.
- **Fix: a process is stopped only if it is verified to be the recorded one, on every platform.**
  - Windows: the check uses the process's creation time and command line, read through PowerShell (upstream #743). If PowerShell gives no answer within 10 seconds, the process is left alone.
  - macOS: start times are compared in UTC and in one language. Before, a change of time zone made a job's own process look like another one.
  - When another program has the job's old pid, cancel leaves it alone, says so, and records the job as cancelled. It used to say "No job found".
  - SessionEnd recognizes a broker by its endpoint, no longer by the script name that every broker shares, so it cannot stop another workspace's broker.
- **Fix: a Codex turn whose command was killed is interrupted.** When the host stopped a foreground command (a tool timeout, a closed terminal), its turn went on in the shared runtime, and could go on writing, for a command that no longer existed (upstream #634, #228, #432). The broker now interrupts a turn once its last client is gone, also one that starts a moment later, and those of its subagents. It interrupts no other client's turn, and no background job or ticket: those run on an app-server of their own. The killed job is recorded as failed with the phase `interrupted`. A task keeps its Codex session: `--resume-last` goes on with it, as does `codex resume <id>`. A review has to be run again. **This is a change if you relied on such a turn finishing by itself: use `--background` or a ticket for work that must outlive its command.**
- Fix: a thread that Codex announces late no longer counts as another client's too. The shared runtime credited it to whichever client was asking at that moment, so it was not released, nor its turn interrupted, when its own client was gone. Seen on Windows.
- Fix (Windows): `taskkill`'s result is read from its exit code, so it works in every display language. A refused or partial stop is reported instead of ending the command with an error before anything was recorded (upstream #219, #423, #525, #647, #708).
- Fix (Windows): closing an app-server also stops the processes it started that outlive it. It exits as soon as its input closes, so `taskkill /T` never saw them, although 1.1.4 said it did.
- Fix: a job cancelled while it was queued never starts, even if its worker comes up later. A job that completes while the cancel is under way keeps its result and is reported as completed.
- Fix: a task whose worker died no longer blocks `--resume-last` and the rescue resume question, and the Stop hook no longer calls it running (upstream #222). If the Codex process of a dead worker is still running, the job says so with its pid, and `/codex:cancel` stops it.
- Fix: `/codex:cancel` and `/codex:result` look a job id up among all jobs. A finished job is reported with the way it ended, and a prefix that fits several jobs is an error instead of silently meaning the active one (upstream #639).
- Fix: a command that runs as pid 1 in a container is never signalled as a process group. `kill(-1)` would have reached every process there.
- After an upgrade, a shared runtime that 1.1.4 started goes on working with the new commands until it has been idle for 30 minutes, or its session ends. Until then it does not end the turn of a killed command by itself (`/codex:cancel <id>` does), and a cancel through it covers the job's own turn, not those of its subagents.
- `cancel --json` has the new fields `confirmed`, `interruptDetail`, `forcedTermination` and `waitedMs` for every job, and `reason`, `pid` and `timedOut` when the cancel is not confirmed. `status` is the job's real status, no longer always `cancelled`.
- `doctor` on Windows says whether process identity can be verified.
- SessionEnd on Windows: if checking a broker's identity would take longer than the hook may run, the broker is left alone and keeps its record. It exits by itself once idle.
- Tests: the cancel and SessionEnd tests run against real processes, among them unrelated live ones that hold a job's or a broker's pid. The process, cancel, broker and SessionEnd tests now also run on Windows and macOS in CI, one of them with the real 1.1.4 broker. The rest of the suite runs on Linux.
- Not verified on Windows: 15 of those tests need Unix signals, process groups or `ps`, or simulate Windows on Linux, and are skipped there. So these cases have not been run on real Windows: a stop that the system refuses, a worker that ends or a status call that comes in the middle of a cancel, `--close-record` against a cancel that starts at the same moment, and what an app-server leaves behind when it is closed or cannot be listed. macOS skips none of them.
- Known limits:
  - There is no hard time limit for one turn (upstream #478).
  - A host that kills a background worker's whole process tree still ends that job, as `worker-lost` (upstream #432, #517).
  - A command that is killed cannot record its own end. The next `status`, `result` or `cancel` does it (upstream #228).
  - If the cancel command itself is killed right after the job's worker recorded its end, and before it has checked what that worker had started, the job is listed as cancelled although such a process may still run.

## 1.1.4 (2026-12-17): stop what the app-server started and the brokers used elsewhere; bounded review lists; hard links skipped; upgrade and rollback

- Fix: the review context's Git lists are capped. The Git status, changed-file, commit-log and diff-stat lists had no limit, so a repository with thousands of untracked files or commits could flood the adversarial review prompt. Each list keeps at most 200 lines and 32 KiB, the diff stat keeps its totals line, and a last line says how many lines were left out and which git command shows them all. The summary counts still cover every file.
- **Security fix:** an untracked file with more than one hard link is no longer read into the review prompt. A hard link is another name for the same file, and the other name may be outside the repository (the hard-link gap left by the upstream #828 fix in 1.1.3). The link count is checked before the open and again on the opened file.
- Fix: closing an app-server on Linux and macOS also stops the processes it started (upstream #543). Before, only the app-server itself was signalled, so its stdio MCP servers and the native binary behind the npm `codex` wrapper kept running after the broker or a worker had exited. Close now lists the app-server's descendants while it still runs. Any listed process that outlives it gets SIGTERM, then SIGKILL after one second, but only if it is verified to be the same process (start time). Windows already stopped the whole tree with `taskkill /T`. Processes an app-server left behind after dying on its own are not tracked.
- Fix: SessionEnd also stops the brokers this Claude session used in other workspaces (upstream #543, #380). Before, it looked up only the broker of the directory the session ended in, so a session that ran reviews or tasks in a worktree or a second repository left that broker and its app-server running until the 30-minute idle timeout. Each broker use is now noted per session in the plugin's data directory. At SessionEnd, every noted broker is asked to shut down if idle, and the brokers stop in parallel. A broker that another session is using declines, as before. Notes left by a session that never reached SessionEnd are removed after seven days.
- Docs: the README says how to upgrade or roll back a pinned install. `/plugin marketplace update codex-plugin-cc` does not move a pinned install to a newer tag, as the 1.1.3 release notes wrongly said: the pin is in the settings file, and the marketplace must be re-added at the new tag before `claude plugin update`. It also says how to go back to upstream's plugin.
- Runbook: the move from `openai-codex` to `codex-plugin-cc` has now run on one real install (steps 1–5); step 7 and Windows are listed with exact steps for a maintainer to run.

## 1.1.3 (2026-12-15): review context stays inside the repository; user-only setup and rescue; change notices

- **Security fix:** adversarial review no longer reads files outside the repository. It reads untracked files on the host, before Codex's sandbox applies, and followed symlinks, so an untracked link to an outside file put that file's text into the review prompt (upstream #828). The review now reads only regular files whose real location is inside the repository. It does not follow a link, and it checks at open time that the opened file is the one it checked. Everything it leaves out is named with the reason.
- Fix: untracked file content is capped at 24 KiB a file and 128 KiB in all, and at most 200 untracked files are listed, in full and in lightweight reviews (upstream #69, #405). Names git would quote (non-ASCII, newlines) are read by their real name.
- Fix: captured command output has a documented 64 MiB limit. `maxBuffer: undefined` had removed Node's limit altogether, and a smaller limit chosen by the caller still applies. An overflow names the command and the limit (upstream #744).
- **Permissions:** `/codex:setup` and `/codex:rescue` run only when you type them, like the other commands, so their grants no longer apply to runs Claude starts by itself. Setup's npm grant is now exactly `npm install -g @openai/codex` instead of any npm command (upstream #864). Claude can still use the `codex:codex-rescue` subagent, which goes through your normal permission rules.
- Licence (Apache-2.0 §4(b)):
  - The 21 modified upstream code files (`.mjs` scripts, libraries and tests, and one `.d.ts`) open with a one-line comment saying ApexAiOfficial modified them.
  - Nine other modified upstream files carry no comment of their own: five JSON files (the marketplace and plugin manifests, `package.json`, `package-lock.json`, `tsconfig.app-server.json`) and four Markdown files (`README.md`, this changelog, and the `setup` and `rescue` commands). Both `NOTICE` files list every modified upstream file, checked against upstream `db52e28` for this release.
  - `tests/notices.test.mjs` checks that every listed code file has the comment, that every file with the comment is listed, and that the two lists agree. It does not catch a newly changed upstream file that is missing from both lists.
  - 1.1.2 and earlier tags do not have the per-file comments.

## 1.1.2 (2026-12-14): marketplace renamed to `codex-plugin-cc`; SessionStart env file fix

- **Breaking install change:** the marketplace is now `codex-plugin-cc`, so the plugin installs as `codex@codex-plugin-cc` (`/plugin marketplace add ApexAiOfficial/codex-plugin-cc#v1.1.2`, then `/plugin install codex@codex-plugin-cc`). The plugin name is still `codex` and the commands are unchanged. Claude Code keeps a plugin's data per marketplace, in `~/.claude/plugins/data/codex-codex-plugin-cc`, and uninstalling an older `codex@openai-codex` install deletes its tickets and ticket worktrees. To keep them, move them first: `docs/maintainers/RUNBOOK.md`, "Move an install from `openai-codex` to `codex-plugin-cc`". The README's "Moving from upstream" covers switching from upstream's plugin.
- Fix: SessionStart writes each of its `CLAUDE_ENV_FILE` exports once. It used to append them on every start, so the file grew with every session start, resume and `/clear`. It now rewrites the file atomically, replaces a line whose value changed, writes nothing when the file is already current, follows a symlinked env file, and leaves every line it does not own byte for byte (upstream #528).
- `NOTICE`: the installed plugin's notice says it is ApexAiOfficial's modified fork and points to this changelog for the changes (Apache-2.0 §4(b)).

## 1.1.1 (2026-12-13): broker lifecycle and `result` fixes

- Fix: a broker the companion has just started that misses its readiness wait is stopped for certain. Its process group gets SIGTERM, then SIGKILL after a grace period, and the call waits for it to exit. If it cannot be stopped, it is recorded in `broker.json` so a later SessionEnd stops it; it is never left running untracked (upstream #753).
- Fix (Windows): a process tree is stopped with `%SystemRoot%\System32\taskkill.exe /T /F /PID`, run directly instead of through `SHELL` (Git Bash mangled `/PID`, upstream #525), and a failed `taskkill` is reported instead of ignored.
- Fix: closing an app-server is bounded (stdin EOF, SIGTERM after 50 ms, SIGKILL after 2 s, give up after 4 s), so a broker whose app-server ignores SIGTERM still exits. A broker removes its own `broker.json` when it exits, whatever the reason (upstream #543).
- Fix: SessionEnd retries an unreachable broker once, waits for a broker it stops to exit (escalating to SIGKILL), and keeps the record, with a message, when it cannot stop it. An unanswered shutdown request counts as declined after 1.5 s.
- Fix: a `thread/resume` answered after its client disconnected is released. The broker unsubscribes the thread unless another client owns it, and the departed client's request stays the active one until its answer arrives, so no other client receives or claims its thread's events meanwhile (upstream #706).
- Fix: `/codex:result <job-id>` for a job that is still running says so, with its status, instead of "No job found". Jobs whose worker died are reconciled first and report `worker-lost` (upstream #540).
- Tests: the concurrent-writers test pins which jobs survive (all of them below the cap; above it, the newest 50, every pruned job older than every survivor) and that exactly the survivors keep their job and log files (upstream #458). A broker-backed test ends one session while another session's turn streams through the shared broker.
- Docs: install pinned to a release (`ApexAiOfficial/codex-plugin-cc#v1.1.1`); switching from upstream uninstalls the plugin and deletes its data, and the README no longer says settings carry over. `docs/UPSTREAM_AUDIT.md` cites the released commits.

## 1.1.0 (2026-12-13): first release of the maintained fork ApexAiOfficial/codex-plugin-cc

- The fork is maintained by ApexAiOfficial: the marketplace owner and plugin author name it, and the README and `NOTICE` say plainly that it is a fork of openai/codex-plugin-cc and not an OpenAI product. OpenAI's copyright notice and the Apache-2.0 license are unchanged.
- Drop-in for upstream installs: the marketplace name (`openai-codex`) and plugin name (`codex`) are unchanged. Install with `/plugin marketplace add ApexAiOfficial/codex-plugin-cc`.
- Maintainer documents moved to `docs/maintainers/` (project status, runbook, checkpoint record, idea-bank review); the upstream defect audit is now `docs/UPSTREAM_AUDIT.md`.

### Fork changes since upstream 1.0.6 (developed on branch `orchestration`)

- Durable Codex tickets for parallel delegation: `delegate`, `followup`, `steer`, `wait`, `tickets`, `show`, `verify`, `integrate`, `close`, `preflight`, `watch`, used by Claude through the new `codex-delegation` skill.
- Plugin monitor for finished ticket turns; SessionStart ledger of open tickets; a once-per-turn Stop reminder for unreviewed results.
- Concurrency- and crash-safe state (locking, atomic writes, corruption recovery, prune protection).
- Jobs survive SessionEnd, `/clear`, and resume; workers use private app-servers; identity-checked termination and dead-worker reconciliation.
- Worktree isolation with symlink-safe, transactional, recoverable integration.
- Broker hardening: thread unsubscribe, exit when the app-server dies, serialized acquisition that never kills a live broker, busy-aware shutdown, idle exit.
- Bounded RPCs and a turn watchdog; explicit per-turn sandbox policy; retry-aware turn errors; fixes for missing-cwd probes, prompt text parsed as flags, missing `fileChange.changes`, and empty failure messages (see `docs/UPSTREAM_AUDIT.md`).
- A fresh-thread handoff when a Codex thread cannot be resumed; `CODEX_COMPANION_CODEX_BIN`.
- `/codex:doctor`: read-only runtime health diagnostic.
- Fix: stale-lock recovery could admit two lock holders at once.
- `doctor`: the Codex version-skew check is now direction-aware. Only a companion that is older than the `CODEX_CLI_PATH` install warns; that is the only direction that breaks resume.
- A ticket turn stopped by usage limits, authentication, or infrastructure errors now shows Codex's own error message on the card and in the job record, including the reset time for usage limits.
- `tests/drills/broker-drill.mjs`: a manual real-process drill of broker lifecycle recovery (no model turns).
- `tests/drills/sandbox-containment-drill.mjs`: a manual drill confirming that nothing a sandboxed Codex command starts outlives the command on Linux.
- `tests/drills/live-check-setup.mjs`: a disposable workspace with a fake Codex for the interactive plugin check.
- Fix: a lock recovery gate left by a process whose pid was later reused (for example after a reboot) is now reported as abandoned, instead of making contenders time out with a misleading error.
- Fix: the ticket monitor never started. Claude Code dispatches plugin skills by their namespaced name (`codex:codex-delegation`), and `on-skill-invoke` matches that name exactly. The monitor now registers both forms, and `watch` claims each notification so two watchers never double-notify.
- The Stop hook's note about a running ticket no longer suggests `/codex:cancel`.
- Fix (broker): a subagent thread that started after its parent's last client disconnected was never unsubscribed.
- The test suite removes its temp dirs and their derived state dirs on exit; each run used to leave about 300 behind.
- Retention visibility (Codex ticket). `show` on a ticket whose job history was pruned renders from the ticket record. `doctor` lists the worktrees kept for closed tickets, with age and size, and warns after 14 days. `close --purge` on an already-purged ticket says so.
- Codex capacity telemetry. Account rate limits come from `account/rateLimits/read` and `account/rateLimits/updated`: every native bucket, with its real window duration and reset time. Per-thread context comes from `thread/tokenUsage/updated`, with occupancy from the latest request (`last.totalTokens` against `modelContextWindow`), never the cumulative total. They are persisted to `<plugin data>/state/capacity.json` (schema version 1) and exposed in `status --json` (`capacity`) and the human `/codex:status`. `status --refresh-capacity` reads on demand without using the model. Telemetry is advisory and never fails work.
- Fixes from an adversarial Codex review of the fork's own recent changes (4 turns, all findings resolved, each with a regression test):
  - Monitor notifications are claimed by the delivering watcher and confirmed after the write. A failed or unconfirmed delivery lapses when that watcher exits and is surfaced again; a watcher announces its session's turns that finished before it started.
  - The broker neither hands an orphan subagent to an unrelated client nor routes the orphan's events to it.
  - The lock recovery gate handles the current pid and unreadable start markers.
  - `model/list` paging that does not finish counts as discovery unavailable.
  - `doctor` compares versions with exact SemVer precedence.
  - Test cleanup stops recorded test workers before removing their dirs.
- Model discovery through app-server `model/list` and `config/read`, with no model call. `preflight` lists the models this account can use, their supported efforts, and the default tickets use. `delegate` and `followup` reject an unknown `--model`, or an effort that model does not support, before any turn runs. No model names are hardcoded (#638).

## 1.0.0

- Initial version of the Codex plugin for Claude Code
