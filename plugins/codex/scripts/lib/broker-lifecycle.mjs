// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { withFileLockAsync } from "./locking.mjs";
import { getProcessStartMarker, probeProcessIdentity, stopChildProcessTree } from "./process.mjs";
import { resolveStateDir, resolveStateRootDir } from "./state.mjs";
import { SESSION_ID_ENV } from "./tracked-jobs.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";
const BROKER_LOCK_FILE = "broker.lock";
const BROKER_USES_DIR = "broker-uses";
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// A healthy broker serving a turn can be slow to accept a probe connection; this is generous on
// purpose, and a miss only ever means "use a private app-server this time", never "kill it".
const EXISTING_BROKER_PROBE_MS = 3000;
const NEW_BROKER_READY_MS = 8000;
const SHUTDOWN_ANSWER_MS = 1500;
const BROKER_COMMAND_HINT = "app-server-broker.mjs";

export function createBrokerSessionDir(prefix = "cxc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ready = await new Promise((resolve) => {
      const socket = connectToEndpoint(endpoint);
      socket.on("connect", () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (ready) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * Ask the broker to exit. With `ifIdle`, a broker still serving other clients declines; the result
 * says whether it shut down (true when it is unreachable, since there is nothing left to stop).
 */
export async function sendBrokerShutdown(endpoint, options = {}) {
  return new Promise((resolve) => {
    let answered = false;
    let buffer = "";
    const socket = connectToEndpoint(endpoint);
    // Connected but unanswered: the broker is alive and slow, so treat it as declining. Callers
    // (SessionEnd, with 5 s in all) then leave it alone instead of waiting or killing it.
    const timer = setTimeout(() => {
      if (!answered) {
        answered = true;
        socket.destroy();
        resolve({ shutdown: false, timedOut: true });
      }
    }, options.timeoutMs ?? SHUTDOWN_ANSWER_MS);
    socket.on("close", () => clearTimeout(timer));
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: options.ifIdle ? { ifIdle: true } : {} })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (!buffer.includes("\n") || answered) {
        return;
      }
      answered = true;
      let shutdown = true;
      try {
        shutdown = JSON.parse(buffer.slice(0, buffer.indexOf("\n")))?.result?.shutdown !== false;
      } catch {
        // An unparseable answer comes from an older broker, which always shuts down.
      }
      socket.end();
      resolve({ shutdown });
    });
    socket.on("error", () => resolve({ shutdown: true, unreachable: true }));
    // Closing without an answer means the broker is already gone (resolve is a no-op once answered).
    socket.on("close", () => resolve({ shutdown: true }));
  });
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, stateFile = null, env = process.env }) {
  const logFd = fs.openSync(logFile, "a");
  // The broker removes its own broker.json record (`--state-file`) when it exits.
  const args = [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile, ...(stateFile ? ["--state-file", stateFile] : [])];
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd]
  });
  child.unref();
  fs.closeSync(logFd);
  return child;
}

export function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  return loadBrokerSessionFile(resolveBrokerStateFile(cwd));
}

/** A broker record read from its file (see resolveBrokerStateFile), or null. */
export function loadBrokerSessionFile(stateFile) {
  if (!fs.existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session) {
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(resolveBrokerStateFile(cwd), `${JSON.stringify(session, null, 2)}\n`, "utf8");
}

/**
 * Remove the workspace's broker record. With `endpoint`, only a record of that broker is removed, so
 * a caller never deletes the record of a newer broker that replaced the one it stopped.
 */
export function clearBrokerSession(cwd, options = {}) {
  clearBrokerSessionFile(resolveBrokerStateFile(cwd), options);
}

export function clearBrokerSessionFile(stateFile, options = {}) {
  if (options.endpoint && loadBrokerSessionFile(stateFile)?.endpoint !== options.endpoint) {
    return;
  }
  // The broker removes its own record when it exits, so the file may vanish concurrently.
  fs.rmSync(stateFile, { force: true });
}

async function isBrokerEndpointReady(endpoint, timeoutMs) {
  if (!endpoint) {
    return false;
  }
  try {
    return await waitForBrokerEndpoint(endpoint, timeoutMs);
  } catch {
    return false;
  }
}

/**
 * Command-line text that names this broker and no other: its endpoint. Every broker runs the same
 * script, so the script name alone would also match another workspace's broker that got the pid.
 */
export function brokerCommandHint(session) {
  return session?.endpoint ?? BROKER_COMMAND_HINT;
}

/** "same", "different", "gone" or "unknown" (see probeProcessIdentity) for a recorded broker. */
export function brokerIdentity(session) {
  if (!Number.isInteger(session?.pid)) {
    return "gone";
  }
  return probeProcessIdentity(session.pid, session.pidMarker ?? null, { commandHint: brokerCommandHint(session) });
}

/**
 * Return a usable shared broker for this workspace, starting one when needed, or null when the
 * caller should use a private app-server. Acquisition is serialized so concurrent callers share one
 * broker. A broker whose process is alive is never torn down because it answered a probe slowly;
 * its metadata is removed only once the process is provably gone.
 */
export async function ensureBrokerSession(cwd, options = {}) {
  const lockPath = path.join(resolveStateDir(cwd), BROKER_LOCK_FILE);
  const session = await withFileLockAsync(lockPath, () => acquireBrokerSession(cwd, options), {
    timeoutMs: options.lockTimeoutMs ?? 10000,
    onTimeout: () => null
  });
  if (session) {
    recordBrokerUse(cwd, options.claudeSessionId ?? process.env[SESSION_ID_ENV]);
  }
  return session;
}

function resolveBrokerUsesDir(claudeSessionId) {
  const id = String(claudeSessionId ?? "");
  return SAFE_SESSION_ID.test(id) ? path.join(resolveStateRootDir(), BROKER_USES_DIR, id) : null;
}

/**
 * Note that a Claude session used this workspace's broker, so the session's SessionEnd finds the
 * broker even when the session ends in another directory (a worktree, a second repository), or
 * after the workspace itself was deleted (upstream #543, #380). One empty file per workspace,
 * named after its state dir, so concurrent commands never race on a shared list. Best effort:
 * without the note, an idle broker still exits on its own after its idle timeout.
 */
export function recordBrokerUse(cwd, claudeSessionId) {
  const dir = resolveBrokerUsesDir(claudeSessionId);
  if (!dir) {
    return;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, path.basename(resolveStateDir(cwd))), "", "utf8");
    // Rewriting an existing note does not touch the directory, and pruning goes by its time.
    const now = new Date();
    fs.utimesSync(dir, now, now);
  } catch {
    // See above: the idle timeout still applies.
  }
}

/** The broker record files of every workspace whose broker this Claude session used. */
export function listBrokerUseStateFiles(claudeSessionId) {
  const dir = resolveBrokerUsesDir(claudeSessionId);
  if (!dir) {
    return [];
  }
  try {
    return fs.readdirSync(dir).map((name) => path.join(resolveStateRootDir(), name, BROKER_STATE_FILE));
  } catch {
    return [];
  }
}

export function clearBrokerUses(claudeSessionId) {
  const dir = resolveBrokerUsesDir(claudeSessionId);
  try {
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Left for pruning.
  }
}

/** Remove the notes of sessions that ended without a SessionEnd (a crash), once they are old. */
export function pruneBrokerUses({ olderThanMs = 7 * 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const root = path.join(resolveStateRootDir(), BROKER_USES_DIR);
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (now - fs.statSync(dir).mtimeMs > olderThanMs) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // Removed concurrently.
    }
  }
}

async function acquireBrokerSession(cwd, options) {
  const existing = loadBrokerSession(cwd);
  if (existing) {
    if (await isBrokerEndpointReady(existing.endpoint, options.probeTimeoutMs ?? EXISTING_BROKER_PROBE_MS)) {
      return existing;
    }
    const identity = brokerIdentity(existing);
    if (identity === "same" || identity === "unknown") {
      // Alive but not answering in time (busy, or wedged): leave it and its turn alone.
      return null;
    }
    await teardownBrokerSession({
      endpoint: existing.endpoint ?? null,
      pidFile: existing.pidFile ?? null,
      logFile: existing.logFile ?? null,
      sessionDir: existing.sessionDir ?? null,
      pid: null
    });
    clearBrokerSession(cwd);
  }

  const sessionDir = createBrokerSessionDir();
  const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
  const endpoint = endpointFactory(sessionDir, options.platform);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const scriptPath =
    options.scriptPath ??
    fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));

  const child = spawnBrokerProcess({
    scriptPath,
    cwd,
    endpoint,
    pidFile,
    logFile,
    stateFile: resolveBrokerStateFile(cwd),
    env: options.env ?? process.env
  });
  const pid = child.pid ?? null;
  const pidMarker = getProcessStartMarker(pid);
  const session = {
    endpoint,
    pidFile,
    logFile,
    sessionDir,
    pid,
    pidMarker
  };

  const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? NEW_BROKER_READY_MS);
  if (!ready) {
    // We spawned this process moments ago and have not reaped it, so stopping it, with its process
    // group (its app-server), is safe; the stop waits for its exit and escalates to SIGKILL (#753).
    const stopBroker = options.stopBroker ?? ((spawned) => stopChildProcessTree(spawned, { graceMs: options.stopGraceMs }));
    const { removed } = await teardownBrokerSession({ ...session, stop: () => stopBroker(child) });
    if (!removed) {
      // It could not be stopped. Record it instead of forgetting it: the next caller uses it if it
      // became ready after all, and SessionEnd stops it.
      saveBrokerSession(cwd, session);
    }
    return null;
  }

  saveBrokerSession(cwd, session);
  return session;
}

/**
 * Stop a broker (when `stop` is given) and remove its files. The files are its only handle, so they
 * are removed only once the broker is known to be gone: a failed or unverifiable stop keeps them,
 * and the result says so (`removed: false`, with the stop's reason).
 */
export async function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null, pid = null, stop = null }) {
  if (Number.isFinite(pid) && stop) {
    let outcome;
    try {
      outcome = await stop(pid);
    } catch (error) {
      outcome = { stopped: false, reason: "stop-failed", error: error instanceof Error ? error.message : String(error) };
    }
    if (!outcome?.stopped) {
      return { removed: false, ...outcome };
    }
  }

  for (const file of [pidFile, logFile]) {
    if (file) {
      fs.rmSync(file, { force: true });
    }
  }

  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix" && fs.existsSync(target.path)) {
        fs.unlinkSync(target.path);
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try {
      fs.rmdirSync(resolvedSessionDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
  return { removed: true };
}
