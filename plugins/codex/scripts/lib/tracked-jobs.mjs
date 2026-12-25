// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import { spawn } from "node:child_process";
import fs from "node:fs";
import process from "node:process";

import { getProcessStartMarker, isProcessAlive, mayStillRun, probeProcessIdentity } from "./process.mjs";
import {
  ACTIVE_JOB_STATUSES,
  listJobs,
  readJobFile,
  resolveJobArtifactPath,
  resolveJobFile,
  resolveJobLogFile,
  updateJobFile,
  upsertJob,
  withStateLock,
  writeJobFile
} from "./state.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const HEARTBEAT_INTERVAL_MS = 15000;
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);
// A queued job with no worker pid after this long means the launch never completed.
export const LAUNCH_GRACE_MS = 60000;

/** Command-line fragment that identifies a worker where start markers are unavailable. */
export function workerCommandHint(jobId) {
  return `--job-id ${jobId}`;
}

function currentProcessCommandHint(jobId) {
  return process.argv.includes("--job-id") ? workerCommandHint(jobId) : "codex-companion.mjs";
}

/** The index holds lightweight metadata only; prompts and results stay in the job file. */
function indexRecord(record) {
  const { request: _request, result: _result, rendered: _rendered, ...rest } = record;
  return rest;
}

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd(),
      appServer: value.appServer ?? null
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null,
    appServer: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, "utf8");
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, "utf8");
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", "utf8");
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    if (normalized.appServer) {
      patch.appServerPid = normalized.appServer.pid;
      patch.appServerMarker = normalized.appServer.marker;
      changed = true;
    }

    if (!changed) {
      return;
    }

    withStateLock(workspaceRoot, () => {
      upsertJob(workspaceRoot, patch);
      updateJobFile(workspaceRoot, jobId, (storedJob) => (storedJob ? { ...storedJob, ...patch } : null));
    });
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
    onEvent?.(event);
  };
}

function readStoredJobOrNull(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

/** Touch a per-job heartbeat file so status can tell a quiet worker from a wedged one. */
export function startJobHeartbeat(workspaceRoot, jobId, intervalMs = HEARTBEAT_INTERVAL_MS) {
  const heartbeatFile = resolveJobArtifactPath(workspaceRoot, jobId, ".hb");
  const beat = () => {
    try {
      fs.writeFileSync(heartbeatFile, `${nowIso()}\n`, "utf8");
    } catch {
      // Heartbeats are advisory.
    }
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function readJobHeartbeatAgeMs(workspaceRoot, jobId) {
  try {
    return Math.max(0, Date.now() - fs.statSync(resolveJobArtifactPath(workspaceRoot, jobId, ".hb")).mtimeMs);
  } catch {
    return null;
  }
}

/** Persist a queued job (no worker yet). Call inside withStateLock to bind it atomically. */
export function writeQueuedJob({ job, request, logFile }) {
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: null,
    pidMarker: null,
    pidCommandHint: workerCommandHint(job.id),
    control: true,
    logFile,
    request
  };
  withStateLock(job.workspaceRoot, () => {
    writeJobFile(job.workspaceRoot, job.id, queuedRecord);
    upsertJob(job.workspaceRoot, indexRecord(queuedRecord));
  });
  appendLogLine(logFile, "Queued for background execution.");
  return queuedRecord;
}

/**
 * Launch `task-worker` for an already-queued job as a detached process that outlives this
 * command and the Claude session (it talks to its own app-server, not the session broker).
 */
export function spawnDetachedWorker({ scriptPath, cwd, job }) {
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", job.id], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  const pid = child.pid ?? null;
  const pidMarker = getProcessStartMarker(pid);
  withStateLock(job.workspaceRoot, () => {
    // The worker may already have recorded itself as running; never regress that record.
    updateJobFile(job.workspaceRoot, job.id, (stored) =>
      stored && stored.status === "queued" && stored.pid == null ? { ...stored, pid, pidMarker } : null
    );
    const stored = readStoredJobOrNull(job.workspaceRoot, job.id);
    if (stored?.status === "queued") {
      upsertJob(job.workspaceRoot, { id: job.id, pid, pidMarker });
    }
  });
  return child;
}

export function enqueueDetachedJob({ scriptPath, cwd, job, request, logFile }) {
  const queued = writeQueuedJob({ job, request, logFile });
  spawnDetachedWorker({ scriptPath, cwd, job });
  return queued;
}

/** What every finished job's record has in common: nothing of it runs any more. */
export function finishedJobFields(status) {
  return {
    status,
    phase: status === "completed" ? "done" : status,
    pid: null,
    appServerPid: null,
    appServerMarker: null,
    cancelProblem: null,
    completedAt: nowIso()
  };
}

/** The status of a job that ended by itself: a cancel that was asked for explains a failure. */
function endStatus(stored, status) {
  return stored?.status === "cancelled" || (stored?.cancelRequestedAt && status === "failed") ? "cancelled" : status;
}

/**
 * The fields of a job that ended by itself. If a cancel of it was cut short, what that cancel had listed
 * is still unchecked: the job is not called cancelled then, and the request stays open.
 */
function ownEndFields(stored, status) {
  const ended = endStatus(stored, status);
  const problem = stored?.cancelProblem;
  if (ended === "cancelled" && stored.failureKind === "cancel-unconfirmed" && !problem) {
    // Closed without proof (`--close-record`, or a cancel that had nothing left to check), and its worker
    // was still there after all. That worker's end proves nothing about what it had started.
    return { ...finishedJobFields("failed"), failureKind: stored.failureKind, errorMessage: stored.errorMessage };
  }
  if (ended === "cancelled" && !cancelUnderWay(stored) && (problem?.processes?.length > 0 || problem?.unlisted?.length > 0)) {
    return {
      ...finishedJobFields("failed"),
      cancelling: null,
      cancelProblem: problem,
      failureKind: "cancel-unconfirmed",
      errorMessage: `Its command has ended, but the cancel is not confirmed: ${problem.detail}. /codex:cancel ${stored.id} checks again.`
    };
  }
  return finishedJobFields(ended);
}

export async function runTrackedJob(job, runner, options = {}) {
  const runningRecord = {
    ...job,
    status: "running",
    startedAt: nowIso(),
    phase: "starting",
    pid: process.pid,
    pidMarker: getProcessStartMarker(process.pid),
    pidCommandHint: currentProcessCommandHint(job.id),
    logFile: options.logFile ?? job.logFile ?? null
  };
  withStateLock(job.workspaceRoot, () => {
    // Cancelled while it was queued: the cancel already said so, and it must stay true.
    if (TERMINAL_JOB_STATUSES.has(readStoredJobOrNull(job.workspaceRoot, job.id)?.status)) {
      throw new Error(`Job ${job.id} ended before its worker started; not running it.`);
    }
    writeJobFile(job.workspaceRoot, job.id, runningRecord);
    upsertJob(job.workspaceRoot, indexRecord(runningRecord));
  });

  try {
    const execution = await runner();
    const completionStatus = execution.exitStatus === 0 ? "completed" : "failed";
    withStateLock(job.workspaceRoot, () => {
      const stored = readStoredJobOrNull(job.workspaceRoot, job.id);
      // A cancel that already landed wins over a late completion write.
      const finished = ownEndFields(stored, execution.statusOverride ?? completionStatus);
      const base = { ...runningRecord, ...(stored ?? {}) };
      // A result clears what an earlier look at the job had to say about it.
      const reason = finished.status === "completed" ? null : base.errorMessage ?? null;
      const errorMessage = finished.errorMessage ?? (finished.status === "failed" ? execution.errorMessage ?? reason : reason);
      const failureKind = finished.failureKind ?? execution.failureKind ?? null;
      writeJobFile(job.workspaceRoot, job.id, {
        ...base,
        ...finished,
        threadId: execution.threadId ?? base.threadId ?? null,
        turnId: execution.turnId ?? base.turnId ?? null,
        failureKind,
        errorMessage,
        result: execution.payload,
        rendered: execution.rendered
      });
      upsertJob(job.workspaceRoot, {
        id: job.id,
        ...finished,
        threadId: execution.threadId ?? null,
        turnId: execution.turnId ?? null,
        summary: execution.summary,
        failureKind,
        errorMessage
      });
    });
    appendLogBlock(options.logFile ?? job.logFile ?? null, "Final output", execution.rendered);
    return execution;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    withStateLock(job.workspaceRoot, () => {
      const existing = readStoredJobOrNull(job.workspaceRoot, job.id) ?? runningRecord;
      const finished = { errorMessage: existing.errorMessage ?? errorMessage, ...ownEndFields(existing, "failed") };
      writeJobFile(job.workspaceRoot, job.id, {
        ...existing,
        ...finished,
        logFile: options.logFile ?? job.logFile ?? existing.logFile ?? null
      });
      upsertJob(job.workspaceRoot, {
        id: job.id,
        ...finished
      });
    });
    throw error;
  }
}

function isWorkerDead(job) {
  if (!Number.isInteger(job.pid)) {
    // A queued job whose worker never recorded a pid: the launch did not complete.
    return job.status === "queued" && Date.now() - Date.parse(job.createdAt ?? job.updatedAt ?? "") > LAUNCH_GRACE_MS;
  }
  // Fail open: only a process that is gone or provably different counts as dead.
  const identity = probeProcessIdentity(job.pid, job.pidMarker, { commandHint: job.pidCommandHint });
  return identity === "gone" || identity === "different";
}

// No cancel takes this long; past it, a live pid in `cancelling` is somebody else's.
const CANCEL_LEASE_MS = 2 * 60 * 1000;

/**
 * True while a cancel is at work on the job. It stops the worker before it checks the rest, so a job
 * whose worker is gone is not lost then: the cancel records the outcome itself.
 */
export function cancelUnderWay(job) {
  const by = job.cancelling;
  return Boolean(by) && isProcessAlive(by.pid) && Date.now() - Date.parse(by.at) < CANCEL_LEASE_MS;
}

/** What the job's record still names after its worker is gone, and is not proven to have ended. */
export function jobLeftovers(job) {
  const server = { pid: job.appServerPid ?? null, marker: job.appServerMarker ?? null };
  const serverIdentity = Number.isInteger(server.pid) ? probeProcessIdentity(server.pid, server.marker) : "gone";
  return {
    server: serverIdentity === "same" || serverIdentity === "unknown" ? server : null,
    serverVerified: serverIdentity === "same",
    processes: (job.cancelProblem?.processes ?? []).filter(({ pid, marker }) => mayStillRun(pid, marker)),
    // What some of its processes had started could not be listed before they were gone.
    unlisted: (job.cancelProblem?.unlisted ?? []).length > 0
  };
}

function describeLeftovers(job, { server, serverVerified, processes, unlisted }) {
  const cancel = `/codex:cancel ${job.id}`;
  if (server) {
    return serverVerified
      ? ` The Codex process it started (pid ${server.pid}) is still running; ${cancel} stops it.`
      : ` Pid ${server.pid}, the Codex process it started, may still be running; that could not be verified. ${cancel} checks again.`;
  }
  if (processes.length > 0) {
    return ` Processes it started may still be running (pid ${processes.map(({ pid }) => pid).join(", ")}); ${cancel} checks again.`;
  }
  return unlisted ? " Processes it started may still be running." : "";
}

/** How a job ends whose worker is gone without a result of its own. */
function lostWorkerFields(job) {
  const left = jobLeftovers(job);
  const anyLeft = Boolean(left.server || left.processes.length > 0 || left.unlisted);
  // Proof that nothing is left: the job had an app-server of its own, that one is gone too, and so is
  // everything a cancel listed. A turn on the shared broker is not proven over from here.
  const ownRuntime = Boolean(job.control || job.appServerPid);
  if (job.cancelRequestedAt && ownRuntime && !anyLeft) {
    return { ...finishedJobFields("cancelled"), cancelledAt: nowIso(), errorMessage: "Cancelled by user." };
  }
  // A command in the foreground: whoever ran it stopped it, mostly for a time limit. The runtime ends
  // its turn, but the thread with the work done so far is kept.
  const interrupted = !job.control && !job.cancelRequestedAt && Boolean(job.threadId);
  const ending = interrupted
    ? `Interrupted: its command was stopped before it recorded a result.${job.jobClass === "task" ? ` What Codex did so far is kept in session ${job.threadId}; \`/codex:rescue --resume\` goes on with it.` : ""}`
    : "The Codex worker process exited without recording a result.";
  const openCancel = { reason: "interrupted", detail: "the cancel ended before it could check that the work is over", at: nowIso(), ...job.cancelProblem };
  return {
    ...finishedJobFields("failed"),
    ...(interrupted ? { phase: "interrupted" } : {}),
    failureKind: "worker-lost",
    errorMessage: `${ending}${describeLeftovers(job, left)}`,
    // Kept while it may run: it is the only handle on that process.
    ...(left.server ? { appServerPid: left.server.pid, appServerMarker: left.server.marker } : {}),
    // The request stays open, and visible, until a cancel proves that the work is over.
    ...(job.cancelRequestedAt ? { cancelProblem: { ...openCancel, processes: left.processes } } : {})
  };
}

/**
 * Reconcile jobs recorded as active against real processes. A worker that died without
 * recording a result (crash, OOM, reboot, killed shell) is marked failed with failureKind
 * "worker-lost" instead of staying "running" forever, or cancelled if a cancel had been asked for
 * and nothing is left. A job that a cancel is working on right now is left to that cancel.
 * Returns the ids that were reconciled.
 */
export function reconcileActiveJobs(workspaceRoot) {
  // Identity checks can take seconds each on Windows, so all of them come before the lock: workers
  // that are recording their results wait for the same one.
  const candidates = listJobs(workspaceRoot)
    .filter((job) => ACTIVE_JOB_STATUSES.has(job.status) && isWorkerDead(job))
    .map((job) => {
      const seen = { ...job, ...readStoredJobOrNull(workspaceRoot, job.id) };
      return { seen, lost: ACTIVE_JOB_STATUSES.has(seen.status) && !cancelUnderWay(seen) ? lostWorkerFields(seen) : null };
    });
  if (candidates.length === 0) {
    return [];
  }

  const reconciled = [];
  withStateLock(workspaceRoot, () => {
    const fresh = new Map(listJobs(workspaceRoot).map((job) => [job.id, job]));
    for (const { seen, lost } of candidates) {
      const job = fresh.get(seen.id);
      if (!job || !ACTIVE_JOB_STATUSES.has(job.status)) {
        continue;
      }
      const stored = readStoredJobOrNull(workspaceRoot, job.id);
      if (stored && TERMINAL_JOB_STATUSES.has(stored.status)) {
        // The worker finished its job file but died before updating the index.
        upsertJob(workspaceRoot, {
          id: job.id,
          ...finishedJobFields(stored.status),
          phase: stored.phase ?? stored.status,
          appServerPid: stored.appServerPid ?? null,
          appServerMarker: stored.appServerMarker ?? null,
          cancelProblem: stored.cancelProblem ?? null,
          completedAt: stored.completedAt ?? nowIso()
        });
        reconciled.push(job.id);
        continue;
      }
      if (!lost || !sameEvidence(seen, { ...job, ...stored })) {
        // A cancel is at work on it, or the record has changed since it was checked: next time.
        continue;
      }
      writeJobFile(workspaceRoot, job.id, { ...(stored ?? job), ...lost });
      upsertJob(workspaceRoot, { id: job.id, ...lost });
      appendLogLine(job.logFile, lost.errorMessage);
      reconciled.push(job.id);
    }
  });
  return reconciled;
}

/** True while everything lostWorkerFields was decided on still stands. */
function sameEvidence(before, now) {
  const evidence = ({ status, pid, pidMarker, control, appServerPid, appServerMarker, cancelRequestedAt, cancelling, cancelProblem }) =>
    JSON.stringify([status, pid, pidMarker, control, appServerPid, appServerMarker, cancelRequestedAt, cancelling, cancelProblem].map((value) => value ?? null));
  return evidence(before) === evidence(now);
}
