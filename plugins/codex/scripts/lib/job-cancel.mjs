import { endSharedTurn } from "./codex.mjs";
import { sendControlMessage, waitForControlAck } from "./control-channel.mjs";
import { readStoredJob } from "./job-control.mjs";
import { isProcessAlive, probeProcessIdentity, stopRecordedProcessTree } from "./process.mjs";
import { ACTIVE_JOB_STATUSES, listJobs, upsertJob, withStateLock, writeJobFile } from "./state.mjs";
import { appendLogLine, finishedJobFields, nowIso, reconcileActiveJobs } from "./tracked-jobs.mjs";

const GRACEFUL_CANCEL_TIMEOUT_MS = 10000;
const OWN_END_POLL_MS = 200;
// A worker that did not take the interrupt may just be recording its end; one that hangs never will.
const UNINTERRUPTED_END_MS = 2000;
// A private app-server exits by itself once its worker is gone (its stdin closes).
const APP_SERVER_EXIT_MS = 1500;

function save(workspaceRoot, record) {
  const { request: _request, result: _result, rendered: _rendered, prompt: _prompt, ...index } = record;
  writeJobFile(workspaceRoot, record.id, record);
  upsertJob(workspaceRoot, index);
  return record;
}

function readJob(workspaceRoot, jobId) {
  return { ...listJobs(workspaceRoot).find((job) => job.id === jobId), ...readStoredJob(workspaceRoot, jobId) };
}

/** Change the job under the state lock, unless it has ended meanwhile; returns the current record. */
function updateUnfinished(workspaceRoot, jobId, change) {
  return withStateLock(workspaceRoot, () => {
    const job = readJob(workspaceRoot, jobId);
    return ACTIVE_JOB_STATUSES.has(job.status) ? save(workspaceRoot, { ...job, ...change(job) }) : job;
  });
}

/** A failed job whose worker died may have left Codex running; cancel can still stop that. */
function mayHaveLeftovers(job) {
  return job.status === "failed" && job.failureKind === "worker-lost" && Boolean(job.appServerPid || job.threadId);
}

/** False once the recorded worker is gone, or its pid belongs to another process: nobody will answer. */
function workerMayRun(job) {
  const identity = probeProcessIdentity(job.pid, job.pidMarker ?? null, { commandHint: job.pidCommandHint ?? null });
  return identity === "same" || identity === "unknown";
}

async function interruptThroughWorker(workspaceRoot, job, timeoutMs) {
  const working = () => ACTIVE_JOB_STATUSES.has(readStoredJob(workspaceRoot, job.id)?.status) && isProcessAlive(job.pid);
  const messageId = sendControlMessage(workspaceRoot, job.id, { type: "interrupt" });
  const ack = await waitForControlAck(workspaceRoot, job.id, messageId, { timeoutMs, isJobActive: working });
  return { attempted: true, interrupted: ack?.status === "delivered", detail: ack?.detail ?? null };
}

/** The worker's own final record is the best evidence, and it keeps partial results. */
async function waitForOwnEnd(workspaceRoot, job, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && ACTIVE_JOB_STATUSES.has(readStoredJob(workspaceRoot, job.id)?.status) && isProcessAlive(job.pid)) {
    await new Promise((resolve) => setTimeout(resolve, OWN_END_POLL_MS));
  }
}

function describeProblem(job, part, pid, outcome) {
  const who = part === "worker" ? "its process" : "the Codex process it started";
  switch (outcome.reason) {
    case "identity-unknown":
      return `pid ${pid} is running, but it could not be verified as ${who}, so it was left alone`;
    case "children-running":
      return `${who} (pid ${pid}) has ended, but processes it started are still running${outcome.error ? ` (${outcome.error})` : ""}`;
    case "kill-failed":
      return `${who} (pid ${pid}) could not be stopped: ${outcome.error}`;
    default:
      return `${who} (pid ${pid}) is still running`;
  }
}

/**
 * Stop everything that can still do this job's work, and prove it: the worker, its private app-server
 * if it has one, or else its turn on the shared broker. Only processes verified to be the recorded
 * ones are signalled. A foreground worker is stopped alone, never with the processes under it: the
 * shared broker is one of them when this command started it.
 */
async function stopJobWork(cwd, workspaceRoot, jobId, options) {
  const job = readJob(workspaceRoot, jobId);
  const worker = await stopRecordedProcessTree(job.pid, job.pidMarker ?? null, {
    commandHint: job.pidCommandHint ?? null,
    tree: Boolean(job.control),
    ...options
  });
  if (!worker.stopped) {
    return { ended: false, reason: worker.reason, pid: job.pid, detail: describeProblem(job, "worker", job.pid, worker) };
  }
  // Read again: the worker may have recorded its app-server or its turn just before it ended.
  const last = readJob(workspaceRoot, jobId);
  const server = await stopRecordedProcessTree(last.appServerPid, last.appServerMarker ?? null, { waitFirstMs: APP_SERVER_EXIT_MS, ...options });
  if (!server.stopped) {
    return { ended: false, reason: server.reason, pid: last.appServerPid, detail: describeProblem(last, "app-server", last.appServerPid, server) };
  }
  const outcome = { ended: true, forced: Boolean(worker.method || server.method), pidReused: worker.reason === "pid-reused" };
  if (last.control || last.appServerPid) {
    return outcome;
  }
  const turn = await endSharedTurn(cwd, last);
  if (!turn.ended) {
    return { ended: false, reason: "turn-unconfirmed", pid: null, detail: `Codex did not confirm that turn ${last.turnId ?? "(unknown)"} ended: ${turn.detail}` };
  }
  return { ...outcome, interrupted: turn.interrupted };
}

/**
 * Cancel a job. The request is recorded before anything is touched, and "cancelled" is recorded only
 * once the work is proven to be over. Otherwise the job stays active, keeps its pid, and the result
 * says why (`confirmed: false`), so the cancel can be repeated.
 */
export async function cancelJob(cwd, workspaceRoot, jobId, { gracefulMs = GRACEFUL_CANCEL_TIMEOUT_MS, stop = {} } = {}) {
  const requestedAt = nowIso();
  const cancelledFields = () => ({ ...finishedJobFields("cancelled"), cancelledAt: nowIso(), cancelProblem: null, errorMessage: "Cancelled by user." });
  // A queued job has not started, and its worker checks this record, under the same lock, before it does.
  let job = updateUnfinished(workspaceRoot, jobId, (current) =>
    current.status === "queued"
      ? { ...cancelledFields(), cancelRequestedAt: requestedAt }
      : { cancelRequestedAt: current.cancelRequestedAt ?? requestedAt, phase: "cancelling" }
  );
  const report = (current, extra = {}) => ({ job: current, confirmed: true, attempted: false, interrupted: false, detail: null, forced: false, ...extra });
  const active = ACTIVE_JOB_STATUSES.has(job.status);
  if (!active) {
    if (job.cancelRequestedAt === requestedAt) {
      appendLogLine(job.logFile, "Cancelled by user before it started.");
      return report(job);
    }
    if (!mayHaveLeftovers(job)) {
      reconcileActiveJobs(workspaceRoot);
      return report(job, { alreadyFinished: true });
    }
    const leftovers = await stopJobWork(cwd, workspaceRoot, jobId, stop);
    if (!leftovers.ended) {
      return report(job, { confirmed: false, reason: leftovers.reason, pid: leftovers.pid, detail: leftovers.detail });
    }
    if (!leftovers.forced && !leftovers.interrupted) {
      return report(job, { alreadyFinished: true });
    }
    appendLogLine(job.logFile, "Cancelled by user: stopped what its lost worker had left running.");
    job = withStateLock(workspaceRoot, () => save(workspaceRoot, { ...readJob(workspaceRoot, jobId), ...cancelledFields(), failureKind: null }));
    return report(job, leftovers);
  }

  let interrupt = { attempted: false, interrupted: false, detail: null };
  const answering = workerMayRun(job);
  if (job.control && answering) {
    interrupt = await interruptThroughWorker(workspaceRoot, job, gracefulMs);
  } else if (!job.control && !job.appServerPid && job.turnId) {
    interrupt = await endSharedTurn(cwd, job);
  }
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted ? `Interrupted Codex turn ${job.turnId ?? ""}.` : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }
  if (answering && interrupt.attempted) {
    await waitForOwnEnd(workspaceRoot, job, interrupt.interrupted ? gracefulMs : Math.min(gracefulMs, UNINTERRUPTED_END_MS));
  }

  const result = { attempted: interrupt.attempted, interrupted: interrupt.interrupted, detail: interrupt.detail };
  job = readJob(workspaceRoot, jobId);
  if (!ACTIVE_JOB_STATUSES.has(job.status)) {
    return report(job, result);
  }
  const stopped = await stopJobWork(cwd, workspaceRoot, jobId, stop);
  if (!stopped.ended) {
    const problem = { reason: stopped.reason, detail: stopped.detail, at: nowIso() };
    job = updateUnfinished(workspaceRoot, jobId, () => ({ cancelProblem: problem }));
    if (ACTIVE_JOB_STATUSES.has(job.status)) {
      appendLogLine(job.logFile, `Cancel not confirmed: ${stopped.detail}.`);
      return report(job, { ...result, confirmed: false, reason: stopped.reason, pid: stopped.pid, detail: stopped.detail });
    }
    return report(job, result);
  }
  job = updateUnfinished(workspaceRoot, jobId, cancelledFields);
  appendLogLine(job.logFile, "Cancelled by user.");
  return report(job, { ...result, interrupted: result.interrupted || Boolean(stopped.interrupted), forced: stopped.forced, pidReused: stopped.pidReused });
}
