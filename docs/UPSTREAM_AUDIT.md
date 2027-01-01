# Upstream defect audit

This audit checks open issues and PRs on [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (main is still `db52e28`) against this fork. Each item was inspected against our code, then reproduced or verified where practical. "Commit" is the fork commit on `orchestration` that carries the fix and its regression test. Upstream patches served as evidence and were not merged.

## Runtime / transport / broker

| Upstream | Defect | Disposition | Evidence and fork change | Commit |
| --- | --- | --- | --- | --- |
| #581 | Buffered `thread/started` dropped before the turn id is known | **Fixed** (found independently) | This caused a flaky subagent-naming test (1/5 failures). Buffered replay now passes thread metadata through; a 12-run stress test had 0 failures. | `bf7065b` |
| #460 | Concurrent `state.json` read-modify-write | **Fixed differently, stronger** | Reproduced: with 6 writers, 23 of 50 expected jobs were indexed and 17 of those had their files deleted. Fixed with a cross-process lock, atomic writes, corruption rebuild, and prune protection. Test: concurrent writers. | `bf7065b` |
| #439 | Family of multi-session state/broker/identity/cancel failures | **Partially solved** | Covered by locking, pid identity, durable jobs, graceful cancel, and serialized broker acquisition. The 19 findings were not re-audited one by one. | several |
| #355 | SessionEnd kills detached background work | **Fixed differently** | Workers own private app-servers, and SessionEnd no longer kills or deletes jobs. A test checks that a worker survives SessionEnd. Also fixed: SessionEnd fires on `/clear` and resume. | `bf7065b` |
| #475 | `--resume-last` ambiguous with concurrent jobs | **Solved differently** | Tickets map a name to a persistent thread. Stock `task --resume-last` stays session-scoped and ignores ticket threads. | `bf7065b` |
| #662 | Launch-before-durable-state, cancel resurrection, dead workers | **Fixed differently** | Persist-before-bind/spawn transaction, cancel wins over late completion, worker-lost reconciliation, per-ticket operation lock. Found independently by the `review-core` ticket; tests exist for each. Stop-review concurrency was not examined. | `bbf6f25` |
| #738 | Background rescue durability | **Partially solved** | `task --background` workers are durable. A foreground `/codex:rescue` running inside a subagent's Bash call is still bounded by Bash's timeout (it becomes `worker-lost`, not stuck). Deferred: tickets are the durable path. | `bf7065b` |
| #706 / #707 | Broker never unsubscribes threads, so finished threads and MCP runtimes accumulate | **Fixed differently, simpler** | Per-socket thread ownership, subagents inherit parent owners, `thread/unsubscribe` when the last owner leaves, and requests wait (bounded) for an in-flight unsubscribe. Our broker already serializes active requests, so most of #707's race machinery is unneeded. Tests: release incl. subagent; shared thread. | `ec5f4a3` |
| #302 | Unbounded RPC and turn waits | **Fixed differently** | Bounded RPC timeout (method-aware, env-overridable), and dead connections fail fast. The turn watchdog probes `thread/read` instead of using a silence timeout. #302's 240s idle timeout would kill legitimate silent turns (reasoning and command-output deltas are opted out). It recovers lost completions. 5 tests. | `ec5f4a3` |
| #453 | Zombie broker after its app-server dies | **Fixed** | The broker exits when its child exits, guarded against intentional shutdown. Test: kill the child, then the next caller gets a healthy broker. | `ec5f4a3` |
| #762 + #768 | Teardown orphans brokers; a 150 ms probe declares live brokers dead | **Fixed together** | Serialized acquisition, 3 s probe, a live broker is never torn down (the caller uses a private app-server), metadata is cleared only for provably dead processes, and only a just-spawned, never-ready broker is killed (identity-checked). Tests: busy broker kept, dead broker replaced, concurrent callers share one broker. | `ec5f4a3` |
| #381 / #457 | Session-unaware broker shutdown; no idle exit | **Fixed differently** | Per-workspace broker with `broker/shutdown {ifIdle}`: SessionEnd of one session cannot kill a broker another session is using, and an idle broker exits after 30 min. 2 tests. | `d823ef3` |
| #343 / #404 | Stale-broker cleanup, readiness/startup race | **Covered** by the #762/#768 design | | `ec5f4a3` |

## Task path / results / privilege

| Upstream | Defect | Disposition | Evidence and fork change | Commit |
| --- | --- | --- | --- | --- |
| #393 / #574 RC1 | Missing cwd reported as "Codex not installed" | **Fixed** | Probes fall back when the cwd is missing. Implemented by the `stock-fixes` ticket. | `68ce38b` |
| #393 / #574 RC2 | Prompt text parsed as flags (`-m pytest` becomes the model) | **Fixed, narrower** | The boundary applies only to single raw-string input. Codex's first attempt applied it everywhere and broke 17 tests; it was returned with evidence and fixed. | `68ce38b` |
| #574 RC3 | Turn error ignored when completion is inferred | **Fixed differently** | The upstream fix (any error fails the turn) is wrong: `error` notifications carry `willRetry`. Only non-retryable errors fail. Test covers both. | `ec5f4a3` |
| #775 | `fileChange` start without `changes` throws | **Fixed** | Test. | `ec5f4a3` |
| #757 / #763 | Failed turn stores no `errorMessage`; summary `{` | **Fixed** | Implemented by the `stock-fixes` ticket; tests. | `68ce38b` |
| #740 / #742 | Sandbox change on live `thread/resume` ignored | **Reproduced with real Codex 0.144.1, fixed** | Live resume kept the old sandbox both ways; a write-capable thread stayed writable after a read-only resume. A per-turn `sandboxPolicy` is honored, but it persists to later turns. Every turn now sends an explicit policy. Test. | `ec5f4a3` |

## Deferred / reference only

| Upstream | Disposition |
| --- | --- |
| #638 (GPT-5.6 models, efforts, prompting) | **Solved differently.** Nothing is hardcoded. On Codex 0.156.1, `model/list` reports the models (currently gpt-6-astra/sol/luna, gpt-5.6-*, gpt-5.5) and each model's efforts, up to `ultra`. `preflight` shows them, and ticket `--model`/`--effort` are validated against them before a turn runs. The stock `task` path is unchanged. |
| #586 (sharded parallel review) | **Not adopted.** Its workarounds (staggered launches, supervision) exist because of the substrate defects fixed above; tickets cover parallel review generically. |

## Fixed in 1.1.6

How a run ends, and what integrating a ticket may overwrite. The cases about integration were found by reading the fork's own 1.1.5 code, not in an upstream report; the changelog lists them.

| Upstream | Defect in 1.1.5 | Disposition | Evidence and fork change | Commit |
| --- | --- | --- | --- | --- |
| #826 | A turn was completed 250 ms after its final answer, also when Codex went on working in the same turn | **Fixed** | The plugin asks the app-server (`thread/read`) and completes the turn only when that says it has ended. Codex keeps no turn list for the temporary threads that reviews run in, so there the thread's own status decides. Tests: more work after a final answer, and an end whose event is lost. | `v1.1.6` |

Found on the way: reviews without a verdict and tasks without a final answer were recorded as completed.

## Fixed in 1.1.5

Cancellation: what is stopped, and what is said about it. The list is group 7 of an outside audit of the fork's 1.1.0 code (17 upstream reports) plus #881, each checked again in the 1.1.4 code. Every case was first run on 1.1.4 against real processes. 1.1.5 was squash-merged, so these rows cite the release tag.

| Upstream | Defect in 1.1.4 | Disposition | Evidence and fork change | Commit |
| --- | --- | --- | --- | --- |
| #786 | A foreground command leads no process group; `ESRCH` for the group was read as "already gone", so cancel said "Cancelled" while it ran on | **Fixed** | The process itself is signalled then, and it must be gone before "Cancelled" is said. It is stopped alone, never with its children: the shared broker can be one of them. Test: a foreground command with a child; the command ends, the child runs on. | `v1.1.5` |
| #743, #881 | Can cancel or SessionEnd stop another program that got a recorded pid? On Linux and macOS a start-time marker already prevented it. Windows had only the command line, and a broker recorded without a marker was recognized by a script name that every broker shares | **Fixed** | Windows compares the process's creation time and command line, read through PowerShell; no answer means the process is left alone. A broker is recognized by its endpoint. Tests: unrelated live processes hold a foreground job's, a background job's, an app-server's and a broker's pid, and all still run afterwards; another workspace's broker survives SessionEnd. | `v1.1.5` |
| #219, #423, #525, #647, #708 | On Windows a missing process was recognized by English text, and any other `taskkill` failure ended cancel before it recorded anything | **Fixed** | The exit code decides (128 is "not found"). A refused stop leaves the job active with the reason; a tree stopped only in part is reported as unfinished. `taskkill` has run without a shell since 1.1.1. Tests use German messages with a simulated `taskkill`; a real process is stopped on Windows in CI. | `v1.1.5` |
| #515, #699 | The job was marked cancelled although nothing had confirmed the end | **Fixed** | The request is recorded first (`cancelRequestedAt`). "Cancelled" follows only when the worker, its private app-server, or else its turn on the shared runtime has provably ended. What those processes started has to be gone as well, and what cannot be verified stays on the job's record as possibly running. The turns of its subagents on the shared runtime are ended and waited for too, but not those of a later job on the same thread. Tests: SIGTERM ignored, identity unknown, signal refused, a child that survives two cancels, an app-server that exits and leaves a child (Windows simulated as well), a worker that ends by itself and leaves a child, a subagent's turn that ends late or not at all, a later job's subagents on the same thread, status calls during a cancel, a cancel cut short, interrupt refused by Codex, a job that completes first, two cancels at once, a time limit that runs out. For a process that can never be verified, `--close-record` closes the job as failed and stops nothing. One gap is left, in the changelog's known limits: a cancel command that is itself killed right after the worker recorded its end. | `v1.1.5` |
| #228, #432, #634 | A foreground command that the host killed left its turn running in the shared runtime | **Fixed** for the turn | The broker interrupts a turn once its last client is gone, also when `turn/start` is answered, or the turn or a subagent's turn becomes active, after that, and passes its events to no one. Tests: at the broker, also with two clients on it and with the real 1.1.4 broker, and a real foreground task killed with SIGKILL, alone and next to a background job. The killed command cannot record its own end (#228 asked for a signal handler); the next look at the job does, as `interrupted`. A host that kills a background worker's own process tree still ends that job (`worker-lost`): that is outside the plugin's control. | `v1.1.5` |
| #222 | Dead workers were reconciled by `status`, `result` and `cancel`, but not by `--resume-last`, the resume question and the Stop hook | **Fixed** | All of them reconcile first. This corrects the 1.1.4 note below, which called #222 done. | `v1.1.5` |
| #639 | Cancel answered "No job found" for a finished job, and a prefix that fits several jobs meant the active one | **Fixed** | Ids are looked up among all jobs. | `v1.1.5` |
| #517 | Background work dies with the host's process tree | **Unchanged** | Workers are detached and own their app-server (1.1.0). A host that stops them by job object or cgroup still can. Reported as `worker-lost`. | |
| #478 | No hard time limit for a turn | **Not done** | A quiet turn is probed, not killed (#302). A limit would end legitimate long work, so it needs to be the user's setting. | |
| #510 | A Windows sandbox helper of the Codex CLI outlives it | **Not ours** | The helper belongs to the Codex CLI. Cancel now reports a tree that was not stopped completely. | |

Found on the way, not reported upstream: `kill(-1)` for a command that runs as pid 1 in a container, a job cancelled while queued that still started when its worker came up late, macOS start times that changed with the time zone, and a thread announced late that the broker credited to another client (found by the first Windows run of the broker tests).

The process, cancel, broker and SessionEnd tests run on Linux, Windows and macOS in CI since 1.1.5. The changelog names what is skipped on Windows.

Upstream reports #872 to #880, opened since 1.1.4, were read for shared defects. #873 is the running turn of a departed client, fixed above. #872 (four Git lookups in one SessionEnd) does not apply: the fork's hook runs one. The reports behind #875 (when a rescue may write) and #877 (the Stop gate when Codex is logged out) apply here and are still open. The rest was already fixed, or is about upstream's tests.

## Fixed in 1.1.4

The items 1.1.3 carried over, and the top upstream picks from an outside audit of the fork's backlog, re-read against each upstream thread first. Each test failed on the 1.1.3 code. 1.1.4 was squash-merged, so these rows cite the release tag.

| Upstream | Defect | Disposition | Evidence and fork change | Commit |
| --- | --- | --- | --- | --- |
| #543 | On Linux and macOS, closing an app-server signalled only that process, so its stdio MCP servers and the native binary behind the npm wrapper outlived it | **Fixed** | Close lists the app-server's descendants while it still runs (`/proc` on Linux, `ps` elsewhere). Any that outlive it get SIGTERM, then SIGKILL after 1 s, only while their start time still matches. Tests: a fake app-server whose MCP child ignores SIGTERM and has a child of its own; listing children and grandchildren; a recycled pid is never signalled. Not covered: children of an app-server that died on its own, macOS (CI runs Linux only) and real MCP servers. | `v1.1.4` |
| #543, #380 | SessionEnd looked up only the broker of the directory the session ended in, so a broker used from a worktree or a second repository ran until its idle timeout | **Fixed** | Each broker use is noted per Claude session in the plugin's data directory. At SessionEnd, every noted broker is asked to shut down if idle, all in parallel, and the notes are removed. Tests: a broker this session used in another workspace stops; a broker only another session used stays; unsafe session ids are never used as paths. The idle default stays 30 minutes (the issue asks for 15). | `v1.1.4` |
| #828 (follow-up) | Hard links to outside files were read into the review prompt | **Fixed** | An untracked file with more than one hard link is skipped, checked before the open and again on the opened file. Tests: a hard link to an outside sentinel; a hard link added between the check and the read. | `v1.1.4` |
| #69, #405 (follow-up) | Git status and changed-file lists (and, in branch reviews, the commit log and diff stat) were unbounded | **Fixed** | Each list keeps at most 200 lines and 32 KiB. The diff stat keeps its totals. A last line names how much was left out and the git command that shows all of it. Tests: 300 untracked files, 190 long names, 250 commits in a branch review. | `v1.1.4` |

Re-checked for 1.1.4 and unchanged, because each was already fixed: #540 (if-idle shutdown, completion against exit, `result` while running), #391 (the watchdog; an interrupted turn ends `cancelled`, or `failed` with exit 1, never `completed`), #222 (dead-worker reconciliation by pid identity) and #458 (state lock, atomic writes, rebuild from job files). Not done: #543's Windows item, where the broker's working directory pins a worktree, needs Windows to verify.

## Fixed in 1.1.3

Checked first in the code at `93c2bbc` from an independent second-opinion audit of the fork's 1.1.0 code; each test failed on that code.

| Upstream | Defect | Disposition | Evidence and fork change | Commit |
| --- | --- | --- | --- | --- |
| #828 | Adversarial review's host-side read of untracked files followed symlinks, so an untracked link put an outside file's text into the prompt | **Fixed** | Reproduced: an untracked link to an outside sentinel file put the sentinel in the prompt. Untracked names are read NUL-separated. Each file must pass `lstat` as a regular file whose parent resolves inside the repository, is opened with `O_NOFOLLOW` and `O_NONBLOCK`, must be the same file by `fstat`, and its resolved path must still be inside the repository. Tests: outside file and directory links, a file and a parent directory swapped for links after the check, a file swapped for a FIFO, names git quotes. Windows (no `O_NOFOLLOW`) relies on the identity and containment checks and is untested. Hard links to outside files were not detected until 1.1.4. Names with control characters are shown quoted. | `e7e28cd`, `fa7dcf9` |
| #69, #405 | Untracked content was inlined with no total limit, even in lightweight mode | **Fixed** | 24 KiB a file, 128 KiB in all, at most 200 files listed, and a summary of what was included and what was left out. Test: 300 untracked files in full and lightweight mode. Status and changed-file lists were unbounded until 1.1.4. | `e7e28cd` |
| #744 | `runCommand` passed `maxBuffer: undefined`, which removes Node's limit | **Fixed** | A documented 64 MiB default, caller limits kept, overflow named. Tests: 2 MiB captured by default, a 64 KiB limit reported as ENOBUFS. | `e7e28cd` |
| #864 | `/codex:setup` and `/codex:rescue` were model-invocable with `Bash(node:*)` and `Bash(npm:*)` grants | **Fixed** | Both are user-invoked; setup's npm grant is the exact install command. Test: every command is user-invoked and none grants an npm wildcard. The node grant was not narrowed to the companion script, because the docs don't say that `${CLAUDE_PLUGIN_ROOT}` is expanded in command frontmatter. Real host enforcement is untested. | `e67546a` |

## Fixed in 1.1.2

| Upstream | Defect | Disposition | Evidence and fork change | Commit |
| --- | --- | --- | --- | --- |
| #528 (duplicates #661, #664, #778, #783, #788, #810, #819, #824, #827, #830, #859, #862) | SessionStart appended its `export` lines to `CLAUDE_ENV_FILE` on every start, so the file grew without bound (one file seen here held 133 copies of one line) | **Fixed** | Each export the hook owns is written once: the file is rewritten atomically with the hook's lines replaced, it is not rewritten when already current, a symlinked env file stays a symlink, and lines the hook does not own (other plugins' exports, comments, blank lines) are kept byte for byte. `CLAUDE_PLUGIN_DATA` counts as the hook's own only when it carries the hook's value. Tests: two starts leave one line per name, a changed session id replaces the old line, foreign lines survive byte for byte, and a symlinked file stays a symlink. | `9eb4833` |

## Fixed in 1.1.1 (re-verification of 1.1.0 against the upstream threads)

A second check of the fork's 1.1.0 code against five upstream threads found gaps in fixes listed above. Each code fix has a regression test that failed before it; #458 needed only a stronger test.

| Upstream | Defect | Disposition | Evidence and fork change | Commit |
| --- | --- | --- | --- | --- |
| #753 (+ #525) | A just-spawned broker that missed readiness could be stranded: the kill was not awaited or escalated, a failed kill was ignored and its pid/log files deleted anyway; on Windows `taskkill` ran through `SHELL` (Git Bash mangles `/PID`) | **Fixed** | The process group gets SIGTERM, then SIGKILL after a grace period, and the call waits for exit; a broker that cannot be stopped is recorded in `broker.json` for SessionEnd. Windows runs `%SystemRoot%\System32\taskkill.exe /T /F /PID` with `shell: false` and reports failure. Tests force a fresh-start readiness timeout (hung `initialize`), a broker that ignores SIGTERM (group killed, child included) and an unstoppable broker (recorded, then stopped by SessionEnd). Windows itself is untested here. | `228a9ec` |
| #543 | App-server close waited with no deadline; `broker.json` outlived its broker | **Fixed** | Close is bounded (EOF, SIGTERM 50 ms, SIGKILL 2 s, deadline 4 s); the broker removes its own record on every exit path and SessionEnd waits for and escalates a broker it stops. Tests: an app-server that ignores SIGTERM (client close and broker shutdown), idle exit removes `broker.json`, app-server death removes it. Descendants of the app-server (MCP servers) were not stopped until 1.1.4; a deleted cwd and real MCP unload are not tested. | `228a9ec` |
| #706 | A `thread/resume` answered after its client disconnected was never released (`claimThread` ignores a destroyed socket) | **Fixed** | The late answer's threads are unsubscribed unless another client owns them, and the departed client's request stays active until it settles. Test: a fake app-server mode that answers `thread/resume` after 600 ms; a thread another client owns stays subscribed until it leaves. The fake starts no MCP processes. | `d934b44` |
| #540 | `result <job-id>` for a running job said "No job found" | **Fixed** | Reconciles dead workers first, then looks up finished jobs, then active ones ("still running"). Tests: running, worker-lost, finished and unknown ids; a broker-backed test ends one session while another session's turn streams. | `00c8ca6` |
| #458 / #460 | The concurrent-writers test did not check which jobs survive or their logs | **Test strengthened** | Five writers: 40 jobs below the cap all survive with index entry, job file and log; 75 jobs above it leave exactly 50, the pruned 25 all older than every survivor, and exactly the survivors keep their files. The old test passed two mutants (pruned logs kept, newest pruned); this one fails both. | `5493197` |

## Defects found by dogfooding (not reported upstream)

| Defect | Fork change | Commit |
| --- | --- | --- |
| Codex CLI 0.144.1 cannot resume threads in a store shared with the desktop app's 0.155 (`paginated_threads is not supported yet`) | `CODEX_COMPANION_CODEX_BIN`; tickets continue on a fresh thread with a handoff of earlier turns. Exercised on real Codex. The failure only occurs when the companion is the older binary: 0.155-alpha and 0.156.1 resume the failing thread. Resolved here by updating the CLI to 0.156.1, and `doctor` now warns only in that direction. | `16b5430`, this checkpoint |
| In the Codex sandbox, `spawnSync` reports EPERM and Node children lose stdout | Preflight detects and reports it, so the lead's `verify` stays authoritative. | `25cf073`, `bbf6f25` |
| Test suite leaked detached brokers (about 100 MB per test); repeated runs froze the dev machine | Harness stops brokers on exit and on signals. | `81e580b`, `ec5f4a3` |
| Same-process async lock holders broke each other's lock | Async holders tracked in-process. | `ec5f4a3` |
| Stale-lock recovery admitted several holders at once (reproduced by the `linux-platform` ticket: up to 14 of 32 processes) | Recovery serialized through a `.recover` gate with a re-check; an abandoned gate fails closed; deterministic regression test | `225c80f` |
| Claim checks flagged honest failed-then-rerun claims | A claim is consistent if any matching run agrees. | `1caf911` |
| A ticket turn stopped by usage limits recorded no `errorMessage`, and its card hid Codex's reset time (observed on a real quota hit) | Codex's error text is persisted on the job and shown on the card | `941a177` |
| Ticket monitor never armed: `on-skill-invoke` matches the dispatched, plugin-namespaced skill name exactly (found by the interactive live check) | Both name forms are registered, and `watch` claims notifications so watchers never double-notify | `22a10fe` |
| Broker leaked a subagent thread whose `thread/started` arrived after its parent's last client disconnected (the "flaky" broker test; recurred under load) | An unowned new thread is released immediately; a deterministic late-subagent test fails on the old code | `41dfe93` (an incomplete case was found by review; see below) |
| Test suite leaked about 300 temp and state dirs per run | Temp dirs and their state dirs are removed on exit | `41dfe93` |
| `doctor` treated a closed shared-checkout ticket's workdir (the lead's checkout) as a retained worktree (found by the lead in the integrated `retention` change) | Only tickets with a real worktree record are listed; regression assertion fails on the old code | this checkpoint |

## Codex `review-today` findings on the lead's `2a48c51..8187d9a` (resolved)

An adversarial Codex review ran 4 turns on one thread. Each fix has a regression test that the lead verified fails on the prior code and passes now. Where that proof is structural only, it is noted.

| # | Severity | Finding | Fix | Commit |
| --- | --- | --- | --- | --- |
| 1 | Medium | `watch` claimed `notifiedAt` before writing, so a failed write, or a turn that finished before the watcher armed, was never announced. | Claim → write → confirm or give back; a startup scan covers this session's turns; seen is updated only after handling. | `b50c859` |
| 1a | Low (turn 2) | The rollback of a failed write could itself fail, leaving a permanent claim. | Claims record the delivering watcher's identity (`notifyPending`) and lapse when it is gone. | `3095eca` |
| 1b | Low (turn 3) | A failed *confirmation* lapsed at exit, causing a duplicate. | Settlement reports failure and is retried on every poll, at exit, and on SIGTERM. The unit test proof is structural. | `589d7bc` |
| 2 | Medium | Broker: a late orphan subagent was claimed by the unrelated streaming client. | A subagent belongs only to its parent's owners; an orphan is released. | `b50c859` |
| 2a | Medium (turn 2) | The orphan's notifications were still routed to that client, whose capture counted it as its own subagent. | Orphan-thread notifications go to no one. | `3095eca` |
| 2b | Low (turn 3) | The orphan markers were never removed. | A marker is removed after a successful unsubscribe. Internal state only; no behavioral test. | `589d7bc` |
| 3 | Low | The recovery gate mishandled the current pid and an unreadable marker. | A gate with our own pid is abandoned; a gate counts as recycled only when both markers are known and differ. | `b50c859` |
| 4 | Low | The `model/list` paging cap cached a partial catalog, which rejected valid models. | Unfinished paging or a repeated cursor makes discovery unavailable (fail open). | `b50c859` |
| 5 | Low | `doctor` SemVer: `localeCompare`, and prerelease numbers beyond 2^53. | ASCII order and exact numeric comparison; core numbers too (turn 2). | `b50c859`, `3095eca` |
| 6 | Low | Test cleanup deleted dirs under still-running detached test workers. | Recorded workers are stopped (identity-checked) before removal. | `b50c859` |
