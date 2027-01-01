import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { initGitRepo, makeTempDir } from "./helpers.mjs";
import { installSubstrateFake } from "./substrate-fake.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import {
  clearBrokerUses,
  ensureBrokerSession,
  listBrokerUseStateFiles,
  loadBrokerSession,
  pruneBrokerUses,
  recordBrokerUse,
  saveBrokerSession,
  sendBrokerShutdown
} from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { endSharedTurn, runAppServerTurn } from "../plugins/codex/scripts/lib/codex.mjs";
import { getProcessStartMarker, isProcessAlive } from "../plugins/codex/scripts/lib/process.mjs";
import { resolveTicketFile, upsertJob } from "../plugins/codex/scripts/lib/state.mjs";
import { run } from "./helpers.mjs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "codex-companion.mjs");
const SESSION_HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "session-lifecycle-hook.mjs");

// Regression tests for the transport/broker substrate, cross-checked against upstream reports:
// openai/codex-plugin-cc #302 (unbounded waits), #453 (zombie broker), #574 (false success),
// #706/#707 (retained thread subscriptions), #740 (sandbox on live resume), #762/#768 (broker
// teardown vs readiness), #775 (fileChange without changes).

const binDir = makeTempDir();
const fake = installSubstrateFake(binDir);
process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;

async function waitFor(predicate, { timeoutMs = 10000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

function withEnv(values, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
  return Promise.resolve()
    .then(fn)
    .finally(restore);
}

function repo() {
  const dir = makeTempDir();
  initGitRepo(dir);
  return dir;
}

function turnStarts(since = 0) {
  return fake.entries().slice(since).filter((entry) => entry.method === "turn/start");
}

// ------------------------------------------------------------------------------------------
// Transport and turn liveness (#302, #453 root cause)

test("an RPC the app-server never answers fails with a bounded timeout", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "hang-thread-start", CODEX_COMPANION_RPC_TIMEOUT_MS: "300" }, async () => {
    const client = await CodexAppServerClient.connect(repo(), { disableBroker: true });
    const started = Date.now();
    await assert.rejects(client.request("thread/start", { cwd: process.cwd() }), /did not answer thread\/start within 300ms/);
    assert.ok(Date.now() - started < 3000);
    await client.close();
  }));

test("requests on a dead connection fail immediately instead of hanging", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "exit-mid-turn", CODEX_COMPANION_RPC_TIMEOUT_MS: "0" }, async () => {
    const client = await CodexAppServerClient.connect(repo(), { disableBroker: true });
    const { thread } = await client.request("thread/start", {});
    await client.request("turn/start", { threadId: thread.id, input: [] });
    await client.exitPromise;
    await assert.rejects(client.request("thread/read", { threadId: thread.id }), /exited|closed/);
    await client.close();
  }));

test("a turn fails fast when the app-server dies mid-turn", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "exit-mid-turn" }, async () => {
    const started = Date.now();
    await assert.rejects(
      runAppServerTurn(repo(), { prompt: "work", disableBroker: true }),
      /connection closed before the turn completed/
    );
    assert.ok(Date.now() - started < 5000);
  }));

// What Node reports when the other end of a pipe is gone.
const brokenPipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });

test("a failed write to the app-server fails the request, not the whole command", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "hang-thread-start", CODEX_COMPANION_RPC_TIMEOUT_MS: "0" }, async () => {
    const client = await CodexAppServerClient.connect(repo(), { disableBroker: true });
    const unanswered = client.request("thread/start", {});
    client.proc.stdin.emit("error", brokenPipe());
    await assert.rejects(unanswered, /no longer reads its input \(EPIPE\)/);
    await client.close();
  }));

test("when the app-server's end follows a failed write, the end is the reason given", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "exit-mid-turn", CODEX_COMPANION_RPC_TIMEOUT_MS: "0" }, async () => {
    const client = await CodexAppServerClient.connect(repo(), { disableBroker: true });
    const { thread } = await client.request("thread/start", {});
    await client.request("turn/start", { threadId: thread.id, input: [] });
    client.proc.stdin.destroy(brokenPipe());
    await assert.rejects(client.request("thread/read", { threadId: thread.id }), /exited unexpectedly \(exit 3\)/);
    await client.close();
  }));

test("a turn whose completion event is lost is recovered from the thread record", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "lost-completion", CODEX_COMPANION_TURN_PROBE_MS: "300" }, async () => {
    const result = await runAppServerTurn(repo(), { prompt: "work", persistThread: true, disableBroker: true });
    assert.equal(result.turn.status, "completed");
    assert.equal(result.status, 0);
  }));

test("a turn whose completion event is lost ends although the thread's next turn already runs", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "lost-completion-then-next-turn", CODEX_COMPANION_TURN_PROBE_MS: "300" }, async () => {
    const result = await runAppServerTurn(repo(), { prompt: "work", persistThread: true, disableBroker: true });
    assert.equal(result.turn.status, "completed");
    assert.notEqual(result.turn.id, "turn_next");
  }));

test("an answer without a phase counts when an ephemeral thread ends without a completion event", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "phaseless-lost-completion", CODEX_COMPANION_TURN_PROBE_MS: "300" }, async () => {
    const result = await runAppServerTurn(repo(), { prompt: "work", disableBroker: true });
    assert.equal(result.status, 0);
    assert.equal(result.finalMessage, "the answer");
  }));

test("a final answer does not end a turn that the app-server still calls active", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "work-after-final" }, async () => {
    const result = await runAppServerTurn(repo(), { prompt: "work", sandbox: "workspace-write", disableBroker: true });
    assert.equal(result.status, 0);
    assert.equal(result.finalMessage, "real answer");
    assert.deepEqual(result.touchedFiles, ["late.txt"], "work after the first answer belongs to the result");
  }));

test("an ephemeral thread without a completion event ends when the app-server calls it idle", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "answered-lost-completion" }, async () => {
    const started = Date.now();
    const result = await runAppServerTurn(repo(), { prompt: "work", disableBroker: true });
    assert.equal(result.status, 0);
    assert.equal(result.finalMessage, "the answer");
    assert.ok(Date.now() - started < 5000, "it does not wait for the two-minute watchdog");
  }));

test("a thread that ended in a system error is not reported as completed", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "answered-system-error" }, async () => {
    const result = await runAppServerTurn(repo(), { prompt: "work", disableBroker: true });
    assert.equal(result.status, 1);
    assert.equal(result.turn.status, "failed");
  }));

test("an ephemeral thread that went idle without an answer fails, and says what happened", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "lost-completion", CODEX_COMPANION_TURN_PROBE_MS: "300" }, async () => {
    await assert.rejects(
      runAppServerTurn(repo(), { prompt: "work", disableBroker: true }),
      /thread is idle but turn \S+ never reported completion/
    );
  }));

test("a quiet but active turn is never failed for silence", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "silent-but-active", CODEX_COMPANION_TURN_PROBE_MS: "250" }, async () => {
    const result = await runAppServerTurn(repo(), { prompt: "think hard", disableBroker: true });
    assert.equal(result.status, 0);
    assert.equal(result.finalMessage, "finished after a quiet period");
    assert.ok(fake.entries().some((entry) => entry.method === "thread/read"), "the watchdog probed instead of assuming");
  }));

// ------------------------------------------------------------------------------------------
// Turn result correctness (#574 RC3, #775) and privilege (#740)

test("retryable errors do not fail a turn, fatal errors do even when completion is inferred", async () => {
  const retried = await withEnv({ FAKE_SUBSTRATE_MODE: "retryable-error" }, () => runAppServerTurn(repo(), { prompt: "work", disableBroker: true }));
  assert.equal(retried.status, 0);
  const fatal = await withEnv({ FAKE_SUBSTRATE_MODE: "fatal-error-inferred-completion" }, () =>
    runAppServerTurn(repo(), { prompt: "work", disableBroker: true })
  );
  assert.equal(fatal.status, 1);
  assert.match(fatal.error.message, /model rejected the request/);
});

test("a fileChange start event without a change list does not crash the turn", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "filechange-without-changes" }, async () => {
    const progress = [];
    const result = await runAppServerTurn(repo(), { prompt: "edit", disableBroker: true, onProgress: (event) => progress.push(event) });
    assert.equal(result.status, 0);
    assert.ok(progress.some((event) => (event.message ?? event) === "Applying file changes."));
  }));

test("every turn sends an explicit sandbox policy, so privilege never carries over from earlier turns", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const dir = repo();
    const before = fake.entries().length;
    await runAppServerTurn(dir, { prompt: "read", sandbox: "read-only", disableBroker: true });
    await runAppServerTurn(dir, { prompt: "write", sandbox: "workspace-write", disableBroker: true });
    // A resumed thread whose live sandbox is still writable must get an explicit read-only turn.
    await runAppServerTurn(dir, { prompt: "read again", resumeThreadId: "thr_live", sandbox: "read-only", disableBroker: true });
    const [readTurn, writeTurn, resumedRead] = turnStarts(before);
    assert.deepEqual(readTurn.params.sandboxPolicy, { type: "readOnly", networkAccess: false });
    assert.equal(writeTurn.params.sandboxPolicy.type, "workspaceWrite");
    assert.deepEqual(writeTurn.params.sandboxPolicy.writableRoots, [path.resolve(dir)]);
    assert.equal(writeTurn.params.sandboxPolicy.networkAccess, false);
    assert.deepEqual(resumedRead.params.sandboxPolicy, { type: "readOnly", networkAccess: false });
  }));

// ------------------------------------------------------------------------------------------
// Broker lifecycle (#706/#707, #453, #762/#768)

/** What the app-server that runs this thread was asked. The log is shared: a broker of an earlier test may still be closing. */
function runtimeEntries(threadId) {
  const pid = Number(threadId.split("_")[1]);
  return fake.entries().filter((entry) => entry.pid === pid);
}

async function brokerClient(dir, t) {
  const session = await ensureBrokerSession(dir, { env: process.env });
  assert.ok(session, "a broker should start");
  const client = await CodexAppServerClient.connect(dir, { brokerEndpoint: session.endpoint });
  // An open socket keeps the test process alive, so a failed assertion must not strand clients.
  t.after(() => client.close().catch(() => {}));
  return { session, client };
}

test("the broker unsubscribes a thread, and its subagent threads, once the last client disconnects", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "subagent" }, async () => {
    const dir = repo();
    const { client } = await brokerClient(dir, t);
    const { thread } = await client.request("thread/start", {});
    await client.request("turn/start", { threadId: thread.id, input: [] });
    await client.close();
    const unsubscribed = await waitFor(() => {
      const ids = fake.entries().filter((entry) => entry.method === "thread/unsubscribe").map((entry) => entry.params.threadId);
      return ids.includes(thread.id) && ids.length >= 2 ? ids : null;
    }, { timeoutMs: 30000 });
    const child = fake.entries().filter((entry) => entry.method === "thread/unsubscribe").map((entry) => entry.params.threadId).find((id) => id !== thread.id);
    assert.ok(child, `expected the subagent thread to be released too: ${unsubscribed}`);
  }));

test("a subagent thread that starts after its parent's last client left is released too", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "subagent-late" }, async () => {
    // Under load, the subagent's thread/started can reach the broker after the parent's owner
    // disconnected; the broker then had nobody to hand it to and never unsubscribed it.
    const dir = repo();
    const before = fake.entries().length;
    const { client } = await brokerClient(dir, t);
    const { thread } = await client.request("thread/start", {});
    await client.request("turn/start", { threadId: thread.id, input: [] });
    await client.close();
    const released = () =>
      fake.entries().slice(before).filter((entry) => entry.method === "thread/unsubscribe").map((entry) => entry.params.threadId);
    await waitFor(() => released().includes(thread.id));
    const child = await waitFor(() => released().find((id) => id !== thread.id), { timeoutMs: 5000 });
    assert.ok(child, "the late subagent thread was released");
  }));

// Regression (review finding): an orphan subagent fell back to whichever client was streaming
// when it started, instead of being released; it stayed loaded until that unrelated client left.
test("an orphan subagent is released even while an unrelated client is streaming", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "subagent-late" }, async () => {
    const dir = repo();
    const before = fake.entries().length;
    const { session, client: first } = await brokerClient(dir, t);
    const { thread: parent } = await first.request("thread/start", {});
    await first.request("turn/start", { threadId: parent.id, input: [] });
    await first.close();
    // Another client starts streaming before the first one's subagent announces itself.
    const second = await CodexAppServerClient.connect(dir, { brokerEndpoint: session.endpoint });
    t.after(() => second.close().catch(() => {}));
    const delivered = [];
    second.setNotificationHandler((message) => delivered.push(message));
    const { thread: other } = await second.request("thread/start", {});
    await second.request("turn/start", { threadId: other.id, input: [] });
    const released = () =>
      fake.entries().slice(before).filter((entry) => entry.method === "thread/unsubscribe").map((entry) => entry.params.threadId);
    // Released while the second client is still connected: the parent, and its orphaned subagent.
    const ids = await waitFor(() => (released().length >= 2 ? released() : null), { timeoutMs: 3000 });
    assert.ok(ids.includes(parent.id), `parent released: ${ids}`);
    assert.ok(!ids.includes(other.id), "the streaming client's own thread stays subscribed");
    // Its capture would count any thread/started it receives as its own subagent.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const leaked = delivered.filter((message) => message.params?.thread?.parentThreadId === parent.id);
    assert.deepEqual(leaked, [], "the orphan's notifications reach no client");
    assert.ok(delivered.some((message) => message.params?.thread?.parentThreadId === other.id), "its own subagent still arrives");
  }));

test("a thread shared by two clients stays subscribed until the second one leaves", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const dir = repo();
    const { session, client: first } = await brokerClient(dir, t);
    const { thread } = await first.request("thread/start", {});
    const second = await CodexAppServerClient.connect(dir, { brokerEndpoint: session.endpoint });
    t.after(() => second.close().catch(() => {}));
    await second.request("thread/resume", { threadId: thread.id });
    await first.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const released = () => fake.entries().some((entry) => entry.method === "thread/unsubscribe" && entry.params.threadId === thread.id);
    assert.equal(released(), false, "still owned by the second client");
    await second.close();
    await waitFor(released);
  }));

test("a broker exits when its app-server dies, and the next caller gets a healthy broker", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const dir = repo();
    const first = await ensureBrokerSession(dir, { env: process.env });
    const appServerPid = await waitFor(() => fake.entries().filter((entry) => entry.event === "start").at(-1)?.pid);
    process.kill(appServerPid, "SIGKILL");
    await waitFor(() => !isProcessAlive(first.pid));
    assert.equal(loadBrokerSession(dir), null, "the exiting broker removed its record");
    const second = await ensureBrokerSession(dir, { env: process.env });
    assert.ok(second && second.pid !== first.pid);
    const client = await CodexAppServerClient.connect(dir, { brokerEndpoint: second.endpoint });
    t.after(() => client.close().catch(() => {}));
    assert.ok((await client.request("thread/start", {})).thread.id);
  }));

test("a live broker that misses the readiness probe is never torn down", async (t) => {
  const dir = repo();
  // Stand-in for a busy broker: alive, recognisable, but not answering on its endpoint.
  const busy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "app-server-broker.mjs"], { stdio: "ignore" });
  t.after(() => busy.kill("SIGKILL"));
  await waitFor(() => getProcessStartMarker(busy.pid) || process.platform !== "linux");
  const session = {
    endpoint: `unix:${path.join(makeTempDir(), "missing.sock")}`,
    pidFile: null,
    logFile: null,
    sessionDir: null,
    pid: busy.pid,
    pidMarker: getProcessStartMarker(busy.pid)
  };
  saveBrokerSession(dir, session);
  const result = await ensureBrokerSession(dir, { env: process.env, probeTimeoutMs: 200 });
  assert.equal(result, null, "the caller falls back to a private app-server");
  assert.equal(isProcessAlive(busy.pid), true, "the busy broker was not killed");
  assert.deepEqual(loadBrokerSession(dir), session, "its metadata was kept");
});

test("metadata of a dead broker is replaced by a fresh broker", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const dir = repo();
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((resolve) => dead.on("exit", resolve));
    saveBrokerSession(dir, { endpoint: `unix:${path.join(makeTempDir(), "gone.sock")}`, pid: dead.pid, pidMarker: "linux:0" });
    const fresh = await ensureBrokerSession(dir, { env: process.env, probeTimeoutMs: 200 });
    assert.ok(fresh && fresh.pid !== dead.pid);
    assert.equal(loadBrokerSession(dir).pid, fresh.pid);
  }));

test("an idle-only shutdown request never stops a broker another client is using", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const dir = repo();
    const { session, client } = await brokerClient(dir, t);
    await client.request("thread/start", {});
    assert.deepEqual(await sendBrokerShutdown(session.endpoint, { ifIdle: true }), { shutdown: false });
    assert.equal(isProcessAlive(session.pid), true);
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(await sendBrokerShutdown(session.endpoint, { ifIdle: true }), { shutdown: true });
    await waitFor(() => !isProcessAlive(session.pid));
  }));

test("a broker with no clients exits on its own after the idle period", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal", CODEX_COMPANION_BROKER_IDLE_MS: "400" }, async () => {
    const dir = repo();
    const session = await ensureBrokerSession(dir, { env: process.env });
    const client = await CodexAppServerClient.connect(dir, { brokerEndpoint: session.endpoint });
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(isProcessAlive(session.pid), true, "a connected client keeps it alive");
    await client.close();
    await waitFor(() => !isProcessAlive(session.pid), { timeoutMs: 5000 });
  }));

test("concurrent callers share one broker instead of racing to create several", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const dir = repo();
    const sessions = await Promise.all(Array.from({ length: 4 }, () => ensureBrokerSession(dir, { env: process.env })));
    const endpoints = new Set(sessions.map((session) => session?.endpoint));
    assert.equal(endpoints.size, 1, `expected one shared broker, got ${[...endpoints].join(", ")}`);
    assert.ok(fs.existsSync(loadBrokerSession(dir).pidFile));
  }));

/** Run the real SessionEnd hook as another Claude session would. Async, so this process keeps reaping its children. */
function runSessionEndHook(cwd, { sessionId } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SESSION_HOOK, "SessionEnd"], { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdout.resume();
    child.on("exit", (status) => resolve({ status, stderr }));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionEnd", cwd, ...(sessionId ? { session_id: sessionId } : {}) }));
  });
}

function shutDownBrokerAfter(t, dir) {
  t.after(async () => {
    const session = loadBrokerSession(dir);
    if (session?.endpoint) {
      await sendBrokerShutdown(session.endpoint).catch(() => {});
    }
  });
}

function appServerPids(since) {
  return fake.entries().slice(since).filter((entry) => entry.event === "start").map((entry) => entry.pid);
}

// Regression (#543, #380): SessionEnd looked up only the broker of the directory the session ended
// in, so a broker the session had used in another workspace (a worktree, a second repository) kept
// its app-server running until the idle timeout.
test("SessionEnd also stops idle brokers this session used in other workspaces, and only those", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const home = repo();
    const worktree = repo();
    const foreign = repo();
    shutDownBrokerAfter(t, worktree);
    shutDownBrokerAfter(t, foreign);
    // Unique ids: the notes live in the state root that every test run shares.
    const ending = `session-a-${process.pid}-${Date.now()}`;
    const other = `session-b-${process.pid}-${Date.now()}`;
    t.after(() => {
      clearBrokerUses(ending);
      clearBrokerUses(other);
    });
    const mine = await withEnv({ CODEX_COMPANION_SESSION_ID: ending }, () => ensureBrokerSession(worktree, { env: process.env }));
    const theirs = await withEnv({ CODEX_COMPANION_SESSION_ID: other }, () => ensureBrokerSession(foreign, { env: process.env }));
    assert.ok(mine && theirs);
    assert.equal(listBrokerUseStateFiles(ending).length, 1);

    const ended = await runSessionEndHook(home, { sessionId: ending });
    assert.equal(ended.status, 0, ended.stderr);
    await waitFor(() => !isProcessAlive(mine.pid), { timeoutMs: 5000 });
    assert.equal(loadBrokerSession(worktree), null);
    assert.deepEqual(listBrokerUseStateFiles(ending), [], "the session's notes are removed");
    assert.equal(isProcessAlive(theirs.pid), true, "a broker only another session used is left alone");
    assert.ok(loadBrokerSession(foreign));
  }));

test("SessionEnd still stops the other brokers when one noted broker record is broken", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const home = repo();
    const good = repo();
    const broken = repo();
    shutDownBrokerAfter(t, good);
    const ending = `session-c-${process.pid}-${Date.now()}`;
    t.after(() => clearBrokerUses(ending));
    const session = await withEnv({ CODEX_COMPANION_SESSION_ID: ending }, () => ensureBrokerSession(good, { env: process.env }));
    assert.ok(session);
    saveBrokerSession(broken, { endpoint: "not-an-endpoint" });
    recordBrokerUse(broken, ending);

    const ended = await runSessionEndHook(home, { sessionId: ending });
    assert.equal(ended.status, 0, ended.stderr);
    assert.match(ended.stderr, /could not be ended: Unsupported broker endpoint/);
    await waitFor(() => !isProcessAlive(session.pid), { timeoutMs: 5000 });
    assert.equal(loadBrokerSession(good), null);
    assert.deepEqual(listBrokerUseStateFiles(ending), [], "the notes are removed all the same");
  }));

test("broker-use notes never leave the state directory for an unsafe session id", () => {
  const dir = repo();
  for (const unsafe of ["../escape", "a/b", "", ".hidden"]) {
    recordBrokerUse(dir, unsafe);
    assert.deepEqual(listBrokerUseStateFiles(unsafe), []);
  }
});

test("broker-use notes of a session that never ended are pruned once old, and an active session's are kept", () =>
  // A state root of its own: pruning removes every session's old notes.
  withEnv({ CLAUDE_PLUGIN_DATA: makeTempDir() }, () => {
    const dir = repo();
    const notes = (id) => path.join(process.env.CLAUDE_PLUGIN_DATA, "state", "broker-uses", id);
    const weekAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    recordBrokerUse(dir, "session-stale");
    recordBrokerUse(dir, "session-active");
    fs.utimesSync(notes("session-stale"), weekAgo, weekAgo);
    fs.utimesSync(notes("session-active"), weekAgo, weekAgo);
    // The active session uses the same workspace again: its note already exists.
    recordBrokerUse(dir, "session-active");
    pruneBrokerUses();
    assert.deepEqual(listBrokerUseStateFiles("session-stale"), [], "an old session's notes are removed");
    assert.equal(listBrokerUseStateFiles("session-active").length, 1, "a session still in use keeps its notes");
  }));

// Regression (#540): with two sessions on one workspace, ending one of them must not kill the
// other's turn. (The ifIdle shutdown landed in 1.1.0; this covers the whole path through the real
// SessionEnd hook and the shared broker.)
test("ending one session while another session's turn streams through the broker leaves that turn running", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "silent-but-active" }, async () => {
    const dir = repo();
    shutDownBrokerAfter(t, dir);
    const before = fake.entries().length;
    const turn = runAppServerTurn(dir, { prompt: "long work", sandbox: "read-only" });
    await waitFor(() => turnStarts(before).length > 0);
    const session = loadBrokerSession(dir);
    assert.ok(session, "the turn runs through the shared broker");
    const ended = await runSessionEndHook(dir);
    assert.equal(ended.status, 0, ended.stderr);
    assert.equal(isProcessAlive(session.pid), true, "the busy broker declined the shutdown");
    assert.deepEqual(loadBrokerSession(dir), session, "its record was kept");
    const result = await turn;
    assert.equal(result.status, 0);
    assert.equal(result.finalMessage, "finished after a quiet period");
    // Once nobody uses it, the next SessionEnd stops it and clears its record.
    const again = await runSessionEndHook(dir);
    assert.equal(again.status, 0, again.stderr);
    await waitFor(() => !isProcessAlive(session.pid));
    assert.equal(loadBrokerSession(dir), null);
  }));

// Regression (#706): a thread/resume answered after its client disconnected was claimed for a
// closed socket (a no-op), so nothing ever unsubscribed it.
test("a thread resumed for a client that left before the answer is still released", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "slow-resume" }, async () => {
    const dir = repo();
    const before = fake.entries().length;
    const { session, client: owner } = await brokerClient(dir, t);
    const { thread: shared } = await owner.request("thread/start", {});
    const released = () =>
      fake.entries().slice(before).filter((entry) => entry.method === "thread/unsubscribe").map((entry) => entry.params.threadId);
    const leaver = async (threadId) => {
      const client = await CodexAppServerClient.connect(dir, { brokerEndpoint: session.endpoint });
      const pending = client.request("thread/resume", { threadId }).catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await client.close();
      await pending;
    };
    await leaver("thr_left_behind");
    await waitFor(() => released().includes("thr_left_behind"), { timeoutMs: 5000 });
    // A thread another client still owns stays subscribed until that client leaves.
    await leaver(shared.id);
    const resumedShared = () =>
      fake.entries().slice(before).some((entry) => entry.method === "thread/resume" && entry.params.threadId === shared.id);
    await waitFor(resumedShared, { timeoutMs: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(released().includes(shared.id), false, "still owned by the first client");
    await owner.close();
    await waitFor(() => released().includes(shared.id));
  }));

// Regression (#634, #228, #432): the broker let the turn of a client that was killed run on, so Codex
// kept working, and possibly writing, for a command that no longer existed.
test("the turn of a client that disconnects is interrupted before its thread is released", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "hang-turn" }, async () => {
    const { client } = await brokerClient(repo(), t);
    const { thread } = await client.request("thread/start", {});
    const { turn } = await client.request("turn/start", { threadId: thread.id, input: [] });
    await client.close();
    const calls = () => runtimeEntries(thread.id).filter((entry) => ["turn/interrupt", "thread/unsubscribe"].includes(entry.method));
    await waitFor(() => calls().some((entry) => entry.method === "thread/unsubscribe"), { timeoutMs: 5000 });
    assert.deepEqual(
      calls().map((entry) => [entry.method, entry.params]),
      [
        ["turn/interrupt", { threadId: thread.id, turnId: turn.id }],
        ["thread/unsubscribe", { threadId: thread.id }]
      ]
    );
  }));

// The broker is shared by every command of the workspace: a client that leaves must end nothing but its own turn.
test("with two clients on one broker, only the turn of the one that leaves is interrupted", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "hang-turn" }, async () => {
    const calls = (method) => runtimeEntries(thread.id).filter((entry) => entry.method === method).map((entry) => entry.params);
    const { session, client: idle } = await brokerClient(repo(), t);
    const connect = async () => {
      const client = await CodexAppServerClient.connect(process.cwd(), { brokerEndpoint: session.endpoint });
      t.after(() => client.close().catch(() => {}));
      return client;
    };
    const worker = await connect();
    const { thread: idleThread } = await idle.request("thread/start", {});
    const { thread } = await worker.request("thread/start", {});
    // Even one that has the same thread open.
    await idle.request("thread/resume", { threadId: thread.id });
    const { turn } = await worker.request("turn/start", { threadId: thread.id, input: [] });

    await idle.close();
    await waitFor(() => calls("thread/unsubscribe").some(({ threadId }) => threadId === idleThread.id), { timeoutMs: 5000 });
    assert.deepEqual(calls("turn/interrupt"), [], "the turn of the client that stays goes on");

    const next = await connect();
    await worker.close();
    const { thread: nextThread } = await waitFor(() => next.request("thread/start", {}).catch(() => null));
    await next.request("turn/start", { threadId: nextThread.id, input: [] });
    await waitFor(() => calls("thread/unsubscribe").some(({ threadId }) => threadId === thread.id), { timeoutMs: 5000 });
    assert.deepEqual(calls("turn/interrupt"), [{ threadId: thread.id, turnId: turn.id }], "nor is the next client's turn ended");
  }));

// Seen on Windows: the announcement of a new thread came while another client was asking, which then counted as
// an owner of it too. So nothing was interrupted or released when the thread's own client was killed.
test("a thread announced late belongs to the client that started it, not to the one asking by then", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "late-thread-started" }, async () => {
    const dir = repo();
    const { session, client: first } = await brokerClient(dir, t);
    const second = await CodexAppServerClient.connect(dir, { brokerEndpoint: session.endpoint });
    t.after(() => second.close().catch(() => {}));
    const announced = [];
    second.setNotificationHandler((message) => message.method === "thread/started" && announced.push(message.params.thread.id));
    const { thread } = await first.request("thread/start", {});
    const { thread: other } = await second.request("thread/start", {});
    await second.request("turn/start", { threadId: other.id, input: [] });
    await waitFor(() => announced.includes(other.id), { timeoutMs: 5000 });
    assert.deepEqual(announced, [other.id], "a client's turn is told of no thread that is not its own");
    await first.close();
    const released = () => runtimeEntries(thread.id).filter((entry) => entry.method === "thread/unsubscribe").map((entry) => entry.params.threadId);
    await waitFor(() => released().includes(thread.id), { timeoutMs: 5000 });
    assert.deepEqual(released(), [thread.id]);
  }));

test("a turn whose start is answered only after its client left is interrupted too", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "slow-turn-start" }, async () => {
    const before = fake.entries().length;
    const { client } = await brokerClient(repo(), t);
    const { thread } = await client.request("thread/start", {});
    const pending = client.request("turn/start", { threadId: thread.id, input: [] }).catch(() => null);
    await waitFor(() => turnStarts(before).length > 0);
    await client.close();
    await pending;
    await waitFor(() => runtimeEntries(thread.id).some((entry) => entry.method === "turn/interrupt" && entry.params.threadId === thread.id), {
      timeoutMs: 5000
    });
  }));

test("a turn that becomes active only after its client left is still interrupted", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "late-activation" }, async () => {
    const { client } = await brokerClient(repo(), t);
    const { thread } = await client.request("thread/start", {});
    await client.request("turn/start", { threadId: thread.id, input: [] });
    await client.close();
    const seen = () => runtimeEntries(thread.id).map((entry) => (entry.event === "active" ? "active" : entry.method));
    await waitFor(() => seen().includes("thread/unsubscribe"), { timeoutMs: 6000 });
    const order = seen();
    assert.ok(order.indexOf("active") > 0, "the turn did start");
    assert.ok(order.lastIndexOf("turn/interrupt") > order.indexOf("active"), "and was interrupted after that");
    assert.ok(order.indexOf("thread/unsubscribe") > order.lastIndexOf("turn/interrupt"));
  }));

test("the turn of a subagent that starts while its parent is interrupted is interrupted too", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "late-subagent-turn" }, async () => {
    const { client } = await brokerClient(repo(), t);
    const { thread } = await client.request("thread/start", {});
    await client.request("turn/start", { threadId: thread.id, input: [] });
    await client.close();
    const interrupted = () => runtimeEntries(thread.id).filter((entry) => entry.method === "turn/interrupt").map((entry) => entry.params.threadId);
    await waitFor(() => interrupted().some((id) => id !== thread.id), { timeoutMs: 6000 });
    assert.equal(interrupted()[0], thread.id);
  }));

test("ending a shared turn waits for one that is accepted but not active yet", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "late-activation" }, async () => {
    const dir = repo();
    const { client, session } = await brokerClient(dir, t);
    const { thread } = await client.request("thread/start", {});
    const { turn } = await client.request("turn/start", { threadId: thread.id, input: [] });
    const outcome = await withEnv({ CODEX_COMPANION_APP_SERVER_ENDPOINT: session.endpoint }, () => endSharedTurn(dir, { threadId: thread.id, turnId: turn.id }));
    assert.equal(outcome.ended, true);
    assert.equal(outcome.interrupted, true, "a first refusal is no proof that the turn will not run");
    await client.close();
  }));

test("ending a job's turn leaves the subagents of a newer turn on the same thread alone", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "subagent-slow" }, async () => {
    const dir = repo();
    const before = fake.entries().length;
    const since = (test) => fake.entries().slice(before).filter(test).map((entry) => entry.threadId ?? entry.params.threadId);
    const running = () => since((entry) => entry.event === "subagent-runs");
    const over = () => since((entry) => entry.event === "subagent-over");
    const { client, session } = await brokerClient(dir, t);
    const { thread } = await client.request("thread/start", {});
    const { turn: old } = await client.request("turn/start", { threadId: thread.id, input: [] });
    await waitFor(() => running().length === 1);
    // Interrupting a turn does not end the subagents it started. Then another job resumes the thread.
    await client.request("turn/interrupt", { threadId: thread.id, turnId: old.id });
    const { turn: live } = await client.request("turn/start", { threadId: thread.id, input: [] });
    await waitFor(() => running().length === 2);
    const [oldAgent, liveAgent] = running();
    const end = (turnId) => withEnv({ CODEX_COMPANION_APP_SERVER_ENDPOINT: session.endpoint }, () => endSharedTurn(dir, { threadId: thread.id, turnId }));

    assert.equal((await end(old.id)).ended, true);
    assert.deepEqual(over(), [oldAgent], "only its own subagent is stopped");
    assert.deepEqual(since((entry) => entry.method === "turn/interrupt" && entry.params.threadId === liveAgent), []);
    assert.equal((await end(live.id)).ended, true);
    assert.deepEqual(over(), [oldAgent, liveAgent]);
  }));

test("a subagent that a later turn resumes belongs to that turn", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "subagent-again" }, async () => {
    const { client: first, session } = await brokerClient(repo(), t);
    const { thread } = await first.request("thread/start", {});
    const { turn: old } = await first.request("turn/start", { threadId: thread.id, input: [] });
    const agents = () => runtimeEntries(thread.id).filter((entry) => entry.event === "subagent-runs").map((entry) => entry.threadId);
    await waitFor(() => agents().length === 1);
    // Its command is killed: the broker ends both turns and forgets them.
    await first.close();
    const released = () => runtimeEntries(thread.id).filter((entry) => entry.method === "thread/unsubscribe").map((entry) => entry.params.threadId);
    await waitFor(() => released().includes(thread.id) && released().includes(agents()[0]), { timeoutMs: 6000 });

    const second = await CodexAppServerClient.connect(process.cwd(), { brokerEndpoint: session.endpoint });
    t.after(() => second.close().catch(() => {}));
    await second.request("thread/resume", { threadId: thread.id });
    const { turn: live } = await second.request("turn/start", { threadId: thread.id, input: [] });
    await waitFor(() => agents().length === 2);
    assert.equal(agents()[1], agents()[0], "the same subagent");
    const open = async (turnId) => (await second.request("broker/subagentTurns", { threadId: thread.id, turnId })).turns.map((entry) => entry.threadId);
    assert.deepEqual(await open(live.id), [agents()[0]], "a cancel of the later job covers it");
    assert.deepEqual(await open(old.id), [], "and one of the earlier job leaves it alone");
  }));

test("only a runtime that does not know the question about subagents is taken to have none", async (t) => {
  const answers = [
    ["an older broker", { error: { code: -32600, message: "Invalid request: unknown variant `broker/subagentTurns`" } }, true],
    ["no answer", null, false],
    ["a busy one", { error: { code: -32001, message: "Shared Codex broker is busy." } }, false]
  ];
  await Promise.all(
    answers.map(async ([label, answer, ended]) => {
      const endpoint = createBrokerEndpoint(makeTempDir());
      const broker = net.createServer((socket) => {
        let buffer = "";
        socket.on("error", () => {});
        socket.on("data", (chunk) => {
          buffer += chunk;
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const { id, method } of lines.filter(Boolean).map((line) => JSON.parse(line))) {
            const reply = method === "broker/subagentTurns" ? answer : { result: {} };
            if (id !== undefined && reply) {
              socket.write(`${JSON.stringify({ id, ...reply })}\n`);
            }
          }
        });
      });
      await new Promise((resolve) => broker.listen(parseBrokerEndpoint(endpoint).path, () => resolve(undefined)));
      t.after(() => broker.close());
      const dir = repo();
      saveBrokerSession(dir, { endpoint, pid: null });
      const outcome = await endSharedTurn(dir, { threadId: "thr", turnId: "turn" }, { timeoutMs: 1500 });
      assert.deepEqual([outcome.interrupted, outcome.ended], [true, ended], `${label}: ${outcome.detail}`);
    })
  );
});

test("ending a turn on a runtime that never answers is bounded, and leaves nothing open", async (t) => {
  const dir = repo();
  const endpoint = createBrokerEndpoint(makeTempDir());
  const wedged = net.createServer({ allowHalfOpen: true }, () => {});
  await new Promise((resolve) => wedged.listen(parseBrokerEndpoint(endpoint).path, () => resolve(undefined)));
  t.after(() => wedged.close());
  const source = `const { endSharedTurn } = await import(${JSON.stringify(pathToFileURL(path.join(path.dirname(SCRIPT), "lib", "codex.mjs")).href)});
    console.log(JSON.stringify(await endSharedTurn(process.cwd(), { threadId: "thr", turnId: "turn" }, { timeoutMs: 500 })));`;
  const started = Date.now();
  // Its own process: it must be able to exit, with no socket left open.
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    cwd: dir,
    env: { ...process.env, CODEX_COMPANION_APP_SERVER_ENDPOINT: endpoint },
    stdio: ["ignore", "pipe", "inherit"]
  });
  t.after(() => child.kill("SIGKILL"));
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  const limit = setTimeout(() => child.kill("SIGKILL"), 15000);
  const signal = await new Promise((resolve) => child.once("close", (_code, killedBy) => resolve(killedBy)));
  clearTimeout(limit);
  assert.equal(signal, null, "it exits by itself, far sooner than the two-minute RPC timeout");
  assert.equal(JSON.parse(output).ended, false);
  assert.equal(JSON.parse(output).timedOut, true);
  assert.ok(Date.now() - started < 8000, "the answer comes within its own limits");
});

test("a turn that has ended is not interrupted when its client leaves", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal" }, async () => {
    const { client } = await brokerClient(repo(), t);
    const { thread } = await client.request("thread/start", {});
    await client.request("turn/start", { threadId: thread.id, input: [] });
    await client.close();
    const calls = () => runtimeEntries(thread.id).map((entry) => entry.method);
    await waitFor(() => calls().includes("thread/unsubscribe"), { timeoutMs: 5000 });
    assert.equal(calls().includes("turn/interrupt"), false);
  }));

test("the next client gets no event of a turn whose client left", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "chatty-turn" }, async () => {
    const { session, client: leaving } = await brokerClient(repo(), t);
    const { thread: left } = await leaving.request("thread/start", {});
    await leaving.request("turn/start", { threadId: left.id, input: [] });
    const staying = await CodexAppServerClient.connect(process.cwd(), { brokerEndpoint: session.endpoint });
    t.after(() => staying.close().catch(() => {}));
    const seen = [];
    staying.setNotificationHandler((message) => seen.push(message.params?.threadId ?? message.params?.thread?.id));
    await leaving.close();
    const own = await waitFor(() => staying.request("thread/start", {}).catch(() => null));
    await staying.request("turn/start", { threadId: own.thread.id, input: [] });
    await waitFor(() => seen.filter((threadId) => threadId === own.thread.id).length > 3);
    assert.equal(seen.includes(left.id), false, "its events, the end of the turn included, reach nobody");
  }));

/** A live process that has nothing to do with this plugin's state, killed when the test ends. */
async function startStranger(t, args = []) {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)", "--", ...args], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"]
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return child.pid;
}

// The broker's and a job's recorded pid can both belong to another program by the time the session
// ends (upstream #743, #881).
test("SessionEnd leaves unrelated live processes alone that got the broker's pid and a job's pid", async (t) => {
  const dir = repo();
  const wrongMarker = process.platform === "linux" ? "linux:1" : "ps-utc:Thu Jan  1 00:00:00 1970";
  const [brokerPid, jobPid] = [await startStranger(t), await startStranger(t)];
  saveBrokerSession(dir, { endpoint: createBrokerEndpoint(makeTempDir()), pid: brokerPid, pidMarker: wrongMarker });
  upsertJob(dir, { id: "task-reused", status: "running", jobClass: "task", pid: jobPid, pidMarker: wrongMarker });

  const ended = await runSessionEndHook(dir);

  assert.equal(ended.status, 0, ended.stderr);
  assert.equal(isProcessAlive(brokerPid), true, "the process that has the broker's pid still runs");
  assert.equal(isProcessAlive(jobPid), true, "the process that has the job's pid still runs");
  assert.equal(loadBrokerSession(dir), null, "the record of the broker that is gone is removed");
});

test("SessionEnd leaves another workspace's broker alone that got the pid of a broker recorded without a start marker", async (t) => {
  const dir = repo();
  // Every broker runs the same script, so the script's name does not say whose broker it is.
  const otherBroker = await startStranger(t, ["app-server-broker.mjs", "serve", "--endpoint", createBrokerEndpoint(makeTempDir())]);
  saveBrokerSession(dir, { endpoint: createBrokerEndpoint(makeTempDir()), pid: otherBroker, pidMarker: null });
  const ended = await runSessionEndHook(dir);
  assert.equal(ended.status, 0, ended.stderr);
  assert.equal(isProcessAlive(otherBroker), true, "the other workspace's broker still runs");
});

// Regression (#543): the broker left broker.json behind when it exited by itself, so callers
// probed (and SessionEnd tried to stop) a broker that no longer existed.
test("a broker that exits on its own removes its broker.json", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "normal", CODEX_COMPANION_BROKER_IDLE_MS: "300" }, async () => {
    const dir = repo();
    const session = await ensureBrokerSession(dir, { env: process.env });
    assert.ok(loadBrokerSession(dir));
    const client = await CodexAppServerClient.connect(dir, { brokerEndpoint: session.endpoint });
    await client.close();
    await waitFor(() => !isProcessAlive(session.pid), { timeoutMs: 5000 });
    assert.equal(loadBrokerSession(dir), null);
  }));

// Regression (#543): closing an app-server waited for its exit with no deadline, so one that
// ignored stdin EOF and SIGTERM kept the broker (and any direct worker) from ever exiting.
test("closing an app-server that ignores SIGTERM finishes within a bounded time", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "ignore-term" }, async () => {
    const before = fake.entries().length;
    const client = await CodexAppServerClient.connect(repo(), { disableBroker: true });
    const [appServerPid] = appServerPids(before);
    const started = Date.now();
    let timer = null;
    await Promise.race([
      client.close(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("close() did not finish within 8s")), 8000);
      })
    ]).finally(() => clearTimeout(timer));
    assert.ok(Date.now() - started < 8000);
    await waitFor(() => !isProcessAlive(appServerPid), { timeoutMs: 3000 });
  }));

// A failed write ends the connection, not the app-server: close() still has to stop the process.
for (const order of ["before", "during"]) {
  test(`an app-server that only stopped reading is gone after close(), write failing ${order} it`, () =>
    withEnv({ FAKE_SUBSTRATE_MODE: "ignore-term", CODEX_COMPANION_RPC_TIMEOUT_MS: "0" }, async () => {
      const before = fake.entries().length;
      const client = await CodexAppServerClient.connect(repo(), { disableBroker: true });
      const [appServerPid] = appServerPids(before);
      if (order === "before") {
        client.proc.stdin.emit("error", brokenPipe());
        await client.exitPromise;
        await client.close();
      } else {
        const closing = client.close();
        client.proc.stdin.emit("error", brokenPipe());
        await closing;
      }
      // A little room: on Windows the direct child is the shell, not the app-server.
      await waitFor(() => !isProcessAlive(appServerPid), { timeoutMs: 1000 });
    }));
}

test("an app-server that could not be started at all fails at once", async () => {
  const started = Date.now();
  await assert.rejects(CodexAppServerClient.connect(path.join(repo(), ".git", "HEAD"), { disableBroker: true }));
  assert.ok(Date.now() - started < 3000, "there is no process whose end could be waited for");
});

test("an app-server that never initializes is stopped when connecting fails", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "hang-initialize", CODEX_COMPANION_RPC_TIMEOUT_MS: "300" }, async () => {
    const before = fake.entries().length;
    await assert.rejects(CodexAppServerClient.connect(repo(), { disableBroker: true }), /did not answer initialize/);
    const [appServerPid] = appServerPids(before);
    assert.ok(appServerPid);
    await waitFor(() => !isProcessAlive(appServerPid), { timeoutMs: 3000 });
  }));

// Regression (#543): closing an app-server signalled only the app-server itself, so the processes
// it had started (stdio MCP servers, the native binary behind the npm wrapper) kept running.
test("closing an app-server also stops the processes it started, including ones that ignore SIGTERM", { skip: process.platform === "win32" }, (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "mcp-tree" }, async () => {
    const before = fake.entries().length;
    const client = await CodexAppServerClient.connect(repo(), { disableBroker: true });
    const tree = await waitFor(() => fake.entries().slice(before).find((entry) => entry.event === "mcp-tree"), { timeoutMs: 5000 });
    killAfter(t, () => [tree.child, tree.grandchild]);
    assert.equal(isProcessAlive(tree.child), true);
    assert.equal(isProcessAlive(tree.grandchild), true);
    await client.close();
    await waitFor(() => !isProcessAlive(tree.child) && !isProcessAlive(tree.grandchild), { timeoutMs: 3000 });
  }));

test("a broker whose app-server ignores SIGTERM still exits after a shutdown request", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "ignore-term" }, async () => {
    const dir = repo();
    const before = fake.entries().length;
    const session = await ensureBrokerSession(dir, { env: process.env });
    const [appServerPid] = appServerPids(before);
    assert.deepEqual(await sendBrokerShutdown(session.endpoint), { shutdown: true });
    await waitFor(() => !isProcessAlive(session.pid), { timeoutMs: 8000 });
    await waitFor(() => !isProcessAlive(appServerPid), { timeoutMs: 3000 });
    assert.equal(loadBrokerSession(dir), null);
  }));

// ------------------------------------------------------------------------------------------
// A fresh broker that misses its readiness wait (#753)

/** Capture the session dir ensureBrokerSession creates, so the test can find the broker's files. */
function capturingEndpoint() {
  const captured = { sessionDir: null };
  return {
    captured,
    createBrokerEndpoint: (sessionDir, platform) => {
      captured.sessionDir = sessionDir;
      return createBrokerEndpoint(sessionDir, platform);
    }
  };
}

test("a fresh broker that misses readiness is stopped with its app-server, and nothing is left behind", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "hang-initialize" }, async () => {
    const dir = repo();
    const before = fake.entries().length;
    const { captured, createBrokerEndpoint: endpointFactory } = capturingEndpoint();
    // Long enough for the broker and its app-server to start even on a loaded machine, so the
    // stop is shown to reach the app-server (the readiness wait itself can never succeed here).
    const attempt = ensureBrokerSession(dir, { env: process.env, timeoutMs: 4000, createBrokerEndpoint: endpointFactory });
    const brokerPid = await waitFor(() => {
      const pidFile = captured.sessionDir && path.join(captured.sessionDir, "broker.pid");
      return pidFile && fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8").trim()) || null : null;
    });
    const appServerPid = await waitFor(() => appServerPids(before)[0]);
    assert.equal(await attempt, null, "the caller falls back to a private app-server");
    assert.equal(isProcessAlive(brokerPid), false, "the broker is gone when the call returns");
    await waitFor(() => !isProcessAlive(appServerPid), { timeoutMs: 3000 });
    assert.equal(fs.existsSync(captured.sessionDir), false, "its session dir was removed");
    assert.equal(loadBrokerSession(dir), null);
  }));

/** A stand-in broker that never listens; it reports its pid (and its child's) on each start. */
function stubBroker({ ignoreTerm }) {
  const dir = makeTempDir();
  const report = path.join(dir, "starts.jsonl");
  const script = path.join(dir, "stub-broker.cjs");
  fs.writeFileSync(
    script,
    `const fs = require("node:fs");
const { spawn } = require("node:child_process");
${ignoreTerm ? 'process.on("SIGTERM", () => {});' : ""}
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`${ignoreTerm ? "process.on('SIGTERM', () => {}); " : ""}setInterval(() => {}, 1000)`)}], { stdio: "ignore" });
fs.appendFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, child: child.pid }) + "\\n");
setInterval(() => {}, 1000);
`
  );
  const starts = () => (fs.existsSync(report) ? fs.readFileSync(report, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { script, starts };
}

function killAfter(t, pids) {
  t.after(() => {
    for (const pid of pids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
}

test("a fresh broker that ignores SIGTERM after missing readiness is killed, process group included", { skip: process.platform === "win32" }, async (t) => {
  const dir = repo();
  const stub = stubBroker({ ignoreTerm: true });
  killAfter(t, () => stub.starts().flatMap((start) => [start.pid, start.child]));
  const { captured, createBrokerEndpoint: endpointFactory } = capturingEndpoint();
  const session = await ensureBrokerSession(dir, { env: process.env, scriptPath: stub.script, timeoutMs: 1500, stopGraceMs: 300, createBrokerEndpoint: endpointFactory });
  assert.equal(session, null);
  const [start] = stub.starts();
  assert.ok(start, "the stub broker started");
  assert.equal(isProcessAlive(start.pid), false, "SIGTERM was ignored, so it was killed before the call returned");
  await waitFor(() => !isProcessAlive(start.child), { timeoutMs: 3000 });
  assert.equal(fs.existsSync(captured.sessionDir), false);
  assert.equal(loadBrokerSession(dir), null);
});

test("a fresh broker that cannot be stopped is recorded, never stranded, and SessionEnd stops it later", async (t) => {
  const dir = repo();
  const stub = stubBroker({ ignoreTerm: false });
  killAfter(t, () => stub.starts().flatMap((start) => [start.pid, start.child]));
  const failingStop = async () => ({ stopped: false, reason: "simulated failure" });
  const session = await ensureBrokerSession(dir, { env: process.env, scriptPath: stub.script, timeoutMs: 500, stopBroker: failingStop });
  assert.equal(session, null);
  const start = await waitFor(() => stub.starts()[0]);
  assert.equal(isProcessAlive(start.pid), true);
  const record = loadBrokerSession(dir);
  assert.equal(record?.pid, start.pid, "the live broker is recorded instead of forgotten");
  assert.equal(fs.existsSync(record.sessionDir), true, "its files were kept");
  // The next caller sees a live, unresponsive broker: it neither kills it nor starts a second one.
  assert.equal(await ensureBrokerSession(dir, { env: process.env, scriptPath: stub.script, probeTimeoutMs: 200, timeoutMs: 500 }), null);
  assert.equal(stub.starts().length, 1);
  const ended = await runSessionEndHook(dir);
  assert.equal(ended.status, 0, ended.stderr);
  await waitFor(() => !isProcessAlive(start.pid), { timeoutMs: 3000 });
  assert.equal(loadBrokerSession(dir), null);
  assert.equal(fs.existsSync(record.sessionDir), false);
});

// ------------------------------------------------------------------------------------------
// Ticket continuity when a thread cannot be resumed

test("a followup whose thread cannot be resumed continues on a fresh thread with a handoff", () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, "a.txt"), "x\n");
  run("git", ["add", "."], { cwd: dir });
  run("git", ["commit", "-qm", "init"], { cwd: dir });
  const env = { ...process.env, FAKE_SUBSTRATE_MODE: "resume-unsupported" };
  const cli = (...args) => {
    const result = run("node", [SCRIPT, ...args, "--json"], { cwd: dir, env });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  cli("delegate", "--ticket", "cont", "--role", "investigate", "Investigate the thing.");
  const limit = process.platform === "win32" ? "60000" : "20000"; // Processes start slowly there.
  const first = cli("wait", "cont", "--timeout-ms", limit);
  assert.ok(first.ticket, JSON.stringify(first));
  const firstThread = first.ticket.threadId;
  assert.ok(firstThread);
  const before = fake.entries().length;
  cli("followup", "cont", "Dig into the second hypothesis.");
  const second = cli("wait", "cont", "--timeout-ms", limit);
  assert.notEqual(second.ticket.threadId, firstThread, "a fresh thread took over");
  assert.equal(second.job.result.threadReset.previousThreadId, firstThread);
  const ticket = JSON.parse(fs.readFileSync(resolveTicketFile(dir, "cont"), "utf8"));
  assert.equal(ticket.threadHistory[0].previousThreadId, firstThread);
  const prompt = turnStarts(before).at(-1).params.input[0].text;
  assert.match(prompt, /<work_package ticket="cont"/);
  assert.match(prompt, /<previous_turns>[\s\S]*could no longer be resumed \(paginated_threads is not supported yet\)/);
  assert.match(prompt, /Dig into the second hypothesis/);
});

// ------------------------------------------------------------------------------------------
// Capacity telemetry (account/rateLimits/read, account/rateLimits/updated, thread/tokenUsage/updated)

function capacityFileForTest() {
  const file = path.join(makeTempDir(), "capacity.json");
  process.env.CODEX_COMPANION_CAPACITY_FILE = file;
  return file;
}

function readCapacityFile(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

test("a direct worker records the account snapshot and its thread's active context", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "telemetry" }, async () => {
    const file = capacityFileForTest();
    const dir = repo();
    const result = await runAppServerTurn(dir, { prompt: "work", sandbox: "read-only", disableBroker: true });
    assert.equal(result.status, 0);
    const capacity = await waitFor(() => {
      const current = readCapacityFile(file);
      return current?.account?.readAt && current.threads?.[result.threadId]?.tokenUsage ? current : null;
    });
    assert.deepEqual(Object.keys(capacity.account.limits).sort(), ["codex", "codex_spark"], "every native bucket is kept");
    assert.equal(capacity.account.accountId, "acct-substrate");
    const thread = capacity.threads[result.threadId];
    assert.equal(thread.model, "fake", "model from Codex's own thread/start response");
    assert.equal(thread.tokenUsage.total.totalTokens, 900000, "raw cumulative total preserved");
    assert.equal(thread.context.usedTokens, 25840, "active context is last.totalTokens");
    assert.equal(thread.context.usedPercent, 10, "25840 / 258400, not 900000 / 258400");
    assert.deepEqual(result.tokenUsage.total.totalTokens, 900000, "runAppServerTurn's own tokenUsage is unchanged");
  }));

// The broker delivers notifications only to an active client; an account update that arrives after
// the turn completed used to be dropped. The broker's own upstream connection now records it.
test("an account update arriving after the turn is recorded on the broker path", (t) =>
  withEnv({ FAKE_SUBSTRATE_MODE: "telemetry" }, async () => {
    const file = capacityFileForTest();
    const dir = repo();
    t.after(async () => {
      const session = loadBrokerSession(dir);
      if (session?.endpoint) {
        await sendBrokerShutdown(session.endpoint).catch(() => {});
      }
    });
    const result = await runAppServerTurn(dir, { prompt: "work", sandbox: "read-only" });
    assert.equal(result.status, 0);
    assert.ok(loadBrokerSession(dir), "the turn ran through the shared broker");
    const capacity = await waitFor(() => {
      const current = readCapacityFile(file);
      return current?.account?.source === "update" ? current : null;
    });
    const codex = capacity.account.limits.codex;
    assert.equal(codex.primary.usedPercent, 77, "the sparse update was merged");
    assert.equal(codex.secondary.usedPercent, 40, "a null secondary in the update kept the previous window");
    assert.equal(codex.planType, "plus", "a null planType in the update kept the previous value");
    assert.ok(capacity.account.limits.codex_spark, "the other bucket survived the sparse update");
    assert.equal(capacity.threads[result.threadId].context.usedTokens, 25840);
  }));

test("an older Codex without account/rateLimits/read degrades to unavailable, and the turn still succeeds", () =>
  withEnv({ FAKE_SUBSTRATE_MODE: "rate-limits-unsupported" }, async () => {
    const file = capacityFileForTest();
    const dir = repo();
    const result = await runAppServerTurn(dir, { prompt: "work", sandbox: "read-only", disableBroker: true });
    assert.equal(result.status, 0, "telemetry failure never fails the turn");
    const capacity = await waitFor(() => readCapacityFile(file)?.account?.lastError ? readCapacityFile(file) : null);
    assert.match(capacity.account.lastError.message, /unsupported/);
    assert.deepEqual(capacity.account.limits, {}, "no fabricated limits");
    const { accountFreshness } = await import("../plugins/codex/scripts/lib/capacity.mjs");
    assert.equal(accountFreshness(capacity.account).status, "unavailable");
  }));
