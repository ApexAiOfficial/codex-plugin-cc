// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import {
  getProcessStartMarker,
  isProcessAlive,
  listDescendantProcesses,
  runCommand,
  stopListedProcesses,
  stopRecordedProcessTree,
  terminateProcessTree
} from "../plugins/codex/scripts/lib/process.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    env: {},
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill.exe",
    args: ["/T", "/F", "/PID", "1234"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

// Regression (#753, upstream #525): under Claude Code on Windows, SHELL is Git Bash, which rewrites
// "/PID" into a path, so a taskkill run through it failed and the broker survived.
test("terminateProcessTree runs taskkill directly, never through the shell named in SHELL", () => {
  let captured = null;
  terminateProcessTree(1234, {
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", SHELL: "C:\\Program Files\\Git\\bin\\bash.exe" },
    runCommandImpl(command, args, options) {
      captured = { command, args, shell: options?.shell };
      return { command, args, status: 0, signal: null, stdout: "", stderr: "", error: null };
    }
  });
  assert.equal(captured.shell, false, "taskkill must not run through a shell");
  assert.equal(captured.command, "C:\\Windows\\System32\\taskkill.exe");
  assert.deepEqual(captured.args, ["/T", "/F", "/PID", "1234"]);
});

test("a failed Windows taskkill is reported, not mistaken for a stopped process", () => {
  assert.throws(
    () =>
      terminateProcessTree(1234, {
        platform: "win32",
        env: {},
        isAliveImpl: () => true,
        runCommandImpl: (command, args) => ({ command, args, status: 1, signal: null, stdout: "", stderr: "ERROR: Access is denied.", error: null })
      }),
    /Access is denied/
  );
});

// A process tree that ignores SIGTERM: a leader in its own process group plus a child in that group.
function spawnStubbornTree() {
  const source = `
    process.on("SIGTERM", () => {});
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
    process.stdout.write(String(child.pid) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const leader = spawn(process.execPath, ["-e", source], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  return new Promise((resolve) => {
    leader.stdout.once("data", (chunk) => resolve({ leader, childPid: Number(String(chunk).trim()) }));
  });
}

test("stopRecordedProcessTree escalates to SIGKILL for a tree that ignores SIGTERM, and waits for it", { skip: process.platform === "win32" }, async (t) => {
  const { leader, childPid } = await spawnStubbornTree();
  t.after(() => {
    for (const pid of [-leader.pid, childPid]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const outcome = await stopRecordedProcessTree(leader.pid, getProcessStartMarker(leader.pid), { graceMs: 300, killWaitMs: 2000 });
  assert.equal(outcome.stopped, true, JSON.stringify(outcome));
  assert.equal(outcome.method, "SIGKILL");
  // Stopped means exited; this test process still has to reap its child before the pid is free.
  if (leader.exitCode === null && leader.signalCode === null) {
    await new Promise((resolve) => leader.once("exit", resolve));
  }
  assert.equal(leader.signalCode, "SIGKILL", "the leader died of the SIGKILL");
  const deadline = Date.now() + 2000;
  while (isProcessAlive(childPid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(isProcessAlive(childPid), false, "its process-group member is gone too");
});

test("stopRecordedProcessTree reports a process it may not signal as not stopped", async () => {
  const outcome = await stopRecordedProcessTree(process.pid, "not-this-incarnation", { graceMs: 100 });
  assert.equal(outcome.stopped, true, "a different incarnation means the recorded one is gone");
  const unknown = await stopRecordedProcessTree(process.pid, null, { graceMs: 100 });
  assert.equal(unknown.stopped, false, "identity unknown: nothing is signalled and nothing is claimed");
  assert.equal(isProcessAlive(process.pid), true);
});

// Upstream #543: the app-server's own children outlive it unless they are listed while it runs.
test("listDescendantProcesses finds children and grandchildren, each with a start marker", { skip: process.platform === "win32" }, async (t) => {
  const { leader, childPid } = await spawnStubbornTree();
  t.after(() => {
    for (const pid of [-leader.pid, childPid]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const mine = listDescendantProcesses(process.pid);
  const leaderEntry = mine.find((entry) => entry.pid === leader.pid);
  const childEntry = mine.find((entry) => entry.pid === childPid);
  assert.ok(leaderEntry, "a child of this process is listed");
  assert.ok(childEntry, "and its own child too");
  assert.equal(childEntry.marker, getProcessStartMarker(childPid));
  assert.deepEqual(listDescendantProcesses(leader.pid).map((entry) => entry.pid), [childPid]);
  assert.deepEqual(listDescendantProcesses(leader.pid, { platform: "win32" }), [], "Windows relies on taskkill /T");
  assert.deepEqual(listDescendantProcesses(0), []);
});

test("listDescendantProcesses reads the whole table with start times from one ps call off Linux", () => {
  const calls = [];
  const runCommandImpl = (command, args) => {
    calls.push([command, ...args].join(" "));
    return {
      status: 0,
      stdout: ["  100     1 Wed Dec 16 19:00:00 2026", "  200   100 Fri Dec  4 15:10:06 2026", "  300   200 Fri Dec  4 15:10:07 2026", "  400     1 Fri Dec  4 15:10:08 2026", ""].join("\n"),
      stderr: ""
    };
  };
  assert.deepEqual(listDescendantProcesses(100, { platform: "darwin", runCommandImpl }), [
    { pid: 200, marker: "ps-utc:Fri Dec  4 15:10:06 2026" },
    { pid: 300, marker: "ps-utc:Fri Dec  4 15:10:07 2026" }
  ]);
  assert.deepEqual(calls, ["ps -A -o pid=,ppid=,lstart="]);
});

test("a ps start time in the table is the marker getProcessStartMarker gives", { skip: process.platform === "win32" }, () => {
  // The table and the per-process marker must agree, or no listed process would ever be signalled.
  const table = runCommand("ps", ["-A", "-o", "pid=,ppid=,lstart="], { shell: false }).stdout;
  const line = table.split("\n").find((row) => row.trim().startsWith(`${process.pid} `));
  assert.ok(line, "this process is in the table");
  const started = runCommand("ps", ["-o", "lstart=", "-p", String(process.pid)], { shell: false }).stdout.trim();
  assert.ok(started);
  assert.ok(line.trimEnd().endsWith(` ${started}`), `the same text, spacing included: ${JSON.stringify(line)} vs ${JSON.stringify(started)}`);
});

test("stopListedProcesses escalates to SIGKILL and never signals a different incarnation", { skip: process.platform === "win32" }, async (t) => {
  // Ready only once its SIGTERM handler is installed, so the SIGTERM below is really ignored.
  const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "pipe", "ignore"]
  });
  t.after(() => {
    try {
      process.kill(stubborn.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
  await new Promise((resolve) => stubborn.stdout.once("data", resolve));
  const signals = [];
  const killImpl = (pid, signal) => {
    signals.push([pid, signal]);
    process.kill(pid, signal);
  };
  const listed = [
    { pid: stubborn.pid, marker: getProcessStartMarker(stubborn.pid) },
    // A recycled pid: alive, but not the process that was listed.
    { pid: process.pid, marker: "not-this-incarnation" }
  ];
  const outcome = await stopListedProcesses(listed, { graceMs: 300, killImpl });
  assert.deepEqual(outcome, { terminated: 1, killed: 1, remaining: 0 });
  assert.deepEqual(signals, [
    [stubborn.pid, "SIGTERM"],
    [stubborn.pid, "SIGKILL"]
  ]);
  if (stubborn.exitCode === null && stubborn.signalCode === null) {
    await new Promise((resolve) => stubborn.once("exit", resolve));
  }
  assert.equal(stubborn.signalCode, "SIGKILL");
});

// Upstream #744: an explicit `maxBuffer: undefined` removes Node's 1 MiB default and leaves no limit,
// and plain omission brings back the 1 MiB cap that broke large reviews (#11, #151). The default is
// a documented finite limit, a caller's smaller limit still applies, and an overflow says so.
test("runCommand captures more than 1 MiB by default under a finite documented limit (upstream #744)", async () => {
  const { runCommand: run, DEFAULT_MAX_BUFFER } = await import("../plugins/codex/scripts/lib/process.mjs");
  assert.equal(DEFAULT_MAX_BUFFER, 64 * 1024 * 1024);
  const bytes = 2 * 1024 * 1024;
  const result = run(process.execPath, ["-e", `process.stdout.write("x".repeat(${bytes}))`], { shell: false });
  assert.equal(result.error, null);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.length, bytes);
});

test("runCommand keeps a caller's smaller maxBuffer and reports the overflow (upstream #744)", async () => {
  const { runCommand: run, runCommandChecked } = await import("../plugins/codex/scripts/lib/process.mjs");
  const args = ["-e", `process.stdout.write("x".repeat(${256 * 1024}))`];
  const result = run(process.execPath, args, { shell: false, maxBuffer: 64 * 1024 });
  assert.equal(result.error?.code, "ENOBUFS");
  assert.match(result.error.message, /output exceeded the 65536 byte limit/);
  assert.throws(() => runCommandChecked(process.execPath, args, { shell: false, maxBuffer: 64 * 1024 }), /output exceeded the 65536 byte limit/);
});
