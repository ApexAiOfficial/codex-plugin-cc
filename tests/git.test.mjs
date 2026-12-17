// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.

import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.claude\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext skips broken untracked symlinks instead of crashing", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link/);
  assert.match(context.content, /### broken-link\n\(skipped: symbolic link, not followed\)/);
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 128 });

  assert.equal(context.fileCount, 1);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(context.diffBytes > 128);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

// Upstream #828: untracked files are read on the host before Codex's sandbox applies, so a link
// must never pull a file from outside the repository into the review prompt.
function makeRepoWithOutsideSentinel() {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const outside = makeTempDir();
  fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE_SENTINEL_828\n");
  return { cwd, outside };
}

function untrackedSection(content) {
  const start = content.indexOf("## Untracked Files");
  assert.notEqual(start, -1, "the context has an untracked files section");
  return content.slice(start);
}

/** Runs fn with fs.lstatSync wrapped so that, right after the check of `relativePath`, swap() runs. */
function withSwapAfterCheck(cwd, relativePath, swap, fn) {
  const target = fs.realpathSync(path.join(cwd, relativePath));
  const original = fs.lstatSync;
  let swapped = false;
  fs.lstatSync = function patchedLstat(file, ...rest) {
    const result = original.call(this, file, ...rest);
    if (!swapped && typeof file === "string" && path.resolve(file) === path.resolve(path.join(cwd, relativePath))) {
      swapped = true;
      swap(target);
    }
    return result;
  };
  try {
    return fn();
  } finally {
    fs.lstatSync = original;
    assert.equal(swapped, true, "the swap ran");
  }
}

test("untracked symlinks to files outside the repository are never read (upstream #828)", { skip: process.platform === "win32" }, () => {
  const { cwd, outside } = makeRepoWithOutsideSentinel();
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(cwd, "leak.txt"));
  fs.symlinkSync(outside, path.join(cwd, "leak-dir"));
  fs.symlinkSync("app.js", path.join(cwd, "inside-link.js"));

  for (const options of [{}, { includeDiff: false }]) {
    const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), options);
    assert.doesNotMatch(context.content, /OUTSIDE_SENTINEL_828/);
    assert.match(context.content, /### leak\.txt\n\(skipped: symbolic link, not followed\)/);
    assert.match(context.content, /### leak-dir\n\(skipped: symbolic link, not followed\)/);
    assert.match(context.content, /### inside-link\.js\n\(skipped: symbolic link, not followed\)/);
  }
});

test("a file swapped for an outside link between the check and the read is not followed (upstream #828)", { skip: process.platform === "win32" }, () => {
  const { cwd, outside } = makeRepoWithOutsideSentinel();
  fs.writeFileSync(path.join(cwd, "swap.txt"), "harmless\n");

  const context = withSwapAfterCheck(cwd, "swap.txt", (file) => {
    fs.rmSync(file);
    fs.symlinkSync(path.join(outside, "secret.txt"), file);
  }, () => collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" })));

  assert.doesNotMatch(context.content, /OUTSIDE_SENTINEL_828/);
  assert.doesNotMatch(context.content, /harmless/);
  assert.match(context.content, /### swap\.txt\n\(skipped: changed while being read, not followed\)/);
});

test("a parent directory swapped for an outside link between the check and the read is not followed (upstream #828)", { skip: process.platform === "win32" }, () => {
  const { cwd, outside } = makeRepoWithOutsideSentinel();
  fs.mkdirSync(path.join(cwd, "sub"));
  fs.writeFileSync(path.join(cwd, "sub", "secret.txt"), "harmless\n");

  const context = withSwapAfterCheck(cwd, "sub/secret.txt", () => {
    fs.renameSync(path.join(cwd, "sub"), path.join(cwd, "sub-moved"));
    fs.symlinkSync(outside, path.join(cwd, "sub"));
  }, () => collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" })));

  assert.doesNotMatch(context.content, /OUTSIDE_SENTINEL_828/);
  assert.match(context.content, /### sub\/secret\.txt\n\(skipped: (outside the repository|changed while being read, not followed)\)/);
});

test("a file swapped for a FIFO between the check and the read is skipped without blocking (upstream #828)", { skip: process.platform === "win32" }, () => {
  const { cwd } = makeRepoWithOutsideSentinel();
  fs.writeFileSync(path.join(cwd, "pipe.txt"), "harmless\n");

  const context = withSwapAfterCheck(cwd, "pipe.txt", (file) => {
    fs.rmSync(file);
    run("mkfifo", [file]);
  }, () => collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" })));

  assert.match(context.content, /### pipe\.txt\n\(skipped: changed while being read, not followed\)/);
});

test("untracked file reads stay within a total byte budget and name every file left out (upstream #69, #405)", () => {
  const { cwd } = makeRepoWithOutsideSentinel();
  const line = "x".repeat(99) + "\n";
  for (let index = 0; index < 300; index += 1) {
    fs.writeFileSync(path.join(cwd, `file-${String(index).padStart(3, "0")}.txt`), line.repeat(10));
  }

  for (const options of [{}, { includeDiff: false }]) {
    const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), options);
    const section = untrackedSection(context.content);
    const included = (section.match(/^```$/gm) ?? []).length / 2;
    const skippedForBudget = (section.match(/\(skipped: not read: the 131072 byte budget for untracked files is used up\)/g) ?? []).length;
    const listed = (section.match(/^### file-\d{3}\.txt$/gm) ?? []).length;

    assert.equal(included, 131, "131 files of 1000 bytes fit in the 128 KiB budget");
    assert.equal(listed, 200, "at most 200 files are listed");
    assert.equal(skippedForBudget, 200 - 131);
    assert.match(section, /Included the content of 131 of 300 untracked file\(s\), 131000 bytes\./);
    assert.match(
      section,
      /100 more untracked file\(s\) are not listed here \(limit 200\); run `git ls-files --others --exclude-standard` to list them\./
    );
    assert.ok(section.length < 128 * 1024 + 32 * 1024, `the section stays bounded (${section.length} bytes)`);
  }
});

test("untracked files with quoted or unusual names are read by their real name", { skip: process.platform === "win32" }, () => {
  const { cwd } = makeRepoWithOutsideSentinel();
  fs.writeFileSync(path.join(cwd, "café ✓.txt"), "UNICODE_NAME_MARKER\n");
  fs.writeFileSync(path.join(cwd, "new\nline.txt"), "NEWLINE_NAME_MARKER\n");

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }));

  assert.match(context.content, /### café ✓\.txt\n```\nUNICODE_NAME_MARKER\n```/);
  // A name with a newline is shown quoted, so it cannot start a heading of its own.
  assert.match(context.content, /### "new\\nline\.txt"\n```\nNEWLINE_NAME_MARKER\n```/);
  assert.doesNotMatch(context.content, /^line\.txt$/m);
  assert.doesNotMatch(context.content, /skipped: missing or unreadable/);
});

test("untracked names that only start with two dots are inside the repository", () => {
  const { cwd } = makeRepoWithOutsideSentinel();
  fs.writeFileSync(path.join(cwd, "..env"), "DOT_DOT_NAME_MARKER\n");
  fs.mkdirSync(path.join(cwd, "..cache"));
  fs.writeFileSync(path.join(cwd, "..cache", "data.txt"), "DOT_DOT_DIR_MARKER\n");

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }));

  assert.match(context.content, /### \.\.env\n```\nDOT_DOT_NAME_MARKER\n```/);
  assert.match(context.content, /### \.\.cache\/data\.txt\n```\nDOT_DOT_DIR_MARKER\n```/);
  assert.doesNotMatch(context.content, /outside the repository/);
});

// Follow-up to upstream #828: a hard link is another name for the same file, and the other name may be
// outside the repository, so an untracked file with more than one link is not read.
test("untracked hard links to files outside the repository are never read", () => {
  const { cwd, outside } = makeRepoWithOutsideSentinel();
  fs.linkSync(path.join(outside, "secret.txt"), path.join(cwd, "linked.txt"));
  fs.writeFileSync(path.join(cwd, "plain.txt"), "PLAIN_MARKER\n");

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), { includeDiff: true });

  assert.doesNotMatch(context.content, /OUTSIDE_SENTINEL_828/);
  assert.match(context.content, /### linked\.txt\n\(skipped: hard link \(2 names for one file\), not read\)/);
  assert.match(context.content, /### plain\.txt\n```\nPLAIN_MARKER\n```/);
});

test("a hard link made between the check and the read is not read", () => {
  const { cwd, outside } = makeRepoWithOutsideSentinel();
  fs.writeFileSync(path.join(cwd, "late.txt"), "LATE_LINK_MARKER\n");

  const context = withSwapAfterCheck(cwd, "late.txt", (file) => {
    fs.linkSync(file, path.join(outside, "second-name.txt"));
  }, () => collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), { includeDiff: true }));

  assert.doesNotMatch(context.content, /LATE_LINK_MARKER/);
  assert.match(context.content, /### late\.txt\n\(skipped: hard link \(2 names for one file\), not read\)/);
});

function section(content, title) {
  const start = content.indexOf(`## ${title}\n`);
  assert.notEqual(start, -1, `the context has a ${title} section`);
  const end = content.indexOf("\n## ", start + 1);
  return content.slice(start, end === -1 ? undefined : end);
}

function bulletCount(text, pattern) {
  return text.split("\n").filter((line) => pattern.test(line)).length;
}

test("status and changed-file lists in a working tree review are capped and say what was left out", () => {
  const { cwd } = makeRepoWithOutsideSentinel();
  for (let index = 0; index < 300; index += 1) {
    fs.writeFileSync(path.join(cwd, `file-${String(index).padStart(3, "0")}.txt`), "x\n");
  }

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), { includeDiff: false });
  const status = section(context.content, "Git Status");
  const changed = section(context.content, "Changed Files");

  assert.equal(bulletCount(status, /^\?\? file-\d{3}\.txt$/), 200);
  assert.match(
    status,
    /\(100 more line\(s\) not shown; this list is capped at 200 lines and 32768 bytes\. Run `git status --short --untracked-files=all` to see all of it\.\)/
  );
  assert.equal(bulletCount(changed, /^file-\d{3}\.txt$/), 200);
  assert.match(changed, /\(100 more line\(s\) not shown;/);
  assert.equal(context.fileCount, 300, "the counts still cover every file");
  assert.match(context.summary, /300 untracked file\(s\)/);
});

test("long names are capped by bytes as well as by lines", () => {
  const { cwd } = makeRepoWithOutsideSentinel();
  const longPart = "n".repeat(200);
  for (let index = 0; index < 190; index += 1) {
    fs.writeFileSync(path.join(cwd, `${longPart}-${String(index).padStart(3, "0")}.txt`), "x\n");
  }

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), { includeDiff: false });
  const changed = section(context.content, "Changed Files");
  const listed = bulletCount(changed, /^n{200}-\d{3}\.txt$/);

  assert.ok(listed < 190, `fewer than all 190 names fit in 32 KiB (${listed} listed)`);
  assert.ok(Buffer.byteLength(changed, "utf8") < 32 * 1024 + 512, "the section stays within its byte cap");
  assert.match(changed, new RegExp(`\\(${190 - listed} more line\\(s\\) not shown;`));
});

test("commit log, diff stat and changed files in a branch review are capped, keeping the diff stat totals", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  // 250 commits, each adding one file, written in one fast-import run so the test stays quick.
  const stream = [];
  for (let index = 0; index < 250; index += 1) {
    const name = `f-${String(index).padStart(3, "0")}.txt`;
    const message = `add ${name}`;
    stream.push(
      "commit refs/heads/feature",
      "committer Codex Plugin Tests <tests@example.com> 1700000000 +0000",
      `data ${Buffer.byteLength(message)}`,
      message,
      index === 0 ? "from refs/heads/main^0" : null,
      `M 100644 inline ${name}`,
      "data 2",
      "x",
      ""
    );
  }
  const imported = run("git", ["fast-import", "--quiet"], { cwd, input: stream.filter((line) => line !== null).join("\n") + "\n" });
  assert.equal(imported.status, 0, imported.stderr);
  run("git", ["checkout", "-q", "feature"], { cwd });

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "main" }), { includeDiff: false });
  const log = section(context.content, "Commit Log");
  const stat = section(context.content, "Diff Stat");
  const changed = section(context.content, "Changed Files");

  assert.equal(bulletCount(log, /add f-\d{3}\.txt$/), 200);
  assert.match(log, /\(50 more line\(s\) not shown; .* Run `git log --oneline [0-9a-f]{40}\.\.HEAD` to see all of it\.\)/);
  assert.equal(bulletCount(stat, /^ ?f-\d{3}\.txt \| 1 \+$/), 200);
  assert.match(stat, /250 files changed, 250 insertions\(\+\)\n\(50 more line\(s\) not shown;/);
  assert.equal(bulletCount(changed, /^f-\d{3}\.txt$/), 200);
  assert.match(changed, /\(50 more line\(s\) not shown; .* Run `git diff --name-only [0-9a-f]{40}\.\.HEAD` to see all of it\.\)/);
  assert.equal(context.fileCount, 250);
});
