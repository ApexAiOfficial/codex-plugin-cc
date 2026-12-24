#!/usr/bin/env node
// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "./lib/locking.mjs";
import { stopRecordedProcessTree } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  brokerCommandHint,
  clearBrokerSessionFile,
  clearBrokerUses,
  listBrokerUseStateFiles,
  LOG_FILE_ENV,
  loadBrokerSessionFile,
  PID_FILE_ENV,
  pruneBrokerUses,
  resolveBrokerStateFile,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { renderSessionLedger } from "./lib/ticket-commands.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const COMPANION_ENV = "CODEX_COMPANION";
const COMPANION_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "codex-companion.mjs");

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

// Names only this plugin exports: any line exporting one of them is ours.
const OWN_ENV_NAMES = [SESSION_ID_ENV, TRANSCRIPT_PATH_ENV, COMPANION_ENV];

/**
 * Write our exports to CLAUDE_ENV_FILE once each (upstream #528). SessionStart runs again on every
 * resume, /clear and compaction, and appending each time grew the file without bound. Our earlier
 * lines are dropped and the current ones go at the end (so they still win, as an append did);
 * every other line, other hooks' included, is kept byte for byte and in order. CLAUDE_PLUGIN_DATA
 * is a shared name, so only a line with our own value counts as ours. An unchanged file is not
 * rewritten; a change is written atomically (temp file, rename), through a symlink if it is one.
 * @param {Array<[string, unknown]>} entries
 */
function writeEnvExports(entries) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile) {
    return;
  }
  const desired = entries
    .filter(([, value]) => value != null && value !== "")
    .map(([name, value]) => `export ${name}=${shellEscape(value)}`);
  let current = "";
  let target = envFile;
  try {
    target = fs.realpathSync(envFile);
    current = fs.readFileSync(target, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
      throw error;
    }
  }
  const lines = current === "" ? [] : current.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const isOurs = (line) => desired.includes(line) || OWN_ENV_NAMES.some((name) => line.startsWith(`export ${name}=`));
  const next = [...lines.filter((line) => !isOurs(line)), ...desired].map((line) => `${line}\n`).join("");
  if (next !== current) {
    writeFileAtomic(target, next);
  }
}

function handleSessionStart(input) {
  writeEnvExports([
    [SESSION_ID_ENV, input.session_id],
    [TRANSCRIPT_PATH_ENV, input.transcript_path],
    [PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]],
    // The Bash tool does not see CLAUDE_PLUGIN_ROOT, so give Claude a stable handle on the runtime.
    [COMPANION_ENV, COMPANION_SCRIPT]
  ]);
  if (process.env.CLAUDE_ENV_FILE) {
    // Hints rendered below may then use "$CODEX_COMPANION", which the export above guarantees.
    process.env[COMPANION_ENV] = COMPANION_SCRIPT;
  }

  // Open tickets outlive sessions and compaction; surface them so Claude never loses track.
  // SessionStart stdout is added to Claude's context. Stay silent when there is nothing open.
  try {
    const cwd = input.cwd || process.cwd();
    const ledger = renderSessionLedger(resolveWorkspaceRoot(cwd), COMPANION_SCRIPT);
    if (ledger) {
      process.stdout.write(ledger);
    }
  } catch {
    // Never let ledger rendering break session startup.
  }
}

// Claude Code kills the hook after 5 s (hooks.json).
const SESSION_END_BUDGET_MS = 4500;

async function handleSessionEnd(input) {
  const deadline = Date.now() + SESSION_END_BUDGET_MS;
  const cwd = input.cwd || process.cwd();
  const ownStateFile = resolveBrokerStateFile(cwd);
  // This directory's broker, and every other workspace's broker this session used: a session that
  // worked in a worktree or a second repository ends here, not there (upstream #543, #380).
  const stateFiles = new Set([ownStateFile, ...listBrokerUseStateFiles(input.session_id)]);
  // Settled, not all: one unreadable or unstoppable broker must not cut short the others' stops.
  const outcomes = await Promise.allSettled([...stateFiles].map((stateFile) => endBroker(stateFile, stateFile === ownStateFile, deadline)));
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      process.stderr.write(`[codex] A shared broker could not be ended: ${reason}\n`);
    }
  }
  clearBrokerUses(input.session_id);
  pruneBrokerUses();
}

async function endBroker(stateFile, useEnvFallback, deadline) {
  const brokerSession =
    loadBrokerSessionFile(stateFile) ??
    (useEnvFallback && process.env[BROKER_ENDPOINT_ENV]
      ? {
          endpoint: process.env[BROKER_ENDPOINT_ENV],
          pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null
        }
      : null);
  if (!brokerSession) {
    return;
  }
  const brokerEndpoint = brokerSession.endpoint ?? null;
  const pidFile = brokerSession.pidFile ?? null;
  const logFile = brokerSession.logFile ?? null;
  const sessionDir = brokerSession.sessionDir ?? null;
  const pid = brokerSession.pid ?? null;
  const pidMarker = brokerSession.pidMarker ?? null;

  let shutdownAccepted = false;
  if (brokerEndpoint) {
    // The broker is per workspace, so another Claude session may still be using it. A busy broker
    // declines and later exits on its own once idle.
    let answer = await sendBrokerShutdown(brokerEndpoint, { ifIdle: true });
    if (answer.unreachable) {
      // Only an endpoint that stays unreachable means the broker cannot be asked.
      await new Promise((resolve) => setTimeout(resolve, 250));
      answer = await sendBrokerShutdown(brokerEndpoint, { ifIdle: true });
    }
    if (!answer.shutdown) {
      return;
    }
    shutdownAccepted = !answer.unreachable;
  }

  // Jobs are deliberately left alone. Background workers own a private app-server (not this
  // session's broker), so they finish and persist their results after the session ends. That
  // matters because SessionEnd also fires on /clear and resume, not only on a real exit.
  const teardown = await teardownBrokerSession({
    endpoint: brokerEndpoint,
    pidFile,
    logFile,
    sessionDir,
    pid,
    // A broker that accepted broker/shutdown exits by itself: give it a moment, then stop it (and
    // its app-server) only if the pid is still that broker. On Windows that check is a PowerShell
    // query, which can take seconds: when no time is left for it, the broker is left alone, keeps its
    // record, and exits by itself once idle.
    stop: (target) =>
      stopRecordedProcessTree(target, pidMarker, {
        commandHint: brokerCommandHint(brokerSession),
        waitFirstMs: shutdownAccepted ? 1000 : 0,
        graceMs: 1500,
        killWaitMs: 500,
        descendantGraceMs: 200,
        deadline
      })
  });
  if (!teardown.removed) {
    // Keep its record: it is the only handle on a broker that may still be running.
    process.stderr.write(`[codex] The shared broker (pid ${pid}) could not be stopped (${teardown.reason ?? "unknown"}); its record was kept.\n`);
    return;
  }
  clearBrokerSessionFile(stateFile, brokerEndpoint ? { endpoint: brokerEndpoint } : {});
}

async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
