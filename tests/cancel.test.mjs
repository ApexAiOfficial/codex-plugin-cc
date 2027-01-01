import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";

import { initGitRepo, makeTempDir } from "./helpers.mjs";
import { installSubstrateFake } from "./substrate-fake.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { loadBrokerSession, sendBrokerShutdown } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { getProcessStartMarker, mayStillRun } from "../plugins/codex/scripts/lib/process.mjs";
import { listJobs, resolveStateDir, resolveTicketFile, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { finishedJobFields, reconcileActiveJobs, runTrackedJob, writeQueuedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts");
const SCRIPT = path.join(SCRIPTS, "codex-companion.mjs");
const STOP_HOOK = path.join(SCRIPTS, "stop-review-gate-hook.mjs");

// Cancel says "cancelled" only once the work has ended, and stops only what is verified to be the
// job's own. Cross-checked against upstream reports openai/codex-plugin-cc #219, #222, #228, #423,
// #432, #515, #634, #639, #647, #699, #708, #743, #786 and #881.

const binDir = makeTempDir();
const fake = installSubstrateFake(binDir);

/** False for a process that has exited but that its parent, often this test, has not reaped yet: signal 0 still finds it. */
const isRunning = (pid) => mayStillRun(pid, null);
const IDLE = "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);";
// A start marker that no live process has: what the record of a process looks like whose pid was reused.
const OTHER_INCARNATION = process.platform === "linux" ? "linux:1" : "ps-utc:Thu Jan  1 00:00:00 1970";
const unixOnly = { skip: process.platform === "win32" };

function repo() {
  const dir = makeTempDir();
  initGitRepo(dir);
  return dir;
}

function env(mode = "normal", extra = {}) {
  return { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, FAKE_SUBSTRATE_MODE: mode, ...extra };
}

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

/** Run a script without blocking this process, which must go on reaping the children it spawned. */
function runScript(script, args, { cwd, env: scriptEnv = env(), input = "" }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env: scriptEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

const companion = (args, options) => runScript(SCRIPT, args, options);

/** A process of this test, killed when the test ends. `lines` are what it printed first. */
async function startProcess(t, source, { detached = true, args = [] } = {}) {
  const child = spawn(process.execPath, ["-e", source, "--", ...args], { detached, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
  const first = await new Promise((resolve) => child.stdout.once("data", (chunk) => resolve(String(chunk).trim())));
  return { pid: child.pid, first, marker: getProcessStartMarker(child.pid) };
}

async function deadProcess() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 200)"], { stdio: "ignore" });
  const marker = getProcessStartMarker(child.pid);
  await new Promise((resolve) => child.once("exit", resolve));
  return { pid: child.pid, marker };
}

/** Record jobs as the companion does: the index, and one file per job. */
function seedJobs(workspace, ...jobs) {
  const jobsDir = path.join(resolveStateDir(workspace), "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const records = jobs.map((job) => ({
    status: "running",
    phase: "running",
    title: "Codex Task",
    jobClass: "task",
    logFile: path.join(jobsDir, `${job.id}.log`),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...job
  }));
  for (const record of records) {
    fs.writeFileSync(record.logFile, "", "utf8");
    fs.writeFileSync(path.join(jobsDir, `${record.id}.json`), JSON.stringify(record), "utf8");
  }
  fs.writeFileSync(path.join(resolveStateDir(workspace), "state.json"), JSON.stringify({ version: 1, config: {}, jobs: records }), "utf8");
}

/** The job as both places record it; they must agree on everything that decides what cancel may do. */
function readJob(workspace, id) {
  const indexed = listJobs(workspace).find((job) => job.id === id);
  const stored = JSON.parse(fs.readFileSync(path.join(resolveStateDir(workspace), "jobs", `${id}.json`), "utf8"));
  for (const field of ["status", "phase", "pid", "appServerPid"]) {
    assert.equal(indexed[field] ?? null, stored[field] ?? null, `the index and the job file agree on ${field}`);
  }
  return stored;
}

function shutDownBrokerAfter(t, dir) {
  t.after(async () => {
    const session = loadBrokerSession(dir);
    if (session?.endpoint) {
      await sendBrokerShutdown(session.endpoint).catch(() => {});
    }
  });
}

// ------------------------------------------------------------------------------------------
// Which process is stopped

async function assertStrangerLeftAlone(t, extra) {
  const dir = repo();
  const started = Date.now();
  const stranger = await startProcess(t, IDLE);
  seedJobs(dir, { id: "task-reused", pid: stranger.pid, pidMarker: OTHER_INCARNATION, ...extra });

  const cancelled = await companion(["cancel", "task-reused"], { cwd: dir });

  assert.equal(isRunning(stranger.pid), true, "the stranger still runs");
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /Cancelled task-reused\./);
  assert.match(cancelled.stdout, /Another program has that pid now and was left alone/);
  const job = readJob(dir, "task-reused");
  assert.equal(job.status, "cancelled");
  assert.equal(job.pid, null);
  assert.ok(Date.now() - started < 8000, "it does not wait for an answer from the stranger");
}

test("cancel leaves an unrelated live process alone that got a foreground job's pid", (t) => assertStrangerLeftAlone(t, {}));

test("cancel leaves an unrelated live process alone that got a background job's pid", (t) => assertStrangerLeftAlone(t, { control: true }));

test("cancel leaves an unrelated live process alone that got the pid of the job's app-server", async (t) => {
  const dir = repo();
  const stranger = await startProcess(t, IDLE);
  const worker = await deadProcess();
  seedJobs(dir, {
    id: "task-server-reused",
    control: true,
    pid: worker.pid,
    pidMarker: worker.marker,
    appServerPid: stranger.pid,
    appServerMarker: OTHER_INCARNATION
  });
  const cancelled = await companion(["cancel", "task-server-reused"], { cwd: dir });
  assert.equal(isRunning(stranger.pid), true, "the stranger still runs");
  assert.equal(cancelled.status, 0, cancelled.stdout);
  assert.equal(readJob(dir, "task-server-reused").status, "cancelled");
});

// #786: a foreground command does not lead a process group; "no such group" was taken for "gone".
test("cancel stops a foreground command that has no process group of its own, and only that process", async (t) => {
  const dir = repo();
  // Its child stands for the shared broker, which other sessions use.
  const foreground = await startProcess(
    t,
    `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
     process.stdout.write(child.pid + "\\n"); setInterval(() => {}, 1000);`,
    { detached: false }
  );
  const brokerPid = Number(foreground.first);
  t.after(() => isRunning(brokerPid) && process.kill(brokerPid, "SIGKILL"));
  seedJobs(dir, { id: "task-foreground", pid: foreground.pid, pidMarker: foreground.marker });

  const cancelled = await companion(["cancel", "task-foreground"], { cwd: dir });

  assert.equal(cancelled.status, 0, cancelled.stdout);
  assert.match(cancelled.stdout, /Cancelled task-foreground\./);
  assert.equal(isRunning(foreground.pid), false, "cancelled means it has ended");
  assert.equal(isRunning(brokerPid), true, "the shared broker it started still runs");
});

test("cancel says cancelled only after a process that ignores SIGTERM is really gone", async (t) => {
  const dir = repo();
  const worker = await startProcess(t, `process.on("SIGTERM", () => {}); ${IDLE}`);
  seedJobs(dir, { id: "task-stubborn", pid: worker.pid, pidMarker: worker.marker });
  const cancelled = await companion(["cancel", "task-stubborn", "--json"], { cwd: dir });
  assert.equal(isRunning(worker.pid), false, "it ended before the command said so");
  assert.equal(cancelled.status, 0, cancelled.stderr);
  const payload = JSON.parse(cancelled.stdout);
  assert.equal(payload.status, "cancelled");
  assert.equal(payload.forcedTermination, true);
});

test("cancel stops a background worker that hangs, what it started, and its app-server", async (t) => {
  const dir = repo();
  const worker = await startProcess(
    t,
    `const child = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
     process.stdout.write(child.pid + "\\n"); setInterval(() => {}, 1000);`
  );
  const appServer = await startProcess(t, IDLE);
  seedJobs(dir, {
    id: "task-tree",
    control: true,
    pid: worker.pid,
    pidMarker: worker.marker,
    appServerPid: appServer.pid,
    appServerMarker: appServer.marker
  });
  const cancelled = await companion(["cancel", "task-tree"], { cwd: dir });
  assert.equal(cancelled.status, 0, cancelled.stdout);
  for (const pid of [worker.pid, Number(worker.first), appServer.pid]) {
    assert.equal(isRunning(pid), false);
  }
  assert.equal(readJob(dir, "task-tree").appServerPid ?? null, null);
});

// ------------------------------------------------------------------------------------------
// What is said when the end is not proven

test("a cancel that cannot verify the process changes nothing about it, says so, and can be repeated", async (t) => {
  const dir = repo();
  const worker = await startProcess(t, IDLE);
  seedJobs(dir, { id: "task-unverified", pid: worker.pid, pidMarker: null });

  const refused = await companion(["cancel", "task-unverified"], { cwd: dir });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /Not cancelled yet: task-unverified/);
  assert.match(refused.stdout, new RegExp(`pid ${worker.pid} is running, but it could not be verified as its process, so it was left alone`));
  assert.doesNotMatch(refused.stdout, /^Cancelled/m);
  assert.match(refused.stdout, new RegExp(process.platform === "win32" ? `ProcessId=${worker.pid}"` : `ps -p ${worker.pid} `), "it says how to look at the process");
  assert.match(refused.stdout, /`\/codex:cancel task-unverified --close-record` closes the job as failed\. It stops nothing\./);
  assert.equal(isRunning(worker.pid), true);
  const job = readJob(dir, "task-unverified");
  assert.equal(job.status, "running");
  assert.equal(job.pid, worker.pid, "the only handle on that process is kept");
  assert.ok(job.cancelRequestedAt);
  assert.equal(job.cancelProblem.reason, "identity-unknown");

  const status = await companion(["status", "task-unverified"], { cwd: dir });
  assert.match(status.stdout, /Cancel requested, not confirmed: pid \d+ is running/);

  process.kill(worker.pid, "SIGKILL");
  await waitFor(() => !isRunning(worker.pid));
  const repeated = await companion(["cancel", "task-unverified"], { cwd: dir });
  assert.equal(repeated.status, 0, repeated.stdout);
  assert.match(repeated.stdout, /Cancelled task-unverified\./);
  assert.equal(readJob(dir, "task-unverified").cancelProblem, null);
});

test("the record of a job that can't be verified can be closed without stopping anything", async (t) => {
  const dir = repo();
  const process_ = await startProcess(t, IDLE);
  seedJobs(dir, { id: "task-close", pid: process_.pid, pidMarker: null });
  const close = (...args) => companion(["cancel", "task-close", "--close-record", ...args], { cwd: dir });

  const early = await close();
  assert.equal(early.status, 1);
  assert.match(early.stderr, /Run `\/codex:cancel task-close` first/);
  assert.equal(readJob(dir, "task-close").status, "running");

  assert.equal((await companion(["cancel", "task-close"], { cwd: dir })).status, 1);
  const closed = await close();
  assert.equal(closed.status, 0, closed.stderr);
  assert.match(closed.stdout, /Closed the record of task-close as failed\. Nothing was stopped\./);
  assert.equal(isRunning(process_.pid), true, "closing the record stops nothing");
  const job = readJob(dir, "task-close");
  assert.deepEqual([job.status, job.failureKind, job.cancelProblem, job.pid], ["failed", "cancel-unconfirmed", null, null]);
  assert.match(job.errorMessage, /Closed by the user without confirmation/);
  const again = await companion(["cancel", "task-close"], { cwd: dir });
  assert.match(again.stdout, /Nothing to cancel: task-close had already ended \(failed\)\./);
  assert.equal(isRunning(process_.pid), true);
});

test("a job whose record was closed is not called cancelled when its worker ends after all, but its result counts", async () => {
  const { closeJobRecord } = await import("../plugins/codex/scripts/lib/job-cancel.mjs");
  const dir = repo();
  const ends = {
    "task-says-cancelled": async () => ({ exitStatus: 1, statusOverride: "cancelled", payload: {}, rendered: "" }),
    "task-fails": () => Promise.reject(new Error("interrupted")),
    "task-completes": async () => ({ exitStatus: 0, payload: { rawOutput: "done" }, rendered: "done" })
  };
  for (const [id, end] of Object.entries(ends)) {
    await runTrackedJob({ id, workspaceRoot: dir, title: "Codex Task", jobClass: "task", control: true }, async () => {
      // Its worker is this process, which the record can't prove without a start marker.
      const open = { ...readJob(dir, id), pidMarker: null, pidCommandHint: null, cancelRequestedAt: new Date().toISOString(), cancelProblem: { reason: "identity-unknown", detail: "it could not be verified", processes: [], unlisted: [] } };
      writeJobFile(dir, id, open);
      upsertJob(dir, open);
      assert.equal(closeJobRecord(dir, id).recordClosed, true);
      return end();
    }).catch((error) => assert.equal(error.message, "interrupted"));
  }
  for (const id of ["task-says-cancelled", "task-fails"]) {
    const job = readJob(dir, id);
    assert.deepEqual([job.status, job.failureKind], ["failed", "cancel-unconfirmed"], id);
    assert.match(job.errorMessage, /Closed by the user without confirmation/);
  }
  const done = readJob(dir, "task-completes");
  assert.deepEqual([done.status, done.failureKind, done.errorMessage, done.rendered], ["completed", null, null, "done"]);
});

test("a record is not closed under a cancel that started while its processes were being checked", unixOnly, async (t) => {
  const dir = repo();
  const worker = await startProcess(t, IDLE);
  const bin = makeTempDir();
  const jobFile = path.join(resolveStateDir(dir), "jobs", "task-overlap.json");
  // The check asks ps about an old "ps:" marker. This ps takes the moment to start a cancel, as another terminal could.
  const start = `const { withStateLock, upsertJob, writeJobFile } = await import(${JSON.stringify(pathToFileURL(path.join(SCRIPTS, "lib", "state.mjs")).href)});
    const fs = await import("node:fs");
    const job = { ...JSON.parse(fs.readFileSync(${JSON.stringify(jobFile)}, "utf8")), cancelling: { pid: ${process.pid}, at: new Date().toISOString() } };
    withStateLock(${JSON.stringify(dir)}, () => { writeJobFile(${JSON.stringify(dir)}, job.id, job); upsertJob(${JSON.stringify(dir)}, job); });`;
  fs.writeFileSync(path.join(bin, "start.mjs"), start, "utf8");
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\ncase " $* " in *" ${worker.pid} "*) "${process.execPath}" "${path.join(bin, "start.mjs")}";; esac\nexit 1\n`, { mode: 0o755 });
  seedJobs(dir, {
    id: "task-overlap",
    control: true,
    pid: worker.pid,
    pidMarker: "ps:earlier",
    cancelRequestedAt: new Date().toISOString(),
    cancelProblem: { reason: "identity-unknown", detail: "it could not be verified", processes: [], unlisted: [] }
  });
  const closed = await companion(["cancel", "task-overlap", "--close-record"], { cwd: dir, env: env("normal", { PATH: `${bin}${path.delimiter}${env().PATH}` }) });
  assert.equal(closed.status, 1, closed.stdout);
  assert.match(closed.stderr, /A cancel of task-overlap is still at work/);
  const job = readJob(dir, "task-overlap");
  assert.deepEqual([job.status, job.pid, job.cancelling.pid], ["running", worker.pid, process.pid], "the cancel at work keeps what it needs");
  assert.doesNotMatch(fs.readFileSync(job.logFile, "utf8"), /Closed by the user/);
});

test("the record of a job stays open while a process proven to be its own runs", async (t) => {
  const dir = repo();
  const worker = await startProcess(t, IDLE);
  seedJobs(dir, {
    id: "task-own",
    pid: worker.pid,
    pidMarker: worker.marker,
    cancelRequestedAt: new Date().toISOString(),
    cancelProblem: { reason: "kill-failed", detail: "it could not be stopped", processes: [], unlisted: [] }
  });
  const refused = await companion(["cancel", "task-own", "--close-record"], { cwd: dir });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`stays open: pid ${worker.pid} is verified as its own process and still runs`));
  assert.equal(readJob(dir, "task-own").status, "running");
  assert.equal(isRunning(worker.pid), true);
});

test("a cancel has a time limit, and says when that is what ended it", async (t) => {
  const dir = repo();
  // A runtime that accepts connections and never answers.
  const endpoint = createBrokerEndpoint(makeTempDir());
  const wedged = net.createServer({ allowHalfOpen: true }, (socket) => socket.on("error", () => {}));
  await new Promise((resolve) => wedged.listen(parseBrokerEndpoint(endpoint).path, () => resolve(undefined)));
  t.after(() => wedged.close());
  const worker = await deadProcess();
  seedJobs(dir, { id: "task-wedged", pid: worker.pid, pidMarker: worker.marker, threadId: "thr_wedged", turnId: "turn_wedged" });
  const started = Date.now();
  const outcome = await companion(["cancel", "task-wedged"], { cwd: dir, env: env("normal", { CODEX_COMPANION_APP_SERVER_ENDPOINT: endpoint }) });
  assert.equal(outcome.status, 1, outcome.stdout);
  assert.match(outcome.stdout, /Not cancelled yet/);
  assert.match(outcome.stdout, /The time limit was reached: this cancel stopped waiting after \d+ s\./);
  assert.ok(Date.now() - started < 25000);
});

test("two cancels of one job at the same time both give the true answer", async (t) => {
  const dir = repo();
  const stubborn = await startProcess(t, `process.on("SIGTERM", () => {}); ${IDLE}`);
  const appServer = await startProcess(t, IDLE);
  seedJobs(dir, { id: "task-twice", pid: stubborn.pid, pidMarker: stubborn.marker, appServerPid: appServer.pid, appServerMarker: appServer.marker });
  const cancel = () => companion(["cancel", "task-twice"], { cwd: dir }).then((outcome) => ({ ...outcome, stillRunning: isRunning(stubborn.pid) || isRunning(appServer.pid) }));
  const first = cancel();
  await waitFor(() => listJobs(dir)[0].cancelling);
  for (const outcome of await Promise.all([first, cancel()])) {
    assert.equal(outcome.status, 0, outcome.stdout + outcome.stderr);
    assert.match(outcome.stdout, /Cancelled task-twice\./);
    assert.equal(outcome.stillRunning, false, "neither says so before it is true");
  }
  assert.equal(readJob(dir, "task-twice").status, "cancelled");
  const late = await cancel();
  assert.equal(late.status, 1);
  assert.match(late.stdout, /Nothing to cancel: task-twice had already ended \(cancelled\)\./);
});

test("a process that may not be signalled leaves the job active with the reason", unixOnly, async (t) => {
  const { cancelJob } = await import("../plugins/codex/scripts/lib/job-cancel.mjs");
  const dir = repo();
  const worker = await startProcess(t, IDLE);
  seedJobs(dir, { id: "task-denied", pid: worker.pid, pidMarker: worker.marker });
  const outcome = await cancelJob(dir, dir, "task-denied", {
    stop: {
      killImpl() {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      }
    }
  });
  assert.equal(outcome.confirmed, false);
  assert.equal(outcome.reason, "kill-failed");
  assert.match(outcome.detail, /could not be stopped: kill EPERM/);
  assert.equal(readJob(dir, "task-denied").status, "running");
  assert.equal(readJob(dir, "task-denied").pid, worker.pid);
});

test("a turn on the shared runtime that Codex does not confirm as ended is not called cancelled", async (t) => {
  const dir = repo();
  shutDownBrokerAfter(t, dir);
  const mode = env("interrupt-fails");
  const task = companion(["task", "work"], { cwd: dir, env: mode });
  const job = await waitFor(() => listJobs(dir).find((candidate) => candidate.status === "running" && candidate.turnId), { timeoutMs: 20000 });

  const refused = await companion(["cancel", job.id], { cwd: dir, env: mode });
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, /Not cancelled yet/);
  assert.match(refused.stdout, new RegExp(`Codex did not confirm that turn ${job.turnId} ended: .*internal error`));
  assert.match(refused.stdout, /Its worker is gone, so the job is recorded as failed\. The cancel stays open/);
  assert.equal(readJob(dir, job.id).status, "failed");
  const status = await companion(["status", job.id], { cwd: dir, env: mode });
  assert.match(status.stdout, /Cancel requested, not confirmed: Codex did not confirm that turn/);
  assert.match(status.stdout, new RegExp(`Cancel: /codex:cancel ${job.id}`));
  await task;
  // Its runtime is gone now, and the turn with it.
  await sendBrokerShutdown(loadBrokerSession(dir).endpoint);
  const repeated = await companion(["cancel", job.id], { cwd: dir, env: mode });
  assert.equal(repeated.status, 0, repeated.stdout);
  assert.equal(readJob(dir, job.id).status, "cancelled");
});

test("a cancel covers the turns of subagents: it waits for them, and says so when one does not end", async (t) => {
  const run = async (mode) => {
    const dir = repo();
    shutDownBrokerAfter(t, dir);
    const task = companion(["task", "work"], { cwd: dir, env: env(mode) });
    const before = fake.entries().length;
    await waitFor(() => fake.entries().slice(before).some((entry) => entry.event === "subagent-runs"), { timeoutMs: 20000 });
    const job = await waitFor(() => listJobs(dir).find((candidate) => candidate.status === "running" && candidate.turnId));
    return { dir, job, task, before, cancel: () => companion(["cancel", job.id], { cwd: dir, env: env(mode) }) };
  };

  const slow = await run("subagent-slow");
  const cancelled = await slow.cancel();
  assert.equal(cancelled.status, 0, cancelled.stdout);
  assert.ok(fake.entries().slice(slow.before).some((entry) => entry.event === "subagent-over"), "the subagent's turn had ended by then");
  assert.equal(readJob(slow.dir, slow.job.id).status, "cancelled");
  await slow.task;

  const allow = `${fake.logPath}.allow`;
  t.after(() => fs.rmSync(allow, { force: true }));
  const refusing = await run("subagent-refuses");
  const refused = await refusing.cancel();
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, /Not cancelled yet[\s\S]*subagent turn \S+: subagent will not stop/);
  await refusing.task;
  const open = readJob(refusing.dir, refusing.job.id);
  assert.equal(open.status, "failed");
  assert.equal(open.cancelProblem.reason, "turn-unconfirmed");
  fs.writeFileSync(allow, "");
  const repeated = await refusing.cancel();
  assert.equal(repeated.status, 0, repeated.stdout);
  assert.equal(readJob(refusing.dir, refusing.job.id).status, "cancelled");
});

/** cancelJob in this process, with `denied` pids that the system refuses to signal. */
const cancelWithDenied = (dir, id, ...denied) => cancelWatched(dir, id, denied);

/** cancelJob where the pids in `denied` may not be signalled; `onKill` sees every signal just before it is sent. */
async function cancelWatched(dir, id, denied, onKill = (_pid, _signal) => {}) {
  const { cancelJob } = await import("../plugins/codex/scripts/lib/job-cancel.mjs");
  return cancelJob(dir, dir, id, {
    gracefulMs: 300,
    stop: {
      graceMs: 300,
      killImpl(pid, signal) {
        if (denied.includes(Math.abs(pid))) {
          throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        }
        onKill(pid, signal);
        return process.kill(pid, signal);
      }
    }
  });
}

test("a Codex process that cannot be verified is never recorded as ended, with or without a cancel", async (t) => {
  for (const cancelFirst of [true, false]) {
    const dir = repo();
    const worker = await deadProcess();
    const appServer = await startProcess(t, IDLE);
    const record = { control: true, pid: worker.pid, pidMarker: worker.marker, appServerPid: appServer.pid, appServerMarker: null };
    seedJobs(dir, { id: "task-doubt", ...record });
    if (cancelFirst) {
      assert.equal((await companion(["cancel", "task-doubt"], { cwd: dir })).status, 1);
    }
    const status = await companion(["status", "task-doubt"], { cwd: dir });
    assert.match(status.stdout, new RegExp(`Pid ${appServer.pid}, the Codex process it started, may still be running`));
    const job = readJob(dir, "task-doubt");
    assert.equal(job.status, "failed");
    assert.equal(job.appServerPid, appServer.pid, "the only handle on that process is kept");

    const refused = await companion(["cancel", "task-doubt"], { cwd: dir });
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stdout, /Not cancelled yet/);
    process.kill(appServer.pid, "SIGKILL");
    await waitFor(() => !isRunning(appServer.pid));
    // Nothing could look under it while it ran, so what it had started is not known: no "cancelled".
    const repeated = await companion(["cancel", "task-doubt"], { cwd: dir });
    assert.equal(repeated.status, 1);
    assert.match(repeated.stdout, /Not cancelled: task-doubt[\s\S]*the job is closed as failed/);
    const closed = readJob(dir, "task-doubt");
    assert.deepEqual([closed.status, closed.failureKind, closed.cancelProblem], ["failed", "cancel-unconfirmed", null]);
  }
});

// Detached: on Windows, Node ends its other children when it exits, and there would be nothing left to stop.
const WITH_CHILD = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
process.stdout.write(c.pid + "\\n");`;

test("a child that survives a cancel keeps it open until that child is gone", unixOnly, async (t) => {
  const dir = repo();
  const worker = await startProcess(t, `${WITH_CHILD} setInterval(() => {}, 1000);`, { detached: false });
  const child = Number(worker.first);
  t.after(() => isRunning(child) && process.kill(child, "SIGKILL"));
  seedJobs(dir, { id: "task-child", control: true, pid: worker.pid, pidMarker: worker.marker });
  for (const attempt of ["first", "second"]) {
    const outcome = await cancelWithDenied(dir, "task-child", child);
    assert.equal(outcome.confirmed, false, `${attempt} cancel`);
    assert.equal(outcome.reason, "children-running");
    assert.match(outcome.detail, new RegExp(`may still be running \\(pid ${child}\\)`));
    assert.equal(isRunning(worker.pid), false);
    assert.equal(readJob(dir, "task-child").status, "failed");
  }
  assert.equal((await cancelWithDenied(dir, "task-child")).confirmed, true);
  assert.equal(isRunning(child), false);
  assert.equal(readJob(dir, "task-child").status, "cancelled");
});

test("cancel also stops what a foreground command's private app-server leaves behind", async (t) => {
  const dir = repo();
  const worker = await startProcess(t, IDLE);
  // Exits as soon as cancel looks at it: like an app-server whose stdin closed with its worker.
  const appServer = await startProcess(t, `${WITH_CHILD} setInterval(() => { try { process.kill(${worker.pid}, 0); } catch { process.exit(0); } }, 20);`);
  const child = Number(appServer.first);
  t.after(() => isRunning(child) && process.kill(child, "SIGKILL"));
  seedJobs(dir, { id: "task-private", pid: worker.pid, pidMarker: worker.marker, appServerPid: appServer.pid, appServerMarker: appServer.marker });
  const cancelled = await companion(["cancel", "task-private"], { cwd: dir });
  assert.equal(cancelled.status, 0, cancelled.stdout);
  assert.equal(isRunning(child), false, "its MCP server or running command is gone too");
});

/**
 * cancelJob as on Windows, for real processes: `table` rows are [pid, parent pid], null when PowerShell
 * cannot list them; it gives no answer about the process `unanswered`.
 */
async function cancelOnWindows(dir, id, table, unanswered = null) {
  const { cancelJob } = await import("../plugins/codex/scripts/lib/job-cancel.mjs");
  const created = Date.now() - 60000;
  return cancelJob(dir, dir, id, {
    gracefulMs: 300,
    stop: {
      platform: "win32",
      graceMs: 300,
      runCommandImpl(command, args) {
        const answer = { command, args, status: 0, signal: null, stdout: "", stderr: "", error: null };
        if (command.includes("taskkill")) {
          process.kill(Number(args.at(-1)), "SIGKILL");
          return answer;
        }
        if (unanswered && args.at(-1).includes(`ProcessId=${unanswered}"`)) {
          return { ...answer, status: 1 };
        }
        if (args.at(-1).includes("-Filter")) {
          return { ...answer, stdout: `${created}\r\nnode` };
        }
        return table ? { ...answer, stdout: table.map((row) => `${row.join(" ")} ${created}`).join("\r\n") } : { ...answer, status: 1 };
      }
    }
  });
}

test("on Windows too, what a private app-server started is stopped, or the cancel is not confirmed", unixOnly, async (t) => {
  const seed = async (id) => {
    const dir = repo();
    const worker = await startProcess(t, IDLE);
    const child = await startProcess(t, IDLE);
    // It exits by itself once its worker is gone, and leaves its child running.
    const appServer = await startProcess(t, "process.stdout.write('ready\\n'); setTimeout(() => {}, 1000);");
    const marker = `seen:${Date.now()}`;
    seedJobs(dir, { id, pid: worker.pid, pidMarker: marker, appServerPid: appServer.pid, appServerMarker: marker });
    return { dir, worker, child, appServer };
  };

  const listed = await seed("task-listed");
  const outcome = await cancelOnWindows(listed.dir, "task-listed", [[listed.worker.pid, 1], [listed.appServer.pid, listed.worker.pid], [listed.child.pid, listed.appServer.pid]]);
  assert.equal(outcome.confirmed, true, outcome.detail);
  assert.equal(isRunning(listed.child.pid), false);
  assert.equal(readJob(listed.dir, "task-listed").status, "cancelled");

  const unlisted = await seed("task-unlisted");
  const refused = await cancelOnWindows(unlisted.dir, "task-unlisted", null);
  assert.equal(refused.confirmed, false);
  assert.match(refused.detail, /did not say which/);
  assert.equal(isRunning(unlisted.child.pid), true);
  assert.deepEqual(readJob(unlisted.dir, "task-unlisted").cancelProblem.unlisted, [unlisted.appServer.pid]);
  // Nothing more can be checked, so the second answer is the last: failed, never "cancelled".
  const second = await cancelOnWindows(unlisted.dir, "task-unlisted", null);
  assert.equal(second.confirmed, false);
  const closed = readJob(unlisted.dir, "task-unlisted");
  assert.deepEqual([closed.status, closed.failureKind, closed.cancelProblem], ["failed", "cancel-unconfirmed", null]);
  assert.match(closed.errorMessage, /could not be confirmed/);

  // The list itself can be read, but not whether the app-server is the recorded one.
  const unsure = await seed("task-unsure");
  const rows = [[unsure.worker.pid, 1], [unsure.appServer.pid, unsure.worker.pid], [unsure.child.pid, unsure.appServer.pid]];
  const unproven = await cancelOnWindows(unsure.dir, "task-unsure", rows, unsure.appServer.pid);
  assert.equal(unproven.confirmed, false);
  assert.equal(isRunning(unsure.child.pid), true);
  assert.equal(readJob(unsure.dir, "task-unsure").status, "failed");
});

test("a ticket's cancel can be repeated by its name, and nothing builds on the turn until it is over", async (t) => {
  const dir = repo();
  const worker = await deadProcess();
  const appServer = await startProcess(t, IDLE);
  const at = new Date().toISOString();
  // Without a start marker it cannot be verified: cancel leaves the process alone and says so.
  seedJobs(dir, { id: "ticket-j1", ticketId: "T1", control: true, pid: worker.pid, pidMarker: worker.marker, appServerPid: appServer.pid, appServerMarker: null });
  const file = resolveTicketFile(dir, "T1");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ id: "T1", state: "running", activeJobId: "ticket-j1", title: "work", role: "implement", createdAt: at, updatedAt: at, turns: [{ turn: 1, jobId: "ticket-j1" }], isolation: "shared", workdir: dir }),
    "utf8"
  );
  for (const attempt of ["first", "second"]) {
    const answer = await companion(["cancel", "T1"], { cwd: dir });
    assert.equal(answer.status, 1);
    assert.match(answer.stdout, /Not cancelled yet/, `${attempt}: ${answer.stderr}`);
  }
  const followup = await companion(["followup", "T1", "go on"], { cwd: dir });
  assert.notEqual(followup.status, 0);
  assert.match(followup.stderr, /The last turn of T1 may still be running/);
  // Closing the ticket first is no way around it: its worktree stays while the turn may write there.
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...record, state: "abandoned", isolation: "worktree", worktree: { path: path.join(dir, "wt"), branch: "codex/T1" } }), "utf8");
  const purge = await companion(["close", "T1", "--purge"], { cwd: dir });
  assert.notEqual(purge.status, 0);
  assert.match(purge.stderr, /The last turn of T1 may still be running/);
  fs.writeFileSync(file, JSON.stringify(record), "utf8");

  process.kill(appServer.pid, "SIGKILL");
  await waitFor(() => !isRunning(appServer.pid));
  assert.match((await companion(["cancel", "T1"], { cwd: dir })).stdout, /the job is closed as failed/);
  assert.equal(readJob(dir, "ticket-j1").cancelProblem, null);
});

test("a worker that ends by itself during a cancel is not taken as proof for what it had started", unixOnly, async (t) => {
  for (const denied of [false, true]) {
    const dir = repo();
    const worker = await startProcess(t, `${WITH_CHILD} setInterval(() => {}, 1000);`);
    const child = Number(worker.first);
    t.after(() => isRunning(child) && process.kill(child, "SIGKILL"));
    seedJobs(dir, { id: "task-own-end", control: true, pid: worker.pid, pidMarker: worker.marker });
    const cancel = cancelWithDenied(dir, "task-own-end", ...(denied ? [child] : []));
    await waitFor(() => readJob(dir, "task-own-end").cancelRequestedAt);
    // What a worker does that took the interrupt: it records its end, and exits.
    const ended = { ...readJob(dir, "task-own-end"), ...finishedJobFields("cancelled") };
    writeJobFile(dir, ended.id, ended);
    upsertJob(dir, ended);
    process.kill(worker.pid, "SIGKILL");
    const outcome = await cancel;
    assert.equal(outcome.confirmed, !denied, outcome.detail);
    assert.equal(isRunning(child), denied);
    const job = readJob(dir, "task-own-end");
    assert.deepEqual([job.status, job.cancelProblem?.reason], denied ? ["failed", "children-running"] : ["cancelled", undefined]);
    assert.equal(Boolean(job.cancelledAt), !denied, "marked as proven, so that no other cancel opens it again");
  }
});

test("a worker that records its end while it is being stopped does not make an unproven cancel a proven one", unixOnly, async (t) => {
  const dir = repo();
  const worker = await startProcess(t, `${WITH_CHILD} setInterval(() => {}, 1000);`);
  const child = Number(worker.first);
  t.after(() => isRunning(child) && process.kill(child, "SIGKILL"));
  seedJobs(dir, { id: "task-late-end", control: true, pid: worker.pid, pidMarker: worker.marker });
  const outcome = await cancelWatched(dir, "task-late-end", [child], (pid, signal) => {
    if (signal === "SIGTERM" && Math.abs(pid) === worker.pid) {
      const ended = { ...readJob(dir, "task-late-end"), ...finishedJobFields("cancelled") };
      writeJobFile(dir, ended.id, ended);
      upsertJob(dir, ended);
    }
  });
  assert.equal(isRunning(child), true);
  assert.deepEqual([outcome.confirmed, outcome.reason, outcome.pid], [false, "children-running", child]);
  const job = readJob(dir, "task-late-end");
  assert.deepEqual([job.status, job.cancelProblem?.reason], ["failed", "children-running"]);
  assert.equal((await cancelWithDenied(dir, "task-late-end")).confirmed, true);
  assert.equal(isRunning(child), false);
});

test("a process that refuses the signal is not taken for one that ran out of time", async (t) => {
  const dir = repo();
  const [willing, refusing] = [await startProcess(t, IDLE), await startProcess(t, IDLE)];
  const processes = [willing, refusing].map(({ pid, marker }) => ({ pid, marker }));
  const cancelProblem = { reason: "interrupted", detail: "cut short", processes, unlisted: [] };
  seedJobs(dir, { id: "task-mixed", control: true, status: "failed", phase: "failed", failureKind: "worker-lost", pid: null, cancelRequestedAt: new Date().toISOString(), cancelProblem });
  const outcome = await cancelWithDenied(dir, "task-mixed", refusing.pid);
  assert.equal(isRunning(willing.pid), false);
  assert.deepEqual([outcome.confirmed, outcome.pid, outcome.timedOut], [false, refusing.pid, false]);
});

test("a ticket calls its turn cancelled only once that is confirmed", async (t) => {
  const dir = repo();
  const left = await startProcess(t, IDLE);
  const at = new Date().toISOString();
  seedJobs(dir, {
    id: "ticket-open",
    ticketId: "T2",
    control: true,
    status: "failed",
    phase: "failed",
    failureKind: "cancel-unconfirmed",
    errorMessage: "Its command has ended, but the cancel is not confirmed.",
    pid: null,
    cancelRequestedAt: at,
    cancelProblem: { reason: "interrupted", detail: "cut short", processes: [{ pid: left.pid, marker: left.marker }], unlisted: [] },
    result: { outcome: "cancelled" } // What its worker reported at its own end.
  });
  const file = resolveTicketFile(dir, "T2");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ id: "T2", state: "running", activeJobId: "ticket-open", title: "work", role: "implement", createdAt: at, updatedAt: at, turns: [{ turn: 1, jobId: "ticket-open" }], isolation: "shared", workdir: dir }),
    "utf8"
  );
  const ticket = () => JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal((await companion(["tickets"], { cwd: dir })).status, 0);
  assert.deepEqual([ticket().state, ticket().lastOutcome], ["needs-review", "cancel-unconfirmed"]);
  const card = await companion(["show", "T2"], { cwd: dir });
  assert.match(card.stdout, /turn 1: cancelled, but it could not be confirmed/, card.stderr);
  assert.match(card.stdout, / cancel T2`\. Until that is settled, the ticket takes no follow-up\./);
  const cancelled = await companion(["cancel", "T2"], { cwd: dir });
  assert.match(cancelled.stdout, /Cancelled ticket-open\./, cancelled.stderr);
  assert.equal(isRunning(left.pid), false);
  assert.deepEqual([ticket().lastOutcome, ticket().turns[0].outcome, ticket().lastSummary], ["cancelled", "cancelled", "Cancelled by user."]);
});

test("a worker's own end does not settle a cancel that was cut short", async (t) => {
  const dir = repo();
  const child = await startProcess(t, IDLE);
  const canceller = await deadProcess();
  for (const [id, end] of [["task-ends", async () => ({ exitStatus: 1, statusOverride: "cancelled", payload: {}, rendered: "" })], ["task-throws", () => Promise.reject(new Error("interrupted"))]]) {
    await runTrackedJob({ id, workspaceRoot: dir, title: "Codex Task", jobClass: "task", control: true }, async () => {
      const cut = {
        ...readJob(dir, id),
        cancelRequestedAt: new Date().toISOString(),
        cancelling: { pid: canceller.pid, at: new Date().toISOString() },
        cancelProblem: { reason: "interrupted", detail: "the cancel was cut short", processes: [{ pid: child.pid, marker: child.marker }], unlisted: [] }
      };
      writeJobFile(dir, id, cut);
      upsertJob(dir, cut);
      return end();
    }).catch((error) => assert.equal(error.message, "interrupted"));
    const job = readJob(dir, id);
    assert.deepEqual([job.status, job.failureKind], ["failed", "cancel-unconfirmed"], "not cancelled while what it listed may run");
    assert.match(job.errorMessage, /the cancel was cut short/);
    assert.equal(job.cancelProblem.processes[0].pid, child.pid);
  }
  const cancelled = await companion(["cancel", "task-ends"], { cwd: dir });
  assert.match(cancelled.stdout, /Cancelled task-ends\./, cancelled.stderr);
  assert.equal(isRunning(child.pid), false);
});

test("identity checks do not hold the state lock that finishing workers wait for", unixOnly, async (t) => {
  const dir = repo();
  const worker = await deadProcess();
  const appServer = await startProcess(t, IDLE);
  const lock = path.join(resolveStateDir(dir), "state.lock");
  const bin = makeTempDir();
  const seen = path.join(bin, "seen");
  // An old "ps:" marker is checked with ps on every Unix; this ps notes whether the lock is held. (On macOS
  // the lock's owner also looks itself up with ps, while it takes the lock.)
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\ncase " $* " in *" ${appServer.pid} "*) if [ -e "${lock}" ]; then echo locked; else echo free; fi >> "${seen}";; esac\n`, { mode: 0o755 });
  seedJobs(dir, { id: "task-slow-check", control: true, pid: worker.pid, pidMarker: worker.marker, appServerPid: appServer.pid, appServerMarker: "ps:earlier" });
  const status = await companion(["status", "task-slow-check"], { cwd: dir, env: env("normal", { PATH: `${bin}${path.delimiter}${env().PATH}` }) });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(readJob(dir, "task-slow-check").status, "failed");
  assert.deepEqual([...new Set(fs.readFileSync(seen, "utf8").trim().split("\n"))], ["free"]);
});

test("a status call during a cancel leaves the job to that cancel", unixOnly, async (t) => {
  for (const denied of [false, true]) {
    const dir = repo();
    const worker = await startProcess(t, IDLE);
    const appServer = await startProcess(t, `process.on("SIGTERM", () => {}); ${IDLE}`);
    seedJobs(dir, { id: "task-polled", control: true, pid: worker.pid, pidMarker: worker.marker, appServerPid: appServer.pid, appServerMarker: appServer.marker });
    const poll = setInterval(() => reconcileActiveJobs(dir), 25);
    t.after(() => clearInterval(poll));
    const cancel = cancelWithDenied(dir, "task-polled", ...(denied ? [appServer.pid] : []));
    await waitFor(() => listJobs(dir)[0].cancelling);
    const status = await companion(["status", "task-polled"], { cwd: dir });
    assert.match(status.stdout, /Cancel under way/);
    assert.doesNotMatch(status.stdout, /not confirmed/);
    const outcome = await cancel;
    clearInterval(poll);
    const job = readJob(dir, "task-polled");
    assert.equal(outcome.confirmed, !denied);
    assert.equal(isRunning(appServer.pid), denied);
    assert.equal(job.status, denied ? "failed" : "cancelled");
    assert.equal(job.appServerPid, denied ? appServer.pid : null);
    assert.equal(fs.readFileSync(job.logFile, "utf8").includes("Cancelled by user."), !denied);
  }
});

test("a cancel that was cut short is settled by the next look at the job, from what it left on record", async (t) => {
  const dir = repo();
  const [worker, canceller] = [await deadProcess(), await deadProcess()];
  const child = await startProcess(t, IDLE);
  seedJobs(dir, {
    id: "task-cut",
    control: true,
    pid: worker.pid,
    pidMarker: worker.marker,
    cancelRequestedAt: new Date().toISOString(),
    cancelling: { pid: canceller.pid, at: new Date().toISOString() },
    cancelProblem: { reason: "interrupted", detail: "cut short", processes: [{ pid: child.pid, marker: child.marker }] }
  });
  reconcileActiveJobs(dir);
  assert.equal(readJob(dir, "task-cut").status, "failed");
  assert.match(readJob(dir, "task-cut").errorMessage, new RegExp(`may still be running \\(pid ${child.pid}\\)`));
  const cancelled = await companion(["cancel", "task-cut"], { cwd: dir });
  assert.equal(cancelled.status, 0, cancelled.stdout);
  assert.equal(isRunning(child.pid), false);
});

// ------------------------------------------------------------------------------------------
// Jobs that have ended, or have not started

test("a finished job is reported with the way it ended, not as unknown", async () => {
  const dir = repo();
  seedJobs(dir, { id: "task-finished", status: "completed", phase: "done", pid: null, completedAt: new Date().toISOString() });
  const outcome = await companion(["cancel", "task-finished"], { cwd: dir });
  assert.equal(outcome.status, 1);
  assert.match(outcome.stdout, /Nothing to cancel: task-finished had already ended \(completed\)\./);
  assert.equal(readJob(dir, "task-finished").status, "completed");
});

test("a job that completes while the cancel is under way keeps its result and is not called cancelled", async (t) => {
  const dir = repo();
  // A worker whose turn ends on its own just as the interrupt request reaches it. It records that the way
  // workers do, under the state lock.
  const worker = await startProcess(
    t,
    `const fs = require("node:fs");
     const [dir, jobFile, state] = process.argv.slice(1).filter((arg) => arg !== "--");
     import(state).then(({ withStateLock, writeJobFile, upsertJob }) => {
       process.stdout.write("ready\\n");
       setInterval(() => {
         if (!fs.existsSync(jobFile.replace(/\\.json$/, ".inbox.jsonl"))) return;
         withStateLock(dir, () => {
           const done = { ...JSON.parse(fs.readFileSync(jobFile, "utf8")), status: "completed", phase: "done", pid: null, rendered: "the result" };
           writeJobFile(dir, done.id, done);
           upsertJob(dir, done);
         });
         process.exit(0);
       }, 100);
     });`,
    { args: [dir, path.join(resolveStateDir(dir), "jobs", "task-racing.json"), pathToFileURL(path.join(SCRIPTS, "lib", "state.mjs")).href] }
  );
  seedJobs(dir, { id: "task-racing", control: true, pid: worker.pid, pidMarker: worker.marker });
  const outcomes = await Promise.all([companion(["cancel", "task-racing"], { cwd: dir }), companion(["cancel", "task-racing"], { cwd: dir })]);
  for (const outcome of outcomes) {
    // Either may come later, whichever was started first, and find that it had ended before it began.
    assert.match(outcome.stdout, /(Not cancelled: task-racing ended by itself first|Nothing to cancel: task-racing had already ended) \(completed\)\./, outcome.stderr);
  }
  // The job ends only once a cancel has asked for it, so at least one saw it end.
  const asked = outcomes.find((outcome) => outcome.status === 0);
  assert.ok(asked, outcomes.map((outcome) => outcome.stderr).join("\n"));
  assert.match(asked.stdout, /Not cancelled: [\s\S]*codex:result task-racing/);
  assert.equal(readJob(dir, "task-racing").rendered, "the result");
});

test("a job cancelled while it was queued never starts, even when its worker comes up later", async () => {
  const dir = repo();
  const job = { id: "task-queued", title: "Codex Task", jobClass: "task", workspaceRoot: dir, createdAt: new Date().toISOString() };
  const logFile = path.join(resolveStateDir(dir), "jobs", "task-queued.log");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  writeQueuedJob({ job, request: { cwd: dir, prompt: "work", write: false }, logFile });

  const cancelled = await companion(["cancel", "task-queued"], { cwd: dir });
  assert.equal(cancelled.status, 0, cancelled.stdout);
  assert.match(cancelled.stdout, /Cancelled task-queued\./);

  const before = fake.entries().length;
  const worker = await companion(["task-worker", "--cwd", dir, "--job-id", "task-queued"], { cwd: dir });
  assert.notEqual(worker.status, 0);
  assert.match(worker.stderr, /ended before its worker started; not running it/);
  assert.deepEqual(fake.entries().slice(before).filter((entry) => entry.method === "turn/start"), []);
  assert.equal(readJob(dir, "task-queued").status, "cancelled");
});

test("a job id prefix that fits jobs in different states is ambiguous, not silently the active one", async (t) => {
  const dir = repo();
  const worker = await startProcess(t, IDLE);
  seedJobs(
    dir,
    { id: "task-ab1", status: "completed", phase: "done", pid: null },
    { id: "task-ab2", pid: worker.pid, pidMarker: worker.marker }
  );
  for (const command of ["cancel", "result"]) {
    const outcome = await companion([command, "task-ab"], { cwd: dir });
    assert.equal(outcome.status, 1, command);
    assert.match(outcome.stderr, /"task-ab" is ambiguous/, command);
  }
  assert.equal(isRunning(worker.pid), true);
  assert.equal(readJob(dir, "task-ab2").status, "running");
});

// ------------------------------------------------------------------------------------------
// Workers that died

test("a worker that died during its cancel ends as cancelled", async () => {
  const dir = repo();
  const worker = await deadProcess();
  seedJobs(dir, { id: "task-died", control: true, pid: worker.pid, pidMarker: worker.marker, cancelRequestedAt: new Date().toISOString() });
  assert.deepEqual(reconcileActiveJobs(dir), ["task-died"]);
  assert.equal(readJob(dir, "task-died").status, "cancelled");
});

test("a dead worker whose Codex process still runs is reported with that pid, and cancel stops it", async (t) => {
  const dir = repo();
  const worker = await deadProcess();
  const appServer = await startProcess(t, IDLE);
  seedJobs(dir, {
    id: "task-orphan",
    control: true,
    pid: worker.pid,
    pidMarker: worker.marker,
    appServerPid: appServer.pid,
    appServerMarker: appServer.marker
  });
  reconcileActiveJobs(dir);
  const lost = readJob(dir, "task-orphan");
  assert.equal(lost.status, "failed");
  assert.equal(lost.failureKind, "worker-lost");
  assert.match(lost.errorMessage, new RegExp(`pid ${appServer.pid}\\) is still running; /codex:cancel task-orphan stops it`));
  assert.equal(lost.appServerPid, appServer.pid);

  const cancelled = await companion(["cancel", "task-orphan"], { cwd: dir });
  assert.equal(cancelled.status, 0, cancelled.stdout);
  assert.equal(isRunning(appServer.pid), false);
  assert.equal(readJob(dir, "task-orphan").status, "cancelled");
});

test("a task whose worker died does not block resuming its thread, and the stop hook does not call it running", async (t) => {
  const dir = repo();
  shutDownBrokerAfter(t, dir);
  const seed = async () => {
    const worker = await deadProcess();
    seedJobs(dir, { id: "task-lost", pid: worker.pid, pidMarker: worker.marker, threadId: "thr_lost", turnId: "turn_lost" });
  };

  await seed();
  const stop = await runScript(STOP_HOOK, [], { cwd: dir, input: JSON.stringify({ cwd: dir }) });
  assert.equal(stop.status, 0, stop.stderr);
  assert.doesNotMatch(stop.stderr, /still running/);

  await seed();
  const candidate = await companion(["task-resume-candidate", "--json"], { cwd: dir });
  assert.equal(JSON.parse(candidate.stdout).candidate?.threadId, "thr_lost", candidate.stdout);

  await seed();
  const before = fake.entries().length;
  const resumed = await companion(["task", "--resume-last", "go on"], { cwd: dir });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.ok(fake.entries().slice(before).some((entry) => entry.method === "thread/resume" && entry.params.threadId === "thr_lost"));
});

// ------------------------------------------------------------------------------------------
// The whole path: a real foreground task through the real shared broker

test("cancel ends a foreground task's turn, and the shared runtime it started goes on", async (t) => {
  const dir = repo();
  shutDownBrokerAfter(t, dir);
  const before = fake.entries().length;
  const task = companion(["task", "work"], { cwd: dir, env: env("hang-turn") });
  const job = await waitFor(() => listJobs(dir).find((candidate) => candidate.status === "running" && candidate.turnId), { timeoutMs: 20000 });
  const broker = loadBrokerSession(dir);
  assert.ok(broker, "the task runs through the shared broker");

  const cancelled = await companion(["cancel", job.id, "--json"], { cwd: dir, env: env("hang-turn") });
  assert.equal(cancelled.status, 0, cancelled.stdout + cancelled.stderr);
  const payload = JSON.parse(cancelled.stdout);
  assert.equal(payload.status, "cancelled");
  assert.equal(payload.turnInterrupted, true);
  assert.equal(payload.forcedTermination, false, "the task ended by itself");
  assert.notEqual((await task).status, 0);
  const interrupts = fake.entries().slice(before).filter((entry) => entry.method === "turn/interrupt");
  assert.deepEqual(interrupts.map((entry) => entry.params), [{ threadId: job.threadId, turnId: job.turnId }]);
  assert.equal(readJob(dir, job.id).status, "cancelled");
  assert.equal(isRunning(broker.pid), true, "other sessions may be using it");
});

// #634, #228: the host kills the command (a tool timeout, a closed terminal); its Codex turn went on
// writing, and nothing recorded it.
test("a foreground task that is killed takes its Codex turn with it and is not left as running", async (t) => {
  const dir = repo();
  shutDownBrokerAfter(t, dir);
  const before = fake.entries().length;
  const child = spawn(process.execPath, [SCRIPT, "task", "work"], { cwd: dir, env: env("hang-turn"), stdio: "ignore" });
  const job = await waitFor(() => listJobs(dir).find((candidate) => candidate.status === "running" && candidate.turnId), { timeoutMs: 20000 });
  child.kill("SIGKILL");
  await waitFor(() => fake.entries().slice(before).some((entry) => entry.method === "turn/interrupt" && entry.params.turnId === job.turnId), {
    timeoutMs: 5000
  });
  const status = await companion(["status", job.id, "--json"], { cwd: dir });
  const killed = JSON.parse(status.stdout).job;
  assert.deepEqual([killed.status, killed.phase, killed.failureKind, killed.threadId], ["failed", "interrupted", "worker-lost", job.threadId]);
  assert.match(killed.errorMessage, new RegExp(`Interrupted: its command was stopped .* kept in session ${job.threadId}`));
  const cancel = await companion(["cancel", job.id], { cwd: dir, env: env("hang-turn") });
  assert.match(cancel.stdout, /Nothing to cancel: .* had already ended \(failed\)/);
  assert.equal(readJob(dir, job.id).threadId, job.threadId);

  // What it did so far is not lost: the next command goes on in the same thread.
  const resumed = spawn(process.execPath, [SCRIPT, "task", "--resume-last", "go on"], { cwd: dir, env: env("hang-turn"), stdio: "ignore" });
  t.after(() => resumed.kill("SIGKILL"));
  const since = (method) => fake.entries().slice(before).filter((entry) => entry.method === method && entry.params.threadId === job.threadId);
  await waitFor(() => since("thread/resume").length === 1 && since("turn/start").length === 2, { timeoutMs: 20000 });
});

test("a foreground command that is killed ends no turn of a background job", async (t) => {
  const dir = repo();
  shutDownBrokerAfter(t, dir);
  const before = fake.entries().length;
  const running = (id) => listJobs(dir).find((job) => job.status === "running" && job.turnId && job.id !== id);
  const launched = await companion(["task", "--background", "work"], { cwd: dir, env: env("hang-turn") });
  assert.equal(launched.status, 0, launched.stderr);
  const background = await waitFor(() => running(null), { timeoutMs: 20000 });
  const child = spawn(process.execPath, [SCRIPT, "task", "work"], { cwd: dir, env: env("hang-turn"), stdio: "ignore" });
  const foreground = await waitFor(() => running(background.id), { timeoutMs: 20000 });
  child.kill("SIGKILL");
  const interrupts = () => fake.entries().slice(before).filter((entry) => entry.method === "turn/interrupt").map((entry) => entry.params);
  await waitFor(() => interrupts().length > 0, { timeoutMs: 5000 });
  const status = JSON.parse((await companion(["status", "--json", "--all"], { cwd: dir })).stdout);
  assert.deepEqual(status.running.map((job) => job.id), [background.id], "the background job runs on");
  assert.equal(isRunning(background.pid), true);
  assert.deepEqual(interrupts(), [{ threadId: foreground.threadId, turnId: foreground.turnId }]);
  const cancelled = await companion(["cancel", background.id], { cwd: dir, env: env("hang-turn") });
  assert.equal(cancelled.status, 0, cancelled.stdout);
});

// ------------------------------------------------------------------------------------------
// After an upgrade: a shared broker that the previous version started runs on until it is idle

test("commands of this version work with a broker that 1.1.4 started, and end the turns it leaves running", async (t) => {
  const old = makeTempDir();
  const archive = path.join(old, "plugin.tar");
  try {
    execFileSync("git", ["archive", "-o", archive, "v1.1.4", "plugins/codex"], { cwd: path.resolve(SCRIPTS, "..", "..", ".."), stdio: "pipe" });
  } catch {
    t.skip("the tag v1.1.4 is not in this clone");
    return;
  }
  execFileSync("tar", ["-xf", "plugin.tar"], { cwd: old });
  const oldScript = path.join(old, "plugins", "codex", "scripts", "codex-companion.mjs");
  const dir = repo();
  shutDownBrokerAfter(t, dir);
  const before = fake.entries().length;
  const interrupts = () => fake.entries().slice(before).filter((entry) => entry.method === "turn/interrupt").map((entry) => entry.params);
  const runningTask = () => waitFor(() => listJobs(dir).find((job) => job.status === "running" && job.turnId), { timeoutMs: 20000 });

  // A job of the old version is cancelled through the old broker.
  const oldTask = runScript(oldScript, ["task", "work"], { cwd: dir, env: env("hang-turn") });
  const oldJob = await runningTask();
  const broker = loadBrokerSession(dir);
  const cancelled = await companion(["cancel", oldJob.id], { cwd: dir, env: env("hang-turn") });
  assert.equal(cancelled.status, 0, cancelled.stdout + cancelled.stderr);
  assert.match(cancelled.stdout, /^Cancelled /m);
  await oldTask;
  assert.deepEqual(interrupts(), [{ threadId: oldJob.threadId, turnId: oldJob.turnId }]);

  // A new command uses that broker too. If it is killed, the old broker lets its turn run on; cancel ends it.
  const child = spawn(process.execPath, [SCRIPT, "task", "work"], { cwd: dir, env: env("hang-turn"), stdio: "ignore" });
  const job = await runningTask();
  assert.equal(loadBrokerSession(dir).pid, broker.pid, "the running broker is used, not replaced");
  child.kill("SIGKILL");
  await waitFor(() => !isRunning(child.pid));
  const ended = await companion(["cancel", job.id], { cwd: dir, env: env("hang-turn") });
  assert.equal(ended.status, 0, ended.stdout + ended.stderr);
  assert.match(ended.stdout, /^Cancelled /m);
  // Asked more than once, until Codex says that it has ended; never for another turn.
  const asked = new Set(interrupts().slice(1).map(({ threadId, turnId }) => `${threadId} ${turnId}`));
  assert.deepEqual([...asked], [`${job.threadId} ${job.turnId}`]);
});
