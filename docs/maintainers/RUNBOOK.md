# Runbook

How to operate, diagnose, and recover this fork. Each procedure is tagged with how it was validated: **[real]** means exercised against real Codex or real processes, **[test]** means covered by an automated test. When the docs and runtime state disagree, trust in this order: the actual processes and files, then ticket/job records (`tickets --all`, `show`), then git state, then these docs.

Shorthand used below:

```bash
export CODEX_COMPANION="$PWD/plugins/codex/scripts/codex-companion.mjs"   # from the repo root
cx() { node "$CODEX_COMPANION" "$@"; }
```

Inside a Claude session with the fork loaded, `$CODEX_COMPANION` is exported automatically.

## First: run the doctor [real]

```bash
cx doctor          # or /codex:doctor in Claude; read-only, exit 1 on any FAIL
```

It reports Codex version skew, state, lock and recovery-gate files, broker health, worker liveness and heartbeats, ticket consistency, and worktree, journal, and ref leftovers. Each finding comes with a fix hint. It never changes anything; this was pressure-tested against injected faults, and state files stayed byte-identical. An abandoned `*.lock.recover` gate is a FAIL: see "A lock recovery gate is abandoned" below.

## Validate a change [real]

```bash
npm test                      # ~2.5 min; must be fully green (drills in tests/drills/ are manual)
npm run build                 # tsc over the runtime modules
ps -eo pid,cmd | grep -E 'app-server-broker.mjs serve|codex-plugin-test|task-worker' | grep -v grep   # expect nothing
```

A test run killed by a timeout used to strand brokers. The harness now stops them on exit and on signals, and removes the temp dirs and state dirs it created (set `CODEX_TEST_KEEP_TEMP=1` to keep them for debugging). If the `ps` line shows `/tmp/codex-plugin-test-*` or `app-server-broker.mjs serve` processes, kill them; they are test-only.

## Dogfood the fork next to an installed upstream plugin [real]

Give the fork its own data dir, so the upstream plugin's hooks never see or clean up fork tickets:

```bash
export CLAUDE_PLUGIN_DATA="$HOME/.cache/codex-companion-fork"
```

## Move an install from `openai-codex` to `codex-plugin-cc`

Releases up to 1.1.1 used upstream's marketplace name, so those installs are `codex@openai-codex` and keep their state in `~/.claude/plugins/data/codex-openai-codex`. From 1.1.2 the marketplace is `codex-plugin-cc` and the state lives in `~/.claude/plugins/data/codex-codex-plugin-cc`. Claude Code does not carry data across, and uninstalling `codex@openai-codex` deletes its directory, with every ticket record and ticket worktree in it. Move the state first. Run these steps in a terminal, one machine at a time. Steps 2–5 and 7 were checked against a throwaway Claude Code config directory (`CLAUDE_CONFIG_DIR`) holding a synthetic ticket worktree. Steps 1–5 were then run on one real Linux install (2026-12-14), and checked afterwards: no job or ticket record still names the old directory, and its four ticket worktrees are registered with their repositories at the new paths. Step 7 has not been run on a real install yet.

1. Let running jobs finish and check the open tickets (`cx tickets --all` in each workspace, or `/codex:status`). Wait until no broker is running: `pgrep -af 'app-server-broker.mjs serve'` prints nothing once the sessions that use them end, or 30 idle minutes after.
2. Back up the old data directory:

   ```bash
   OLD="$HOME/.claude/plugins/data/codex-openai-codex"
   NEW="$HOME/.claude/plugins/data/codex-codex-plugin-cc"
   BACKUP="$HOME/codex-plugin-data-backup-$(date +%F)"   # any folder outside ~/.claude/plugins
   cp -a "$OLD" "$BACKUP"
   ```

3. Disable the old plugin and install the new one:

   ```bash
   claude plugin disable codex@openai-codex
   claude plugin marketplace add ApexAiOfficial/codex-plugin-cc#v1.1.5
   claude plugin install codex@codex-plugin-cc
   ```

4. Copy the state into the new directory and rewrite the absolute paths that job and ticket records keep (for example a job's `logFile`). `$NEW` must not exist yet; if a session already ran with the new plugin, move its directory aside first.

   ```bash
   test ! -e "$NEW" && cp -a "$OLD" "$NEW"
   grep -rlIZ --exclude-dir=worktrees -F "$OLD" "$NEW" | xargs -0 -r sed -i "s#$OLD#$NEW#g"
   ```

5. Reconnect each ticket worktree to its repository (Git still records the old path):

   ```bash
   for wt in "$NEW"/state/*/worktrees/*/; do git -C "$wt" worktree repair; done
   ```

6. Start Claude Code in a workspace that has tickets and check: `/codex:setup` is ready, `/codex:status` lists the tickets, `/codex:doctor` reports no missing or unrecorded worktrees, and `~/.claude/settings.json` `enabledPlugins` names `codex@codex-plugin-cc`.
7. Remove the old install. `uninstall` deletes `$OLD`; the backup stays.

   ```bash
   claude plugin uninstall codex@openai-codex
   claude plugin marketplace remove openai-codex
   ```

To go back before step 7, re-enable `codex@openai-codex`, disable `codex@codex-plugin-cc` and run `git -C "$wt" worktree repair` from each worktree under `$OLD`. After step 7, restore `$OLD` from the backup first.

## Delegate and follow work [real]

```bash
cx preflight                               # what the Codex sandbox can and cannot do here
cx delegate --ticket t1 --owns src/x/ --accept "npm test -- x" --brief-file brief.md
cx tickets                                 # open tickets
cx show t1                                 # running: heartbeat, thread, recent activity; finished: full report
cx wait t1                                 # blocks until the turn ends (use run_in_background in Claude)
cx verify t1 && cx integrate t1            # worktree tickets; shared tickets skip integrate
cx close t1 --accepted --reason "…"
```

Watch a turn live in Codex's own UI: `codex resume <thread>` (the thread id is shown by `show`).

Monitor notifications [test]: each finished turn is announced once. If the watcher dies or cannot write before confirming, its claim lapses, and a later watcher, or the Stop reminder, surfaces the turn. `wait` and `show` always report results regardless.

## A worker died (`worker-lost`) [real]

Symptom: the outcome is `worker-lost` ("exited without recording a result"), reported on the next `tickets`/`show`/`status` read and by the monitor. The worker's app-server dies with its process group.
Recovery: `cx followup <ticket> "…"` continues the same ticket; the work already done in the working tree is kept.

## A thread cannot be resumed [real]

Symptom: the card says `Thread reset: … could not be resumed (paginated_threads is not supported yet)`. Cause seen here: the companion's Codex CLI (0.144.1) was older than the desktop app's Codex (0.155-alpha), which shares `~/.codex`. An older binary cannot resume threads a newer one wrote. On the same threads, 0.155-alpha and 0.156.1 both resumed fine. The turn continued on a fresh thread with a handoff of earlier turns (`threadHistory` on the ticket), so no action is required. To keep thread context, make the companion's Codex at least as new as the other install (next section). `doctor` warns only in that direction.

## Update or roll back the Codex CLI [real]

The standalone install keeps every release under `~/.codex/packages/standalone/releases/`. `current` is a symlink to one of them.

```bash
codex --version                       # the companion resolves `codex` from PATH unless CODEX_COMPANION_CODEX_BIN is set
codex update                          # standalone install: downloads the latest release and repoints `current`
cx doctor | grep CODEX_CLI_PATH       # expect OK: companion same as or newer than the desktop build
cx preflight                          # the sandbox profile should be unchanged
```

Before switching, test a candidate without touching the default: `npm pack @openai/codex@<version>-linux-x64` into a scratch dir, then run `preflight` and a thread-resume probe with `CODEX_COMPANION_CODEX_BIN=<scratch>/package/vendor/x86_64-unknown-linux-musl/bin/codex`. Roll back by repointing the symlink:

```bash
ln -sfn ~/.codex/packages/standalone/releases/<old-release-dir> ~/.codex/packages/standalone/current
```

Done here on 2026-09-24: 0.144.1 → 0.156.1, and on 2026-09-26: 0.156.1 → 0.157.1. The desktop app runs a newer alpha, so `doctor`'s skew WARN is expected until stable catches up; a resume probe on the ticket threads succeeded with all three versions. The generated app-server types changed only additively for the methods the companion calls, and tsc and the full suite pass against them. Setting `CODEX_COMPANION_CODEX_BIN=/usr/lib/chatgpt/resources/codex` also works (it tracks the desktop build exactly). It was not chosen because it pins the companion to an alpha build that belongs to another app, and every hook and worker environment would need the variable.

## Codex usage limits [real]

Symptom: the card says `stopped by usage limits` and shows Codex's message, which includes the reset time ("try again at 11:10 PM"). Nothing ran, and the thread persists. Either wait and `cx followup <ticket>`, or do the work in Claude and `cx close <ticket> --abandoned --reason "…"`. Buying credits or upgrading the plan is the account owner's decision.

Parallel tickets share one allowance, and a stronger model or a higher effort uses it faster. If tickets keep ending at the limit, lower the number that may run at once (`cx setup --max-parallel <n>`) or choose a cheaper model (`cx delegate … --model <m> --effort <e>`).

## A turn seems stuck [test]

`cx show <ticket>` shows the heartbeat and recent activity. Silence alone is normal (long reasoning or test runs). After 2 minutes of silence the watchdog asks the app-server whether the thread is still active. It recovers a turn whose completion was lost, and fails the turn only if the app-server stops answering or its connection closes. To stop a turn: `cx cancel <ticket>`. It interrupts the turn through the worker, then kills the worker only if its identity is verified.

## Interrupted integration [test]

If `integrate` was killed mid-way, a `<worktree>.integration-journal/` directory remains. Do not delete it. Rerun `cx integrate <ticket>`: it puts back the files the interrupted run had changed, then integrates again. Each file is written beside its target (`.codex-integrate-<hash>.tmp`) and renamed over it, so a kill leaves the old version or the new one, and the rerun removes a leftover temporary file. (Only on Windows a link is removed first; recovery there accepts that the target is missing.) A journal without `manifest.json` means that nothing was applied, or that everything was finished or undone: the rerun discards it, unless it holds files that `integrate` does not write. The journal protects against a killed process. Nothing is flushed to disk explicitly, so it makes no promise about a power cut.

"Refusing to overwrite paths changed after the interrupted integration" means that those files differ both from their earlier state and from what integration wrote (content, type, or mode; the mode only where Git tracks it, never on Windows). They are left alone, all others are put back, and the journal is kept. Either give each named file one of those two states and rerun, or keep your version: copy what you need from the journal (`manifest.json` maps each path to its `state.dataFile`), remove the journal directory, and rerun. Remove it only if the message says "Everything else was put back".

A conflict in normal integration writes nothing: resolve from the worktree, or `followup` with instructions.

What `integrate` does about others who write in the checkout at the same time:

- **Another `integrate`:** one runs at a time per repository, under `integrate.lock` in the state dir. `delegate --isolation worktree` takes the lock too while it copies the checkout. A waiting command gives up after two minutes and names the pid that holds the lock. The next command takes over the lock of a dead holder, except when a recovery gate was abandoned (see below).
- **A shared write ticket:** `integrate` refuses while its turn runs, while its cancel is unconfirmed, or while the Codex process of a lost worker may still run, if it declared no ownership or owns a file that is to be integrated. Otherwise it goes on with a note, because ownership is a declaration that nothing enforces. A turn of such a ticket takes `integrate.lock` to start, so none starts during an integration.
- **Anyone else** (you, an editor, `/codex:rescue`): nothing stops them. Each target is compared with the state the merge was made from, directly before it is replaced or deleted. If it changed, the integration stops and undoes what it had written. A save between that comparison and the rename is overwritten without notice, and so is one by a program that keeps the old file open and writes to it later. The gap is short, but it includes reading the file, so it is longer for a large one. Node has no file system call that closes it.

## Broker trouble [real]

The shared broker only serves foreground stock commands (`review`, `task`, the stop gate); tickets never use it. Recovery is automatic in every case below. Each was exercised with a real `codex app-server` behind the real broker:

- The broker's app-server dies: the broker exits by itself, and the next caller gets a fresh broker.
- The broker dies (SIGKILL): its app-server exits too (stdin EOF), leaving no orphan. The stale metadata stays on disk until the next caller replaces it.
- A session ends while the broker is serving a request: the broker declines the shutdown (busy), the request finishes, and a later idle SessionEnd stops it and clears its metadata.
- An idle broker exits after `CODEX_COMPANION_BROKER_IDLE_MS` (default 30 min); the next caller transparently starts a new one.
- A broker that exits by itself (idle, app-server death, shutdown request, signal) removes its own `broker.json` [test]. Only a SIGKILLed broker leaves it behind.
- A broker that was just started and misses its readiness wait is stopped (process group SIGTERM, then SIGKILL) [test]. One that cannot be stopped stays recorded in `broker.json`; SessionEnd stops it later, or prints `The shared broker (pid N) could not be stopped` and keeps the record. Stop that pid by hand, then delete the record.

A busy broker is never killed because it answered slowly ([test]); that call uses a private app-server instead. To re-run the drill (about 30 s, no model turns, disposable repo and state):

```bash
node tests/drills/broker-drill.mjs      # expect ALL DRILLS PASSED
```

## Codex capacity telemetry [real]

Codex's own account rate limits and each thread's active context, persisted to one file and shown in status:

```bash
cx status                         # "Codex capacity:" section: native buckets, windows, and running/open tickets' context
cx status --json | jq .capacity   # the machine interface (schemaVersion 1): account.limits[], threads[], freshness
cx status --refresh-capacity      # one no-model account/rateLimits/read now (no quota)
ls "$CLAUDE_PLUGIN_DATA/state/capacity.json"   # or $CODEX_COMPANION_CAPACITY_FILE
```

- Account data is refreshed at every task, review, and ticket turn start, and by `--refresh-capacity`. Rolling updates from Codex are merged in, including those the shared broker receives with no client attached.
- **Freshness:**
  - `stale` means a bucket is older than 10 minutes, or one of its windows reset after it was observed. Refresh to fix it.
  - `unavailable` means the Codex install does not support the read, auth exposes no limits, or the read returned nothing. The reason is shown.
  - A thread is `stale` while its running turn has not reported yet, and `unknown` when nothing was observed. Unknown values are null, never 0%.
- **Context occupancy** = `last.totalTokens / modelContextWindow`: the latest request, as Codex itself reports it. The raw cumulative `total` is kept in the JSON, but it is not context. `codexContextLeftPercent` reproduces the Codex TUI's own "context left", which excludes a 12,000-token baseline.
- **Retention:**
  - An open ticket's root thread is pinned until the ticket closes.
  - Otherwise the newest 256 records are kept, subagents are evicted before roots, and nothing older than 7 days is kept.
  - An older observation from another connection never overwrites a newer one (sub-millisecond ordering keys). A record stamped in the future after a clock change reads as stale and is replaceable.
- **A corrupt or suspect file** is safe to delete; it is telemetry only and is rebuilt on the next observation. A corrupt file reads as empty or unavailable and never breaks commands.

## Processes started by Codex commands [real]

On Linux, Codex runs every sandboxed command, including tickets granted `--network`, under `bwrap --unshare-pid --as-pid-1 --die-with-parent`. Anything the command starts dies when the command ends, including `setsid`, `nohup`, and double-forked daemons, and it cannot outlive the app-server either. A ticket therefore cannot leave a stray dev server or watcher behind. Re-check after a Codex update:

```bash
node tests/drills/sandbox-containment-drill.mjs   # ~15 s, no model turns; expect ALL DRILLS PASSED
```

A test that needs a long-running service (a dev server, a database) cannot keep it running between Codex commands. Run such checks in Claude (`verify`) or start the service inside the same command.

## State corruption [test]

A corrupt `state.json` is moved aside to `state.json.corrupt-<ts>` and the job index is rebuilt from the job files automatically. Ticket files are separate and unaffected.

## Worktrees and cleanup [real]

- Ticket worktrees live under the state dir's `worktrees/` and are registered with `git worktree`. Remove them only with `cx close <ticket> --purge` (rejected or abandoned tickets keep theirs), never with `rm -rf`, which leaves stale git metadata.
- Accepting a ticket removes its worktree and its `refs/codex-companion/tickets/<id>/*` refs.
- `cx doctor` lists the worktrees kept for rejected or abandoned tickets, with age and size, and warns after 14 days. Remove them with `cx close <id> --purge`.
- Job history keeps the newest 50 jobs. For an older ticket, `show` renders from the ticket record (outcome, summary, decisions) and says that the turn details were pruned.

## Roll back

```bash
git status                     # make sure nothing uncommitted matters
git fetch origin && git reset --hard <checkpoint-sha>   # checkpoints are listed in docs/maintainers/CHECKPOINT_HANDOFF.md / git log
```

Checking out `main` returns the plugin source to upstream behavior. The installed marketplace plugin is unaffected by this branch.

## A lock recovery gate is abandoned [test]

A process that finds the lock of a dead holder creates `<lock>.recover` for the moment in which it removes that lock. If it dies in exactly that moment, the gate stays. It is never removed automatically, on purpose: guessing there could admit two lock holders.

Symptom: while the dead holder's lock is still there too, every command that needs it fails with `Lock recovery gate …<lock>.recover was abandoned by …; remove it once no Codex companion process is running.` Which commands those are depends on the lock:

- `state.lock`: every command that changes state, so nearly all of them.
- `integrate.lock`: `integrate`, `delegate --isolation worktree`, and each new turn of a shared write ticket.
- `broker.lock`: the foreground commands that use the shared runtime.
- `tickets/<ticket>.op.lock`: `followup`, `integrate` and `close` of that ticket.

`doctor` reports a FAIL for the first three. It does not look at the gate of a single ticket. If the process died before it wrote its pid into the gate, nothing proves that the gate is abandoned: commands then wait and end with `Timed out after … waiting for …` (for `broker.lock` they go on without the shared runtime), and `doctor` shows a WARN with the pid `unknown`.

Fix: confirm that no companion process is running (`ps -eo pid,cmd | grep codex-companion`), then remove the `.recover` file. Leave the lock itself: the next command takes it over.

## Never delete while work is active

The state dir (`$CLAUDE_PLUGIN_DATA/state/<repo>-<hash>/`), `*.integration-journal` directories, ticket worktrees (use `close --purge`), and `refs/codex-companion/*` refs of open tickets.

## Live plugin check [real]

Checks the model-facing surfaces in one interactive session, against a fake Codex in a disposable repo (no quota). Last run on 2026-09-24 with Claude Code 2.1.280, and all of these pass:

- `--plugin-dir` replaces the installed upstream `codex` plugin for that session (`codex@inline`, data dir `~/.claude/plugins/data/codex-inline`).
- The SessionStart ledger reaches the model: Claude named the staged ticket without running anything.
- The Stop reminder blocks once for a finished, unreviewed turn. The terminal labels it "Stop hook error"; that is only how Claude Code shows a blocking Stop hook.
- The monitor arms on the first use of the skill and delivers a notification about 8 s after the turn ends. The first run found it never armed (a skill-name mismatch), which is now fixed.
- `/codex:doctor` runs and prints the full report.
- When the session is moved to the background, Claude Code stops plugin monitors ("1 monitor couldn't be moved and was stopped"). `wait` and the Stop reminder still report results then.

```bash
node tests/drills/live-check-setup.mjs                                   # repo, fake Codex, one staged ticket
cd ~/.cache/codex-companion-live-check/repo
CODEX_COMPANION_CODEX_BIN="$HOME/.cache/codex-companion-live-check/bin/codex" ~/.config/Claude/claude-code/<version>/claude --plugin-dir "<fork>/plugins/codex" --allowedTools "Bash(node:*)" "Bash(sleep:*)"
```

In the session, paste the prompt from `tests/drills/live-check-prompt.md`, wait for the monitor notification, run `/codex:doctor`, then `/exit`. Commands that contain `$CODEX_COMPANION` still ask for permission despite `--allowedTools`. If `/exit` moves the session to the background, stop it with `claude stop <id>`. The transcript is under `~/.claude/projects/-home-user--cache-codex-companion-live-check-repo/`. Clean up with `node tests/drills/live-check-setup.mjs --cleanup`.

## Not yet validated here

These are expected to work but have not been exercised end to end: Windows and macOS behavior beyond process control (CI runs only `tests/process.test.mjs`, `tests/cancel.test.mjs` and `tests/substrate.test.mjs` there, and some of those tests are skipped on Windows), account switching mid-ticket, and step 7 of the move from `openai-codex` to `codex-plugin-cc` on a real install (step 7 deletes the old data directory, so back it up first, as step 2 says).

To check Windows, on a Windows machine with Node 22 or later, Git and the Codex CLI (PowerShell):

1. Run the suite from a clone at the release tag. Expect no failures; the tests that need POSIX links or FIFOs report as skipped.

   ```powershell
   git clone https://github.com/ApexAiOfficial/codex-plugin-cc; cd codex-plugin-cc; git checkout v1.1.5
   npm ci; npm test
   ```

2. Check that review context never reads through a link. In a scratch repository with one commit, make an untracked symbolic link and a hard link to a file outside it (the symbolic link needs Developer Mode or an elevated shell), then print the context:

   ```powershell
   Set-Content $env:TEMP\outside.txt OUTSIDE_SENTINEL
   New-Item -ItemType SymbolicLink -Path sym.txt -Target $env:TEMP\outside.txt
   New-Item -ItemType HardLink -Path hard.txt -Target $env:TEMP\outside.txt
   node --input-type=module -e "const m = await import('file:///<clone>/plugins/codex/scripts/lib/git.mjs'); console.log(m.collectReviewContext(process.cwd(), m.resolveReviewTarget(process.cwd(), { scope: 'working-tree' })).content)"
   ```

   Expect `sym.txt` and `hard.txt` marked skipped, and no `OUTSIDE_SENTINEL` in the output.

3. Install the release as the README describes, run `/codex:setup`, then `/codex:review --background`, `/codex:status` and `/codex:result`. Then start a longer `/codex:rescue --background` task and run `/codex:cancel`: expect "Cancelled", and no `codex` process of that task left in Task Manager.
4. End the session, wait 30 minutes, and check that no broker is left: `Get-CimInstance Win32_Process | Where-Object CommandLine -match 'app-server-broker'` prints nothing.
