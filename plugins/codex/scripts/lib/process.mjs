// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

// Stopping a process tree: SIGTERM (taskkill /T /F on Windows), then SIGKILL after the grace period.
const STOP_GRACE_MS = 2000;
const STOP_KILL_WAIT_MS = 1000;
const STOP_POLL_MS = 50;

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
 * process we launched. Returns null where no cheap marker exists (Windows) or the pid is gone.
 */
export function getProcessStartMarker(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return null;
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
  const result = runCommand("ps", ["-o", "lstart=", "-p", String(pid)], { shell: false });
  const started = result.status === 0 ? result.stdout.trim() : "";
  return started ? `ps:${started}` : null;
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
  const result =
    platform === "win32"
      ? runCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { shell: false })
      : runCommand("ps", ["-o", "command=", "-p", String(pid)], { shell: false });
  const text = result.status === 0 ? result.stdout.trim() : "";
  return text || null;
}

/**
 * Identify a recorded process: "gone" (not running), "same" (verified to be the process we
 * recorded), "different" (the pid now belongs to another process), or "unknown" (alive, but
 * identity cannot be verified). Verification uses the start marker when one was recorded and
 * otherwise a command-line hint (for platforms without markers, such as Windows).
 */
export function probeProcessIdentity(pid, marker, options = {}) {
  if (!isProcessAlive(pid)) {
    return "gone";
  }
  if ((options.platform ?? process.platform) === "linux" && isLinuxZombie(pid)) {
    // Exited, and only waiting for its parent to reap it.
    return "gone";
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

function isLinuxZombie(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z";
  } catch {
    return false;
  }
}

/** Kill-safety check: true only when the process is verified to be the one we recorded. */
export function isSameProcess(pid, marker, options = {}) {
  return probeProcessIdentity(pid, marker, options) === "same";
}

/** Terminate a process tree only when it is verified to be the incarnation we recorded (fail closed). */
export function terminateRecordedProcessTree(pid, marker, options = {}) {
  if (!Number.isFinite(pid)) {
    return { attempted: false, delivered: false, method: null, reason: "no-pid" };
  }
  const identity = probeProcessIdentity(pid, marker, options);
  if (identity !== "same") {
    return { attempted: false, delivered: false, method: null, reason: identity === "gone" ? "not-running" : `identity-${identity}` };
  }
  return terminateProcessTree(pid, options);
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isFinite(pid)) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    // Never through a shell: under Claude Code, SHELL names Git Bash, which rewrites "/PID" into a
    // path, so taskkill failed and the process survived (upstream #525).
    const result = runCommandImpl(resolveTaskkill(options.env ?? process.env), ["/T", "/F", "/PID", String(pid)], {
      cwd: options.cwd,
      env: options.env,
      shell: false
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    if (!result.error && looksLikeMissingProcessMessage(combinedOutput)) {
      return { attempted: true, delivered: false, method: "taskkill", result };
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

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try {
        killImpl(pid, "SIGTERM");
        return { attempted: true, delivered: true, method: "process" };
      } catch (innerError) {
        if (innerError?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "process" };
        }
        throw innerError;
      }
    }

    return { attempted: true, delivered: false, method: "process-group" };
  }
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
  // Identity was verified before signalling; while waiting, a marker check is cheap, but a
  // command-line probe (Windows: a PowerShell process per poll) is not, so poll liveness only.
  const probeOptions = marker ? options : { ...options, commandHint: null };
  for (;;) {
    const identity = probeProcessIdentity(pid, marker, probeOptions);
    if (identity === "gone" || identity === "different") {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(STOP_POLL_MS);
  }
}

function forceKillTree(pid, killImpl) {
  for (const target of [-pid, pid]) {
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
 * gone; a failed, refused or unverifiable stop says so instead of pretending.
 * `waitFirstMs` first gives a process that was asked to exit a chance to do so on its own.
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
  let method;
  try {
    method = terminateProcessTree(pid, options).method;
  } catch (error) {
    if (await waitUntilGone(pid, marker, 0, options)) {
      return { stopped: true, reason: "exited" };
    }
    return { stopped: false, reason: "kill-failed", error: error instanceof Error ? error.message : String(error) };
  }
  if (await waitUntilGone(pid, marker, options.graceMs ?? STOP_GRACE_MS, options)) {
    return { stopped: true, method };
  }
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && probeProcessIdentity(pid, marker, options) === "same") {
    forceKillTree(pid, options.killImpl ?? process.kill.bind(process));
    if (await waitUntilGone(pid, marker, options.killWaitMs ?? STOP_KILL_WAIT_MS, options)) {
      return { stopped: true, method: "SIGKILL" };
    }
  }
  return { stopped: false, reason: "still-running" };
}

/**
 * Every live descendant of `pid` (its children, their children, and so on), each with a start
 * marker so it can be signalled later without hitting a recycled pid. Descendants without a marker
 * are left out (fail closed). Unix only: on Windows `taskkill /T` already stops a whole tree, so
 * the list is empty there. Best effort: a process table that cannot be read gives an empty list.
 */
export function listDescendantProcesses(pid, options = {}) {
  const platform = options.platform ?? process.platform;
  if (!Number.isInteger(pid) || pid <= 0 || platform === "win32") {
    return [];
  }
  const table = readProcessTable(platform, options);
  const children = new Map();
  for (const entry of table) {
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
      if (seen.has(entry.pid)) {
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

function readProcessTable(platform, options = {}) {
  if (platform === "linux") {
    let names;
    try {
      names = fs.readdirSync("/proc");
    } catch {
      return [];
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
  // One call for the whole table, start times included: a `ps` per process would block for long
  // with many MCP servers. The start time is the same text `ps -o lstart= -p <pid>` prints.
  const result = (options.runCommandImpl ?? runCommand)("ps", ["-A", "-o", "pid=,ppid=,lstart="], { shell: false });
  if (result.status !== 0) {
    return [];
  }
  const table = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (match) {
      table.push({ pid: Number(match[1]), ppid: Number(match[2]), marker: `ps:${match[3]}` });
    }
  }
  return table;
}

/**
 * Stop processes listed by listDescendantProcesses: SIGTERM to each one still verified to be the
 * listed incarnation, then SIGKILL to any of those still running after `graceMs`. Bounded and best
 * effort; a process whose identity cannot be verified any more is never signalled.
 */
export async function stopListedProcesses(listed, options = {}) {
  const killImpl = options.killImpl ?? process.kill.bind(process);
  const signalVerified = (entries, signal) =>
    entries.filter(({ pid, marker }) => {
      if (!isSameProcess(pid, marker, options)) {
        return false;
      }
      try {
        killImpl(pid, signal);
        return true;
      } catch {
        return false; // Already gone, or not ours to signal.
      }
    });
  const terminated = signalVerified(listed, "SIGTERM");
  if (terminated.length === 0) {
    return { terminated: 0, killed: 0 };
  }
  // Identity was verified before signalling; while waiting, liveness is enough (and cheap
  // everywhere), and the SIGKILL below verifies identity again.
  const livenessOptions = { ...options, commandHint: null };
  const deadline = Date.now() + (options.graceMs ?? STOP_KILL_WAIT_MS);
  while (Date.now() < deadline && terminated.some(({ pid }) => probeProcessIdentity(pid, null, livenessOptions) !== "gone")) {
    await sleep(STOP_POLL_MS);
  }
  return { terminated: terminated.length, killed: signalVerified(terminated, "SIGKILL").length };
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
