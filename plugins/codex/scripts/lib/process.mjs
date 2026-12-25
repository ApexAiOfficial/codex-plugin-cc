// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

// Stopping a process tree: SIGTERM (taskkill /T /F on Windows), then SIGKILL after the grace period.
const STOP_GRACE_MS = 2000;
const STOP_KILL_WAIT_MS = 1000;
const STOP_POLL_MS = 50;
// One PowerShell query for a process's creation time and command line. The first PowerShell start on
// a slow or busy machine can take more than four seconds (measured on a CI runner); past this limit
// the identity is unknown, and nothing is signalled. A hook with less time passes its own deadline.
const WINDOWS_QUERY_MS = 10000;
const TASKKILL_MS = 10000;
// With less time than this left before a caller's deadline, a PowerShell query is not even started.
const WINDOWS_QUERY_MIN_MS = 500;
// taskkill's exit code for "no such process", whatever language its message is in.
const TASKKILL_NOT_FOUND = 128;
// `ps` prints start times in the caller's time zone and language, so both are fixed: a marker
// recorded by one shell must still match when another one checks it.
const PS_ENV = { LC_ALL: "C", TZ: "UTC" };
// Windows has no cheap start time to record, so the marker is the moment the process was known to
// hold its pid. Whoever got the pid later was created later.
const SEEN_MARKER = "seen:";
// A process found in the Windows process table is recorded with its exact creation time instead.
const CREATED_MARKER = "created:";
const SEEN_SLACK_MS = 2000;

// Output cap for one captured command (stdout and stderr each). An explicit `maxBuffer: undefined`
// would remove Node's own 1 MiB default and leave no limit at all, so the default is always set.
export const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

export function runCommand(command, args = [], options = {}) {
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer,
    timeout: options.timeout,
    stdio: options.stdio ?? "pipe",
    shell: options.shell ?? (process.platform === "win32" ? (process.env.SHELL || true) : false),
    windowsHide: true
  });

  let error = result.error ?? null;
  if (error && /** @type {NodeJS.ErrnoException} */ (error).code === "ENOBUFS") {
    const overflow = /** @type {NodeJS.ErrnoException} */ (
      new Error(`${command} ${args.join(" ")}: output exceeded the ${maxBuffer} byte limit and was cut off.`, { cause: error })
    );
    overflow.code = "ENOBUFS";
    error = overflow;
  }

  return {
    command,
    args,
    status: result.status ?? 0,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  // A missing cwd produces the same spawnSync ENOENT as a missing executable. Availability
  // probes do not need the caller's working directory, so fall back to this process's cwd.
  const probeOptions = options.cwd && !fs.existsSync(options.cwd) ? { ...options, cwd: undefined } : options;
  const result = runCommand(command, versionArgs, probeOptions);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * A value that identifies one incarnation of `pid`, so a recycled pid is never mistaken for the
 * process we launched. Call it only for a process known to be the right one (this one, or a child
 * just spawned). Returns null when the pid is gone. Compare markers with probeProcessIdentity: on
 * Windows the marker is a time, not a value that reads the same twice.
 */
export function getProcessStartMarker(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return isProcessAlive(pid) ? `${SEEN_MARKER}${Date.now()}` : null;
  }
  if (platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      // Fields after the parenthesized command name; starttime is field 22 overall.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[19] ? `linux:${fields[19]}` : null;
    } catch {
      return null;
    }
  }
  const started = readPsStartTime(pid, options, PS_ENV);
  return started ? `ps-utc:${started}` : null;
}

function readPsStartTime(pid, options, env) {
  const run = options.runCommandImpl ?? runCommand;
  const result = run("ps", ["-o", "lstart=", "-p", String(pid)], { shell: false, env: { ...process.env, ...env } });
  return !result.error && result.status === 0 ? result.stdout.trim() : "";
}

/** Output lines of a PowerShell query, or null when it failed or `options.deadline` (epoch ms) leaves no time for it. */
function queryPowerShell(script, options) {
  const timeout = Math.min(WINDOWS_QUERY_MS, (options.deadline ?? Infinity) - Date.now());
  if (timeout < WINDOWS_QUERY_MIN_MS) {
    return null;
  }
  const result = (options.runCommandImpl ?? runCommand)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    shell: false,
    timeout
  });
  return !result.error && result.status === 0 ? result.stdout.trim().split(/\r?\n/) : null;
}

/** Creation time (epoch ms) and command line of a live Windows process, or null when they cannot be read. */
function readWindowsProcess(pid, options = {}) {
  const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds(); $p.CommandLine }`;
  const [created, ...rest] = queryPowerShell(script, options) ?? [];
  return /^\d+$/.test(created ?? "") ? { createdMs: Number(created), commandLine: rest.join("\n").trim() || null } : null;
}

/** Command line of a live process, or null when it cannot be read on this platform. */
export function readProcessCommandLine(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ") || null;
    } catch {
      return null;
    }
  }
  if (platform === "win32") {
    return readWindowsProcess(pid, options)?.commandLine ?? null;
  }
  const result = (options.runCommandImpl ?? runCommand)("ps", ["-o", "command=", "-p", String(pid)], { shell: false });
  return (!result.error && result.status === 0 && result.stdout.trim()) || null;
}

/**
 * Identify a recorded process: "gone" (not running), "same" (verified to be the process we
 * recorded), "different" (the pid now belongs to another process), or "unknown" (alive, but
 * identity cannot be verified). Verification uses the start marker when one was recorded (on
 * Windows together with the command-line hint), and otherwise the hint alone.
 */
export function probeProcessIdentity(pid, marker, options = {}) {
  if (!isProcessAlive(pid)) {
    return "gone";
  }
  if ((options.platform ?? process.platform) === "linux" && isLinuxZombie(pid)) {
    // Exited, and only waiting for its parent to reap it.
    return "gone";
  }
  if (marker?.startsWith(CREATED_MARKER)) {
    const found = readWindowsProcess(pid, options);
    return !found ? "unknown" : marker === `${CREATED_MARKER}${found.createdMs}` ? "same" : "different";
  }
  if (marker?.startsWith(SEEN_MARKER)) {
    const found = readWindowsProcess(pid, options);
    if (!found) {
      return "unknown";
    }
    if (found.createdMs > Number(marker.slice(SEEN_MARKER.length)) + SEEN_SLACK_MS) {
      return "different";
    }
    return !options.commandHint || found.commandLine?.includes(options.commandHint) ? "same" : "unknown";
  }
  if (marker?.startsWith("ps:")) {
    // Recorded before 1.1.5, in the time zone and language of whoever recorded it. Equal text still
    // identifies the process; different text may only mean another time zone.
    return `ps:${readPsStartTime(pid, options, {})}` === marker ? "same" : "unknown";
  }
  if (marker) {
    const current = getProcessStartMarker(pid, options);
    if (current == null) {
      return "unknown";
    }
    return current === marker ? "same" : "different";
  }
  if (options.commandHint) {
    const commandLine = readProcessCommandLine(pid, options);
    if (commandLine == null) {
      return "unknown";
    }
    return commandLine.includes(options.commandHint) ? "same" : "different";
  }
  return "unknown";
}

/** True unless the recorded process is proven to be gone: "cannot tell" is not "has ended". */
export function mayStillRun(pid, marker, options = {}) {
  const identity = probeProcessIdentity(pid, marker, options);
  return identity === "same" || identity === "unknown";
}

function isLinuxZombie(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z";
  } catch {
    return false;
  }
}

/**
 * True when `pid` provably belongs to another process now. Cheap enough for a lock that is polled: on
 * Windows, where the check takes a PowerShell process, it says false (not known).
 */
export function isRecycledPid(pid, marker) {
  return Boolean(marker) && !marker.startsWith(SEEN_MARKER) && probeProcessIdentity(pid, marker) === "different";
}

/** Kill-safety check: true only when the process is verified to be the one we recorded. */
export function isSameProcess(pid, marker, options = {}) {
  return probeProcessIdentity(pid, marker, options) === "same";
}

/**
 * What a partial taskkill left behind. Its messages are localized, but they name every process by
 * pid, so each number in them is looked up. A number is only a hint, never a process to signal:
 * the result is marked `watchOnly`. Null when the output names no process at all.
 */
function survivorsOfTaskkill(result, options) {
  const named = `${result.stderr}\n${result.stdout}`.match(/\d+/g);
  if (!named) {
    return null;
  }
  const alive = options.isAliveImpl ?? isProcessAlive;
  return [...new Set(named.map(Number))].filter((pid) => alive(pid)).map((pid) => ({ pid, marker: `${SEEN_MARKER}${Date.now()}`, watchOnly: true }));
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

/**
 * Ask a process, and with `tree` (the default) everything under it, to stop. The caller has verified
 * that `pid` is the right process. `partial` means the process itself is gone but taskkill could not
 * stop all of its tree.
 */
export function terminateProcessTree(pid, options = {}) {
  if (!Number.isFinite(pid)) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);
  const tree = options.tree ?? true;

  if (platform === "win32") {
    // Never through a shell: under Claude Code, SHELL names Git Bash, which rewrites "/PID" into a
    // path, so taskkill failed and the process survived (upstream #525).
    const result = runCommandImpl(resolveTaskkill(options.env ?? process.env), [...(tree ? ["/T"] : []), "/F", "/PID", String(pid)], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      timeout: Math.max(WINDOWS_QUERY_MIN_MS, Math.min(TASKKILL_MS, (options.deadline ?? Infinity) - Date.now()))
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    // One message per process: a child that is already gone must not hide another that was refused.
    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    const othersLeft = !result.error && survivorsOfTaskkill(result, options)?.some((entry) => entry.pid !== pid);
    if (!result.error && !othersLeft && (result.status === TASKKILL_NOT_FOUND || looksLikeMissingProcessMessage(combinedOutput))) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }
    if (!result.error && !(options.isAliveImpl ?? isProcessAlive)(pid)) {
      return { attempted: true, delivered: true, partial: tree, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  // Its process group first. A foreground command leads no group of its own (ESRCH for the group says
  // nothing about the process, upstream #786), so then the process itself.
  for (const [target, method] of hasOwnGroup(pid, tree) ? [[-pid, "process-group"], [pid, "process"]] : [[pid, "process"]]) {
    try {
      killImpl(target, "SIGTERM");
      return { attempted: true, delivered: true, method };
    } catch (error) {
      if (target === pid) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method };
        }
        throw error;
      }
    }
  }
}

/** In a container a command can be pid 1, and kill(-1) means every process there is, not a group. */
function hasOwnGroup(pid, tree) {
  return tree && pid > 1;
}

function resolveTaskkill(env) {
  const systemRoot = env?.SystemRoot ?? env?.SYSTEMROOT ?? null;
  return systemRoot ? path.win32.join(systemRoot, "System32", "taskkill.exe") : "taskkill.exe";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntilGone(pid, marker, timeoutMs, options) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  // Identity was verified before signalling; while waiting, a start-marker check is cheap, but on
  // Windows every check is a PowerShell process, so there only liveness is polled.
  const cheapMarker = marker?.startsWith(SEEN_MARKER) || marker?.startsWith(CREATED_MARKER) ? null : marker;
  const probeOptions = cheapMarker ? options : { ...options, commandHint: null };
  for (;;) {
    const identity = probeProcessIdentity(pid, cheapMarker, probeOptions);
    if (identity === "gone" || identity === "different") {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(STOP_POLL_MS);
  }
}

function forceKillTree(pid, killImpl, tree = true) {
  for (const target of hasOwnGroup(pid, tree) ? [-pid, pid] : [pid]) {
    try {
      killImpl(target, "SIGKILL");
      return;
    } catch {
      // Not a process group leader (or already gone); try the process itself.
    }
  }
}

/**
 * Stop a recorded process tree and wait until it is gone: SIGTERM to its process group (taskkill
 * /T /F on Windows), then SIGKILL after `graceMs`. Only a process verified to be the recorded
 * incarnation is ever signalled (fail closed). `stopped` is true only once that process is provably
 * gone, and with it every process that was under it when the stop began; a failed, refused or
 * unverifiable stop says so instead of pretending. With the reason "children-running", `processes`
 * lists what is left, or is null when that is not known.
 * `waitFirstMs` first gives a process that was asked to exit a chance to do so on its own.
 * `tree: false` stops the process alone: a foreground command may have started the shared broker,
 * which other sessions use.
 */
export async function stopRecordedProcessTree(pid, marker, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { stopped: true, reason: "no-pid" };
  }
  if (options.waitFirstMs > 0 && (await waitUntilGone(pid, marker, options.waitFirstMs, options))) {
    return { stopped: true, reason: "exited" };
  }
  const identity = probeProcessIdentity(pid, marker, options);
  if (identity === "gone" || identity === "different") {
    return { stopped: true, reason: identity === "gone" ? "not-running" : "pid-reused" };
  }
  if (identity === "unknown") {
    return { stopped: false, reason: "identity-unknown" };
  }
  const tree = options.tree ?? true;
  // Listed while they can still be found: once their parent is gone they belong to init.
  const windows = (options.platform ?? process.platform) === "win32";
  // taskkill /T finds the tree itself, and names what it could not stop.
  const descendants = tree && !windows ? (listDescendantProcesses(pid, options) ?? []) : [];
  const finish = async (outcome) => {
    const { left } = await stopListedProcesses(descendants, { ...options, graceMs: options.descendantGraceMs ?? STOP_KILL_WAIT_MS });
    return left.length > 0 ? { stopped: false, reason: "children-running", processes: left } : { stopped: true, ...outcome };
  };
  let sent;
  try {
    sent = terminateProcessTree(pid, options);
  } catch (error) {
    if (await waitUntilGone(pid, marker, 0, options)) {
      return finish({ reason: "exited" });
    }
    return { stopped: false, reason: "kill-failed", error: error instanceof Error ? error.message : String(error) };
  }
  if (sent.partial) {
    const processes = survivorsOfTaskkill(sent.result, options);
    // Children that ended together with their parent are reported as failures too.
    return processes?.length === 0
      ? { stopped: true, method: sent.method }
      : { stopped: false, reason: "children-running", processes, error: formatCommandFailure(sent.result) };
  }
  if (await waitUntilGone(pid, marker, options.graceMs ?? STOP_GRACE_MS, options)) {
    return finish({ method: sent.method, ...(windows && tree && sent.delivered ? { wholeTree: true } : {}) });
  }
  if (!windows && probeProcessIdentity(pid, marker, options) === "same") {
    forceKillTree(pid, options.killImpl ?? process.kill.bind(process), tree);
    if (await waitUntilGone(pid, marker, options.killWaitMs ?? STOP_KILL_WAIT_MS, options)) {
      return finish({ method: "SIGKILL" });
    }
  }
  return { stopped: false, reason: "still-running" };
}

/**
 * Every live descendant of `pid` (its children, their children, and so on), each with a start
 * marker so it can be signalled later without hitting a recycled pid. Descendants without a marker
 * are left out (fail closed). Null when the process table cannot be read: then there may be some.
 */
export function listDescendantProcesses(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return [];
  }
  const table = readProcessTable(options.platform ?? process.platform, options);
  if (!table) {
    return null;
  }
  const created = new Map();
  const children = new Map();
  for (const entry of table) {
    created.set(entry.pid, entry.createdMs);
    if (!children.has(entry.ppid)) {
      children.set(entry.ppid, []);
    }
    children.get(entry.ppid).push(entry);
  }
  const found = [];
  const seen = new Set([pid]);
  const queue = [pid];
  while (queue.length > 0) {
    for (const entry of children.get(queue.shift()) ?? []) {
      // Windows keeps the parent's pid after the parent is gone, and a pid is used again: a process
      // older than its "parent" is not its child.
      if (seen.has(entry.pid) || entry.createdMs < created.get(entry.ppid)) {
        continue;
      }
      seen.add(entry.pid);
      queue.push(entry.pid);
      if (entry.marker) {
        found.push({ pid: entry.pid, marker: entry.marker });
      }
    }
  }
  return found;
}

/** @returns {Array<{ pid: number, ppid: number, marker: string | null, createdMs?: number }> | null} */
function readProcessTable(platform, options = {}) {
  if (platform === "linux") {
    let names;
    try {
      names = fs.readdirSync("/proc");
    } catch {
      return null;
    }
    const table = [];
    for (const name of names) {
      if (!/^\d+$/.test(name)) {
        continue;
      }
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
        // Fields after the parenthesized command name: state, ppid, ...; starttime is the 20th.
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        table.push({ pid: Number(name), ppid: Number(fields[1]), marker: fields[19] ? `linux:${fields[19]}` : null });
      } catch {
        // Exited while the table was read.
      }
    }
    return table;
  }
  const table = [];
  if (platform === "win32") {
    const lines = queryPowerShell(
      'Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }',
      options
    );
    for (const line of lines ?? []) {
      const match = /^\s*(\d+) (\d+) (\d+)\s*$/.exec(line);
      if (match) {
        table.push({ pid: Number(match[1]), ppid: Number(match[2]), createdMs: Number(match[3]), marker: `${CREATED_MARKER}${match[3]}` });
      }
    }
    // There are always processes: an empty table is an answer that could not be read.
    return table.length > 0 ? table : null;
  }
  // One call for the whole table, start times included: a `ps` per process would block for long
  // with many MCP servers. The start time is the same text `ps -o lstart= -p <pid>` prints.
  const result = (options.runCommandImpl ?? runCommand)("ps", ["-A", "-o", "pid=,ppid=,lstart="], { shell: false, env: { ...process.env, ...PS_ENV } });
  if (result.status !== 0) {
    return null;
  }
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (match) {
      table.push({ pid: Number(match[1]), ppid: Number(match[2]), marker: `ps-utc:${match[3]}` });
    }
  }
  return table;
}

/**
 * Stop processes listed by listDescendantProcesses: SIGTERM to each one still verified to be the
 * listed incarnation, then SIGKILL to any of those still running after `graceMs`. Bounded and best
 * effort; a process whose identity cannot be verified any more is never signalled. `left` lists the
 * ones that are not proven to be gone at the end.
 */
export async function stopListedProcesses(listed, options = {}) {
  const killImpl = options.killImpl ?? process.kill.bind(process);
  const signalVerified = (entries, signal) =>
    entries.filter(({ pid, marker, watchOnly }) => {
      if (watchOnly || !isSameProcess(pid, marker, options)) {
        return false;
      }
      try {
        killImpl(pid, signal);
        return true;
      } catch {
        return false; // Already gone, or not ours to signal.
      }
    });
  const stillThere = () => listed.filter(({ pid, marker }) => mayStillRun(pid, marker, options));
  const terminated = signalVerified(listed, "SIGTERM");
  if (terminated.length === 0) {
    return { terminated: 0, killed: 0, left: stillThere(), timedOut: false };
  }
  // Identity was verified before signalling; while waiting, liveness is enough (and cheap
  // everywhere), and the SIGKILL below verifies identity again.
  const livenessOptions = { ...options, commandHint: null };
  const deadline = Date.now() + (options.graceMs ?? STOP_KILL_WAIT_MS);
  while (Date.now() < deadline && terminated.some(({ pid }) => probeProcessIdentity(pid, null, livenessOptions) !== "gone")) {
    await sleep(STOP_POLL_MS);
  }
  const killed = signalVerified(terminated, "SIGKILL").length;
  const killDeadline = Date.now() + (killed > 0 ? STOP_KILL_WAIT_MS : 0);
  while (stillThere().length > 0 && Date.now() < killDeadline) {
    await sleep(STOP_POLL_MS);
  }
  const left = stillThere();
  // One that took the signal and is still there was waited for; one that refused it was not.
  return { terminated: terminated.length, killed, left, timedOut: left.some((entry) => terminated.includes(entry)) };
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child, timeoutMs) {
  if (hasExited(child)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(hasExited(child));
    }, Math.max(0, timeoutMs));
    child.once("exit", onExit);
  });
}

/**
 * Stop a child this process spawned, with its process group, and wait for its exit event. No
 * identity check is needed: a child that has not been reaped yet cannot have had its pid reused.
 * After its exit nothing is signalled any more, for the same reason.
 */
export async function stopChildProcessTree(child, options = {}) {
  if (!Number.isInteger(child?.pid) || hasExited(child)) {
    return { stopped: true, reason: "not-running" };
  }
  let method;
  try {
    method = terminateProcessTree(child.pid, options).method;
  } catch (error) {
    if (await waitForChildExit(child, 0)) {
      return { stopped: true, reason: "exited" };
    }
    return { stopped: false, reason: "kill-failed", error: error instanceof Error ? error.message : String(error) };
  }
  if (await waitForChildExit(child, options.graceMs ?? STOP_GRACE_MS)) {
    return { stopped: true, method };
  }
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && !hasExited(child)) {
    forceKillTree(child.pid, options.killImpl ?? process.kill.bind(process));
    if (await waitForChildExit(child, options.killWaitMs ?? STOP_KILL_WAIT_MS)) {
      return { stopped: true, method: "SIGKILL" };
    }
  }
  return { stopped: false, reason: "still-running" };
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
