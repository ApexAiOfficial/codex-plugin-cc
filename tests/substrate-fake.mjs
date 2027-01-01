import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { writeExecutable } from "./helpers.mjs";

// A deliberately small fake `codex app-server` for transport, broker, and turn-liveness tests.
// Behavior is chosen at runtime with FAKE_SUBSTRATE_MODE, so one install serves direct clients and
// brokers alike (the broker inherits the environment). Every request is appended to a log file.
export function installSubstrateFake(binDir) {
  const logPath = path.join(binDir, "substrate-log.jsonl");
  // For FAKE_SUBSTRATE_MODE=mcp-tree: a stdio MCP server that ignores stdin EOF and SIGTERM, with a
  // helper process of its own, so an app-server that is merely signalled leaves both running.
  const mcpServerPath = path.join(binDir, "fake-mcp-server.js");
  fs.writeFileSync(
    mcpServerPath,
    `const fs = require("node:fs");
const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {});
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, event: "mcp-tree", child: process.pid, grandchild: helper.pid }) + "\\n");
setInterval(() => {}, 1000);
`,
    "utf8"
  );
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const LOG = ${JSON.stringify(logPath)};
const MODE = process.env.FAKE_SUBSTRATE_MODE || "normal";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli substrate-fake"); process.exit(0); }
if (args[0] === "app-server" && args[1] === "--help") { console.log("help"); process.exit(0); }
if (args[0] !== "app-server") { process.exit(1); }

let nextThread = 1;
let nextTurn = 1;
const threads = new Map();
function log(entry) { fs.appendFileSync(LOG, JSON.stringify({ pid: process.pid, ...entry }) + "\\n"); }
function send(message) { process.stdout.write(JSON.stringify(message) + "\\n"); }
function thread(id, extra = {}) { return { id, preview: "", ephemeral: true, modelProvider: "openai", createdAt: 0, updatedAt: 0, status: { type: "idle" }, path: null, cwd: process.cwd(), cliVersion: "fake", source: "appServer", agentNickname: null, agentRole: null, gitInfo: null, name: null, turns: [], parentThreadId: null, ...extra }; }
function turn(id, status = "inProgress") { return { id, status, items: [], error: null }; }
function complete(threadId, turnId, text) {
  send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m" + turnId, text, phase: "final_answer" } } });
  send({ method: "turn/completed", params: { threadId, turn: turn(turnId, "completed") } });
}
log({ event: "start", mode: MODE });
if (MODE === "ignore-term") {
  // An app-server that neither exits on stdin EOF nor on SIGTERM (a wedged process).
  process.on("SIGTERM", () => log({ event: "sigterm-ignored" }));
  setInterval(() => {}, 1000);
}
if (MODE === "mcp-tree") {
  require("node:child_process").spawn(process.execPath, [${JSON.stringify(mcpServerPath)}, LOG], { stdio: ["pipe", "ignore", "ignore"] });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  log({ method: message.method, params: message.params || null });
  const p = message.params || {};
  switch (message.method) {
    case "initialize":
      // A broker whose app-server never initializes never listens, so it misses its readiness wait.
      if (MODE === "hang-initialize") return;
      return send({ id: message.id, result: { userAgent: "substrate-fake" } });
    case "account/rateLimits/read": {
      if (MODE === "rate-limits-unsupported") {
        return send({ id: message.id, error: { code: -32601, message: "unsupported account/rateLimits/read" } });
      }
      const bucket = (limitId, used) => ({ limitId, limitName: null, normalModelSlug: null, primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 4102444800 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 4102444800 }, credits: null, individualLimit: null, spendControlReached: null, planType: "plus", rateLimitReachedType: null });
      return send({ id: message.id, result: { accountId: "acct-substrate", ordinaryUsageAllowed: true, rateLimits: bucket("codex", 10), rateLimitsByLimitId: { codex: bucket("codex", 10), codex_spark: bucket("codex_spark", 3) }, rateLimitResetCredits: null, rateLimitUpsell: null } });
    }
    case "thread/start": {
      if (MODE === "hang-thread-start") return;
      // Unique across fake instances so tests sharing one log never confuse threads.
      const id = "thr_" + process.pid + "_" + nextThread++;
      threads.set(id, { status: "idle", turns: [], ephemeral: p.ephemeral === true });
      send({ id: message.id, result: { thread: thread(id), model: "fake", sandbox: { type: "readOnly", networkAccess: false } } });
      const started = () => send({ method: "thread/started", params: { thread: thread(id) } });
      // "late-thread-started": the announcement arrives after the answer, when another client may be asking.
      return MODE === "late-thread-started" ? void setTimeout(started, 300) : started();
    }
    case "thread/resume": {
      if (MODE === "resume-unsupported") {
        // Codex CLI 0.144.1 against a thread store written by a newer Codex build.
        return send({ id: message.id, error: { code: -32600, message: "paginated_threads is not supported yet" } });
      }
      const id = p.threadId;
      threads.set(id, threads.get(id) || { status: "idle", turns: [] });
      const reply = () => send({ id: message.id, result: { thread: thread(id), model: "fake", sandbox: { type: "workspaceWrite", networkAccess: false, writableRoots: [] } } });
      // "slow-resume": the answer arrives late (loading MCP servers can take seconds), after a
      // client that gave up waiting may already have disconnected from the broker.
      if (MODE === "slow-resume") return void setTimeout(reply, 600);
      return reply();
    }
    case "thread/name/set":
      return send({ id: message.id, result: {} });
    case "command/exec":
      // Enough for the preflight probe: report a sandbox with the requested policy and no network.
      return send({ id: message.id, result: { exitCode: 0, stdout: JSON.stringify({ tools: { node: "fake" }, write: (p.sandboxPolicy || {}).type === "workspaceWrite", gitWrite: false, dockerDaemon: null, network: false, syncSpawnReliable: true }), stderr: "" } });
    case "thread/unsubscribe":
      return send({ id: message.id, result: { status: "unsubscribed" } });
    case "thread/read": {
      const record = threads.get(p.threadId) || { status: "notLoaded", turns: [] };
      if (p.includeTurns && record.ephemeral) {
        // Codex 0.157.1: an ephemeral thread has a status, but no turn list.
        return send({ id: message.id, error: { code: -32600, message: "ephemeral threads do not support includeTurns" } });
      }
      return send({ id: message.id, result: { thread: thread(p.threadId, { status: { type: record.status }, turns: p.includeTurns ? record.turns : [] }) } });
    }
    case "turn/interrupt": {
      // As Codex 0.157.1 does: the answer comes once the turn has ended, and a turn that is not
      // running is an error.
      const record = threads.get(p.threadId);
      if (!record) return send({ id: message.id, error: { code: -32600, message: "thread not found: " + p.threadId } });
      if (record.status !== "active") return send({ id: message.id, error: { code: -32600, message: "no active turn to interrupt" } });
      if (record.turnId && p.turnId !== record.turnId) {
        return send({ id: message.id, error: { code: -32600, message: "expected active turn id " + p.turnId + " but found " + record.turnId } });
      }
      if (MODE === "interrupt-fails") return send({ id: message.id, error: { code: -32603, message: "internal error" } });
      if (record.child && MODE === "subagent-refuses" && !fs.existsSync(LOG + ".allow")) {
        return send({ id: message.id, error: { code: -32603, message: "subagent will not stop" } });
      }
      if (record.child && MODE === "subagent-slow") {
        // Codex answers once the turn has ended, and this one takes its time.
        return void setTimeout(() => {
          record.status = "idle";
          log({ event: "subagent-over", threadId: p.threadId });
          send({ method: "turn/completed", params: { threadId: p.threadId, turn: turn(p.turnId, "interrupted") } });
          send({ id: message.id, result: {} });
        }, 1500);
      }
      if (MODE === "late-subagent-turn" && !record.child) {
        // A subagent whose thread, and then its turn, start while the parent is being interrupted.
        const child = "thr_" + process.pid + "_" + nextThread++;
        const childTurn = "turn_" + nextTurn++;
        threads.set(child, { status: "idle", turns: [], child: true });
        send({ method: "thread/started", params: { thread: thread(child, { parentThreadId: p.threadId }) } });
        setTimeout(() => { threads.get(child).status = "active"; log({ event: "active", threadId: child }); send({ method: "turn/started", params: { threadId: child, turn: turn(childTurn) } }); }, 300);
      }
      record.status = "idle";
      clearInterval(record.chatter);
      record.turns.push(turn(p.turnId, "interrupted"));
      send({ method: "turn/completed", params: { threadId: p.threadId, turn: turn(p.turnId, "interrupted") } });
      return send({ id: message.id, result: {} });
    }
    case "turn/start": {
      const threadId = p.threadId;
      const turnId = "turn_" + nextTurn++;
      const record = threads.get(threadId) || { status: "idle", turns: [] };
      record.turnId = turnId;
      threads.set(threadId, record);
      if (MODE === "late-activation") {
        // The turn is answered first and runs a moment later; until then it cannot be interrupted.
        send({ id: message.id, result: { turn: turn(turnId) } });
        setTimeout(() => { record.status = "active"; log({ event: "active", turnId }); send({ method: "turn/started", params: { threadId, turn: turn(turnId) } }); }, 500);
        return;
      }
      record.status = "active";
      if (MODE === "slow-turn-start") {
        // The turn runs, but its answer arrives late: its client may have left by then.
        setTimeout(() => send({ id: message.id, result: { turn: turn(turnId) } }), 600);
        return;
      }
      send({ id: message.id, result: { turn: turn(turnId) } });
      send({ method: "turn/started", params: { threadId, turn: turn(turnId) } });
      if (MODE === "subagent-slow" || MODE === "subagent-refuses" || MODE === "subagent-again") {
        // A subagent with a turn of its own; both run until they are interrupted. "again": each turn of
        // the parent resumes the same subagent, which is announced again.
        const child = (MODE === "subagent-again" && record.helper) || "thr_" + process.pid + "_" + nextThread++;
        record.helper = child;
        const childTurn = "turn_" + nextTurn++;
        threads.set(child, { status: "active", turns: [], child: true });
        send({ method: "thread/started", params: { thread: thread(child, { parentThreadId: threadId }) } });
        send({ method: "turn/started", params: { threadId: child, turn: turn(childTurn) } });
        log({ event: "subagent-runs", threadId: child });
        return;
      }
      if (MODE === "subagent" || MODE === "subagent-late") {
        const child = "thr_" + process.pid + "_" + nextThread++;
        threads.set(child, { status: "idle", turns: [] });
        const started = () => send({ method: "thread/started", params: { thread: thread(child, { parentThreadId: threadId, agentNickname: "helper" }) } });
        // "late": the subagent starts after the requesting client has already disconnected, while
        // the turn is still running (so another client can be streaming by then).
        if (MODE === "subagent-late") setTimeout(started, 700); else started();
      }
      if (MODE === "subagent-late") {
        setTimeout(() => { record.status = "idle"; complete(threadId, turnId, "late subagent turn done"); }, 2000);
        return;
      }
      if (MODE === "filechange-without-changes") {
        send({ method: "item/started", params: { threadId, turnId, item: { type: "fileChange", id: "fc", status: "inProgress" } } });
      }
      if (MODE === "retryable-error") {
        send({ method: "error", params: { threadId, turnId, willRetry: true, error: { message: "stream disconnected, retrying", codexErrorInfo: null, additionalDetails: null } } });
      }
      if (MODE === "fatal-error-inferred-completion") {
        send({ method: "error", params: { threadId, turnId, willRetry: false, error: { message: "model rejected the request", codexErrorInfo: "badRequest", additionalDetails: null } } });
        // No turn/completed: only the thread's status says that the turn has ended.
        record.status = "systemError";
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m" + turnId, text: "partial", phase: "final_answer" } } });
        return;
      }
      const say = (text, phase) => send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m" + turnId + phase, text, phase } } });
      if (MODE === "work-after-final") {
        // Upstream #826: a final answer, then more work in the same turn, then the real end.
        say("first answer", "final_answer");
        setTimeout(() => {
          send({ method: "item/completed", params: { threadId, turnId, item: { type: "fileChange", id: "late", status: "completed", changes: [{ path: "late.txt", kind: { type: "add" }, diff: "" }] } } });
          say("still tidying up", "commentary");
        }, 700);
        setTimeout(() => { record.status = "idle"; complete(threadId, turnId, "real answer"); }, 1500);
        return;
      }
      if (MODE === "answered-lost-completion" || MODE === "answered-system-error") {
        // The answer arrives, the thread ends, and turn/completed never does.
        say("the answer", "final_answer");
        say("closing remark", "commentary");
        record.status = MODE === "answered-system-error" ? "systemError" : "idle";
        return;
      }
      if (MODE === "phaseless-lost-completion") {
        // As an older Codex: the answer carries no phase, and turn/completed never arrives.
        say("the answer", null);
        record.status = "idle";
        return;
      }
      if (MODE === "lost-completion-then-next-turn") {
        // The turn ends without its completion event, and another client's turn already runs in the thread.
        setTimeout(() => { record.turns.push(turn(turnId, "completed"), turn("turn_next")); }, 150);
        return;
      }
      if (MODE === "lost-completion") {
        // The turn finishes server-side but its completion notification never arrives.
        setTimeout(() => { record.status = "idle"; record.turns.push(turn(turnId, "completed")); }, 150);
        return;
      }
      if (MODE === "silent-but-active") {
        // Quiet for a while (as during long reasoning), still active, then completes.
        setTimeout(() => { record.status = "idle"; complete(threadId, turnId, "finished after a quiet period"); }, 1500);
        return;
      }
      if (MODE === "exit-mid-turn") {
        setTimeout(() => process.exit(3), 150);
        return;
      }
      if (["hang-turn", "interrupt-fails", "late-subagent-turn", "late-thread-started"].includes(MODE)) {
        return;
      }
      if (MODE === "chatty-turn") {
        // Runs until it is interrupted, and keeps sending events for its thread.
        record.chatter = setInterval(() => send({ method: "item/started", params: { threadId, turnId, item: { type: "reasoning", id: "r" + turnId } } }), 40);
        return;
      }
      if (MODE === "telemetry") {
        send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: {
          total: { totalTokens: 900000, inputTokens: 880000, cachedInputTokens: 700000, cacheWriteInputTokens: 0, outputTokens: 20000, reasoningOutputTokens: 5000 },
          last: { totalTokens: 25840, inputTokens: 25000, cachedInputTokens: 20000, cacheWriteInputTokens: 0, outputTokens: 840, reasoningOutputTokens: 100 },
          modelContextWindow: 258400
        } } });
        record.status = "idle";
        complete(threadId, turnId, "fake turn done");
        // After turn/completed: the broker has no active client when this arrives.
        setTimeout(() => send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", limitName: null, normalModelSlug: null, primary: { usedPercent: 77, windowDurationMins: 300, resetsAt: 4102444800 }, secondary: null, credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null } } }), 150);
        return;
      }
      record.status = "idle";
      return complete(threadId, turnId, "fake turn done");
    }
    default:
      return send({ id: message.id, error: { code: -32601, message: "unsupported " + message.method } });
  }
});
`;
  writeExecutable(path.join(binDir, "codex"), source);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "codex.cmd"), `@echo off\r\nnode "%~dp0codex" %*\r\n`, "utf8");
  }
  return {
    logPath,
    // Whole lines only: the last one may still be being written.
    entries: () =>
      fs.existsSync(logPath)
        ? fs.readFileSync(logPath, "utf8").split("\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line))
        : []
  };
}
