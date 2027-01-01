// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

/**
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").ReviewTarget} ReviewTarget
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadResumeParams} ThreadResumeParams
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {((update: string | { message: string, phase: string | null, threadId?: string | null, turnId?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 * @typedef {{
 *   threadId: string,
 *   rootThreadId: string,
 *   threadIds: Set<string>,
 *   threadTurnIds: Map<string, string>,
 *   threadLabels: Map<string, string>,
 *   turnId: string | null,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   rejectCompletion: (error: unknown) => void,
 *   finalTurn: Turn | null,
 *   completed: boolean,
 *   finalAnswerSeen: boolean,
 *   answered: boolean,
 *   readEnd: (() => Promise<TurnEnd>) | null,
 *   endCheckMs: number,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Set<string>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   lastAgentMessage: string,
 *   reviewText: string,
 *   reasoningSummary: string[],
 *   error: unknown,
 *   messages: Array<{ lifecycle: string, phase: string | null, text: string }>,
 *   fileChanges: ThreadItem[],
 *   commandExecutions: ThreadItem[],
 *   tokenUsage: import("./app-server-protocol").ThreadTokenUsage | null,
 *   lastActivityAt?: number,
 *   onProgress: ProgressReporter | null
 * }} TurnCaptureState
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, CodexAppServerClient, resolveCodexBinary } from "./app-server.mjs";
import { loadBrokerSession } from "./broker-lifecycle.mjs";
import { requestAccountRateLimits, settleAccountRead } from "./capacity.mjs";
import { binaryAvailable, getProcessStartMarker } from "./process.mjs";

const SERVICE_NAME = "claude_code_codex_plugin";
const TASK_THREAD_PREFIX = "Codex Companion Task";
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";
const EXTERNAL_AGENT_IMPORT_COMPLETED = "externalAgentConfig/import/completed";
const EXTERNAL_AGENT_IMPORT_TIMEOUT_MS = 2 * 60 * 1000;

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/** @returns {ThreadStartParams} */
function buildThreadParams(cwd, options = {}) {
  return {
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    serviceName: SERVICE_NAME,
    ephemeral: options.ephemeral ?? true
  };
}

/** @returns {ThreadResumeParams} */
function buildResumeParams(threadId, cwd, options = {}) {
  return {
    threadId,
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only"
  };
}

/**
 * Per-turn sandbox policy for a sandbox mode. Network access follows what the thread was granted
 * by configuration only when the thread already runs under the same kind of policy.
 */
function buildTurnSandboxPolicy(cwd, mode, threadSandbox = null) {
  if (mode === "workspace-write") {
    return {
      type: "workspaceWrite",
      writableRoots: [path.resolve(cwd)],
      networkAccess: threadSandbox?.type === "workspaceWrite" && threadSandbox.networkAccess === true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false
    };
  }
  if (mode === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  return { type: "readOnly", networkAccess: threadSandbox?.type === "readOnly" && threadSandbox.networkAccess === true };
}

/** @returns {UserInput[]} */
function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

function shorten(text, limit = 72) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

function buildTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  if (message?.params?.turn?.id) {
    return message.params.turn.id;
  }
  return null;
}

function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const fileChange of fileChanges) {
    for (const change of fileChange.changes ?? []) {
      if (change.path) {
        paths.add(change.path);
      }
    }
  }
  return [...paths];
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function mergeReasoningSections(existingSections, nextSections) {
  const merged = [];
  for (const section of [...existingSections, ...nextSections]) {
    const normalized = normalizeReasoningText(section);
    if (!normalized || merged.includes(normalized)) {
      continue;
    }
    merged.push(normalized);
  }
  return merged;
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null | undefined} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }

  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.rootThreadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeStartedItem(state, item) {
  switch (item.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${item.review}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange": {
      // item/started can arrive before the change list exists.
      const count = Array.isArray(item.changes) ? item.changes.length : 0;
      return { message: count ? `Applying ${count} file change(s).` : "Applying file changes.", phase: "editing" };
    }
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "webSearch":
      return { message: `Searching: ${shorten(item.query, 96)}`, phase: "investigating" };
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      const statusLabel = item.status === "completed" ? "completed" : item.status;
      return {
        message: `Command ${statusLabel}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status}.`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status}.`
          : `Collaboration tool ${item.tool} ${item.status}.`;
      return { message: summary, phase: "investigating" };
    }
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    threadId,
    rootThreadId: threadId,
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    completed: false,
    finalAnswerSeen: false,
    answered: false,
    readEnd: null,
    endCheckMs: FIRST_END_CHECK_MS,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    lastAgentMessage: "",
    reviewText: "",
    reasoningSummary: [],
    error: null,
    messages: [],
    fileChanges: [],
    commandExecutions: [],
    tokenUsage: null,
    onProgress: options.onProgress ?? null
  };
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

function completeTurn(state, turn = null, options = {}) {
  if (state.completed) {
    return;
  }

  clearCompletionTimer(state);
  state.completed = true;

  if (turn) {
    state.finalTurn = turn;
    if (!state.turnId) {
      state.turnId = turn.id;
    }
  } else if (!state.finalTurn) {
    state.finalTurn = {
      id: state.turnId ?? "inferred-turn",
      status: "completed"
    };
  }

  if (options.inferred) {
    emitProgress(state.onProgress, `Codex reports turn ${state.finalTurn.id} as ended (${state.finalTurn.status}); its completion event did not arrive.`, "finalizing");
  }

  state.resolveCompletion(state);
}

/** The turn as far as it is known when Codex keeps no record of it (an ephemeral thread). */
function unrecordedTurn(state, threadStatus) {
  return {
    id: state.turnId ?? "inferred-turn",
    status: threadStatus === "systemError" ? "failed" : "completed"
  };
}

/**
 * What the app-server itself says about the turn. Codex keeps no turn list for an ephemeral thread
 * (every review runs in one), so there `turn` is null and the thread's own status has to do.
 *
 * @typedef {{ running: boolean, threadStatus: string | null, turn: Turn | null }} TurnEnd
 * @returns {Promise<TurnEnd>}
 */
async function readTurnEnd(client, state) {
  const read = async (includeTurns) => {
    const params = { threadId: state.threadId, includeTurns };
    return (await client.request("thread/read", params, { timeoutMs: TURN_PROBE_RPC_TIMEOUT_MS })).thread;
  };
  const threadStatus = (await read(false))?.status?.type ?? null;
  if (threadStatus === "active") {
    // A thread runs one turn at a time, so a later turn in the list proves that this one is over.
    // Without a readable list, "active" stands.
    const listed = (await read(true).catch(() => null))?.turns ?? [];
    const own = listed.findIndex((candidate) => candidate.id === state.turnId);
    const ended = own >= 0 && own < listed.length - 1 && listed[own].status !== "inProgress";
    return { running: !ended, threadStatus, turn: ended ? listed[own] : null };
  }
  let turns = [];
  try {
    turns = (await read(true))?.turns ?? [];
  } catch (error) {
    if (!TURN_LIST_REFUSED_CODES.has(error?.rpcCode)) {
      throw error;
    }
  }
  return { running: false, threadStatus, turn: turns.find((candidate) => candidate.id === state.turnId) ?? null };
}

/**
 * After a final answer with no subagent work open, ask whether the turn is over: its completion
 * event can get lost. The answer alone proves nothing, since Codex can go on working after it
 * (upstream #826), so the turn is completed only when the app-server says that it has ended.
 */
function scheduleInferredCompletion(state) {
  const settled = () =>
    state.completed ||
    state.finalTurn ||
    !state.finalAnswerSeen ||
    state.pendingCollaborations.size > 0 ||
    state.activeSubagentTurns.size > 0;
  if (settled() || !state.readEnd) {
    return;
  }

  clearCompletionTimer(state);
  const timer = setTimeout(async () => {
    if (settled()) {
      return;
    }
    // No answer is no proof either way: the watchdog reports an app-server that stopped answering.
    const end = await state.readEnd().catch(() => null);
    // A newer timer, or none, means that this check was overtaken while it waited for its answer.
    if (settled() || state.completionTimer !== timer) {
      return;
    }
    if (end && !end.running && end.turn?.status !== "inProgress") {
      completeTurn(state, end.turn ?? unrecordedTurn(state, end.threadStatus), { inferred: true });
      return;
    }
    state.endCheckMs = Math.min(state.endCheckMs * 2, MAX_END_CHECK_MS);
    scheduleInferredCompletion(state);
  }, state.endCheckMs);
  state.completionTimer = timer;
  timer.unref?.();
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  const messageTurnId = extractTurnId(message);
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

function recordItem(state, item, lifecycle, threadId = null) {
  if (item.type === "collabAgentToolCall") {
    if (!threadId || threadId === state.threadId) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (item.type === "agentMessage") {
    state.messages.push({
      lifecycle,
      phase: item.phase ?? null,
      text: item.text ?? ""
    });
    if (item.text) {
      if (!threadId || threadId === state.threadId) {
        // A remark after the final answer does not replace it; a second final answer does.
        if (item.phase !== "commentary" || !state.finalAnswerSeen) {
          state.lastAgentMessage = item.text;
        }
        // A message without a phase may be the answer (older Codex versions send none).
        if (lifecycle === "completed" && item.phase !== "commentary") {
          state.answered = true;
        }
        if (lifecycle === "completed" && item.phase === "final_answer") {
          state.finalAnswerSeen = true;
          scheduleInferredCompletion(state);
        }
      }
      if (lifecycle === "completed") {
        const sourceLabel = labelForThread(state, threadId);
        emitLogEvent(state.onProgress, {
          message: sourceLabel ? `Subagent ${sourceLabel}: ${shorten(item.text, 96)}` : `Assistant message captured: ${shorten(item.text, 96)}`,
          stderrMessage: null,
          phase: item.phase === "final_answer" ? "finalizing" : null,
          logTitle: sourceLabel ? `Subagent ${sourceLabel} message` : "Assistant message",
          logBody: item.text
        });
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    if (lifecycle === "completed" && item.review) {
      emitLogEvent(state.onProgress, {
        message: "Review output captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Review output",
        logBody: item.review
      });
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const nextSections = extractReasoningSections(item.summary);
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, nextSections);
    if (nextSections.length > 0) {
      const sourceLabel = labelForThread(state, threadId);
      emitLogEvent(state.onProgress, {
        message: sourceLabel
          ? `Subagent ${sourceLabel} reasoning: ${shorten(nextSections[0], 96)}`
          : `Reasoning summary captured: ${shorten(nextSections[0], 96)}`,
        stderrMessage: null,
        logTitle: sourceLabel ? `Subagent ${sourceLabel} reasoning summary` : "Reasoning summary",
        logBody: nextSections.map((section) => `- ${section}`).join("\n")
      });
    }
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
    return;
  }

  if (item.type === "commandExecution" && lifecycle === "completed") {
    state.commandExecutions.push(item);
  }
}

function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, {
        threadName: message.params.threadName ?? null
      });
      break;
    case "turn/started":
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.add(message.params.threadId);
      }
      emitProgress(
        state.onProgress,
        `Turn started (${message.params.turn.id}).`,
        "starting",
        (message.params.threadId ?? null) === state.threadId
          ? {
              threadId: message.params.threadId ?? null,
              turnId: message.params.turn.id ?? null
            }
          : {}
      );
      break;
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId ?? null);
      {
        const update = describeStartedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null);
      {
        const update = describeCompletedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "error":
      if (message.params.willRetry) {
        // Transient: Codex retries within the same turn, which may still succeed.
        emitProgress(state.onProgress, `Codex error (retrying): ${shorten(message.params.error?.message, 160)}`);
        break;
      }
      state.error = message.params.error;
      emitProgress(state.onProgress, `Codex error: ${shorten(message.params.error?.message, 160)}`, "failed");
      break;
    case "thread/tokenUsage/updated":
      if ((message.params.threadId ?? null) === state.threadId) {
        state.tokenUsage = message.params.tokenUsage ?? null;
      }
      break;
    case "turn/completed":
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.delete(message.params.threadId);
        scheduleInferredCompletion(state);
        break;
      }
      emitProgress(
        state.onProgress,
        `Turn ${message.params.turn.status === "completed" ? "completed" : message.params.turn.status}.`,
        "finalizing"
      );
      completeTurn(state, message.params.turn);
      break;
    default:
      break;
  }
}

const TURN_PROBE_ENV = "CODEX_COMPANION_TURN_PROBE_MS";
// After this much silence, ask the app-server whether the turn is still running. Silence alone is
// normal (long reasoning, long test runs emit no notifications), so it never fails a turn by itself.
const DEFAULT_TURN_PROBE_MS = 120000;
const TURN_PROBE_RPC_TIMEOUT_MS = 30000;
const MAX_FAILED_TURN_PROBES = 2;
// "ephemeral threads do not support includeTurns" and "list_turns is not supported yet" (Codex 0.157.1).
const TURN_LIST_REFUSED_CODES = new Set([-32600, -32601]);
// The first check comes this long after the final answer; each "still running" doubles the wait.
const FIRST_END_CHECK_MS = 250;
const MAX_END_CHECK_MS = 10000;

function resolveTurnProbeMs() {
  const configured = process.env[TURN_PROBE_ENV];
  if (configured != null && configured !== "") {
    return Math.max(0, Number(configured) || 0);
  }
  return DEFAULT_TURN_PROBE_MS;
}

/**
 * Turn liveness, separate from process liveness: fail fast if the connection dies mid-turn, and
 * when the turn goes quiet ask the app-server (thread/read) whether it is still active. A thread
 * that is no longer active without a completion event means the completion was lost; recover it
 * from the thread record. Only an app-server that stops answering is treated as dead.
 */
function startTurnWatchdog(client, state) {
  let rejectFailure;
  const failure = new Promise((_, reject) => {
    rejectFailure = reject;
  });
  void failure.catch(() => {});
  let stopped = false;
  let timer = null;
  let failedProbes = 0;
  const probeMs = resolveTurnProbeMs();

  const fail = (message) => {
    if (!stopped && !state.completed) {
      stopped = true;
      rejectFailure(new Error(message));
    }
  };

  client.exitPromise?.then(() => {
    const detail = client.exitError?.message ? ` ${client.exitError.message}` : "";
    fail(`The Codex app-server connection closed before the turn completed.${detail}`);
  });

  const probe = async () => {
    timer = null;
    if (stopped || state.completed) {
      return;
    }
    if (!state.turnId || Date.now() - state.lastActivityAt < probeMs) {
      schedule();
      return;
    }
    try {
      const end = await readTurnEnd(client, state);
      failedProbes = 0;
      if (end.running) {
        state.lastActivityAt = Date.now();
      } else if (!state.completed) {
        // Without a record, an answer or a review text is the only evidence that the work was done.
        const turn = end.turn ?? (state.answered || state.reviewText ? unrecordedTurn(state, end.threadStatus) : null);
        if (turn && turn.status !== "inProgress") {
          emitProgress(state.onProgress, `Recovered turn ${turn.id} (${turn.status}) after its completion event was lost.`, "finalizing");
          completeTurn(state, turn);
          return;
        }
        fail(`The Codex thread is ${end.threadStatus ?? "unknown"} but turn ${state.turnId} never reported completion.`);
        return;
      }
    } catch (error) {
      failedProbes += 1;
      if (failedProbes >= MAX_FAILED_TURN_PROBES) {
        fail(`The Codex app-server stopped responding during the turn: ${error.message}`);
        return;
      }
    }
    schedule();
  };
  const schedule = () => {
    if (!stopped && probeMs > 0) {
      timer = setTimeout(probe, Math.max(250, Math.min(probeMs, probeMs - (Date.now() - state.lastActivityAt))));
      timer.unref?.();
    }
  };
  schedule();

  return {
    failure,
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
    }
  };
}

async function captureTurn(client, threadId, startRequest, options = {}) {
  const state = createTurnCaptureState(threadId, options);
  const previousHandler = client.notificationHandler;
  state.lastActivityAt = Date.now();
  state.readEnd = () => readTurnEnd(client, state);

  client.setNotificationHandler((message) => {
    state.lastActivityAt = Date.now();
    if (!state.turnId) {
      state.bufferedNotifications.push(message);
      return;
    }

    if (message.method === "thread/started" || message.method === "thread/name/updated") {
      applyTurnNotification(state, message);
      return;
    }

    if (!belongsToTurn(state, message)) {
        if (previousHandler) {
          previousHandler(message);
        }
        return;
    }

    applyTurnNotification(state, message);
  });

  let watchdog = null;
  try {
    const response = await startRequest();
    options.onResponse?.(response, state);
    state.turnId = response.turn?.id ?? null;
    if (state.turnId) {
      state.threadTurnIds.set(state.threadId, state.turnId);
      options.onTurnStarted?.({ threadId: state.threadId, turnId: state.turnId });
    }
    for (const message of state.bufferedNotifications) {
      // Mirror the live handler: thread metadata carries no top-level threadId, so it must not be
      // filtered by turn ownership (dropping it here lost subagent names depending on timing).
      if (message.method === "thread/started" || message.method === "thread/name/updated" || belongsToTurn(state, message)) {
        applyTurnNotification(state, message);
      } else {
        if (previousHandler) {
          previousHandler(message);
        }
      }
    }
    state.bufferedNotifications.length = 0;

    if (response.turn?.status && response.turn.status !== "inProgress") {
      completeTurn(state, response.turn);
    }

    watchdog = startTurnWatchdog(client, state);
    return await Promise.race([state.completion, watchdog.failure]);
  } finally {
    watchdog?.stop();
    clearCompletionTimer(state);
    options.onTurnFinished?.();
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function withAppServer(cwd, fn, options = {}) {
  if (options.disableBroker) {
    return withDirectAppServer(cwd, fn);
  }
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd);
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const brokerRequested = client?.transport === "broker" || Boolean(process.env[BROKER_ENDPOINT_ENV]);
    const shouldRetryDirect =
      (client?.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE) ||
      (brokerRequested && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED"));

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) {
      throw error;
    }

    const directClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
    try {
      return await fn(directClient);
    } finally {
      await directClient.close();
    }
  }
}

async function withDirectAppServer(cwd, fn) {
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function resolveCodexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

function sourceContentSha256(sourcePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
}

function importedThreadIdForSource(sourcePath) {
  const ledgerPath = path.join(resolveCodexHome(), "external_agent_session_imports.json");
  if (!fs.existsSync(ledgerPath)) {
    return null;
  }
  const ledger = readJsonFile(ledgerPath);
  const canonicalSource = fs.realpathSync(sourcePath);
  const contentSha256 = sourceContentSha256(canonicalSource);
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  const match = records
    .filter(
      (record) =>
        record?.source_path === canonicalSource &&
        record?.content_sha256 === contentSha256 &&
        typeof record?.imported_thread_id === "string"
    )
    .at(-1);
  return match?.imported_thread_id ?? null;
}

function externalAgentSessionMigration(sourcePath, cwd) {
  return {
    migrationItems: [
      {
        itemType: "SESSIONS",
        description: `Transfer Claude session ${path.basename(sourcePath)}`,
        cwd: null,
        details: {
          plugins: [],
          sessions: [{ path: sourcePath, cwd, title: null }],
          mcpServers: [],
          hooks: [],
          subagents: [],
          commands: []
        }
      }
    ]
  };
}

async function requestExternalAgentSessionImport(client, params) {
  const previousHandler = client.notificationHandler;
  let timeout = null;
  let resolveCompleted;
  let rejectCompleted;
  const completed = new Promise((resolve, reject) => {
    resolveCompleted = resolve;
    rejectCompleted = reject;
  });
  void completed.catch(() => {});

  client.setNotificationHandler((message) => {
    if (message.method === EXTERNAL_AGENT_IMPORT_COMPLETED) {
      resolveCompleted();
      return;
    }
    previousHandler?.(message);
  });
  timeout = setTimeout(() => {
    rejectCompleted(new Error("Timed out waiting for Codex to finish importing the Claude session."));
  }, EXTERNAL_AGENT_IMPORT_TIMEOUT_MS);

  try {
    await client.request("externalAgentConfig/import", params);
    await completed;
  } finally {
    clearTimeout(timeout);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function startThread(client, cwd, options = {}) {
  const response = await client.request("thread/start", buildThreadParams(cwd, options));
  const threadId = response.thread.id;
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId, name: options.threadName });
    } catch (err) {
      // Only suppress "unknown variant/method" errors from older CLI versions
      // that don't support thread/name/set. Rethrow auth, network, or server errors.
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

async function resumeThread(client, threadId, cwd, options = {}) {
  return client.request("thread/resume", buildResumeParams(threadId, cwd, options));
}

function buildResultStatus(turnState) {
  // A non-retryable error fails the run even when completion was only inferred as "completed".
  return turnState.finalTurn?.status === "completed" && !turnState.error ? 0 : 1;
}

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function normalizeProviderId(value) {
  const providerId = typeof value === "string" ? value.trim() : "";
  return providerId || null;
}

function formatProviderLabel(providerId, providerConfig = null) {
  const configuredName = typeof providerConfig?.name === "string" ? providerConfig.name.trim() : "";
  if (configuredName) {
    return configuredName;
  }
  if (!providerId) {
    return "The active provider";
  }
  return BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId;
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    requiresOpenaiAuth: null,
    provider: null,
    ...fields
  };
}

function resolveProviderConfig(configResponse) {
  const config = configResponse?.config;
  if (!config || typeof config !== "object") {
    return {
      providerId: null,
      providerConfig: null
    };
  }

  const providerId = normalizeProviderId(config.model_provider);
  const providers =
    config.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers)
      ? config.model_providers
      : null;
  const providerConfig =
    providerId && providers?.[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : null;

  return {
    providerId,
    providerConfig
  };
}

function buildAppServerAuthStatus(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth =
    typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const { providerId, providerConfig } = resolveProviderConfig(configResponse);
  const providerLabel = formatProviderLabel(providerId, providerConfig);

  if (account?.type === "chatgpt") {
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    return buildAuthStatus({
      loggedIn: true,
      detail: email ? `ChatGPT login active for ${email}` : "ChatGPT login active",
      source: "app-server",
      authMethod: "chatgpt",
      verified: true,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (account?.type === "apiKey") {
    return buildAuthStatus({
      loggedIn: true,
      detail: "API key configured (unverified)",
      source: "app-server",
      authMethod: "apiKey",
      verified: false,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (requiresOpenaiAuth === false) {
    return buildAuthStatus({
      loggedIn: true,
      detail: `${providerLabel} is configured and does not require OpenAI authentication`,
      source: "app-server",
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  return buildAuthStatus({
    loggedIn: false,
    detail: `${providerLabel} requires OpenAI authentication`,
    source: "app-server",
    requiresOpenaiAuth,
    provider: providerId
  });
}

async function getCodexAuthStatusFromClient(client, cwd) {
  try {
    const accountResponse = await client.request("account/read", { refreshToken: false });
    const configResponse = await client.request("config/read", {
      includeLayers: false,
      cwd
    });

    return buildAppServerAuthStatus(accountResponse, configResponse);
  } catch (error) {
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  }
}

export function getCodexAvailability(cwd) {
  const versionStatus = binaryAvailable(resolveCodexBinary(), ["--version"], { cwd });
  if (!versionStatus.available) {
    return versionStatus;
  }

  const appServerStatus = binaryAvailable(resolveCodexBinary(), ["app-server", "--help"], { cwd });
  if (!appServerStatus.available) {
    return {
      available: false,
      detail: `${versionStatus.detail}; advanced runtime unavailable: ${appServerStatus.detail}`
    };
  }

  return {
    available: true,
    detail: `${versionStatus.detail}; advanced runtime available`
  };
}

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const endpoint = env?.[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null;
  if (endpoint) {
    return {
      mode: "shared",
      label: "shared session",
      detail: "This Claude session is configured to reuse one shared Codex runtime.",
      endpoint
    };
  }

  return {
    mode: "direct",
    label: "direct startup",
    detail: "No shared Codex runtime is active yet. The first review or task command will start one on demand.",
    endpoint: null
  };
}

export async function getCodexAuthStatus(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null,
      requiresOpenaiAuth: null,
      provider: null
    };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, {
      env: options.env,
      reuseExistingBroker: true
    });
    return await getCodexAuthStatusFromClient(client, cwd);
  } catch (error) {
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
  }
}

// Codex's answers that say a turn is not running on the app-server that was asked: for good (the
// thread is gone, or already on another turn), or only so far (see END_TURN_SETTLE_MS).
const TURN_OVER = /expected active turn id|thread not (?:found|loaded)/i;
const TURN_NOT_ACTIVE = /no active turn/i;
const BROKER_GONE_CODES = new Set(["ENOENT", "ECONNREFUSED"]);
// How a broker of an older version answers a question it does not know: it passes it on to Codex, which
// refuses it ("Invalid request: unknown variant", or "method not found").
const UNKNOWN_METHOD_CODES = new Set([-32600, -32601]);
const END_TURN_POLL_MS = 200;
// Codex answers turn/start before the turn is active, and refuses to interrupt it in between. So
// "not active" is proof only once it has held this long.
const END_TURN_SETTLE_MS = 1000;
// The broker waits as long for the first turn of a subagent nobody owns any more.
const SUBAGENT_TURN_WAIT_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * End one turn through the broker, or see that it is over. Without a turn id (the job stopped before
 * Codex answered) the thread's own status is the proof.
 */
async function endTurn(client, { threadId, turnId }, deadline) {
  let detail = "no answer";
  let inactiveSince = null;
  while (Date.now() < deadline) {
    const options = { timeoutMs: Math.max(1, deadline - Date.now()) };
    let inactive = false;
    try {
      if (turnId) {
        await client.request("turn/interrupt", { threadId, turnId }, options);
        return { ended: true, interrupted: true, detail: `Interrupted ${turnId} on ${threadId}.` };
      }
      const { thread } = await client.request("thread/read", { threadId }, options);
      inactive = thread?.status?.type !== "active";
      detail = `thread ${threadId} is ${inactive ? "not" : "still"} active`;
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
      if (TURN_OVER.test(detail)) {
        return { ended: true, interrupted: false, detail };
      }
      inactive = TURN_NOT_ACTIVE.test(detail);
      if (!inactive && error?.rpcCode !== BROKER_BUSY_RPC_CODE) {
        return { ended: false, interrupted: false, detail };
      }
    }
    inactiveSince = inactive ? (inactiveSince ?? Date.now()) : null;
    if (inactive && Date.now() - inactiveSince >= END_TURN_SETTLE_MS) {
      return { ended: true, interrupted: false, detail };
    }
    await sleep(END_TURN_POLL_MS);
  }
  return { ended: false, interrupted: false, detail };
}

/**
 * End the turns of the subagents under a turn: interrupting it does not end those it started. Subagents
 * of another turn on the same thread belong to another job (one that resumed it) and are left alone.
 * Returns why one of them may still run, or null once none does. A subagent that is there but has no
 * turn yet is waited for, a moment only.
 */
async function endSubagentTurns(client, { threadId, turnId }, deadline) {
  const over = new Set();
  const turnsExpectedUntil = Date.now() + SUBAGENT_TURN_WAIT_MS;
  let detail = "no answer about its subagents";
  while (Date.now() < deadline) {
    let turns;
    try {
      ({ turns } = await client.request("broker/subagentTurns", { threadId, turnId }, { timeoutMs: Math.max(1, deadline - Date.now()) }));
    } catch (error) {
      if (UNKNOWN_METHOD_CODES.has(error?.rpcCode)) {
        return null; // A broker of an older version keeps no such list.
      }
      detail = error instanceof Error ? error.message : String(error);
      if (error?.rpcCode !== BROKER_BUSY_RPC_CODE) {
        return detail;
      }
      await sleep(END_TURN_POLL_MS);
      continue;
    }
    const open = (turns ?? []).filter((turn) => !over.has(`${turn.threadId} ${turn.turnId}`));
    if (open.length === 0) {
      return null;
    }
    const outcomes = await Promise.all(open.filter((turn) => turn.turnId).map(async (turn) => ({ turn, ...(await endTurn(client, turn, deadline)) })));
    for (const { turn, ended, detail: reason } of outcomes) {
      if (!ended) {
        return `subagent turn ${turn.turnId}: ${reason}`;
      }
      over.add(`${turn.threadId} ${turn.turnId}`);
    }
    if (outcomes.length === 0 && Date.now() >= turnsExpectedUntil) {
      return null;
    }
    detail = `subagent thread ${open[0].threadId} has not started its turn yet`;
    await sleep(END_TURN_POLL_MS);
  }
  return detail;
}

/**
 * End a job's turn on the workspace's shared broker, and those of its subagents. `interrupted` says
 * that this call ended the job's own turn, `ended` that none of them is running any more: Codex answers
 * turn/interrupt only after the turn has ended, and refuses it when no such turn is active. Bounded by
 * `timeoutMs`, connecting included; `timedOut` says that this limit ended the wait.
 */
export async function endSharedTurn(cwd, { threadId = null, turnId = null }, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const outcome = (ended, interrupted, detail) => ({
    attempted: Boolean(threadId),
    ended,
    interrupted,
    detail,
    // A timer can fire a moment early.
    timedOut: !ended && Date.now() >= deadline - 50
  });
  const brokerEndpoint = process.env[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null;
  if (!threadId || !brokerEndpoint) {
    return { ...outcome(true, false, threadId ? "no shared Codex runtime is running" : "no Codex thread was started"), attempted: false };
  }
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { brokerEndpoint, connectTimeoutMs: timeoutMs });
    const own = await endTurn(client, { threadId, turnId }, deadline);
    if (!own.ended) {
      return outcome(false, false, own.detail);
    }
    const open = await endSubagentTurns(client, { threadId, turnId }, deadline);
    return open ? outcome(false, own.interrupted, open) : outcome(true, own.interrupted, own.detail);
  } catch (error) {
    // A broker that is gone took its app-server, and so the turn, with it.
    return outcome(BROKER_GONE_CODES.has(error?.code), false, error instanceof Error ? error.message : String(error));
  } finally {
    await client?.close().catch(() => {});
  }
}

/** Tell the job which app-server runs it: its own (which cancel must see end), or the shared one. */
function reportAppServer(onProgress, client) {
  const pid = client.transport === "direct" ? (client.proc?.pid ?? null) : null;
  onProgress?.({ message: "", appServer: { pid, marker: getProcessStartMarker(pid) } });
}

export async function runAppServerReview(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    reportAppServer(options.onProgress, client);
    emitProgress(options.onProgress, "Starting Codex review thread.", "starting");
    const thread = await startThread(client, cwd, {
      model: options.model,
      sandbox: "read-only",
      ephemeral: true,
      threadName: options.threadName
    });
    const sourceThreadId = thread.thread.id;
    emitProgress(options.onProgress, `Thread ready (${sourceThreadId}).`, "starting", {
      threadId: sourceThreadId
    });
    const delivery = options.delivery ?? "inline";

    let accountRead = null;
    const turnState = await captureTurn(
      client,
      sourceThreadId,
      () =>
        client.request("review/start", {
          threadId: sourceThreadId,
          delivery,
          target: options.target
        }),
      {
        onProgress: options.onProgress,
        onTurnStarted: () => {
          accountRead = requestAccountRateLimits(client);
        },
        onResponse(response, state) {
          if (response.reviewThreadId) {
            state.threadIds.add(response.reviewThreadId);
            if (delivery === "detached") {
              state.threadId = response.reviewThreadId;
            }
          }
        }
      }
    );

    await settleAccountRead(accountRead);
    return {
      status: buildResultStatus(turnState),
      threadId: turnState.threadId,
      sourceThreadId,
      turnId: turnState.turnId,
      reviewText: turnState.reviewText,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr)
    };
  });
}

export async function importExternalAgentSession(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
  if (!options.sourcePath) {
    throw new Error("A Claude session source path is required.");
  }

  return withDirectAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Importing Claude session into Codex.", "transferring");
    try {
      await requestExternalAgentSessionImport(client, externalAgentSessionMigration(options.sourcePath, cwd));
    } catch (error) {
      if (error?.rpcCode === -32601) {
        throw new Error(
          "This Codex version does not support Claude session transfer. Update Codex with `npm install -g @openai/codex@latest`, then retry.",
          { cause: error }
        );
      }
      throw error;
    }
    const threadId = importedThreadIdForSource(options.sourcePath);
    if (!threadId) {
      const stderr = cleanCodexStderr(client.stderr);
      throw new Error(
        `Codex reported that the Claude import completed, but did not record an imported thread.${stderr ? `\n${stderr}` : " Check the Codex app-server logs for the underlying import error."}`
      );
    }
    emitProgress(options.onProgress, `Claude session imported (${threadId}).`, "completed", { threadId });
    return {
      threadId,
      stderr: cleanCodexStderr(client.stderr)
    };
  });
}

export async function runAppServerTurn(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    reportAppServer(options.onProgress, client);
    let threadId;
    let threadResponse;

    if (options.resumeThreadId) {
      emitProgress(options.onProgress, `Resuming thread ${options.resumeThreadId}.`, "starting");
      threadResponse = await resumeThread(client, options.resumeThreadId, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        ephemeral: false
      });
      threadId = threadResponse.thread.id;
    } else {
      emitProgress(options.onProgress, "Starting Codex task thread.", "starting");
      threadResponse = await startThread(client, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        ephemeral: options.persistThread ? false : true,
        threadName: options.persistThread ? options.threadName : options.threadName ?? null
      });
      threadId = threadResponse.thread.id;
    }

    emitProgress(options.onProgress, `Thread ready (${threadId}).`, "starting", {
      threadId
    });

    const prompt = options.prompt?.trim() || options.defaultPrompt || "";
    if (!prompt) {
      throw new Error("A prompt is required for this Codex run.");
    }

    const turnParams = {
      threadId,
      input: buildTurnInput(prompt),
      model: options.model ?? null,
      effort: options.effort ?? null,
      outputSchema: options.outputSchema ?? null,
      // Always explicit: a live thread keeps the sandbox of earlier turns across thread/resume, and a
      // per-turn override persists to later turns, so privilege must be decided on every turn.
      sandboxPolicy: options.sandboxPolicy ?? buildTurnSandboxPolicy(cwd, options.sandbox, threadResponse?.sandbox)
    };
    let accountRead = null;
    const turnState = await captureTurn(client, threadId, () => client.request("turn/start", turnParams), {
      onProgress: options.onProgress,
      onTurnStarted: (turn) => {
        options.controller?.attach({ client, ...turn });
        // A no-model account snapshot for capacity telemetry; not awaited, never fatal.
        accountRead = requestAccountRateLimits(client);
      },
      onTurnFinished: () => options.controller?.detach()
    });
    await settleAccountRead(accountRead);

    return {
      status: buildResultStatus(turnState),
      threadId,
      turnId: turnState.turnId,
      finalMessage: turnState.lastAgentMessage,
      answered: turnState.answered,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr),
      fileChanges: turnState.fileChanges,
      touchedFiles: collectTouchedFiles(turnState.fileChanges),
      commandExecutions: turnState.commandExecutions,
      tokenUsage: turnState.tokenUsage,
      subagentThreadCount: Math.max(0, turnState.threadIds.size - 1),
      runtime: {
        model: threadResponse?.model ?? options.model ?? null,
        reasoningEffort: threadResponse?.reasoningEffort ?? options.effort ?? null
      }
    };
  }, { disableBroker: options.disableBroker });
}

/** Run `fn(client)` against a Codex app-server (shared broker when available unless `direct`). */
export async function withCodexClient(cwd, fn, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
  return withAppServer(cwd, fn, { disableBroker: Boolean(options.direct) });
}

export { buildTurnInput };

export async function findLatestTaskThread(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    const response = await client.request("thread/list", {
      cwd,
      limit: 20,
      sortKey: "updated_at",
      sourceKinds: ["appServer"],
      searchTerm: TASK_THREAD_PREFIX
    });

    return (
      response.data.find((thread) => typeof thread.name === "string" && thread.name.startsWith(TASK_THREAD_PREFIX)) ??
      null
    );
  });
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt);
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage || "Codex did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  try {
    return {
      parsed: JSON.parse(rawOutput),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, TASK_THREAD_PREFIX };
