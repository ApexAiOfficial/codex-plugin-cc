import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import {
  collectWorktreeChanges,
  createTicketWorktree,
  integrateWorktree,
  recoverInterruptedIntegration
} from "../plugins/codex/scripts/lib/worktree.mjs";

function runChecked(command, args, options) {
  const result = run(command, args, options);
  assert.equal(result.status, 0, `${command} ${args.join(" ")} failed: ${result.stderr}${result.stdout}`);
  return result.stdout.trim();
}

function setupFixture(files, ticketId) {
  const repoRoot = makeTempDir("codex-integration-repo-");
  initGitRepo(repoRoot);
  for (const [filePath, content] of Object.entries(files)) {
    const target = path.join(repoRoot, filePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  runChecked("git", ["add", "."], { cwd: repoRoot });
  runChecked("git", ["commit", "-m", "base"], { cwd: repoRoot });

  const worktreesRoot = makeTempDir("codex-integration-state-");
  const worktree = createTicketWorktree({
    repoRoot,
    worktreePath: path.join(worktreesRoot, ticketId),
    ticketId,
    linkDirs: []
  });
  return { repoRoot, worktree, ticketId, journalDir: `${worktree.path}.integration-journal` };
}

function writeWorktreeFile(worktree, filePath, content) {
  const target = path.join(worktree.path, filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function integratedRef(repoRoot, ticketId) {
  const result = run("git", ["rev-parse", "--verify", "--quiet", `refs/codex-companion/tickets/${ticketId}/integrated`], { cwd: repoRoot });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Run `fn` with a hook around every file-system call that changes a path: `before(target)` can throw
 * to make the call fail, `after(target)` runs once it is done. A rename counts for its destination.
 */
function withChangeHook({ before = () => {}, after = () => {} }, fn) {
  const originals = {};
  for (const name of ["rmSync", "renameSync", "writeFileSync"]) {
    const original = (originals[name] = fs[name]);
    fs[name] = function hooked(...args) {
      const target = path.resolve(String(args[name === "renameSync" ? 1 : 0]));
      before(target);
      const result = original.apply(this, args);
      after(target);
      return result;
    };
  }
  try {
    return fn();
  } finally {
    Object.assign(fs, originals);
  }
}

/** Run `fn`, and do `action` as somebody else would: once, right after `target` was changed. */
function afterFirstChangeOf(target, action, fn) {
  let done = false;
  return withChangeHook({
    after: (changed) => {
      // Only once the new content is there, however it got there.
      if (!done && changed === target && fs.existsSync(target)) {
        done = true;
        action();
      }
    }
  }, fn);
}

function leaveInterruptedJournal(fixture, firstTarget, laterTarget) {
  let phase = "apply";
  const before = (target) => {
    if (phase === "apply" && target === laterTarget) {
      phase = "rollback";
      throw new Error("injected apply failure");
    }
    if (phase === "rollback" && target === firstTarget) {
      phase = "recover";
      throw new Error("injected rollback interruption");
    }
  };
  withChangeHook({ before }, () => assert.throws(() => integrateWorktree(fixture), /rollback was incomplete/));
}

test("integration refuses a target beneath a symlinked lead directory", { skip: process.platform === "win32" }, () => {
  const fixture = setupFixture({ "src/nested/value.txt": "base\n" }, "symlink-parent");
  writeWorktreeFile(fixture.worktree, "src/nested/value.txt", "ticket\n");

  const outside = makeTempDir("codex-integration-outside-");
  const outsideTarget = path.join(outside, "value.txt");
  fs.writeFileSync(outsideTarget, "outside\n");
  fs.rmSync(path.join(fixture.repoRoot, "src", "nested"), { recursive: true });
  fs.symlinkSync(outside, path.join(fixture.repoRoot, "src", "nested"), "dir");

  const result = integrateWorktree(fixture);

  assert.equal(result.applied, false);
  assert.deepEqual(result.conflicts, [{ path: "src/nested/value.txt", reason: "path traverses a symlink" }]);
  assert.equal(fs.readFileSync(outsideTarget, "utf8"), "outside\n");
  assert.equal(fs.existsSync(fixture.journalDir), false);
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null);
});

test("a later apply failure restores earlier targets exactly", () => {
  const fixture = setupFixture({ "a-first.txt": "first base\n", "z-later.txt": "later base\n" }, "rollback");
  writeWorktreeFile(fixture.worktree, "a-first.txt", "first ticket\n");
  writeWorktreeFile(fixture.worktree, "z-later.txt", "later ticket\n");
  const firstTarget = path.join(fixture.repoRoot, "a-first.txt");
  const laterTarget = path.join(fixture.repoRoot, "z-later.txt");
  if (process.platform !== "win32") {
    fs.chmodSync(firstTarget, 0o600);
  }
  const originalMode = fs.statSync(firstTarget).mode & 0o7777;

  let injected = false;
  const before = (target) => {
    if (!injected && target === laterTarget) {
      injected = true;
      const error = new Error("injected apply failure");
      error.code = "EIO";
      throw error;
    }
  };
  withChangeHook({ before }, () => assert.throws(() => integrateWorktree(fixture), /injected apply failure/));

  assert.equal(fs.readFileSync(firstTarget, "utf8"), "first base\n");
  assert.equal(fs.readFileSync(laterTarget, "utf8"), "later base\n");
  assert.equal(fs.statSync(firstTarget).mode & 0o7777, originalMode);
  assert.equal(fs.existsSync(fixture.journalDir), false);
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null);
});

test("leftover integration journals restore targets and are removed", () => {
  const fixture = setupFixture({ "a-first.txt": "first base\n", "z-later.txt": "later base\n" }, "recover");
  writeWorktreeFile(fixture.worktree, "a-first.txt", "first ticket\n");
  writeWorktreeFile(fixture.worktree, "z-later.txt", "later ticket\n");
  const firstTarget = path.join(fixture.repoRoot, "a-first.txt");
  const laterTarget = path.join(fixture.repoRoot, "z-later.txt");

  leaveInterruptedJournal(fixture, firstTarget, laterTarget);

  assert.equal(fs.existsSync(path.join(fixture.journalDir, "manifest.json")), true);
  assert.equal(fs.readFileSync(firstTarget, "utf8"), "first ticket\n");
  assert.equal(fs.readFileSync(laterTarget, "utf8"), "later base\n");

  const recovery = recoverInterruptedIntegration(fixture);

  assert.equal(recovery.recovered, true);
  assert.deepEqual(recovery.restored, ["a-first.txt"]);
  assert.equal(fs.readFileSync(firstTarget, "utf8"), "first base\n");
  assert.equal(fs.readFileSync(laterTarget, "utf8"), "later base\n");
  assert.equal(fs.existsSync(fixture.journalDir), false);
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null);

  leaveInterruptedJournal(fixture, firstTarget, laterTarget);
  const integrated = integrateWorktree(fixture);
  assert.equal(integrated.recovery.recovered, true);
  assert.deepEqual(integrated.recovery.restored, ["a-first.txt"]);
  assert.equal(fs.readFileSync(firstTarget, "utf8"), "first ticket\n");
  assert.equal(fs.readFileSync(laterTarget, "utf8"), "later ticket\n");
  assert.equal(fs.existsSync(fixture.journalDir), false);
});

test("recovery preserves a lead edit made after an interrupted integration", () => {
  const fixture = setupFixture({ "a-first.txt": "first base\n", "z-later.txt": "later base\n" }, "recover-diverged");
  writeWorktreeFile(fixture.worktree, "a-first.txt", "first ticket\n");
  writeWorktreeFile(fixture.worktree, "z-later.txt", "later ticket\n");
  const firstTarget = path.join(fixture.repoRoot, "a-first.txt");
  const laterTarget = path.join(fixture.repoRoot, "z-later.txt");

  leaveInterruptedJournal(fixture, firstTarget, laterTarget);
  fs.writeFileSync(firstTarget, "lead edit after interruption\n");

  assert.throws(() => integrateWorktree(fixture), (error) => {
    assert.equal(error.code, "ERR_INTEGRATION_RECOVERY_CONFLICT");
    assert.deepEqual(error.paths, ["a-first.txt"]);
    return true;
  });
  assert.equal(fs.readFileSync(firstTarget, "utf8"), "lead edit after interruption\n");
  assert.equal(fs.readFileSync(laterTarget, "utf8"), "later base\n");
  assert.equal(fs.existsSync(path.join(fixture.journalDir, "manifest.json")), true);
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null);
});

test("a clean integration applies normally and removes its journal", () => {
  const fixture = setupFixture({ "existing.txt": "base\n" }, "clean");
  writeWorktreeFile(fixture.worktree, "existing.txt", "updated\n");
  writeWorktreeFile(fixture.worktree, "new/nested.txt", "created\n");

  const result = integrateWorktree(fixture);

  assert.equal(result.applied, true);
  assert.equal(fs.readFileSync(path.join(fixture.repoRoot, "existing.txt"), "utf8"), "updated\n");
  assert.equal(fs.readFileSync(path.join(fixture.repoRoot, "new", "nested.txt"), "utf8"), "created\n");
  assert.equal(fs.existsSync(fixture.journalDir), false);
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), result.integratedCommit);
  assert.equal(runChecked("git", ["diff", "--cached", "--name-only"], { cwd: fixture.repoRoot }), "");
});

// ------------------------------------------------------------------------------------------
// --allow-conflicts: only what conflict markers can express may be applied

const BINARY = (tag) => Buffer.from([0, 1, 2, 0, ...Buffer.from(tag)]);

function assertRefused(fixture, result, { unmergeable, untouched }) {
  assert.equal(result.applied, false, "the integration is refused");
  assert.deepEqual(result.unmergeable, unmergeable);
  for (const filePath of unmergeable) {
    assert.ok(result.conflicts.some((conflict) => conflict.path === filePath), `${filePath} is reported as a conflict`);
  }
  for (const [filePath, content] of Object.entries(untouched)) {
    const target = path.join(fixture.repoRoot, filePath);
    if (content === null) {
      assert.equal(fs.existsSync(target), false, `${filePath} was not written`);
    } else {
      assert.deepEqual(fs.readFileSync(target), Buffer.from(content), `${filePath} is untouched`);
    }
  }
  assert.equal(result.integratedCommit, undefined);
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null, "nothing is recorded as integrated");
  assert.equal(fs.existsSync(fixture.journalDir), false);
}

test("allowConflicts refuses binary and delete/modify conflicts instead of dropping them", () => {
  const fixture = setupFixture(
    { "image.bin": BINARY("base"), "lead-edited.txt": "base\n", "lead-deleted.txt": "base\n", "text.txt": "base\n", "clean.txt": "base\n" },
    "unmergeable"
  );
  writeWorktreeFile(fixture.worktree, "image.bin", BINARY("codex"));
  fs.rmSync(path.join(fixture.worktree.path, "lead-edited.txt"));
  writeWorktreeFile(fixture.worktree, "lead-deleted.txt", "codex\n");
  writeWorktreeFile(fixture.worktree, "text.txt", "codex\n");
  writeWorktreeFile(fixture.worktree, "clean.txt", "codex\n");
  fs.writeFileSync(path.join(fixture.repoRoot, "image.bin"), BINARY("lead"));
  fs.writeFileSync(path.join(fixture.repoRoot, "lead-edited.txt"), "lead\n");
  fs.rmSync(path.join(fixture.repoRoot, "lead-deleted.txt"));
  fs.writeFileSync(path.join(fixture.repoRoot, "text.txt"), "lead\n");
  const untouched = { "image.bin": BINARY("lead"), "lead-edited.txt": "lead\n", "lead-deleted.txt": null, "text.txt": "lead\n", "clean.txt": "base\n" };

  const result = integrateWorktree({ ...fixture, allowConflicts: true });
  assertRefused(fixture, result, { unmergeable: ["image.bin", "lead-deleted.txt", "lead-edited.txt"], untouched });
  assert.deepEqual(result.conflicts.map((conflict) => conflict.path), ["image.bin", "lead-deleted.txt", "lead-edited.txt", "text.txt"]);

  // The documented way out: make both sides the same, whichever version wins.
  fs.copyFileSync(path.join(fixture.worktree.path, "image.bin"), path.join(fixture.repoRoot, "image.bin"));
  fs.writeFileSync(path.join(fixture.repoRoot, "lead-deleted.txt"), "codex\n");
  writeWorktreeFile(fixture.worktree, "lead-edited.txt", "lead\n");
  const resolved = integrateWorktree({ ...fixture, allowConflicts: true });
  assert.equal(resolved.applied, true);
  assert.deepEqual(resolved.conflicts.map((conflict) => conflict.path), ["text.txt"]);
  assert.deepEqual(resolved.unmergeable, []);
  assert.deepEqual(fs.readFileSync(path.join(fixture.repoRoot, "image.bin")), BINARY("codex"));
  assert.equal(fs.readFileSync(path.join(fixture.repoRoot, "lead-edited.txt"), "utf8"), "lead\n");
  assert.equal(fs.readFileSync(path.join(fixture.repoRoot, "clean.txt"), "utf8"), "codex\n");
});

test("allowConflicts refuses a file one side renamed and the other changed", () => {
  const fixture = setupFixture({ "codex-renames.txt": "one\n", "lead-renames.txt": "two\n" }, "rename");
  fs.renameSync(path.join(fixture.worktree.path, "codex-renames.txt"), path.join(fixture.worktree.path, "codex-new.txt"));
  writeWorktreeFile(fixture.worktree, "lead-renames.txt", "two, by codex\n");
  fs.writeFileSync(path.join(fixture.repoRoot, "codex-renames.txt"), "one, by lead\n");
  fs.renameSync(path.join(fixture.repoRoot, "lead-renames.txt"), path.join(fixture.repoRoot, "lead-new.txt"));

  assertRefused(fixture, integrateWorktree({ ...fixture, allowConflicts: true }), {
    unmergeable: ["codex-renames.txt", "lead-renames.txt"],
    untouched: { "codex-renames.txt": "one, by lead\n", "codex-new.txt": null, "lead-new.txt": "two\n", "lead-renames.txt": null }
  });
});

test("allowConflicts refuses a symlink conflict and a nested repository", { skip: process.platform === "win32" }, () => {
  const fixture = setupFixture({ "link.txt": "base\n" }, "non-file");
  fs.rmSync(path.join(fixture.worktree.path, "link.txt"));
  fs.symlinkSync("elsewhere", path.join(fixture.worktree.path, "link.txt"));
  fs.writeFileSync(path.join(fixture.repoRoot, "link.txt"), "lead\n");
  const nested = path.join(fixture.worktree.path, "nested");
  fs.mkdirSync(nested);
  initGitRepo(nested);
  fs.writeFileSync(path.join(nested, "inside.txt"), "only here\n");
  runChecked("git", ["add", "."], { cwd: nested });
  runChecked("git", ["commit", "-m", "nested"], { cwd: nested });

  assertRefused(fixture, integrateWorktree({ ...fixture, allowConflicts: true }), {
    unmergeable: ["link.txt", "nested"],
    untouched: { "link.txt": "lead\n", nested: null }
  });
});

// Git lists such a path, but decoded as text it names no file: both lookups came back empty, which
// used to read as "deleted on both sides" and be recorded as integrated.
test("a changed file whose name is not valid UTF-8 is refused, not dropped", { skip: process.platform !== "linux" }, () => {
  const fixture = setupFixture({ "keep.txt": "base\n" }, "bytes");
  fs.writeFileSync(Buffer.concat([Buffer.from(`${fixture.worktree.path}/caf`), Buffer.from([0xe9]), Buffer.from(".txt")]), "codex\n");
  for (const allowConflicts of [false, true]) {
    const result = integrateWorktree({ ...fixture, allowConflicts });
    assert.equal(result.applied, false);
    assert.match(result.conflicts[0].reason, /file name cannot be read/);
    assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null);
  }
});

test("allowConflicts still writes conflict markers when every conflict is text", () => {
  const fixture = setupFixture({ "text.txt": "one\ntwo\nthree\n", "clean.txt": "base\n" }, "markers");
  writeWorktreeFile(fixture.worktree, "text.txt", "one\ntwo (codex)\nthree\n");
  writeWorktreeFile(fixture.worktree, "clean.txt", "codex\n");
  fs.writeFileSync(path.join(fixture.repoRoot, "text.txt"), "one\ntwo (lead)\nthree\n");

  const result = integrateWorktree({ ...fixture, allowConflicts: true });

  assert.equal(result.applied, true);
  assert.deepEqual(result.conflicts, [{ path: "text.txt", reason: "both sides changed overlapping lines" }]);
  assert.equal(
    fs.readFileSync(path.join(fixture.repoRoot, "text.txt"), "utf8"),
    "one\n<<<<<<< lead\ntwo (lead)\n=======\ntwo (codex)\n>>>>>>> codex/markers\nthree\n"
  );
  assert.equal(fs.readFileSync(path.join(fixture.repoRoot, "clean.txt"), "utf8"), "codex\n");
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), result.integratedCommit);
});

test("the executable bit is merged three ways and a mode conflict is refused", { skip: process.platform === "win32" }, () => {
  const files = { "lead-mode.sh": "base\n", "codex-mode.sh": "base\n", "codex-mode.bin": BINARY("base"), "same-edit.sh": "base\n", "gone.sh": "base\n" };
  const executable = (root, filePath) => Boolean(fs.statSync(path.join(root, filePath)).mode & 0o111);
  const fixture = setupFixture(files, "modes");
  const inWorktree = (filePath) => path.join(fixture.worktree.path, filePath);
  const inRepo = (filePath) => path.join(fixture.repoRoot, filePath);
  fs.chmodSync(inRepo("lead-mode.sh"), 0o755);
  writeWorktreeFile(fixture.worktree, "lead-mode.sh", "codex\n");
  fs.chmodSync(inWorktree("codex-mode.sh"), 0o755);
  fs.writeFileSync(inRepo("codex-mode.sh"), "lead\n");
  fs.chmodSync(inWorktree("codex-mode.bin"), 0o755);
  fs.writeFileSync(inRepo("codex-mode.bin"), BINARY("lead"));
  writeWorktreeFile(fixture.worktree, "same-edit.sh", "both\n");
  fs.chmodSync(inWorktree("same-edit.sh"), 0o755);
  fs.writeFileSync(inRepo("same-edit.sh"), "both\n");

  const merged = integrateWorktree(fixture);

  assert.equal(merged.applied, true, JSON.stringify(merged.conflicts));
  assert.equal(fs.readFileSync(inRepo("lead-mode.sh"), "utf8"), "codex\n");
  assert.equal(executable(fixture.repoRoot, "lead-mode.sh"), true, "the lead's chmod is kept");
  assert.equal(fs.readFileSync(inRepo("codex-mode.sh"), "utf8"), "lead\n");
  assert.equal(executable(fixture.repoRoot, "codex-mode.sh"), true, "Codex's chmod is carried over");
  assert.deepEqual(fs.readFileSync(inRepo("codex-mode.bin")), BINARY("lead"));
  assert.equal(executable(fixture.repoRoot, "codex-mode.bin"), true);
  assert.equal(executable(fixture.repoRoot, "same-edit.sh"), true, "also when the content is already the same");

  const conflicting = setupFixture({ "gone.sh": "base\n" }, "mode-conflict");
  writeWorktreeFile(conflicting.worktree, "added.sh", "same\n");
  fs.chmodSync(path.join(conflicting.worktree.path, "added.sh"), 0o755);
  fs.writeFileSync(path.join(conflicting.repoRoot, "added.sh"), "same\n");
  fs.rmSync(path.join(conflicting.worktree.path, "gone.sh"));
  fs.chmodSync(path.join(conflicting.repoRoot, "gone.sh"), 0o755);
  assertRefused(conflicting, integrateWorktree({ ...conflicting, allowConflicts: true }), {
    unmergeable: ["added.sh", "gone.sh"],
    untouched: { "added.sh": "same\n", "gone.sh": "base\n" }
  });

  // Where Git ignores modes (core.fileMode=false), they are no conflict either.
  runChecked("git", ["config", "core.fileMode", "false"], { cwd: conflicting.repoRoot });
  assert.equal(integrateWorktree(conflicting).applied, true);
});

test("a file the lead saves while the merge is being prepared is not overwritten", () => {
  const fixture = setupFixture({ "a.txt": "base\n", "b.txt": "base\n" }, "late-edit");
  writeWorktreeFile(fixture.worktree, "a.txt", "codex\n");
  writeWorktreeFile(fixture.worktree, "b.txt", "codex\n");
  const target = path.join(fixture.repoRoot, "b.txt");
  const originalMkdirSync = fs.mkdirSync;
  fs.mkdirSync = function mkdirSyncAfterLeadSave(filePath, ...args) {
    if (filePath === fixture.journalDir) {
      fs.writeFileSync(target, "lead, just now\n");
    }
    return originalMkdirSync.call(this, filePath, ...args);
  };
  try {
    assert.throws(() => integrateWorktree(fixture), /b\.txt changed in your checkout/);
  } finally {
    fs.mkdirSync = originalMkdirSync;
  }
  assert.equal(fs.readFileSync(path.join(fixture.repoRoot, "a.txt"), "utf8"), "base\n");
  assert.equal(fs.readFileSync(target, "utf8"), "lead, just now\n");
  assert.equal(fs.existsSync(fixture.journalDir), false);
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null);
});

test("files that Git stores in another form are merged and written in their checked-out form", { skip: process.platform === "win32" }, () => {
  const fixture = setupFixture({ ".gitattributes": "*.txt text eol=crlf\n*.up filter=upper\n" }, "filters");
  for (const [name, command] of [["clean", "tr a-z A-Z"], ["smudge", "tr A-Z a-z"]]) {
    runChecked("git", ["config", `filter.upper.${name}`, command], { cwd: fixture.repoRoot });
  }
  fs.writeFileSync(path.join(fixture.repoRoot, "lines.txt"), "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n");
  runChecked("git", ["add", "."], { cwd: fixture.repoRoot });
  runChecked("git", ["commit", "-m", "lines"], { cwd: fixture.repoRoot });
  const ticketId = "filters-2";
  const worktree = createTicketWorktree({
    repoRoot: fixture.repoRoot,
    worktreePath: path.join(path.dirname(fixture.worktree.path), ticketId),
    ticketId,
    linkDirs: []
  });
  writeWorktreeFile(worktree, "lines.txt", "one (codex)\r\ntwo\r\nthree\r\nfour\r\nfive\r\n");
  writeWorktreeFile(worktree, "new.up", "stored in capitals\n");
  fs.writeFileSync(path.join(fixture.repoRoot, "lines.txt"), "one\r\ntwo\r\nthree\r\nfour\r\nfive (lead)\r\n");

  const result = integrateWorktree({ repoRoot: fixture.repoRoot, worktree, ticketId });

  assert.equal(result.applied, true, JSON.stringify(result.conflicts));
  assert.equal(fs.readFileSync(path.join(fixture.repoRoot, "lines.txt"), "utf8"), "one (codex)\r\ntwo\r\nthree\r\nfour\r\nfive (lead)\r\n");
  assert.equal(fs.readFileSync(path.join(fixture.repoRoot, "new.up"), "utf8"), "stored in capitals\n");
});

// ------------------------------------------------------------------------------------------
// Names, late saves and kills

test("a file name that is not valid UTF-8 is never taken for another file", { skip: process.platform !== "linux" }, () => {
  const raw = (root) => Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff])]);
  const fixture = setupFixture({ "\uFFFD": "another file\n", "keep.txt": "base\n" }, "replacement");
  fs.writeFileSync(raw(fixture.worktree.path), "only copy\n");
  for (const allowConflicts of [false, true]) {
    const result = integrateWorktree({ ...fixture, allowConflicts });
    assertRefused(fixture, result, { unmergeable: ["\uFFFD"], untouched: { "\uFFFD": "another file\n" } });
    assert.match(result.conflicts[0].reason, /not valid UTF-8/);
  }
  assert.equal(fs.existsSync(raw(fixture.repoRoot)), false);
  assert.equal(collectWorktreeChanges(fixture.worktree).changes.length, 1, "the change is still pending");

  // Both names changed at once: two changes, and each keeps its own line counts.
  writeWorktreeFile(fixture.worktree, "\uFFFD", "one\ntwo\nthree\n");
  const changes = collectWorktreeChanges(fixture.worktree).changes;
  assert.deepEqual(changes.map(({ undecodable = false, added }) => ({ undecodable, added })), [
    { undecodable: false, added: 3 },
    { undecodable: true, added: 1 }
  ]);
});

test("a symlink target that is not valid UTF-8 is carried over byte for byte", { skip: process.platform !== "linux" }, () => {
  const fixture = setupFixture({ "keep.txt": "base\n" }, "link-bytes");
  const linkTarget = Buffer.from([0x61, 0xff, 0x62]);
  fs.symlinkSync(linkTarget, path.join(fixture.worktree.path, "link"));
  assert.equal(integrateWorktree(fixture).applied, true);
  assert.deepEqual(fs.readlinkSync(path.join(fixture.repoRoot, "link"), { encoding: "buffer" }), linkTarget);
});

test("a file the lead changes while the integration is writing is not overwritten", () => {
  const lateChanges = {
    content: (target) => fs.writeFileSync(target, "lead, just now\n"),
    deletion: (target) => fs.rmSync(target),
    ...(process.platform === "win32"
      ? {}
      : {
          mode: (target) => fs.chmodSync(target, 0o755),
          type: (target) => {
            fs.rmSync(target);
            fs.symlinkSync("elsewhere", target);
          }
        })
  };
  const look = (target) => {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    return stat && { mode: stat.mode, content: stat.isSymbolicLink() ? fs.readlinkSync(target) : fs.readFileSync(target, "utf8") };
  };
  for (const [name, change] of Object.entries(lateChanges)) {
    for (const codexDeletes of [false, true]) {
      const fixture = setupFixture({ "a.txt": "base\n", "b.txt": "base\n" }, `during-${name}`);
      writeWorktreeFile(fixture.worktree, "a.txt", "codex\n");
      writeWorktreeFile(fixture.worktree, "a-new/nested.txt", "codex\n");
      if (codexDeletes) {
        fs.rmSync(path.join(fixture.worktree.path, "b.txt"));
      } else {
        writeWorktreeFile(fixture.worktree, "b.txt", "codex\n");
      }
      const first = path.join(fixture.repoRoot, "a.txt");
      const second = path.join(fixture.repoRoot, "b.txt");
      let saved;
      afterFirstChangeOf(first, () => {
        change(second);
        saved = look(second);
      }, () => {
        assert.throws(() => integrateWorktree(fixture), /b\.txt changed in your checkout during the integration.*was undone/, `${name}, codexDeletes ${codexDeletes}`);
      });
      assert.deepEqual(look(second), saved, `the lead's ${name} change stands`);
      assert.equal(fs.readFileSync(first, "utf8"), "base\n", "what was already written is undone");
      assert.deepEqual(fs.readdirSync(fixture.repoRoot).filter((entry) => ![".git", "a.txt", "b.txt"].includes(entry)), []);
      assert.equal(fs.existsSync(fixture.journalDir), false);
      assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null);
    }
  }
});

test("rolling back leaves a file that was changed after integration wrote it", () => {
  const fixture = setupFixture({ "a.txt": "one\ntwo\nthree\nfour\nfive\n", "b.txt": "base\n", "c.txt": "base\n" }, "rollback-edit");
  writeWorktreeFile(fixture.worktree, "a.txt", "one (codex)\ntwo\nthree\nfour\nfive\n");
  writeWorktreeFile(fixture.worktree, "b.txt", "codex\n");
  writeWorktreeFile(fixture.worktree, "c.txt", "codex\n");
  const [first, second, third] = ["a.txt", "b.txt", "c.txt"].map((name) => path.join(fixture.repoRoot, name));
  const edited = "one (codex)\ntwo\nthree\nfour\nfive (lead)\n";

  afterFirstChangeOf(second, () => {
    fs.writeFileSync(first, edited);
    fs.writeFileSync(third, "lead\n");
  }, () => {
    assert.throws(() => integrateWorktree(fixture), (error) => {
      assert.match(error.message, /rollback was incomplete/);
      assert.match(error.message, /c\.txt changed in your checkout/);
      assert.match(error.message, /changed after the interrupted integration: a\.txt\./);
      assert.ok(error.message.includes(fixture.journalDir));
      return true;
    });
  });
  assert.equal(fs.readFileSync(first, "utf8"), edited);
  assert.equal(fs.readFileSync(second, "utf8"), "base\n");
  assert.equal(fs.readFileSync(third, "utf8"), "lead\n");
  const manifest = JSON.parse(fs.readFileSync(path.join(fixture.journalDir, "manifest.json"), "utf8"));
  const kept = manifest.entries.find((entry) => entry.path === "a.txt").state.dataFile;
  assert.equal(fs.readFileSync(path.join(fixture.journalDir, kept), "utf8"), "one\ntwo\nthree\nfour\nfive\n", "the earlier state is kept");
  assert.equal(integratedRef(fixture.repoRoot, fixture.ticketId), null);

  // The documented way out.
  fs.writeFileSync(third, "base\n");
  fs.rmSync(fixture.journalDir, { recursive: true });
  assert.equal(integrateWorktree(fixture).applied, true);
  assert.equal(fs.readFileSync(first, "utf8"), edited);
  assert.equal(fs.readFileSync(third, "utf8"), "codex\n");
});

test("recovery keeps a chmod made after the interrupted integration", { skip: process.platform === "win32" }, () => {
  const fixture = setupFixture({ "a-first.txt": "first base\n", "z-later.txt": "later base\n" }, "recover-mode");
  writeWorktreeFile(fixture.worktree, "a-first.txt", "first ticket\n");
  writeWorktreeFile(fixture.worktree, "z-later.txt", "later ticket\n");
  const firstTarget = path.join(fixture.repoRoot, "a-first.txt");
  leaveInterruptedJournal(fixture, firstTarget, path.join(fixture.repoRoot, "z-later.txt"));
  fs.chmodSync(firstTarget, 0o755);

  assert.throws(() => recoverInterruptedIntegration(fixture), (error) => {
    assert.equal(error.code, "ERR_INTEGRATION_RECOVERY_CONFLICT");
    assert.deepEqual(error.paths, ["a-first.txt"]);
    return true;
  });
  assert.equal(fs.statSync(firstTarget).mode & 0o7777, 0o755);
  assert.equal(fs.readFileSync(firstTarget, "utf8"), "first ticket\n");
  fs.chmodSync(firstTarget, 0o644);
  assert.deepEqual(recoverInterruptedIntegration(fixture).restored, ["a-first.txt"]);
});

test("an interrupted integration of 1.1.5 that had removed a file is recovered", () => {
  const fixture = setupFixture({ "a-first.txt": "first base\n", "z-later.txt": "later base\n" }, "recover-v2");
  writeWorktreeFile(fixture.worktree, "a-first.txt", "first ticket\n");
  writeWorktreeFile(fixture.worktree, "z-later.txt", "later ticket\n");
  const firstTarget = path.join(fixture.repoRoot, "a-first.txt");
  leaveInterruptedJournal(fixture, firstTarget, path.join(fixture.repoRoot, "z-later.txt"));
  const manifestPath = path.join(fixture.journalDir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.version = 2;
  for (const entry of manifest.entries) {
    delete entry.intendedState.mode;
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  fs.rmSync(firstTarget);

  assert.deepEqual(recoverInterruptedIntegration(fixture).restored, ["a-first.txt"]);
  assert.equal(fs.readFileSync(firstTarget, "utf8"), "first base\n");
});

test("a journal without a manifest is discarded only if it holds nothing else", () => {
  const fixture = setupFixture({ "a.txt": "base\n" }, "draft");
  writeWorktreeFile(fixture.worktree, "a.txt", "codex\n");
  const target = path.join(fixture.repoRoot, "a.txt");
  fs.mkdirSync(fixture.journalDir);
  fs.writeFileSync(path.join(fixture.journalDir, "0.bin"), "base\n");
  fs.writeFileSync(path.join(fixture.journalDir, "notes.txt"), "not a journal file\n");
  assert.throws(() => integrateWorktree(fixture), /without a manifest/);
  assert.equal(fs.existsSync(path.join(fixture.journalDir, "notes.txt")), true);
  assert.equal(fs.readFileSync(target, "utf8"), "base\n");

  fs.rmSync(path.join(fixture.journalDir, "notes.txt"));
  fs.writeFileSync(path.join(fixture.journalDir, "manifest.json.tmp"), '{ "version": ');
  assert.equal(integrateWorktree(fixture).applied, true);
  assert.equal(fs.readFileSync(target, "utf8"), "codex\n");
  assert.equal(fs.existsSync(fixture.journalDir), false);
});

test("an existing file is there at every moment of its replacement", () => {
  const fixture = setupFixture({ "a.txt": "base\n" }, "in-place");
  writeWorktreeFile(fixture.worktree, "a.txt", "codex\n");
  const target = path.join(fixture.repoRoot, "a.txt");
  const seen = new Set();
  const look = () => seen.add(fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "absent");
  withChangeHook({ before: look, after: look }, () => integrateWorktree(fixture));
  assert.deepEqual([...seen], ["base\n", "codex\n"]);
});

// Kills a real process before its first, second, third… change to the checkout or the journal, until
// one run gets to the end. After every kill, each file has to be whole and the next run has to finish.
test("integration killed at any step leaves whole files and is finished by the next run", { skip: process.platform === "win32" }, () => {
  const library = pathToFileURL(path.resolve("plugins/codex/scripts/lib/worktree.mjs")).href;
  const script = `import fs from "node:fs";
const { fixture, killAt } = JSON.parse(process.argv[1]);
const { integrateWorktree } = await import(${JSON.stringify(library)});
let step = 0;
for (const name of ["mkdirSync", "writeFileSync", "renameSync", "rmSync", "symlinkSync", "chmodSync"]) {
  const original = fs[name];
  fs[name] = (...args) => {
    const target = String(args[name === "renameSync" || name === "symlinkSync" ? 1 : 0]);
    if ([fixture.repoRoot, fixture.journalDir].some((root) => target.startsWith(root)) && (step += 1) === killAt) {
      process.kill(process.pid, "SIGKILL");
    }
    return original(...args);
  };
}
integrateWorktree(fixture);
`;
  const before = { "edited.sh": "base\n", "gone.txt": "base\n", "link.txt": "base\n" };
  const after = { "edited.sh": "codex\n", "link.txt": "-> elsewhere", "new/nested.txt": "codex\n" };
  const read = (fixture) => {
    const files = {};
    for (const name of fs.readdirSync(fixture.repoRoot, { recursive: true })) {
      const target = path.join(fixture.repoRoot, name);
      if (name !== ".git" && !name.startsWith(`.git${path.sep}`) && !fs.lstatSync(target).isDirectory()) {
        files[name] = fs.lstatSync(target).isSymbolicLink() ? `-> ${fs.readlinkSync(target)}` : fs.readFileSync(target, "utf8");
      }
    }
    return files;
  };
  let killAt = 1;
  for (; ; killAt += 1) {
    const fixture = setupFixture(before, `kill-${killAt}`);
    writeWorktreeFile(fixture.worktree, "edited.sh", "codex\n");
    fs.chmodSync(path.join(fixture.worktree.path, "edited.sh"), 0o755);
    fs.rmSync(path.join(fixture.worktree.path, "gone.txt"));
    fs.rmSync(path.join(fixture.worktree.path, "link.txt"));
    fs.symlinkSync("elsewhere", path.join(fixture.worktree.path, "link.txt"));
    writeWorktreeFile(fixture.worktree, "new/nested.txt", "codex\n");

    const killed = run(process.execPath, ["--input-type=module", "-e", script, JSON.stringify({ fixture, killAt })], { cwd: fixture.repoRoot });
    const left = read(fixture);
    for (const name of ["edited.sh", "link.txt"]) {
      assert.ok([before[name], after[name]].includes(left[name]), `killed at ${killAt}: ${name} is ${JSON.stringify(left[name])}`);
    }
    if (killed.signal !== "SIGKILL") {
      assert.equal(killed.status, 0, killed.stderr);
      assert.deepEqual(left, after);
      break;
    }
    assert.equal(integrateWorktree(fixture).applied, true, `killed at ${killAt}`);
    assert.deepEqual(read(fixture), after, `killed at ${killAt}`);
    assert.ok(fs.statSync(path.join(fixture.repoRoot, "edited.sh")).mode & 0o100);
    assert.equal(fs.existsSync(fixture.journalDir), false, `killed at ${killAt}`);
  }
  assert.ok(killAt > 15, `only ${killAt - 1} steps were interrupted`);
});
