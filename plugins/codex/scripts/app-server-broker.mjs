#!/usr/bin/env node
// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);
// Requests that subscribe the shared upstream connection to a thread (by params or result).
const THREAD_CLAIMING_METHODS = new Set(["thread/start", "thread/resume", "thread/fork", "turn/start", "review/start", "thread/compact/start"]);
const UNSUBSCRIBE_WAIT_MS = 5000;
const ORPHAN_INTERRUPT_MS = 10000;
// How long an unowned turn may take to become active: Codex answers turn/start, and announces a
// subagent's thread, a moment before the turn itself runs, and refuses to interrupt it until then.
const ORPHAN_TURN_SETTLE_MS = 2000;
const ORPHAN_TURN_POLL_MS = 100;
// A broker with no clients for this long exits on its own, so a Claude session that ended without
// SessionEnd (crash, killed terminal) cannot leave it running forever.
const IDLE_EXIT_ENV = "CODEX_COMPANION_BROKER_IDLE_MS";
const DEFAULT_IDLE_EXIT_MS = 30 * 60 * 1000;

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function threadIdsFromResult(method, params, result) {
  const ids = new Set();
  if (params?.threadId) {
    ids.add(params.threadId);
  }
  if (result?.thread?.id) {
    ids.add(result.thread.id);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    ids.add(result.reviewThreadId);
  }
  return ids;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function isInterruptRequest(message) {
  return message?.method === "turn/interrupt";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>] [--state-file <path>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint", "state-file"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  // The workspace's broker.json, written by whoever started this broker once it was ready.
  const stateFile = options["state-file"] ? path.resolve(options["state-file"]) : null;
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequestSocket = null;
  let activeStreamSocket = null;
  let activeStreamThreadIds = null;
  let terminating = false;
  const sockets = new Set();

  // Thread subscription ownership. Starting or resuming a thread subscribes the shared upstream
  // connection; without a matching thread/unsubscribe, finished threads (and their subagents and
  // MCP runtimes) stay loaded for the broker's lifetime. A thread is unsubscribed once its last
  // downstream owner disconnects.
  const socketThreads = new Map();
  const threadOwners = new Map();
  const pendingUnsubscribes = new Map();
  // Threads started with no owner left (a subagent whose parent's clients all disconnected). Their
  // notifications go to no one: a client streaming its own turn would count them as its subagents.
  const orphanThreads = new Set();
  // The turn of each thread (`running` once Codex has announced it), and the last one that ended
  // there (its turn/completed can be handled before the answer that names the turn).
  const activeTurns = new Map();
  const endedTurns = new Map();
  // Subagent threads whose first turn has not been announced yet.
  const subagentsBeforeTurn = new Set();
  // The parent thread of each subagent thread seen here, and the parent's turn that started it; then
  // the same for each turn of a subagent. A cancel asks for the turns under its own turn only: another
  // job can have resumed the thread, and its subagents are not to be touched.
  const parentThreads = new Map();
  const parentTurns = new Map();
  // Sockets with a request awaiting the app-server's answer.
  const requestsInFlight = new Set();

  function claimThread(socket, threadId) {
    if (!threadId || socket.destroyed) {
      return;
    }
    if (!socketThreads.has(socket)) {
      socketThreads.set(socket, new Set());
    }
    socketThreads.get(socket).add(threadId);
    orphanThreads.delete(threadId);
    if (!threadOwners.has(threadId)) {
      threadOwners.set(threadId, new Set());
    }
    threadOwners.get(threadId).add(socket);
  }

  const turnKey = (threadId, turnId) => `${threadId} ${turnId}`;

  /** Remember under which turn of its parent a subagent's turn started: for its first, the one that started the thread. */
  function noteParentTurn(threadId, turnId, first) {
    const born = parentThreads.get(threadId);
    if (born && turnId && !parentTurns.has(turnKey(threadId, turnId))) {
      const latest = activeTurns.get(born.threadId)?.turnId ?? endedTurns.get(born.threadId) ?? null;
      parentTurns.set(turnKey(threadId, turnId), first ? born : { threadId: born.threadId, turnId: latest });
    }
  }

  function noteTurnStarted(threadId, turnId, running) {
    noteParentTurn(threadId, turnId, subagentsBeforeTurn.has(threadId));
    subagentsBeforeTurn.delete(threadId);
    if (threadId && turnId && endedTurns.get(threadId) !== turnId) {
      const known = activeTurns.get(threadId);
      activeTurns.set(threadId, { turnId, running: running || (known?.turnId === turnId && known.running) });
    }
  }

  /**
   * Interrupt the turn of a thread nobody owns any more: its client was killed or cancelled, so no
   * one would get the result, and a turn that may write must not go on unseen. A turn that is known
   * to come but does not run yet is waited for, a moment only. False when Codex refused.
   */
  async function interruptOrphanTurn(threadId, unowned) {
    const settled = Date.now() + ORPHAN_TURN_SETTLE_MS;
    while (unowned()) {
      const turn = activeTurns.get(threadId);
      if (!turn && !subagentsBeforeTurn.has(threadId)) {
        return true;
      }
      if (turn) {
        try {
          await appClient.request("turn/interrupt", { threadId, turnId: turn.turnId }, { timeoutMs: ORPHAN_INTERRUPT_MS });
          return true;
        } catch (error) {
          const notRunningYet = /no active turn/i.test(error.message) && !turn.running && Date.now() < settled;
          if (!notRunningYet) {
            process.stderr.write(`[broker] turn/interrupt ${turn.turnId} on ${threadId} failed: ${error.message}\n`);
            return false;
          }
        }
      } else if (Date.now() >= settled) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, ORPHAN_TURN_POLL_MS));
    }
    return true;
  }

  /**
   * The turns of the subagents under a turn (under any turn of the thread without `rootTurnId`) that are
   * not known to have ended, `turnId` null for one that has not started its first. Whether they still run
   * is for Codex to say.
   */
  function openSubagentTurns(rootThreadId, rootTurnId) {
    const parentOf = (threadId, turnId) => parentTurns.get(turnKey(threadId, turnId)) ?? parentThreads.get(threadId);
    const isUnderRoot = (threadId, turnId) => {
      const seen = new Set();
      for (let parent = parentOf(threadId, turnId); parent && !seen.has(parent); parent = parentOf(parent.threadId, parent.turnId)) {
        if (parent.threadId === rootThreadId) {
          return !rootTurnId || !parent.turnId || parent.turnId === rootTurnId;
        }
        seen.add(parent);
      }
      return false;
    };
    return [...parentThreads.keys()]
      .filter((threadId) => activeTurns.has(threadId) || subagentsBeforeTurn.has(threadId))
      .map((threadId) => ({ threadId, turnId: activeTurns.get(threadId)?.turnId ?? null }))
      .filter(({ threadId, turnId }) => isUnderRoot(threadId, turnId));
  }

  function unsubscribeWhenUnowned(threadId) {
    const unowned = () => !terminating && !threadOwners.get(threadId)?.size;
    const run = async () => {
      if (!unowned()) {
        return;
      }
      const interrupted = await interruptOrphanTurn(threadId, unowned);
      if (!unowned()) {
        return;
      }
      threadOwners.delete(threadId);
      if (interrupted) {
        activeTurns.delete(threadId);
      }
      endedTurns.delete(threadId);
      subagentsBeforeTurn.delete(threadId);
      try {
        await appClient.request("thread/unsubscribe", { threadId }, { timeoutMs: 30000 });
        // Nothing more arrives for an unsubscribed thread; keep the orphan marker only on failure.
        orphanThreads.delete(threadId);
      } catch (error) {
        process.stderr.write(`[broker] thread/unsubscribe ${threadId} failed: ${error.message}\n`);
      }
    };
    // Never reuse a sent unsubscribe: chain a fresh one that re-checks ownership when it runs.
    const previous = pendingUnsubscribes.get(threadId) ?? Promise.resolve();
    const next = previous.then(run, run).finally(() => {
      if (pendingUnsubscribes.get(threadId) === next) {
        pendingUnsubscribes.delete(threadId);
      }
    });
    pendingUnsubscribes.set(threadId, next);
  }

  function releaseSocketThreads(socket) {
    const threads = socketThreads.get(socket);
    socketThreads.delete(socket);
    for (const threadId of threads ?? []) {
      const owners = threadOwners.get(threadId);
      owners?.delete(socket);
      if (!owners || owners.size === 0) {
        // What it still sends goes to no one, least of all to the next client that streams.
        orphanThreads.add(threadId);
        unsubscribeWhenUnowned(threadId);
      }
    }
  }

  /** A request for a thread must not race that thread's in-flight unsubscribe. */
  async function awaitThreadUnsubscribe(threadId) {
    const pending = threadId ? pendingUnsubscribes.get(threadId) : null;
    if (!pending) {
      return true;
    }
    let timer = null;
    const settled = await Promise.race([
      pending.then(() => true, () => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), UNSUBSCRIBE_WAIT_MS);
      })
    ]);
    clearTimeout(timer);
    return settled;
  }

  function clearSocketOwnership(socket) {
    // A request still in flight for a departed client stays active until it settles: until then
    // its notifications go nowhere and other clients wait (busy), as they did while it was connected.
    if (activeRequestSocket === socket && !requestsInFlight.has(socket)) {
      activeRequestSocket = null;
    }
    if (activeStreamSocket === socket) {
      activeStreamSocket = null;
      activeStreamThreadIds = null;
    }
  }

  function routeNotification(message) {
    if (message.method === "turn/started") {
      noteTurnStarted(message.params?.threadId, message.params?.turn?.id, true);
    } else if (message.method === "turn/completed" && message.params?.threadId) {
      endedTurns.set(message.params.threadId, message.params.turn?.id);
      activeTurns.delete(message.params.threadId);
    }
    const target = activeRequestSocket ?? activeStreamSocket;
    if (message.method === "thread/started" && message.params?.thread?.id) {
      const threadId = message.params.thread.id;
      const parentThreadId = message.params.thread.parentThreadId ?? null;
      // Announced after the answer that named it, a thread already has its owner (or that one has left). The
      // client asking by now must not become one too: the thread's turn would outlive its own client.
      const settled = threadOwners.get(threadId)?.size > 0 || orphanThreads.has(threadId);
      if (!parentThreadId && settled && !threadOwners.get(threadId)?.has(target)) {
        return;
      }
      // A subagent belongs to its parent's owners only, never to whichever client happens to be
      // streaming when it starts; a top-level thread belongs to the socket receiving the stream.
      const owners = parentThreadId ? [...(threadOwners.get(parentThreadId) ?? [])] : target ? [target] : [];
      // Announced again after its turns were forgotten, a subagent was resumed by the parent's present turn.
      const known = activeTurns.has(threadId) || endedTurns.has(threadId) || subagentsBeforeTurn.has(threadId);
      if (parentThreadId && !(parentThreads.has(threadId) && known)) {
        const parentTurnId = activeTurns.get(parentThreadId)?.turnId ?? endedTurns.get(parentThreadId) ?? null;
        parentThreads.set(threadId, { threadId: parentThreadId, turnId: parentTurnId });
        // Its first turn can be announced before the thread itself is.
        noteParentTurn(threadId, activeTurns.get(threadId)?.turnId, true);
      }
      if (parentThreadId && !activeTurns.has(threadId) && !endedTurns.has(threadId)) {
        subagentsBeforeTurn.add(threadId);
      }
      for (const owner of owners) {
        claimThread(owner, threadId);
      }
      if (!threadOwners.get(threadId)?.size) {
        // Nobody is left to own it: a subagent that started after its parent's last client
        // disconnected. Release it now, or it stays loaded for the broker's lifetime.
        orphanThreads.add(threadId);
        unsubscribeWhenUnowned(threadId);
      }
    }
    const notificationThreadId = message.params?.threadId ?? message.params?.thread?.id ?? null;
    if (notificationThreadId && orphanThreads.has(notificationThreadId)) {
      return;
    }
    if (!target) {
      return;
    }
    send(target, message);
    if (message.method === "turn/completed" && activeStreamSocket === target) {
      const threadId = message.params?.threadId ?? null;
      if (!threadId || !activeStreamThreadIds || activeStreamThreadIds.has(threadId)) {
        activeStreamSocket = null;
        activeStreamThreadIds = null;
        if (activeRequestSocket === target) {
          activeRequestSocket = null;
        }
      }
    }
  }

  /** Remove broker.json if it still records this broker, so no caller probes a broker that is gone. */
  function clearOwnRecord() {
    if (!stateFile) {
      return;
    }
    try {
      if (JSON.parse(fs.readFileSync(stateFile, "utf8"))?.endpoint === endpoint) {
        fs.rmSync(stateFile, { force: true });
      }
    } catch {
      // Missing, unreadable, or already replaced: nothing of ours to remove.
    }
  }

  // Shutdown runs once, whichever of broker/shutdown, idle exit, app-server exit or a signal asks
  // first, and every step is bounded: the app-server close escalates to SIGKILL and gives up after
  // a deadline, and clients that do not close their end are disconnected.
  let shutdownPromise = null;
  function shutdown(server) {
    shutdownPromise ??= (async () => {
      terminating = true;
      clearOwnRecord();
      for (const socket of sockets) {
        socket.end();
      }
      await appClient.close().catch(() => {});
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      if (listenTarget.kind === "unix") {
        fs.rmSync(listenTarget.path, { force: true });
      }
      if (pidFile) {
        fs.rmSync(pidFile, { force: true });
      }
    })();
    return shutdownPromise;
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", async (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");

        if (!line.trim()) {
          continue;
        }

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, {
            id: null,
            error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
          });
          continue;
        }

        if (message.id !== undefined && message.method === "initialize") {
          send(socket, {
            id: message.id,
            result: {
              userAgent: "codex-companion-broker"
            }
          });
          continue;
        }

        if (message.method === "initialized" && message.id === undefined) {
          continue;
        }

        if (message.id !== undefined && message.method === "broker/shutdown") {
          // SessionEnd of one Claude session must not kill a broker another session is using:
          // with ifIdle, decline while any other client is connected or a request is in flight.
          const others = [...sockets].filter((candidate) => candidate !== socket && !candidate.destroyed);
          if (message.params?.ifIdle && (others.length > 0 || activeRequestSocket || activeStreamSocket)) {
            send(socket, { id: message.id, result: { shutdown: false, reason: "busy", clients: others.length } });
            continue;
          }
          send(socket, { id: message.id, result: { shutdown: true } });
          await shutdown(server);
          process.exit(0);
        }

        if (message.id === undefined) {
          continue;
        }

        if (message.method === "broker/subagentTurns") {
          // Answered from what the broker has seen, so also while another client's turn is running.
          send(socket, { id: message.id, result: { turns: openSubagentTurns(message.params?.threadId, message.params?.turnId) } });
          continue;
        }

        const allowInterruptDuringActiveStream =
          isInterruptRequest(message) && activeStreamSocket && activeStreamSocket !== socket && !activeRequestSocket;

        if (
          ((activeRequestSocket && activeRequestSocket !== socket) || (activeStreamSocket && activeStreamSocket !== socket)) &&
          !allowInterruptDuringActiveStream
        ) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
          });
          continue;
        }

        if (allowInterruptDuringActiveStream) {
          try {
            const result = await appClient.request(message.method, message.params ?? {});
            send(socket, { id: message.id, result });
          } catch (error) {
            send(socket, {
              id: message.id,
              error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
            });
          }
          continue;
        }

        const isStreaming = STREAMING_METHODS.has(message.method);
        const claims = THREAD_CLAIMING_METHODS.has(message.method);
        if (claims && !(await awaitThreadUnsubscribe(message.params?.threadId))) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is still releasing this thread; retry.")
          });
          continue;
        }
        activeRequestSocket = socket;
        requestsInFlight.add(socket);

        try {
          const result = await appClient.request(message.method, message.params ?? {});
          requestsInFlight.delete(socket);
          if (claims) {
            const threadIds = threadIdsFromResult(message.method, message.params ?? {}, result);
            if (isStreaming) {
              noteTurnStarted(result?.reviewThreadId ?? message.params?.threadId, result?.turn?.id, false);
            }
            if (socket.destroyed) {
              // The requester left before the answer (a slow thread/resume, #706). Its close handler
              // already ran, and a closed socket can own nothing, so release what the request just
              // subscribed unless another client owns it; until then nobody receives its events.
              for (const threadId of threadIds) {
                if (!threadOwners.get(threadId)?.size) {
                  orphanThreads.add(threadId);
                  unsubscribeWhenUnowned(threadId);
                }
              }
            } else {
              for (const threadId of threadIds) {
                claimThread(socket, threadId);
              }
            }
          }
          send(socket, { id: message.id, result });
          if (isStreaming && !socket.destroyed) {
            activeStreamSocket = socket;
            activeStreamThreadIds = buildStreamThreadIds(message.method, message.params ?? {}, result);
          }
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
        } catch (error) {
          requestsInFlight.delete(socket);
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
          });
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
          if (activeStreamSocket === socket && !isStreaming) {
            activeStreamSocket = null;
          }
        }
      }
    });

    socket.on("close", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
      releaseSocketThreads(socket);
      armIdleExit();
    });

    socket.on("error", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
      releaseSocketThreads(socket);
    });
  });

  const idleExitMs = Number(process.env[IDLE_EXIT_ENV] ?? DEFAULT_IDLE_EXIT_MS);
  let idleTimer = null;
  function armIdleExit() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (!(idleExitMs > 0) || sockets.size > 0) {
      return;
    }
    idleTimer = setTimeout(async () => {
      if (sockets.size === 0 && !terminating) {
        process.stderr.write(`[broker] idle for ${idleExitMs}ms with no clients; exiting.\n`);
        await shutdown(server);
        process.exit(0);
      }
    }, idleExitMs);
    idleTimer.unref?.();
  }
  server.on("connection", () => armIdleExit());
  server.on("listening", () => armIdleExit());

  // Without its app-server the broker can accept connections but never serve them; exit so the
  // next caller sees a dead endpoint and starts a healthy broker instead of wedging on this one.
  appClient.exitPromise.then(async () => {
    if (terminating) {
      return;
    }
    process.stderr.write(`[broker] codex app-server exited${appClient.exitError ? `: ${appClient.exitError.message}` : ""}; shutting down.\n`);
    await shutdown(server);
    process.exit(1);
  });

  process.on("SIGTERM", async () => {
    await shutdown(server);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server);
    process.exit(0);
  });

  server.listen(listenTarget.path);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
