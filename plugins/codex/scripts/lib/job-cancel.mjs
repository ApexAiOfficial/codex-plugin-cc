import { endSharedTurn } from "./codex.mjs";
import { sendControlMessage, waitForControlAck } from "./control-channel.mjs";
import { readStoredJob } from "./job-control.mjs";
import {
  isProcessAlive,
  listDescendantProcesses,
  mayStillRun,
  probeProcessIdentity,
  stopListedProcesses,
  stopRecordedProcessTree
} from "./process.mjs";
import { ACTIVE_JOB_STATUSES, listJobs, upsertJob, withStateLock, writeJobFile } from "./state.mjs";
import { appendLogLine, cancelUnderWay, finishedJobFields, nowIso, reconcileActiveJobs } from "./tracked-jobs.mjs";

const GRACEFUL_CANCEL_TIMEOUT_MS = 10000;
const OWN_END_POLL_MS = 200;
// A worker that did not take the interrupt may just be recording its end; one that hangs never will.
const UNINTERRUPTED_END_MS = 2000;
// A private app-server exits by itself once its worker is gone (its stdin closes).
const APP_SERVER_EXIT_MS = 1500;
// Ending the turn on the shared runtime, and the second try when the first one was not confirmed.
const SHARED_TURN_MS = 8000;
const SHARED_TURN_RETRY_MS = 3000;

function save(workspaceRoot, record) {
  const { request: _request, result: _result, rendered: _rendered, prompt: _prompt, ...index } = record;
  writeJobFile(workspaceRoot, record.id, record);
  upsertJob(workspaceRoot, index);
  return record;
}

function readJob(workspaceRoot, jobId) {
  return { ...listJobs(workspaceRoot).find((job) => job.id === jobId), ...readStoredJob(workspaceRoot, jobId) };
}

/** A job whose worker died may have left Codex running, and so may one whose cancel is still open. */
function mayHaveLeftovers(job) {
  return job.status === "failed" && Boolean(job.cancelProblem || (job.failureKind === "worker-lost" && (job.appServerPid || job.threadId)));
}

/** Work of the job may still be going on: it is active, or it lost its worker. */
function isOpen(job) {
  return ACTIVE_JOB_STATUSES.has(job.status) || mayHaveLeftovers(job);
}

/** Change the job under the state lock, unless it has ended by itself meanwhile; returns the current record. */
function updateOpen(workspaceRoot, jobId, change) {
  return withStateLock(workspaceRoot, () => {
    const job = readJob(workspaceRoot, jobId);
    return isOpen(job) ? save(workspaceRoot, { ...job, ...change(job) }) : job;
  });
}

/** A job that recorded its end as cancelled while something it started may still run: failed, with the cancel open. */
function reopen(workspaceRoot, jobId, { reason, detail, processes = [], unlisted = [] }) {
  return withStateLock(workspaceRoot, () => {
    const cancelProblem = { reason, detail, at: nowIso(), processes, unlisted };
    const errorMessage = `Its command has ended, but the cancel is not confirmed: ${detail}. /codex:cancel ${jobId} checks again.`;
    return save(workspaceRoot, { ...readJob(workspaceRoot, jobId), status: "failed", phase: "failed", failureKind: "cancel-unconfirmed", errorMessage, cancelling: null, cancelProblem });
  });
}

/** A job that recorded its own end as cancelled, and a cancel has proven that: no other cancel, which saw less, may open it again. */
function markProven(workspaceRoot, seen) {
  return withStateLock(workspaceRoot, () => {
    const job = readJob(workspaceRoot, seen.id);
    return job.status === "cancelled" && !job.cancelledAt ? save(workspaceRoot, { ...job, cancelledAt: nowIso() }) : seen;
  });
}

/** The pids on the job's record that are proven to be its own processes, and still run. */
function ownProcessesRunning(job) {
  return [
    { pid: job.pid, marker: job.pidMarker, commandHint: job.pidCommandHint },
    { pid: job.appServerPid, marker: job.appServerMarker },
    ...(job.cancelProblem?.processes ?? [])
  ]
    .filter(({ pid, marker, commandHint }) => Number.isInteger(pid) && probeProcessIdentity(pid, marker ?? null, { commandHint: commandHint ?? null }) === "same")
    .map(({ pid }) => pid);
}

function assertNoCancelUnderWay(job) {
  if (cancelUnderWay(job)) {
    throw new Error(`A cancel of ${job.id} is still at work. Wait for its answer first.`);
  }
}

/**
 * Close the record of a job whose cancel could not be confirmed, on the user's word: as failed, never
 * as cancelled. It touches the record only: no process is signalled and no turn is interrupted. Refused
 * while a process that is proven to be the job's own still runs, since that one can be cancelled.
 */
export function closeJobRecord(workspaceRoot, jobId) {
  const job = readJob(workspaceRoot, jobId);
  if (!isOpen(job)) {
    return { job, confirmed: true, alreadyFinished: true };
  }
  assertNoCancelUnderWay(job);
  if (!job.cancelProblem) {
    throw new Error(`Run \`/codex:cancel ${jobId}\` first. --close-record is only for a job whose cancel could not be confirmed.`);
  }
  const running = ownProcessesRunning(job);
  if (running.length > 0) {
    throw new Error(
      `The record of ${jobId} stays open: pid ${running.join(", ")} is verified as its own process and still runs. Run \`/codex:cancel ${jobId}\` again, or end that process yourself.`
    );
  }
  const errorMessage = `Closed by the user without confirmation; nothing was stopped by that. What was open: ${job.cancelProblem.detail}.`;
  let recordClosed = false;
  const closed = updateOpen(workspaceRoot, jobId, (current) => {
    // The look at its processes can take seconds, and another cancel may have started meanwhile.
    assertNoCancelUnderWay(current);
    recordClosed = true;
    return { ...finishedJobFields("failed"), failureKind: "cancel-unconfirmed", cancelling: null, errorMessage };
  });
  if (recordClosed) {
    appendLogLine(closed.logFile, errorMessage);
  }
  return { job: closed, confirmed: true, recordClosed, alreadyFinished: !recordClosed };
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

function describeProblem(who, pid, outcome) {
  switch (outcome.reason) {
    case "identity-unknown":
      return `pid ${pid} is running, but it could not be verified as ${who}, so it was left alone`;
    case "kill-failed":
      return `${who} (pid ${pid}) could not be stopped: ${outcome.error}`;
    default:
      return `${who} (pid ${pid}) is still running`;
  }
}

const pidList = (processes) => processes.map(({ pid }) => pid).join(", ");

/**
 * The processes under the job's own ones, listed while they can still be found (once a parent is gone,
 * its children belong to init), and those an earlier cancel could not prove gone. Under a foreground
 * worker only its private app-server counts: the shared broker can be another child of that worker.
 * `unlisted` holds the pids of the parents whose children are not known: the system did not list them,
 * or the parent could not be verified, and no later look made up for it. `parents` are those still there.
 * The list goes on record at once: a cancel that is cut short must leave it behind.
 */
function listJobProcesses(workspaceRoot, job, options) {
  const known = new Map((job.cancelProblem?.processes ?? []).map((entry) => [`${entry.pid} ${entry.marker}`, entry]));
  const unlisted = new Set(job.cancelProblem?.unlisted ?? []);
  const parents = [];
  for (const { pid, marker, commandHint } of [
    { pid: job.appServerPid, marker: job.appServerMarker ?? null },
    ...(job.control ? [{ pid: job.pid, marker: job.pidMarker ?? null, commandHint: job.pidCommandHint ?? null }] : [])
  ]) {
    const identity = probeProcessIdentity(pid, marker, { ...options, commandHint });
    if (identity !== "same" && identity !== "unknown") {
      continue;
    }
    parents.push(pid);
    const children = identity === "same" ? listDescendantProcesses(pid, options) : null;
    if (children) {
      unlisted.delete(pid);
      children.forEach((entry) => known.set(`${entry.pid} ${entry.marker}`, entry));
    } else {
      unlisted.add(pid);
    }
  }
  const processes = [...known.values()];
  if (processes.length > 0 || unlisted.size > 0) {
    updateOpen(workspaceRoot, job.id, () => ({
      cancelProblem: { reason: "interrupted", detail: "the cancel ended before it could check that the work is over", at: nowIso(), processes, unlisted: [...unlisted] }
    }));
  }
  return { processes, unlisted, parents };
}

/** Stop the listed processes that are still there. `problem` says why some of them may go on, or is null. */
async function stopListed({ processes, unlisted }, options) {
  const { left, terminated, timedOut } = await stopListedProcesses(processes, options);
  const problem =
    left.length > 0
      ? {
          reason: "children-running",
          pid: left[0].pid,
          detail: `processes it started may still be running (pid ${pidList(left)})`,
          timedOut
        }
      : unlisted.size > 0
        ? { reason: "unlisted", pid: null, detail: "processes it started may still be running, and the system did not say which" }
        : null;
  return { terminated, problem: problem && { ...problem, processes: left, unlisted: [...unlisted] } };
}

/**
 * Stop everything that can still do this job's work, and prove it: the worker, its private app-server
 * if it has one, what those started, or else its turn on the shared broker. Only processes verified to
 * be the recorded ones are signalled. A foreground worker is stopped alone, never with the processes
 * under it: the shared broker is one of them when this command started it.
 */
async function stopJobWork(cwd, workspaceRoot, jobId, { turnTimeoutMs = SHARED_TURN_MS, ...options } = {}) {
  const job = readJob(workspaceRoot, jobId);
  const { processes, unlisted, parents } = listJobProcesses(workspaceRoot, job, options);
  const notEnded = (reason, pid, detail, timedOut = reason === "still-running") => ({
    ended: false,
    reason,
    pid,
    detail,
    timedOut,
    processes: processes.filter((entry) => mayStillRun(entry.pid, entry.marker, options)),
    unlisted: [...unlisted]
  });
  const add = (entries) => {
    const known = new Set(processes.map(({ pid, marker }) => `${pid} ${marker}`));
    processes.push(...entries.filter(({ pid, marker }) => !known.has(`${pid} ${marker}`)));
  };
  /** Take over what a stop left behind; true when the stop itself failed. */
  const failed = (pid, outcome) => {
    if (outcome.reason !== "children-running") {
      return !outcome.stopped;
    }
    add(outcome.processes ?? []);
    if (!outcome.processes) {
      unlisted.add(pid);
    }
    return false;
  };

  const worker = await stopRecordedProcessTree(job.pid, job.pidMarker ?? null, {
    commandHint: job.pidCommandHint ?? null,
    tree: Boolean(job.control),
    ...options
  });
  if (worker.wholeTree) {
    // Its app-server is part of that tree.
    parents.forEach((pid) => unlisted.delete(pid));
  }
  if (failed(job.pid, worker)) {
    return notEnded(worker.reason, job.pid, describeProblem("its process", job.pid, worker));
  }
  // Read again: the worker may have recorded its app-server or its turn just before it ended.
  const last = readJob(workspaceRoot, jobId);
  if (!last.control && last.appServerPid && last.appServerPid !== job.appServerPid) {
    const late = listJobProcesses(workspaceRoot, last, options);
    add(late.processes);
    if (late.unlisted.has(last.appServerPid) || !late.parents.includes(last.appServerPid)) {
      unlisted.add(last.appServerPid);
    }
  }
  const server = await stopRecordedProcessTree(last.appServerPid, last.appServerMarker ?? null, { waitFirstMs: APP_SERVER_EXIT_MS, ...options });
  if (server.wholeTree) {
    unlisted.delete(last.appServerPid);
  }
  if (failed(last.appServerPid, server)) {
    return notEnded(server.reason, last.appServerPid, describeProblem("the Codex process it started", last.appServerPid, server));
  }
  const { problem, terminated } = await stopListed({ processes, unlisted }, options);
  if (problem) {
    return { ended: false, ...problem };
  }
  const outcome = { ended: true, forced: Boolean(worker.method || server.method || terminated), pidReused: worker.reason === "pid-reused" };
  if (last.control || last.appServerPid) {
    return outcome;
  }
  const turn = await endSharedTurn(cwd, last, { timeoutMs: turnTimeoutMs });
  if (!turn.ended) {
    return notEnded("turn-unconfirmed", null, `Codex did not confirm that turn ${last.turnId ?? "(unknown)"} ended: ${turn.detail}`, turn.timedOut);
  }
  return { ...outcome, interrupted: turn.interrupted };
}

/**
 * Cancel a job. The request is recorded before anything is touched, and "cancelled" is recorded only
 * once the work is proven to be over. Otherwise the result says why (`confirmed: false`), and the
 * request stays open on the job, so the cancel can be repeated: the job stays active while its worker
 * may still run, and is a failed one ("worker-lost") once only what the worker left behind may.
 */
export async function cancelJob(cwd, workspaceRoot, jobId, { gracefulMs = GRACEFUL_CANCEL_TIMEOUT_MS, stop = {} } = {}) {
  const startedAt = Date.now();
  const requestedAt = nowIso();
  const cancelledFields = () => ({
    ...finishedJobFields("cancelled"),
    cancelledAt: nowIso(),
    cancelling: null,
    failureKind: null,
    errorMessage: "Cancelled by user."
  });
  const report = (current, extra = {}) => ({
    job: current,
    confirmed: true,
    attempted: false,
    interrupted: false,
    detail: null,
    forced: false,
    waitedMs: Date.now() - startedAt,
    // Whether the user can close the record instead: not while a process proven to be the job's runs.
    ...(extra.confirmed === false && !extra.closed ? { closable: ownProcessesRunning(current).length === 0 } : {}),
    ...extra
  });
  let lost = false;
  let startedAlready = true;
  let job = updateOpen(workspaceRoot, jobId, (current) => {
    // A queued job has not started, and its worker checks this record, under the same lock, before it does.
    startedAlready = current.status !== "queued";
    lost = !ACTIVE_JOB_STATUSES.has(current.status);
    if (!startedAlready) {
      return { ...cancelledFields(), cancelRequestedAt: requestedAt };
    }
    const cancelling = { pid: process.pid, at: requestedAt };
    return lost ? { cancelling } : { cancelRequestedAt: current.cancelRequestedAt ?? requestedAt, cancelling, phase: "cancelling" };
  });
  if (!startedAlready) {
    appendLogLine(job.logFile, "Cancelled by user before it started.");
    return report(job);
  }
  if (!isOpen(job)) {
    reconcileActiveJobs(workspaceRoot);
    return report(job, { alreadyFinished: true });
  }

  const ownRuntime = Boolean(job.control || job.appServerPid);
  let interrupt = { attempted: false, interrupted: false, ended: false, detail: null };
  // Before the interrupt: once a worker has ended by itself, what it left behind can't be found any more.
  const listed = lost || !ownRuntime ? null : listJobProcesses(workspaceRoot, job, stop);
  if (!lost) {
    const answering = workerMayRun(job);
    if (job.control && answering) {
      interrupt = await interruptThroughWorker(workspaceRoot, job, gracefulMs);
    } else if (!job.control && !job.appServerPid && job.turnId) {
      interrupt = await endSharedTurn(cwd, job, { timeoutMs: SHARED_TURN_MS });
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
  }

  const result = { attempted: interrupt.attempted, interrupted: interrupt.interrupted, detail: interrupt.detail };
  const ownEnd = readJob(workspaceRoot, jobId);
  if (!isOpen(ownEnd)) {
    if (ownEnd.status !== "cancelled") {
      return report(ownEnd, result);
    }
    // Its command has recorded the end. What it started is checked all the same.
    let problem = null;
    if (listed) {
      ({ problem } = await stopListed(listed, stop));
    } else if (interrupt.attempted && !interrupt.ended) {
      const turns = await endSharedTurn(cwd, job, { timeoutMs: SHARED_TURN_MS });
      result.interrupted ||= turns.interrupted;
      problem = turns.ended ? null : { reason: "turn-unconfirmed", pid: null, detail: turns.detail, timedOut: turns.timedOut };
    }
    if (!problem) {
      return report(markProven(workspaceRoot, ownEnd), result);
    }
    const { reason, pid, detail, timedOut } = problem;
    return report(reopen(workspaceRoot, jobId, problem), { ...result, confirmed: false, reason, pid, detail, timedOut });
  }
  const hadOpenCancel = Boolean(job.cancelRequestedAt);
  const stopped = await stopJobWork(cwd, workspaceRoot, jobId, {
    turnTimeoutMs: interrupt.attempted && !interrupt.ended ? SHARED_TURN_RETRY_MS : SHARED_TURN_MS,
    ...stop
  });
  if (stopped.ended) {
    if (lost && !hadOpenCancel && !stopped.forced && !stopped.interrupted) {
      job = updateOpen(workspaceRoot, jobId, () => ({ appServerPid: null, appServerMarker: null, cancelling: null, cancelProblem: null }));
      return report(job, { alreadyFinished: true });
    }
    job = updateOpen(workspaceRoot, jobId, () => ({ ...cancelledFields(), cancelRequestedAt: job.cancelRequestedAt ?? requestedAt }));
    if (job.status === "cancelled") {
      job = markProven(workspaceRoot, job);
      appendLogLine(job.logFile, lost ? "Cancelled by user: stopped what its lost worker had left running." : "Cancelled by user.");
    }
    return report(job, { ...result, interrupted: result.interrupted || Boolean(stopped.interrupted), forced: stopped.forced, pidReused: stopped.pidReused });
  }

  const { reason, detail, pid, processes, unlisted, timedOut } = stopped;
  const recorded = readJob(workspaceRoot, jobId);
  if (recorded.status === "cancelled" && !recorded.cancelledAt) {
    // Its command recorded that end while it was being stopped. Not everything is proven to be over.
    reopen(workspaceRoot, jobId, stopped);
  }
  if (reason === "unlisted" && job.cancelProblem?.unlisted?.length > 0) {
    // Asked twice, and everything that could be checked is gone. There is nothing left to repeat, so the
    // request is closed, as failed: "cancelled" would claim more than is known.
    const closed = `The cancel could not be confirmed: ${detail}. Everything that can be checked from here is gone.`;
    job = updateOpen(workspaceRoot, jobId, () => ({ ...finishedJobFields("failed"), failureKind: "cancel-unconfirmed", cancelling: null, errorMessage: closed }));
    appendLogLine(job.logFile, closed);
    return report(job, { ...result, confirmed: false, closed: true, reason, pid, detail });
  }
  job = updateOpen(workspaceRoot, jobId, () => ({
    cancelRequestedAt: job.cancelRequestedAt ?? requestedAt,
    cancelling: null,
    cancelProblem: { reason, detail, at: nowIso(), processes, unlisted }
  }));
  if (!isOpen(job)) {
    return report(job, result);
  }
  appendLogLine(job.logFile, `Cancel not confirmed: ${detail}.`);
  // If the worker is gone by now, say so at once, as the next status call would.
  reconcileActiveJobs(workspaceRoot);
  job = readJob(workspaceRoot, jobId);
  // The last of it can end between the check and this moment; then the job is recorded as cancelled.
  return report(job, job.status === "cancelled" ? { ...result, forced: true } : { ...result, confirmed: false, reason, pid, detail, timedOut });
}
