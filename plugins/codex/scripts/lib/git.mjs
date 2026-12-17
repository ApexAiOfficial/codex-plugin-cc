// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

// Untracked files are read on the host, before Codex's sandbox applies, so the reader keeps to the
// repository: only regular files, never through a link, and within a per-file and a total byte budget.
const MAX_UNTRACKED_BYTES = 24 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 128 * 1024;
const MAX_UNTRACKED_ENTRIES = 200;
// Lists in the review context (status, changed files, commit log, diff stat) are capped the same way,
// so a repository with thousands of changed or untracked files cannot flood the prompt.
const MAX_LIST_LINES = 200;
const MAX_LIST_BYTES = 32 * 1024;
const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;

// Git is directly executable on Windows. Repository-derived arguments must never pass through a shell.
function git(cwd, args, options = {}) {
  return runCommand("git", args, { cwd, ...options, shell: false });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", args, { cwd, ...options, shell: false });
}

// NUL-separated output keeps names literal: no C-style quoting of unusual bytes, no splitting on newlines.
function splitNul(output) {
  return output.split("\0").filter(Boolean);
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function measureGitOutputBytes(cwd, args, maxBytes) {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1 });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    return maxBytes + 1;
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return Buffer.byteLength(result.stdout, "utf8");
}

function measureCombinedGitOutputBytes(cwd, argSets, maxBytes) {
  let totalBytes = 0;
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return maxBytes + 1;
    }
    totalBytes += measureGitOutputBytes(cwd, args, remainingBytes);
    if (totalBytes > maxBytes) {
      return totalBytes;
    }
  }
  return totalBytes;
}

function buildBranchComparison(cwd, baseRef) {
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseRef}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd) {
  return gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      return remoteHead.replace("refs/remotes/origin/", "");
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

export function getWorkingTreeState(cwd) {
  const staged = splitNul(gitChecked(cwd, ["diff", "--cached", "--name-only", "-z"]).stdout);
  const unstaged = splitNul(gitChecked(cwd, ["diff", "--name-only", "-z"]).stdout);
  const untracked = splitNul(gitChecked(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwd, options = {}) {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const state = getWorkingTreeState(cwd);
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}

function formatSection(title, body) {
  return [`## ${title}`, "", body.trim() ? body.trim() : "(none)", ""].join("\n");
}

function splitLines(output) {
  return output.split("\n").filter((line) => line.trim() !== "");
}

/**
 * Keeps a list section within MAX_LIST_LINES lines and MAX_LIST_BYTES bytes. When lines are left
 * out, the last line says how many and which command shows them all. With keepLast, the final line
 * (the totals line of `git diff --stat`) is always kept.
 * @param {string[]} lines
 * @param {{ command: string, keepLast?: boolean }} options
 */
function boundList(lines, { command, keepLast = false }) {
  const last = keepLast && lines.length > 0 ? [lines[lines.length - 1]] : [];
  const body = keepLast ? lines.slice(0, -1) : lines;
  const shown = [];
  let bytes = last.reduce((total, line) => total + Buffer.byteLength(line, "utf8") + 1, 0);
  for (const line of body) {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (shown.length >= MAX_LIST_LINES || bytes + size > MAX_LIST_BYTES) {
      break;
    }
    shown.push(line);
    bytes += size;
  }
  const omitted = body.length - shown.length;
  if (omitted === 0) {
    return lines.join("\n");
  }
  return [
    ...shown,
    ...last,
    `(${omitted} more line(s) not shown; this list is capped at ${MAX_LIST_LINES} lines and ${MAX_LIST_BYTES} bytes. Run \`${command}\` to see all of it.)`
  ].join("\n");
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// Names are literal (NUL-separated), so one with control characters is shown quoted and cannot
// break the prompt's layout, for example by starting a new heading.
function displayName(name) {
  return /[\u0000-\u001f\u007f]/.test(name) ? JSON.stringify(name) : name;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Reads one untracked file for the review prompt, or says why it was left out. The checks hold at
 * open time: the path must be a regular file inside the repository, the open does not follow a
 * final symlink, and the opened file must be the one that was checked, still inside the repository.
 * @returns {{ text: string | null, skipped: string | null, bytes: number }}
 */
function readUntrackedFile(repoRoot, realRoot, relativePath, remainingBytes) {
  if (relativePath.endsWith("/")) {
    return { text: null, skipped: "directory", bytes: 0 };
  }
  const absolutePath = path.resolve(repoRoot, relativePath);
  if (path.isAbsolute(relativePath) || !isInside(repoRoot, absolutePath)) {
    return { text: null, skipped: "outside the repository", bytes: 0 };
  }

  let linkStat;
  try {
    linkStat = fs.lstatSync(absolutePath);
  } catch {
    return { text: null, skipped: "missing or unreadable", bytes: 0 };
  }
  if (linkStat.isSymbolicLink()) {
    return { text: null, skipped: "symbolic link, not followed", bytes: 0 };
  }
  if (linkStat.isDirectory()) {
    return { text: null, skipped: "directory", bytes: 0 };
  }
  if (!linkStat.isFile()) {
    return { text: null, skipped: "not a regular file", bytes: 0 };
  }
  // Another name for the same file may be outside the repository, and there is no cheap way to
  // find it, so a file with more than one hard link is not read.
  if (linkStat.nlink > 1) {
    return { text: null, skipped: `hard link (${linkStat.nlink} names for one file), not read`, bytes: 0 };
  }
  if (linkStat.size > MAX_UNTRACKED_BYTES) {
    return { text: null, skipped: `${linkStat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit`, bytes: 0 };
  }
  if (linkStat.size > remainingBytes) {
    return { text: null, skipped: `not read: the ${MAX_UNTRACKED_TOTAL_BYTES} byte budget for untracked files is used up`, bytes: 0 };
  }
  let realParent;
  try {
    realParent = fs.realpathSync(path.dirname(absolutePath));
  } catch {
    return { text: null, skipped: "missing or unreadable", bytes: 0 };
  }
  if (!isInside(realRoot, realParent)) {
    return { text: null, skipped: "outside the repository", bytes: 0 };
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(absolutePath, flags);
  } catch {
    return { text: null, skipped: "changed while being read, not followed", bytes: 0 };
  }
  try {
    const openStat = fs.fstatSync(fd);
    if (!openStat.isFile() || !sameFile(openStat, linkStat)) {
      return { text: null, skipped: "changed while being read, not followed", bytes: 0 };
    }
    if (openStat.nlink > 1) {
      return { text: null, skipped: `hard link (${openStat.nlink} names for one file), not read`, bytes: 0 };
    }
    let realPath;
    try {
      realPath = fs.realpathSync(absolutePath);
    } catch {
      return { text: null, skipped: "changed while being read, not followed", bytes: 0 };
    }
    if (!isInside(realRoot, realPath) || !sameFile(fs.statSync(realPath), openStat)) {
      return { text: null, skipped: "changed while being read, not followed", bytes: 0 };
    }

    // Read at most one byte past what may be used, however large the file has grown since.
    const limit = Math.min(MAX_UNTRACKED_BYTES, remainingBytes);
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) {
        break;
      }
      length += read;
    }
    if (length > limit) {
      return { text: null, skipped: `grew past the ${limit} byte limit while being read`, bytes: 0 };
    }
    const content = buffer.subarray(0, length);
    if (!isProbablyText(content)) {
      return { text: null, skipped: "binary file", bytes: 0 };
    }
    return { text: content.toString("utf8").trimEnd(), skipped: null, bytes: length };
  } catch {
    return { text: null, skipped: "missing or unreadable", bytes: 0 };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Formats the untracked files section within its byte and entry budgets, naming every file that
 * was left out and why.
 */
function formatUntrackedFiles(repoRoot, untracked) {
  if (untracked.length === 0) {
    return "";
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(repoRoot);
  } catch {
    realRoot = path.resolve(repoRoot);
  }
  let remainingBytes = MAX_UNTRACKED_TOTAL_BYTES;
  let included = 0;
  const entries = [];
  for (const relativePath of untracked.slice(0, MAX_UNTRACKED_ENTRIES)) {
    const result = readUntrackedFile(repoRoot, realRoot, relativePath, remainingBytes);
    if (result.text === null) {
      entries.push(`### ${displayName(relativePath)}\n(skipped: ${result.skipped})`);
      continue;
    }
    remainingBytes -= result.bytes;
    included += 1;
    entries.push([`### ${displayName(relativePath)}`, "```", result.text, "```"].join("\n"));
  }
  const unlisted = untracked.length - Math.min(untracked.length, MAX_UNTRACKED_ENTRIES);
  const summary = [
    `Included the content of ${included} of ${untracked.length} untracked file(s), ${MAX_UNTRACKED_TOTAL_BYTES - remainingBytes} bytes.`,
    "Files marked skipped were not read: symbolic links are not followed, files with more than one hard link are not read, only regular files inside the repository are read, and the reads are capped. Inspect any skipped file yourself if it matters."
  ];
  if (unlisted > 0) {
    summary.push(
      `${unlisted} more untracked file(s) are not listed here (limit ${MAX_UNTRACKED_ENTRIES}); run \`git ls-files --others --exclude-standard\` to list them.`
    );
  }
  return [summary.join("\n"), ...entries].join("\n\n");
}

function collectWorkingTreeContext(cwd, state, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const status = boundList(splitLines(gitChecked(cwd, ["status", "--short", "--untracked-files=all"]).stdout), {
    command: "git status --short --untracked-files=all"
  });
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);

  let parts;
  if (includeDiff) {
    const stagedDiff = gitChecked(cwd, ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"]).stdout;
    const unstagedDiff = gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff"]).stdout;
    const untrackedBody = formatUntrackedFiles(cwd, state.untracked);
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", stagedDiff),
      formatSection("Unstaged Diff", unstagedDiff),
      formatSection("Untracked Files", untrackedBody)
    ];
  } else {
    const stagedStat = gitChecked(cwd, ["diff", "--shortstat", "--cached"]).stdout.trim();
    const unstagedStat = gitChecked(cwd, ["diff", "--shortstat"]).stdout.trim();
    const untrackedBody = formatUntrackedFiles(cwd, state.untracked);
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff Stat", stagedStat),
      formatSection("Unstaged Diff Stat", unstagedStat),
      formatSection(
        "Changed Files",
        boundList(changedFiles.map(displayName), {
          command: "git status --short --untracked-files=all"
        })
      ),
      formatSection("Untracked Files", untrackedBody)
    ];
  }

  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    changedFiles
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = splitLines(gitChecked(cwd, ["diff", "--name-only", comparison.commitRange]).stdout);
  const logOutput = boundList(splitLines(gitChecked(cwd, ["log", "--oneline", "--decorate", comparison.commitRange]).stdout), {
    command: `git log --oneline ${comparison.commitRange}`
  });
  const diffStat = boundList(splitLines(gitChecked(cwd, ["diff", "--stat", comparison.commitRange]).stdout), {
    command: `git diff --stat ${comparison.commitRange}`,
    keepLast: true
  });

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: includeDiff
      ? [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection(
            "Branch Diff",
            gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange]).stdout
          )
        ].join("\n")
      : [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection(
            "Changed Files",
            boundList(changedFiles, { command: `git diff --name-only ${comparison.commitRange}` })
          )
        ].join("\n"),
    changedFiles,
    comparison
  };
}

function buildAdversarialCollectionGuidance(options = {}) {
  if (options.includeDiff !== false) {
    return "Use the repository context below as primary evidence.";
  }

  return "The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.";
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  let details;
  let includeDiff;
  let diffBytes;

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    diffBytes = measureCombinedGitOutputBytes(
      repoRoot,
      [
        ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"],
        ["diff", "--binary", "--no-ext-diff", "--submodule=diff"]
      ],
      maxInlineDiffBytes
    );
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, { includeDiff });
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef);
    const fileCount = gitChecked(repoRoot, ["diff", "--name-only", comparison.commitRange]).stdout.trim().split("\n").filter(Boolean).length;
    diffBytes = measureGitOutputBytes(
      repoRoot,
      ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange],
      maxInlineDiffBytes
    );
    includeDiff = options.includeDiff ?? (fileCount <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectBranchContext(repoRoot, target.baseRef, { includeDiff, comparison });
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    inputMode: includeDiff ? "inline-diff" : "self-collect",
    collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff }),
    ...details
  };
}
