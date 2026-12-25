// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import {
  getProcessStartMarker,
  isProcessAlive,
  listDescendantProcesses,
  mayStillRun,
  probeProcessIdentity,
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
  const noPowerShell = () => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) });
  assert.equal(listDescendantProcesses(leader.pid, { platform: "win32", runCommandImpl: noPowerShell }), null, "unknown is not none");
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

test("on Windows the processes under a process are found by parent pid and creation time", () => {
  const table = ["100 1 5000", "200 100 6000", "300 200 7000", "400 100 4000", "500 1 6500"].join("\r\n");
  const runCommandImpl = (command, args) => ({ command, args, status: 0, signal: null, stdout: table, stderr: "", error: null });
  // 400 names 100 as its parent, but is older: an earlier process had that pid when 400 was started.
  assert.deepEqual(listDescendantProcesses(100, { platform: "win32", runCommandImpl }), [
    { pid: 200, marker: "created:6000" },
    { pid: 300, marker: "created:7000" }
  ]);
  const identify = (createdMs) => probeProcessIdentity(process.pid, "created:6000", fakeWindows({ createdMs }).options);
  assert.deepEqual([identify(6000), identify(6001), identify(null)], ["same", "different", "unknown"]);
});

// The real thing on every platform: what a process started is still found and stopped once that process
// is gone, and only that.
test("what a process started is listed while it runs, and stopped after it has gone", async (t) => {
  const child = "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)";
  const parent = spawn(
    process.execPath,
    ["-e", `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
      c.stdout.once("data", () => process.stdout.write(String(c.pid) + "\\n")); setInterval(() => {}, 1000);`],
    { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"] }
  );
  const childPid = Number(await new Promise((resolve) => parent.stdout.once("data", (chunk) => resolve(String(chunk).trim()))));
  t.after(() => {
    for (const pid of [parent.pid, childPid]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const listed = listDescendantProcesses(parent.pid);
  assert.ok(listed?.some(({ pid }) => pid === childPid), JSON.stringify(listed));
  const exited = new Promise((resolve) => parent.once("exit", resolve));
  parent.kill("SIGKILL");
  await exited;
  assert.equal(isProcessAlive(childPid), true, "it outlives its parent");
  const { left } = await stopListedProcesses(listed);
  assert.deepEqual(left, []);
  assert.equal(mayStillRun(childPid, null), false);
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
  assert.deepEqual(outcome, { terminated: 1, killed: 1, left: [], timedOut: false });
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

// ------------------------------------------------------------------------------------------
// Windows: identity from the creation time (upstream #743), and taskkill in any language
// (upstream #219, #423, #525, #647, #708)

/** Stands for powershell.exe and taskkill.exe; the pid itself is a real live one. */
function fakeWindows({ createdMs = null, commandLine = "", taskkill = {} } = {}) {
  const calls = [];
  return {
    calls,
    options: {
      platform: "win32",
      env: {},
      graceMs: 50,
      runCommandImpl(command, args) {
        calls.push([command, ...args].join(" "));
        const base = { command, args, status: 0, signal: null, stdout: "", stderr: "", error: null };
        if (command.includes("powershell")) {
          return createdMs === null ? { ...base, status: 1 } : { ...base, stdout: `${createdMs}\r\n${commandLine}\r\n` };
        }
        return { ...base, ...taskkill };
      },
      killImpl() {
        throw new Error("no signal is sent on Windows");
      }
    }
  };
}

test("on Windows a recorded pid is identified by its creation time and command line", () => {
  const seenAt = Date.now();
  const marker = `seen:${seenAt}`;
  const identify = (found, commandHint = null) => probeProcessIdentity(process.pid, marker, { ...fakeWindows(found).options, commandHint });
  assert.equal(identify({ createdMs: seenAt - 5000, commandLine: "node worker --job-id task-1" }), "same");
  assert.equal(identify({ createdMs: seenAt - 5000, commandLine: "node worker --job-id task-1" }, "--job-id task-1"), "same");
  assert.equal(identify({ createdMs: seenAt + 60000, commandLine: "node worker --job-id task-1" }), "different", "created after it was recorded");
  assert.equal(identify({ createdMs: seenAt - 5000, commandLine: "notepad.exe" }, "--job-id task-1"), "unknown");
  assert.equal(identify({ createdMs: null }), "unknown", "PowerShell gave no answer");
});

test("on Windows a stranger that got the pid is never passed to taskkill", async () => {
  const windows = fakeWindows({ createdMs: Date.now() + 60000 });
  const outcome = await stopRecordedProcessTree(process.pid, `seen:${Date.now()}`, windows.options);
  assert.deepEqual(outcome, { stopped: true, reason: "pid-reused" });
  assert.equal(windows.calls.some((call) => call.includes("taskkill")), false);
});

test("taskkill's answer is read from its exit code, whatever language its message is in", () => {
  const { options } = fakeWindows({ taskkill: { status: 128, stderr: "FEHLER: Der Prozess \"1234\" wurde nicht gefunden." } });
  const outcome = terminateProcessTree(1234, options);
  assert.equal(outcome.delivered, false);
  assert.equal(outcome.method, "taskkill");
});

test("a taskkill that is refused is a failed stop, not an exception", async () => {
  const { options } = fakeWindows({ createdMs: Date.now() - 5000, taskkill: { status: 1, stderr: "FEHLER: Zugriff verweigert" } });
  const outcome = await stopRecordedProcessTree(process.pid, `seen:${Date.now()}`, options);
  assert.equal(outcome.stopped, false);
  assert.equal(outcome.reason, "kill-failed");
  assert.match(outcome.error, /Zugriff verweigert/);
});

test("a taskkill that stopped the process but not all of its tree is reported as unfinished", async () => {
  const { options } = fakeWindows({ createdMs: Date.now() - 5000, taskkill: { status: 255, stderr: "FEHLER: 4321" } });
  const stop = (isAliveImpl) => stopRecordedProcessTree(process.pid, `seen:${Date.now()}`, { ...options, isAliveImpl });
  // The message is localized, but it names the child, and that child still runs.
  const survived = await stop((pid) => pid === 4321);
  assert.equal(survived.stopped, false);
  assert.equal(survived.reason, "children-running");
  assert.deepEqual(survived.processes.map(({ pid, watchOnly }) => [pid, watchOnly]), [[4321, true]]);
  // A child that ended by itself while its parent was stopped is reported the same way by taskkill.
  assert.equal((await stop(() => false)).stopped, true);
});

test("a child that is already gone does not hide one that taskkill could not stop", async () => {
  const stderr = [
    "ERROR: The process with PID 4322 (child process of PID 1) could not be terminated.",
    "Reason: There is no running instance of the task.",
    "ERROR: The process with PID 4321 (child process of PID 1) could not be terminated.",
    "Reason: Access is denied."
  ].join("\r\n");
  for (const status of [255, 128]) {
    const { options } = fakeWindows({ createdMs: Date.now() - 5000, taskkill: { status, stderr } });
    const outcome = await stopRecordedProcessTree(process.pid, `seen:${Date.now()}`, { ...options, isAliveImpl: (pid) => pid === 4321 });
    assert.equal(outcome.reason, "children-running", `exit code ${status}`);
    assert.deepEqual(outcome.processes.map(({ pid }) => pid), [4321]);
  }
});

test("a partial taskkill that names no process leaves the rest unknown, not gone", async () => {
  const { options } = fakeWindows({ createdMs: Date.now() - 5000, taskkill: { status: 255, stderr: "FEHLER" } });
  const outcome = await stopRecordedProcessTree(process.pid, `seen:${Date.now()}`, { ...options, isAliveImpl: () => false });
  assert.equal(outcome.stopped, false);
  assert.equal(outcome.processes, null);
});

test("a process that is only watched is never signalled, and counts until it is gone", async () => {
  const signals = [];
  const outcome = await stopListedProcesses([{ pid: process.pid, marker: getProcessStartMarker(process.pid), watchOnly: true }], {
    killImpl: (pid, signal) => signals.push([pid, signal])
  });
  assert.deepEqual(signals, []);
  assert.deepEqual(outcome.left.map(({ pid }) => pid), [process.pid]);
});

test("a listed process that cannot be verified is left alone and counts as possibly running", { skip: process.platform === "win32" }, async () => {
  const signals = [];
  // No PowerShell here, so a Windows marker cannot be checked.
  const outcome = await stopListedProcesses([{ pid: process.pid, marker: `seen:${Date.now()}` }], { killImpl: (pid, signal) => signals.push([pid, signal]) });
  assert.deepEqual(signals, []);
  assert.equal(outcome.left.length, 1);
});

test("past the caller's deadline a Windows process is not looked up, and stays unknown", () => {
  const { options, calls } = fakeWindows({ createdMs: Date.now() - 5000 });
  const marker = `seen:${Date.now()}`;
  assert.equal(probeProcessIdentity(process.pid, marker, { ...options, deadline: Date.now() + 100 }), "unknown");
  assert.deepEqual(calls, []);
  assert.equal(probeProcessIdentity(process.pid, marker, { ...options, deadline: Date.now() + 5000 }), "same");
});

test("a Windows look-up waits out a slow first PowerShell start, but never past the caller's deadline", () => {
  const timeoutFor = (extra) => {
    let timeout = 0;
    const runCommandImpl = (command, args, given) => {
      timeout = given.timeout;
      return { command, args, status: 0, signal: null, stdout: "", stderr: "", error: null };
    };
    probeProcessIdentity(process.pid, `seen:${Date.now()}`, { platform: "win32", runCommandImpl, ...extra });
    return timeout;
  };
  assert.equal(timeoutFor({}), 10000);
  const limited = timeoutFor({ deadline: Date.now() + 3000 });
  assert.ok(limited > 2000 && limited <= 3000, `${limited} ms`);
});

test("without its tree a process is stopped alone, on Windows and elsewhere", () => {
  const windows = fakeWindows();
  terminateProcessTree(1234, { ...windows.options, tree: false });
  assert.deepEqual(windows.calls, ["taskkill.exe /F /PID 1234"]);
  const signals = [];
  terminateProcessTree(1234, { platform: "linux", tree: false, killImpl: (pid, signal) => signals.push([pid, signal]) });
  assert.deepEqual(signals, [[1234, "SIGTERM"]]);
});

test("a process that leads no group is signalled itself, and pid 1 never as a group", () => {
  const signalled = (pid) => {
    const targets = [];
    const outcome = terminateProcessTree(pid, {
      platform: "linux",
      killImpl(target) {
        targets.push(target);
        if (target < 0) {
          throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        }
      }
    });
    assert.equal(outcome.delivered, true);
    return targets;
  };
  assert.deepEqual(signalled(1234), [-1234, 1234]);
  // kill(-1) reaches every process of the user, or of the container.
  assert.deepEqual(signalled(1), [1]);
});

// macOS: `ps` prints the start time in the time zone and language of whoever asks.
test("a macOS start marker does not depend on the caller's time zone or language", () => {
  const environments = [];
  const runCommandImpl = (command, args, options) => {
    environments.push([options.env?.TZ, options.env?.LC_ALL]);
    return { command, args, status: 0, signal: null, stdout: "Fri Dec  4 15:10:06 2026\n", stderr: "", error: null };
  };
  const marker = getProcessStartMarker(process.pid, { platform: "darwin", runCommandImpl });
  assert.equal(marker, "ps-utc:Fri Dec  4 15:10:06 2026");
  assert.equal(probeProcessIdentity(process.pid, marker, { platform: "darwin", runCommandImpl }), "same");
  assert.equal(probeProcessIdentity(process.pid, "ps-utc:Fri Dec  4 09:00:00 2026", { platform: "darwin", runCommandImpl }), "different");
  assert.ok(environments.every(([zone, language]) => zone === "UTC" && language === "C"));
});

test("a macOS marker from an older version is confirmed when it matches and never read as another process", () => {
  const runCommandImpl = (command, args) => ({ command, args, status: 0, signal: null, stdout: "Fri Dec  4 15:10:06 2026\n", stderr: "", error: null });
  const identify = (marker) => probeProcessIdentity(process.pid, marker, { platform: "darwin", runCommandImpl });
  assert.equal(identify("ps:Fri Dec  4 15:10:06 2026"), "same");
  assert.equal(identify("ps:Fri Dec  4 10:10:06 2026"), "unknown", "possibly the same moment in another time zone");
});

// The real thing on every platform, Windows and macOS included (CI runs this file on both).
test("a live process is recognized by its marker, stopped, and then known to be gone", async (t) => {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)", "--", "--job-id", "task-real"], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "ignore"]
  });
  t.after(() => child.kill("SIGKILL"));
  const marker = getProcessStartMarker(child.pid);
  await new Promise((resolve) => child.stdout.once("data", resolve));
  assert.ok(marker);
  assert.equal(probeProcessIdentity(child.pid, marker, { commandHint: "--job-id task-real" }), "same");
  const stranger = process.platform === "win32" ? `seen:${Date.now() - 3600000}` : process.platform === "linux" ? "linux:1" : "ps-utc:Thu Jan  1 00:00:00 1970";
  assert.equal(probeProcessIdentity(child.pid, stranger), "different");
  assert.deepEqual(await stopRecordedProcessTree(child.pid, stranger), { stopped: true, reason: "pid-reused" });
  assert.equal(isProcessAlive(child.pid), true, "a process that is not the recorded one is left alone");
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const outcome = await stopRecordedProcessTree(child.pid, marker, { commandHint: "--job-id task-real" });
  assert.equal(outcome.stopped, true, JSON.stringify(outcome));
  await exited;
  assert.equal(mayStillRun(child.pid, null), false);
  assert.equal(probeProcessIdentity(child.pid, marker), "gone");
});
