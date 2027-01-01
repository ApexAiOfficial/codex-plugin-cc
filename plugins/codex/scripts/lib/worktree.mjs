import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { diffTrees, readHead, snapshotWorkingTree } from "./evidence.mjs";
import { renameWithRetry } from "./locking.mjs";
import { formatCommandFailure, runCommand } from "./process.mjs";

// Ignored dependency directories that a fresh worktree lacks and Codex cannot reinstall offline.
export const DEFAULT_LINKED_DIRS = ["node_modules", ".venv", "venv"];
const REF_PREFIX = "refs/codex-companion/tickets";
const JOURNAL_VERSION = 3;
// Written by 1.1.5 and older. They removed a file before writing it, so it can be absent after a kill.
const JOURNAL_VERSION_REMOVE_FIRST = 2;
const JOURNAL_MANIFEST = "manifest.json";
// What a journal holds before its manifest is complete.
const JOURNAL_DRAFT_FILE = /^(?:\d+\.bin|manifest\.json\.tmp)$/;
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: "Codex Companion",
  GIT_AUTHOR_EMAIL: "codex-companion@localhost",
  GIT_COMMITTER_NAME: "Codex Companion",
  GIT_COMMITTER_EMAIL: "codex-companion@localhost"
};

function git(cwd, args, options = {}) {
  return runCommand("git", args, { cwd, ...options, shell: false, maxBuffer: 64 * 1024 * 1024 });
}

function gitChecked(cwd, args, options = {}) {
  const result = git(cwd, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result.stdout;
}

function gitBuffer(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return result.status === 0 ? result.stdout : null;
}

function commitTree(repoRoot, tree, parent, message) {
  const args = ["commit-tree", tree, "-m", message];
  if (parent) {
    args.push("-p", parent);
  }
  return gitChecked(repoRoot, args, { env: { ...process.env, ...SNAPSHOT_IDENTITY } }).trim();
}

function pinRef(repoRoot, ticketId, name, commit) {
  gitChecked(repoRoot, ["update-ref", `${REF_PREFIX}/${ticketId}/${name}`, commit]);
}

function readRef(repoRoot, ref) {
  const result = git(repoRoot, ["rev-parse", "--verify", "--quiet", ref]);
  if (result.error) {
    throw result.error;
  }
  if (result.status === 1) {
    return null;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result.stdout.trim();
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function pathTraversalError(filePath) {
  const error = /** @type {Error & { code?: string }} */ (new Error(`Refusing to integrate ${filePath}: path traverses a symlink.`));
  error.code = "ERR_INTEGRATION_PATH_TRAVERSAL";
  return error;
}

/** Validate without following any ancestor symlink in the checkout. */
function assertSafeTarget(repoRoot, filePath) {
  const root = path.resolve(repoRoot);
  const target = path.resolve(root, filePath);
  if (target === root || !isInside(root, target)) {
    throw pathTraversalError(filePath);
  }

  const realRoot = fs.realpathSync(root);
  const parent = path.dirname(target);
  const relativeParent = path.relative(root, parent);
  let cursor = root;
  let nearestExisting = root;
  for (const part of relativeParent === "" ? [] : relativeParent.split(path.sep)) {
    cursor = path.join(cursor, part);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (error.code === "ENOENT") {
        break;
      }
      if (error.code === "ENOTDIR") {
        throw pathTraversalError(filePath);
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw pathTraversalError(filePath);
    }
    if (!stat.isDirectory()) {
      throw pathTraversalError(filePath);
    }
    nearestExisting = cursor;
  }

  const realParent = fs.realpathSync(nearestExisting);
  if (!isInside(realRoot, realParent)) {
    throw pathTraversalError(filePath);
  }
  return target;
}

function ensureSafeParent(repoRoot, filePath) {
  const root = path.resolve(repoRoot);
  const target = assertSafeTarget(root, filePath);
  const relativeParent = path.relative(root, path.dirname(target));
  let cursor = root;
  for (const part of relativeParent === "" ? [] : relativeParent.split(path.sep)) {
    cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw pathTraversalError(filePath);
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      fs.mkdirSync(cursor);
    }
  }
  return assertSafeTarget(root, filePath);
}

/**
 * Create an isolated worktree for a ticket from the lead's *current* working-tree state,
 * including uncommitted and untracked (non-ignored) files, without touching the lead's index.
 */
export function createTicketWorktree({ repoRoot, worktreePath, ticketId, linkDirs = DEFAULT_LINKED_DIRS }) {
  if (fs.existsSync(worktreePath)) {
    throw new Error(`Worktree path already exists: ${worktreePath}`);
  }
  const head = readHead(repoRoot);
  const tree = snapshotWorkingTree(repoRoot);
  const headTree = head ? gitChecked(repoRoot, ["rev-parse", `${head}^{tree}`]).trim() : null;
  const baseCommit = head && tree === headTree ? head : commitTree(repoRoot, tree, head, `codex ticket ${ticketId}: base snapshot of the lead's working tree`);

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  gitChecked(repoRoot, ["worktree", "add", "--detach", worktreePath, baseCommit]);
  pinRef(repoRoot, ticketId, "base", baseCommit);

  const linked = [];
  for (const name of linkDirs) {
    const source = path.join(repoRoot, name);
    const target = path.join(worktreePath, name);
    let stat;
    try {
      stat = fs.statSync(source);
    } catch {
      continue;
    }
    if (!stat.isDirectory() || fs.existsSync(target)) {
      continue;
    }
    fs.symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
    linked.push(name);
  }

  return {
    path: worktreePath,
    baseCommit,
    baseHead: head,
    snapshotOfDirtyTree: baseCommit !== head,
    integrationBase: baseCommit,
    linked
  };
}

/** Changes in a ticket worktree relative to what has already been integrated. */
export function collectWorktreeChanges(worktree) {
  const tree = snapshotWorkingTree(worktree.path, { exclude: worktree.linked ?? [] });
  return { tree, changes: diffTrees(worktree.path, worktree.integrationBase ?? worktree.baseCommit, tree) };
}

function readTreeEntry(repoRoot, treeish, filePath) {
  const listing = gitChecked(repoRoot, ["ls-tree", "-z", treeish, "--", filePath]).split("\0").find(Boolean);
  if (!listing) {
    return null;
  }
  const [meta] = listing.split("\t");
  const [mode, type] = meta.split(" ");
  if (type !== "blob") {
    return { mode, type, content: null };
  }
  // As a checkout would write it: line endings and filters (Git LFS, git-crypt) applied. Compared raw,
  // an untouched file would look edited, and a new one would land as its stored form (an LFS pointer).
  return { mode, type, content: gitBuffer(repoRoot, ["cat-file", "--filters", `${treeish}:${filePath}`]) };
}

function readWorkingFile(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    return { mode: "120000", content: fs.readlinkSync(filePath, { encoding: "buffer" }) };
  }
  if (!stat.isFile()) {
    return { mode: "dir", content: null };
  }
  return { mode: stat.mode & 0o111 ? "100755" : "100644", permissions: stat.mode & 0o7777, content: fs.readFileSync(filePath) };
}

function sameContent(left, right) {
  if (!left || !right) {
    return !left && !right;
  }
  // Compare kind (symlink vs file) and bytes; the executable bit is unreliable across platforms.
  const leftIsLink = left.mode === "120000";
  const rightIsLink = right.mode === "120000";
  return leftIsLink === rightIsLink && Boolean(left.content) && Boolean(right.content) && left.content.equals(right.content);
}

/** Whether file modes in this checkout mean anything (`core.fileMode`; never on Windows). */
function tracksFileModes(repoRoot) {
  return process.platform !== "win32" && git(repoRoot, ["config", "--bool", "core.fileMode"]).stdout?.trim() !== "false";
}

/**
 * Three-way merge of the executable bit: whichever side changed it wins. Without a base, both sides
 * added the file and a difference is a conflict (null).
 */
function mergeMode(ours, base, theirs) {
  if (ours.mode === theirs.mode) {
    return theirs.mode;
  }
  if (!base) {
    return null;
  }
  return theirs.mode === base.mode ? ours.mode : theirs.mode;
}

function isRegularFile(entry) {
  return entry?.mode === "100644" || entry?.mode === "100755";
}

function isText(buffer) {
  return buffer && !buffer.subarray(0, 8192).includes(0);
}

function mergeText(repoRoot, ours, base, theirs, labels) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-merge-"));
  try {
    const files = ["ours", "base", "theirs"].map((name) => path.join(dir, name));
    fs.writeFileSync(files[0], ours);
    fs.writeFileSync(files[1], base);
    fs.writeFileSync(files[2], theirs);
    const result = spawnSync(
      "git",
      ["merge-file", "-p", "-L", labels[0], "-L", labels[1], "-L", labels[2], ...files],
      { cwd: repoRoot, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, windowsHide: true }
    );
    // The status is the number of conflicts, at most 127; an error (git returns -1) arrives as 255.
    if (result.status == null || result.status < 0 || result.status > 127) {
      return { clean: false, content: null };
    }
    return { clean: result.status === 0, content: result.stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function permissionsOf(entry) {
  return entry.mode === "100755" ? 0o755 : 0o644;
}

/** What integration leaves at a target. The mode is recorded only where modes mean something. */
function intendedTargetState(step, modesMatter) {
  if (step.action === "delete") {
    return { kind: "absent" };
  }
  if (step.entry.mode === "120000") {
    return { kind: "symlink", sha256: sha256(step.entry.content) };
  }
  return { kind: "file", ...(modesMatter ? { mode: permissionsOf(step.entry) } : {}), sha256: sha256(step.entry.content) };
}

/** The target state of an entry read by readWorkingFile; "other" matches nothing that can be journaled. */
function targetStateOf(entry) {
  if (!entry) {
    return { kind: "absent" };
  }
  if (!entry.content) {
    return { kind: "other" };
  }
  if (entry.mode === "120000") {
    return { kind: "symlink", sha256: sha256(entry.content) };
  }
  return { kind: "file", mode: entry.permissions, sha256: sha256(entry.content) };
}

function readTargetState(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") {
      return { kind: "absent" };
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    return { kind: "symlink", sha256: sha256(fs.readlinkSync(target, { encoding: "buffer" })) };
  }
  if (!stat.isFile()) {
    return { kind: "other" };
  }
  return { kind: "file", mode: stat.mode & 0o7777, sha256: sha256(fs.readFileSync(target)) };
}

function sameTargetState(actual, expected) {
  if (actual.kind !== expected.kind) {
    return false;
  }
  if (expected.kind === "absent") {
    return true;
  }
  if (actual.sha256 !== expected.sha256) {
    return false;
  }
  return expected.kind !== "file" || process.platform === "win32" || !Number.isInteger(expected.mode) || actual.mode === expected.mode;
}

function captureTarget(target, journalDir, index) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") {
      return { kind: "absent" };
    }
    throw error;
  }

  const dataFile = `${index}.bin`;
  const dataPath = path.join(journalDir, dataFile);
  if (stat.isSymbolicLink()) {
    const data = fs.readlinkSync(target, { encoding: "buffer" });
    fs.writeFileSync(dataPath, data);
    return { kind: "symlink", sha256: sha256(data), dataFile };
  }
  if (!stat.isFile()) {
    throw new Error(`Cannot journal non-file integration target: ${target}`);
  }
  const data = fs.readFileSync(target);
  fs.writeFileSync(dataPath, data);
  return { kind: "file", mode: stat.mode & 0o7777, sha256: sha256(data), dataFile };
}

function writeManifest(journalDir, manifest) {
  const temporary = path.join(journalDir, `${JOURNAL_MANIFEST}.tmp`);
  fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  fs.renameSync(temporary, path.join(journalDir, JOURNAL_MANIFEST));
}

/**
 * The manifest goes first, in one step: without it, a journal never describes a half-applied
 * integration, so whatever is left of it is safe to discard.
 */
function removeJournal(journalDir) {
  fs.rmSync(path.join(journalDir, JOURNAL_MANIFEST));
  try {
    fs.rmSync(journalDir, { recursive: true, force: true });
  } catch {
    // The next integrate of this ticket discards the rest.
  }
}

function createIntegrationJournal({ repoRoot, ticketId, journalDir, plan, integratedCommit, modesMatter }) {
  const integratedRef = `${REF_PREFIX}/${ticketId}/integrated`;
  fs.mkdirSync(path.dirname(journalDir), { recursive: true });
  fs.mkdirSync(journalDir);
  try {
    const entries = plan
      .filter((step) => step.action === "write" || step.action === "delete")
      .map((step, index) => {
        const target = assertSafeTarget(repoRoot, step.path);
        const state = captureTarget(target, journalDir, index);
        // The merge was computed from the content read while planning; never write it over newer content.
        if (!sameTargetState(state, step.plannedFrom)) {
          throw new Error(`${step.path} changed in your checkout while the integration was being prepared. Nothing was written; run integrate again.`);
        }
        return {
          path: step.path,
          state,
          intendedState: intendedTargetState(step, modesMatter)
        };
      });
    const manifest = {
      version: JOURNAL_VERSION,
      repoRoot: path.resolve(repoRoot),
      integratedRef,
      previousIntegratedCommit: readRef(repoRoot, integratedRef),
      intendedIntegratedCommit: integratedCommit,
      entries
    };
    writeManifest(journalDir, manifest);
    return manifest;
  } catch (error) {
    fs.rmSync(journalDir, { recursive: true, force: true });
    throw error;
  }
}

function removeEmptyParents(repoRoot, target) {
  const root = path.resolve(repoRoot);
  let parent = path.dirname(target);
  while (parent !== root && isInside(root, parent)) {
    try {
      fs.rmdirSync(parent);
    } catch {
      break;
    }
    parent = path.dirname(parent);
  }
}

/**
 * The name a file has next to its target until it is complete. Derived from the journal's path, so
 * the run after a kill finds what was left behind.
 */
function temporaryNameFor(journalDir) {
  return `.codex-integrate-${sha256(path.resolve(journalDir)).slice(0, 16)}.tmp`;
}

/** Windows refuses to rename over a read-only file or over a link to a directory. */
function makeReplaceableOnWindows(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    fs.rmSync(target, { force: true });
  } else if (stat && !(stat.mode & 0o200)) {
    fs.chmodSync(target, 0o666);
  }
}

/**
 * Put `next` ({ kind, mode, content }) at a target: written in full beside it, then renamed over it,
 * so a kill leaves the old file or the new one. `confirm` runs directly before the change, and
 * throws to leave the target alone.
 */
function replaceTarget(repoRoot, filePath, temporaryName, next, confirm) {
  if (next.kind === "absent") {
    const target = assertSafeTarget(repoRoot, filePath);
    confirm(target);
    fs.rmSync(target, { force: true });
    return;
  }
  const temporary = path.join(path.dirname(ensureSafeParent(repoRoot, filePath)), temporaryName);
  try {
    fs.rmSync(temporary, { force: true });
    if (next.kind === "symlink") {
      fs.symlinkSync(process.platform === "win32" ? next.content.toString() : next.content, temporary);
    } else {
      fs.writeFileSync(temporary, next.content, { flag: "wx", mode: 0o600 });
      if (process.platform !== "win32") {
        fs.chmodSync(temporary, next.mode);
      }
    }
    // Checked again for every attempt: a parent replaced after planning must not redirect the write
    // outside the checkout, and the target may have been saved in the meantime.
    renameWithRetry(temporary, path.resolve(repoRoot, filePath), () => {
      const target = assertSafeTarget(repoRoot, filePath);
      confirm(target);
      if (process.platform === "win32") {
        makeReplaceableOnWindows(target);
      }
    });
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    removeEmptyParents(repoRoot, temporary);
    throw error;
  }
}

function targetChangedError(message) {
  const error = /** @type {Error & { code?: string }} */ (new Error(message));
  error.code = "ERR_INTEGRATION_TARGET_CHANGED";
  return error;
}

/**
 * Put back one target's earlier state, but only over what integration itself left there. Returns
 * "unchanged" (already in its earlier state), "restored", or "diverged" (somebody changed it since).
 */
function restoreTarget(repoRoot, journalDir, entry, { temporaryName, absentPossible }) {
  const target = assertSafeTarget(repoRoot, entry.path);
  const temporary = path.join(path.dirname(target), temporaryName);
  const interruptedWrite = Boolean(fs.lstatSync(temporary, { throwIfNoEntry: false }));
  fs.rmSync(temporary, { force: true });

  const leftByIntegration = (state) => sameTargetState(state, entry.intendedState) || (absentPossible && state.kind === "absent");
  const current = readTargetState(target);
  if (sameTargetState(current, entry.state)) {
    if (interruptedWrite && entry.state.kind === "absent") {
      removeEmptyParents(repoRoot, target);
    }
    return "unchanged";
  }
  if (!leftByIntegration(current)) {
    return "diverged";
  }
  const restorable = ["absent", "symlink"].includes(entry.state.kind) || (entry.state.kind === "file" && Number.isInteger(entry.state.mode));
  if (!restorable) {
    throw new Error(`Invalid integration journal entry for ${entry.path}.`);
  }
  const content = entry.state.kind === "absent" ? null : fs.readFileSync(path.join(journalDir, entry.state.dataFile));
  try {
    replaceTarget(repoRoot, entry.path, temporaryName, { ...entry.state, content }, (checkedTarget) => {
      if (!leftByIntegration(readTargetState(checkedTarget))) {
        throw targetChangedError(`${entry.path} changed while its earlier state was being restored.`);
      }
    });
  } catch (error) {
    if (error.code === "ERR_INTEGRATION_TARGET_CHANGED") {
      return "diverged";
    }
    throw error;
  }
  if (entry.state.kind === "absent") {
    removeEmptyParents(repoRoot, target);
  }
  return "restored";
}

function restoreIntegratedRef(repoRoot, manifest) {
  const current = readRef(repoRoot, manifest.integratedRef);
  if (current === manifest.previousIntegratedCommit) {
    return;
  }
  if (current !== manifest.intendedIntegratedCommit) {
    throw new Error(`Refusing to overwrite ${manifest.integratedRef}: it changed after the integration journal was created.`);
  }
  if (manifest.previousIntegratedCommit) {
    gitChecked(repoRoot, ["update-ref", manifest.integratedRef, manifest.previousIntegratedCommit]);
  } else if (current) {
    gitChecked(repoRoot, ["update-ref", "-d", manifest.integratedRef]);
  }
}

/**
 * Undo an integration that did not finish. `entries` are the targets it may have changed: all of
 * the journal after a kill, those it had reached when it stops by itself.
 */
function restoreIntegrationJournal({ repoRoot, journalDir, manifest, entries = manifest.entries }) {
  const errors = [];
  const restored = [];
  const diverged = [];
  const context = {
    temporaryName: temporaryNameFor(journalDir),
    // Nothing else removes a file on its way to another state (see makeReplaceableOnWindows).
    absentPossible: manifest.version === JOURNAL_VERSION_REMOVE_FIRST || process.platform === "win32"
  };
  for (const entry of entries) {
    try {
      const outcome = restoreTarget(repoRoot, journalDir, entry, context);
      if (outcome === "restored") {
        restored.push(entry.path);
      } else if (outcome === "diverged") {
        diverged.push(entry.path);
      }
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    restoreIntegratedRef(repoRoot, manifest);
  } catch (error) {
    errors.push(error);
  }
  if (diverged.length > 0) {
    // The journal may be removed by hand only if these files are all it is still needed for.
    const wayOut = errors.length === 0 ? " Everything else was put back. Copy what you need, remove that directory, and run integrate again." : "";
    const error = /** @type {Error & { code?: string, paths?: string[] }} */ (
      new Error(
        `Refusing to overwrite paths changed after the interrupted integration: ${diverged.join(", ")}. Their state from before it is kept in ${journalDir} (manifest.json says which file is which).${wayOut}`
      )
    );
    error.code = "ERR_INTEGRATION_RECOVERY_CONFLICT";
    error.paths = diverged;
    errors.unshift(error);
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    const suffix = diverged.length > 0 ? ` Diverged paths: ${diverged.join(", ")}.` : "";
    throw new AggregateError(errors, `Failed to restore interrupted integration from ${journalDir}.${suffix}`);
  }
  removeJournal(journalDir);
  return restored;
}

/** Restore the lead checkout and integration ref from a journal left by an interrupted apply. */
export function recoverInterruptedIntegration({ repoRoot, worktree, journalDir = `${worktree.path}.integration-journal` }) {
  let journalStat;
  try {
    journalStat = fs.lstatSync(journalDir);
  } catch (error) {
    if (error.code === "ENOENT") {
      return { recovered: false, journalDir, restored: [] };
    }
    throw error;
  }
  if (journalStat.isSymbolicLink() || !journalStat.isDirectory()) {
    throw new Error(`Refusing unsafe integration journal path: ${journalDir}`);
  }

  const manifestPath = path.join(journalDir, JOURNAL_MANIFEST);
  const contents = fs.readdirSync(journalDir, { withFileTypes: true });
  if (!contents.some((item) => item.name === JOURNAL_MANIFEST)) {
    // The first file is written only after the manifest is in place, and the manifest is removed only
    // once all of them are written or put back. So there is nothing to undo, if this is a journal.
    if (!contents.every((item) => item.isFile() && JOURNAL_DRAFT_FILE.test(item.name))) {
      throw new Error(`Refusing incomplete integration journal without a manifest: ${journalDir} holds files that integrate does not write there.`);
    }
    fs.rmSync(journalDir, { recursive: true, force: true });
    return { recovered: false, journalDir, restored: [] };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (
    ![JOURNAL_VERSION, JOURNAL_VERSION_REMOVE_FIRST].includes(manifest.version) ||
    manifest.repoRoot !== path.resolve(repoRoot) ||
    !Array.isArray(manifest.entries) ||
    !manifest.entries.every((entry) =>
      typeof entry.path === "string" &&
      typeof entry.state?.kind === "string" &&
      typeof entry.intendedState?.kind === "string"
    ) ||
    typeof manifest.integratedRef !== "string"
  ) {
    throw new Error(`Invalid integration journal manifest: ${manifestPath}`);
  }
  const restored = restoreIntegrationJournal({ repoRoot, journalDir, manifest });
  return { recovered: true, journalDir, restored };
}

/**
 * Apply a worktree's not-yet-integrated changes to the lead's checkout with a per-file three-way
 * merge (base = last integration point, ours = lead's checkout, theirs = worktree). Nothing is
 * written unless every file merges cleanly, or `allowConflicts` is set and every conflict can be
 * written as conflict markers in a text file. The other conflicts (`unmergeable`: binary files,
 * symlinks, delete against modify, modes) always refuse the whole integration: applying the rest
 * would record as integrated a change that exists only in the worktree. The lead's index is never
 * touched. Callers serialize integrations into one checkout (withIntegrationLock). Anyone else may
 * save a file at any time, so each target is compared with what the plan was made from directly
 * before it is replaced; only a save between that comparison and the rename goes unseen.
 */
export function integrateWorktree({ repoRoot, worktree, ticketId, allowConflicts = false, journalDir = `${worktree.path}.integration-journal` }) {
  const recovery = recoverInterruptedIntegration({ repoRoot, worktree, journalDir });
  const base = worktree.integrationBase ?? worktree.baseCommit;
  const { tree: theirsTree, changes } = collectWorktreeChanges(worktree);
  const modesMatter = changes.length > 0 && tracksFileModes(repoRoot);
  const plan = [];
  const conflicts = [];
  const unmergeable = [];
  const refuse = (filePath, reason) => {
    conflicts.push({ path: filePath, reason });
    unmergeable.push(filePath);
  };

  for (const change of changes) {
    if (change.undecodable) {
      // Before any lookup: the decoded name can be that of another file.
      refuse(change.path, "the file name cannot be read (not valid UTF-8)");
      continue;
    }
    const baseEntry = readTreeEntry(repoRoot, base, change.path);
    const theirsEntry = readTreeEntry(repoRoot, theirsTree, change.path);
    let target;
    try {
      target = assertSafeTarget(repoRoot, change.path);
    } catch (error) {
      if (error.code !== "ERR_INTEGRATION_PATH_TRAVERSAL") {
        throw error;
      }
      refuse(change.path, "path traverses a symlink");
      continue;
    }
    if (change.status === "D" ? !baseEntry : !theirsEntry) {
      // Git listed the change, but the path does not resolve.
      refuse(change.path, "the file name cannot be read");
      continue;
    }
    if (theirsEntry && !theirsEntry.content) {
      refuse(change.path, theirsEntry.type === "commit" ? "a submodule or nested repository cannot be merged" : "the worktree's version cannot be read");
      continue;
    }
    const oursEntry = readWorkingFile(target);
    const plannedFrom = targetStateOf(oursEntry);

    if (theirsEntry && isRegularFile(oursEntry) && isRegularFile(theirsEntry)) {
      if (!modesMatter) {
        oursEntry.mode = isRegularFile(baseEntry) ? baseEntry.mode : theirsEntry.mode;
      }
      const mode = mergeMode(oursEntry, isRegularFile(baseEntry) ? baseEntry : null, theirsEntry);
      if (!mode) {
        refuse(change.path, "both sides added the file, one of them executable");
        continue;
      }
      theirsEntry.mode = mode;
    }

    if (!theirsEntry && modesMatter && isRegularFile(oursEntry) && isRegularFile(baseEntry) && oursEntry.mode !== baseEntry.mode) {
      refuse(change.path, "Codex deleted a file the lead modified");
      continue;
    }
    if (sameContent(oursEntry, baseEntry)) {
      plan.push({ path: change.path, target, action: theirsEntry ? "write" : "delete", entry: theirsEntry, status: change.status, plannedFrom });
      continue;
    }
    if (sameContent(oursEntry, theirsEntry)) {
      // Same bytes; only the executable bit may still have to be carried over.
      const action = theirsEntry && oursEntry.mode !== theirsEntry.mode ? "write" : "unchanged";
      plan.push({ path: change.path, target, action, entry: theirsEntry, status: change.status, plannedFrom });
      continue;
    }
    if (isRegularFile(oursEntry) && isRegularFile(theirsEntry) && sameContent(theirsEntry, baseEntry)) {
      // Codex changed only the mode; the lead's content stands.
      plan.push({ path: change.path, target, action: "write", entry: { mode: theirsEntry.mode, content: oursEntry.content }, status: "merged", plannedFrom });
      continue;
    }
    const mergeable =
      isRegularFile(oursEntry) && isRegularFile(theirsEntry) && isText(oursEntry.content) && isText(theirsEntry.content) &&
      (!baseEntry || (isRegularFile(baseEntry) && isText(baseEntry.content)));
    if (mergeable) {
      const merged = mergeText(repoRoot, oursEntry.content, baseEntry?.content ?? Buffer.alloc(0), theirsEntry.content, [
        "lead",
        "base",
        `codex/${ticketId}`
      ]);
      if (!merged.content) {
        refuse(change.path, "git could not merge the two versions");
        continue;
      }
      const entry = { mode: theirsEntry.mode, content: merged.content };
      if (merged.clean) {
        plan.push({ path: change.path, target, action: "write", entry, status: "merged", plannedFrom });
        continue;
      }
      conflicts.push({ path: change.path, reason: "both sides changed overlapping lines" });
      plan.push({ path: change.path, target, action: "write", entry, status: "conflict", plannedFrom });
      continue;
    }
    refuse(
      change.path,
      !theirsEntry
        ? "Codex deleted a file the lead modified"
        : !oursEntry
          ? "the lead deleted a file Codex modified"
          : "both sides changed a binary, symlink, or non-file entry"
    );
  }

  if (unmergeable.length > 0 || (conflicts.length > 0 && !allowConflicts)) {
    return {
      applied: false,
      conflicts,
      unmergeable,
      files: plan.map(({ path: filePath, action, status }) => ({ path: filePath, action, status })),
      theirsTree,
      recovery
    };
  }

  // Creating the commit object cannot alter the checkout or record a completed integration, so do
  // it before opening the journal and applying any files.
  const integratedCommit = commitTree(repoRoot, theirsTree, base, `codex ticket ${ticketId}: integrated state`);
  const mutablePlan = plan.filter((step) => step.action === "write" || step.action === "delete");
  let manifest = null;
  if (mutablePlan.length > 0) {
    manifest = createIntegrationJournal({ repoRoot, ticketId, journalDir, plan: mutablePlan, integratedCommit, modesMatter });
  }
  const temporaryName = temporaryNameFor(journalDir);
  const reached = new Set();

  try {
    for (const [index, step] of mutablePlan.entries()) {
      const entry = manifest.entries[index];
      const next =
        step.action === "delete"
          ? { kind: "absent" }
          : { kind: entry.intendedState.kind, mode: permissionsOf(step.entry), content: step.entry.content };
      replaceTarget(repoRoot, step.path, temporaryName, next, (target) => {
        const current = readTargetState(target);
        if (!sameTargetState(current, entry.state)) {
          if (current.kind !== "absent") {
            // Saved between two attempts of a rename that Windows refused at first: never written.
            reached.delete(entry);
          }
          throw targetChangedError(`${step.path} changed in your checkout during the integration, which stopped before writing that file.`);
        }
        reached.add(entry);
      });
    }
    pinRef(repoRoot, ticketId, "integrated", integratedCommit);
    if (manifest) {
      removeJournal(journalDir);
    }
  } catch (error) {
    if (!manifest) {
      throw error;
    }
    try {
      restoreIntegrationJournal({ repoRoot, journalDir, manifest, entries: reached });
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `Integration failed and rollback was incomplete; recovery journal retained at ${journalDir}. ${error.message} ${rollbackError.message}`
      );
    }
    if (error.code === "ERR_INTEGRATION_TARGET_CHANGED") {
      error.message += " What it had already written was undone; run integrate again.";
    }
    throw error;
  }

  return {
    applied: true,
    conflicts,
    unmergeable,
    files: plan.map(({ path: filePath, action, status }) => ({ path: filePath, action, status })),
    theirsTree,
    integratedCommit,
    recovery
  };
}

/** Remove a ticket worktree without ever following its dependency symlinks. */
export function removeTicketWorktree({ repoRoot, worktree, ticketId, worktreesRoot }) {
  const resolved = path.resolve(worktree.path);
  const root = path.resolve(worktreesRoot);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Refusing to remove ${resolved}: it is not inside ${root}.`);
  }
  for (const name of worktree.linked ?? []) {
    const link = path.join(resolved, name);
    try {
      if (fs.lstatSync(link).isSymbolicLink() || process.platform === "win32") {
        fs.unlinkSync(link);
      }
    } catch {
      // Already gone.
    }
  }
  if (fs.existsSync(resolved)) {
    const removed = git(repoRoot, ["worktree", "remove", "--force", resolved]);
    if (removed.status !== 0 && fs.existsSync(resolved)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
  git(repoRoot, ["worktree", "prune"]);
  for (const name of ["base", "integrated"]) {
    git(repoRoot, ["update-ref", "-d", `${REF_PREFIX}/${ticketId}/${name}`]);
  }
}
