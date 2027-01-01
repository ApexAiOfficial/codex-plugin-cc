// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

/**
 * @typedef {Error & { data?: unknown, rpcCode?: number }} ProtocolError
 * @typedef {import("./app-server-protocol").AppServerMethod} AppServerMethod
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").AppServerNotificationHandler} AppServerNotificationHandler
 * @typedef {import("./app-server-protocol").ClientInfo} ClientInfo
 * @typedef {import("./app-server-protocol").CodexAppServerClientOptions} CodexAppServerClientOptions
 * @typedef {import("./app-server-protocol").InitializeCapabilities} InitializeCapabilities
 */
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { ensureBrokerSession, loadBrokerSession } from "./broker-lifecycle.mjs";
import { createCapacityObserver } from "./capacity.mjs";
import { listDescendantProcesses, stopListedProcesses, terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../../.claude-plugin/plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

export const BROKER_ENDPOINT_ENV = "CODEX_COMPANION_APP_SERVER_ENDPOINT";
export const BROKER_BUSY_RPC_CODE = -32001;
export const RPC_TIMEOUT_CODE = -32003;
export const RPC_TIMEOUT_ENV = "CODEX_COMPANION_RPC_TIMEOUT_MS";
export const CODEX_BIN_ENV = "CODEX_COMPANION_CODEX_BIN";

/** The Codex executable to run; override when several installs coexist (for example a newer desktop build). */
export function resolveCodexBinary(env = process.env) {
  const configured = env?.[CODEX_BIN_ENV];
  return configured && configured.trim() ? configured.trim() : "codex";
}
// Healthy app-server RPCs answer in milliseconds; long work (turns, reviews) streams through
// notifications after an immediate response. This bound only catches a wedged transport.
const DEFAULT_RPC_TIMEOUT_MS = 120000;
const COMMAND_EXEC_GRACE_MS = 60000;
// Closing a spawned app-server: stdin EOF, then SIGTERM, then SIGKILL; never waiting longer than the
// deadline in all, so a wedged app-server cannot keep the broker or a worker from exiting. Its own
// processes that outlive it then get SIGTERM and, after a short grace, SIGKILL.
const CLOSE_TERM_MS = 50;
const CLOSE_KILL_MS = 2000;
const CLOSE_DEADLINE_MS = 4000;
const CLOSE_DESCENDANT_GRACE_MS = 1000;
// Windows only: the time for PowerShell to list those processes, and to verify them again.
const CLOSE_LIST_MS = 3000;
// How long the app-server's own exit may take to arrive after a write to it failed. The exit says
// more than the failed write, so it is the reason given if it comes in time.
const WRITE_FAILED_EXIT_MS = 1000;
// How long a broker connection may take to close before it is cut.
const BROKER_CLOSE_MS = 1000;

/** Wall-clock budget for one request; 0 disables. command/exec runs to completion before replying. */
export function resolveRpcTimeoutMs(method, params, override) {
  if (override != null) {
    return Math.max(0, Number(override) || 0);
  }
  if (method === "command/exec") {
    if (params?.disableTimeout) {
      return 0;
    }
    return (Number(params?.timeoutMs) || DEFAULT_RPC_TIMEOUT_MS) + COMMAND_EXEC_GRACE_MS;
  }
  const configured = process.env[RPC_TIMEOUT_ENV];
  if (configured != null && configured !== "") {
    return Math.max(0, Number(configured) || 0);
  }
  return DEFAULT_RPC_TIMEOUT_MS;
}

/** @type {ClientInfo} */
const DEFAULT_CLIENT_INFO = {
  title: "Codex Plugin",
  name: "Claude Code",
  version: PLUGIN_MANIFEST.version ?? "0.0.0"
};

/** @type {InitializeCapabilities} */
const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta",
    "item/commandExecution/outputDelta",
    "item/fileChange/outputDelta"
  ]
};

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = /** @type {ProtocolError} */ (new Error(message));
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

class AppServerClientBase {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    /** @type {ReturnType<typeof createCapacityObserver> | null} */
    this.capacityObserver = null;
    this.nextId = 1;
    this.stderr = "";
    this.closed = false;
    this.exitError = null;
    /** @type {AppServerNotificationHandler | null} */
    this.notificationHandler = null;
    this.lineBuffer = "";
    this.transport = "unknown";
    /** @type {Promise<void> | null} */
    this.closing = null;

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * @template {AppServerMethod} M
   * @param {M} method
   * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
   * @returns {Promise<import("./app-server-protocol").AppServerResponse<M>>}
   */
  request(method, params, options = {}) {
    if (this.closed) {
      throw new Error("codex app-server client is closed.");
    }
    if (this.exitResolved) {
      // The connection is gone; a new request could never be answered.
      return Promise.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }

    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = resolveRpcTimeoutMs(method, params, options.timeoutMs);

    return new Promise((resolve, reject) => {
      let timer = null;
      const settle = (fn) => (value) => {
        if (timer) {
          clearTimeout(timer);
        }
        fn(value);
      };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject), method });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(
              createProtocolError(`codex app-server did not answer ${method} within ${timeoutMs}ms; the app-server may be wedged.`, {
                code: RPC_TIMEOUT_CODE
              })
            );
          }
        }, timeoutMs);
        timer.unref?.();
      }
      try {
        this.sendMessage({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        settle(reject)(error);
      }
    });
  }

  notify(method, params = {}) {
    if (this.closed) {
      return;
    }
    this.sendMessage({ method, params });
  }

  handleChunk(chunk) {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      this.capacityObserver?.onResponse(pending.method, message.result, message.error);

      if (message.error) {
        pending.reject(createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method) {
      this.capacityObserver?.onNotification(message.method, message.params);
    }
    if (message.method && this.notificationHandler) {
      this.notificationHandler(/** @type {AppServerNotification} */ (message));
    }
  }

  handleServerRequest(message) {
    this.sendMessage({
      id: message.id,
      error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
    });
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.exitError = error ?? null;

    for (const pending of this.pending.values()) {
      pending.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  sendMessage(_message) {
    throw new Error("sendMessage must be implemented by subclasses.");
  }
}

class SpawnedCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "direct";
    // Capacity telemetry is observed where the real app-server is (direct workers and the shared
    // broker's own upstream connection), never on broker clients, so nothing is recorded twice.
    this.capacityObserver = createCapacityObserver({ cwd });
    // The end of the process itself. exitPromise is the end of the connection, which a failed
    // write or an unreadable line also brings about while the process goes on running.
    this.processGone = new Promise((resolve) => {
      this.resolveProcessGone = resolve;
    });
    /** @type {NodeJS.Timeout | null} */
    this.writeFailedTimer = null;
  }

  async initialize() {
    this.proc = spawn(resolveCodexBinary(this.options.env ?? process.env), ["app-server"], {
      cwd: this.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32" ? (process.env.SHELL || true) : false,
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      if (this.proc.pid === undefined) {
        this.resolveProcessGone(undefined);
      }
      this.handleExit(error);
    });

    this.proc.on("exit", (code, signal) => {
      this.resolveProcessGone(undefined);
      const stderr = this.stderr.trim();
      const detail =
        code === 0
          ? null
          : createProtocolError(
              `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${stderr ? `\n${stderr}` : ""}`
            );
      this.handleExit(detail);
    });

    // Without a listener, a write to an app-server that has just died ends this whole process.
    this.proc.stdin.on("error", (error) => {
      if (this.exitResolved || this.writeFailedTimer) {
        return;
      }
      const reason = /** @type {NodeJS.ErrnoException} */ (error).code ?? error.message;
      // Its exit usually follows at once and says more, so that gets the first word.
      this.writeFailedTimer = setTimeout(() => {
        this.handleExit(createProtocolError(`codex app-server no longer reads its input (${reason}).`));
      }, WRITE_FAILED_EXIT_MS);
    });

    this.readline = readline.createInterface({ input: this.proc.stdout });
    this.readline.on("line", (line) => {
      this.handleLine(line);
    });

    await this.request("initialize", {
      clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
    });
    this.notify("initialized", {});
  }

  handleExit(error) {
    clearTimeout(this.writeFailedTimer ?? undefined);
    super.handleExit(error);
  }

  close() {
    this.closing ??= this.closeOnce();
    return this.closing;
  }

  async closeOnce() {
    this.closed = true;
    // Bounded: queued capacity observations get a final flush before the connection goes away.
    await this.capacityObserver?.drain();

    if (this.readline) {
      this.readline.close();
    }

    const proc = this.proc;
    const running = () => Boolean(proc) && proc.exitCode === null && proc.signalCode === null;
    // The app-server's own children (stdio MCP servers; the native binary behind the npm `codex`
    // wrapper) are not stopped by signalling the app-server alone, and once it is gone they are
    // reparented and can no longer be found. So they are listed while it still runs, and any
    // that outlive it are stopped below (upstream #543). On Windows one look costs a PowerShell
    // start, so there is only the first; a later taskkill /T finds the tree itself.
    const descendants = new Map();
    let listed = false;
    const listDescendants = () => {
      if (running() && !(listed && process.platform === "win32")) {
        listed = true;
        for (const entry of listDescendantProcesses(proc.pid, { deadline: Date.now() + CLOSE_LIST_MS }) ?? []) {
          descendants.set(`${entry.pid}:${entry.marker}`, entry);
        }
      }
    };
    const signalAppServer = (signal) => {
      if (running()) {
        listDescendants();
        this.signalAppServer(signal);
      }
    };
    const timers = [];
    if (running()) {
      listDescendants();
      proc.stdin.end();
      timers.push(setTimeout(() => signalAppServer("SIGTERM"), CLOSE_TERM_MS));
      timers.push(setTimeout(() => signalAppServer("SIGKILL"), CLOSE_KILL_MS));
    }

    let deadline = null;
    const exited = await Promise.race([
      (proc ? this.processGone : this.exitPromise).then(() => true),
      new Promise((resolve) => {
        deadline = setTimeout(() => resolve(false), CLOSE_DEADLINE_MS);
      })
    ]);
    clearTimeout(deadline);
    for (const timer of timers) {
      clearTimeout(timer);
    }
    if (!exited) {
      // Give up waiting; anything still pending on this connection fails instead of hanging.
      this.handleExit(createProtocolError(`codex app-server did not exit within ${CLOSE_DEADLINE_MS}ms of being closed.`));
    }
    if (descendants.size > 0) {
      // Bounded: SIGTERM, then SIGKILL after a short grace, and only to verified incarnations.
      await stopListedProcesses([...descendants.values()], {
        graceMs: CLOSE_DESCENDANT_GRACE_MS,
        deadline: Date.now() + CLOSE_LIST_MS
      }).catch(() => {});
    }
  }

  signalAppServer(signal) {
    try {
      if (process.platform === "win32") {
        // With shell: true the direct child is cmd.exe: taskkill /T /F stops the whole tree.
        terminateProcessTree(this.proc.pid);
      } else {
        this.proc.kill(signal);
      }
    } catch {
      // Already gone, or not ours to signal any more; the deadline still bounds the wait.
    }
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (!stdin) {
      throw new Error("codex app-server stdin is not available.");
    }
    stdin.write(line);
  }
}

class BrokerCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "broker";
    this.endpoint = options.brokerEndpoint;
  }

  async initialize() {
    // `connectTimeoutMs` bounds both steps: a wedged broker accepts the connection and never answers.
    const timeoutMs = this.options.connectTimeoutMs;
    await new Promise((resolve, reject) => {
      const target = parseBrokerEndpoint(this.endpoint);
      if (timeoutMs) {
        const timer = setTimeout(() => reject(new Error(`the shared Codex runtime did not accept a connection within ${timeoutMs}ms`)), timeoutMs);
        void this.exitPromise.then(() => clearTimeout(timer));
        timer.unref?.();
      }
      this.socket = net.createConnection({ path: target.path });
      this.socket.setEncoding("utf8");
      this.socket.on("connect", resolve);
      this.socket.on("data", (chunk) => {
        this.handleChunk(chunk);
      });
      this.socket.on("error", (error) => {
        if (!this.exitResolved) {
          reject(error);
        }
        this.handleExit(error);
      });
      this.socket.on("close", () => {
        this.handleExit(this.exitError);
      });
    });

    await this.request(
      "initialize",
      {
        clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
      },
      timeoutMs ? { timeoutMs } : {}
    );
    this.notify("initialized", {});
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }

    this.closed = true;
    // A wedged broker never closes its end, and an open socket would keep this process alive.
    const timer = setTimeout(() => this.socket?.destroy(), BROKER_CLOSE_MS);
    if (this.socket) {
      this.socket.end();
    }
    await this.exitPromise;
    clearTimeout(timer);
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const socket = this.socket;
    if (!socket) {
      throw new Error("codex app-server broker connection is not connected.");
    }
    socket.write(line);
  }
}

export class CodexAppServerClient {
  static async connect(cwd, options = {}) {
    let brokerEndpoint = null;
    if (!options.disableBroker) {
      brokerEndpoint = options.brokerEndpoint ?? options.env?.[BROKER_ENDPOINT_ENV] ?? process.env[BROKER_ENDPOINT_ENV] ?? null;
      if (!brokerEndpoint && options.reuseExistingBroker) {
        brokerEndpoint = loadBrokerSession(cwd)?.endpoint ?? null;
      }
      if (!brokerEndpoint && !options.reuseExistingBroker) {
        const brokerSession = await ensureBrokerSession(cwd, { env: options.env });
        brokerEndpoint = brokerSession?.endpoint ?? null;
      }
    }
    const client = brokerEndpoint
      ? new BrokerCodexAppServerClient(cwd, { ...options, brokerEndpoint })
      : new SpawnedCodexAppServerClient(cwd, options);
    try {
      await client.initialize();
    } catch (error) {
      if (client instanceof BrokerCodexAppServerClient) {
        client.socket?.destroy();
      } else if (client.proc) {
        // Nobody gets this client, so nobody else could stop the app-server it started.
        await client.close().catch(() => {});
      }
      throw error;
    }
    return client;
  }
}
