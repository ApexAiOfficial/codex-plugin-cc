import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Apache-2.0 4(b): every upstream file this fork modified carries a notice saying
// so. Code files open with HEADER; both NOTICE files list every modified file.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_PREFIX = "plugins/codex/";
const HEADER =
  "// Modified by ApexAiOfficial from the original in openai/codex-plugin-cc (Apache-2.0). See NOTICE.";
const CODE_FILE = /\.(mjs|js|ts)$/;
const SKIPPED_DIRS = new Set([".git", "node_modules", ".generated"]);

function listedFiles(noticeRelativePath, heading) {
  const lines = fs.readFileSync(path.join(ROOT, noticeRelativePath), "utf8").split("\n");
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `${noticeRelativePath} has no "${heading}" list`);
  const files = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("  ")) {
      break;
    }
    files.push(line.trim());
  }
  assert.ok(files.length > 0, `${noticeRelativePath}'s "${heading}" list is empty`);
  return files;
}

function opensWithHeader(relativePath) {
  const lines = fs.readFileSync(path.join(ROOT, relativePath), "utf8").split("\n");
  const first = lines[0].startsWith("#!") ? lines[1] : lines[0];
  return first === HEADER;
}

function codeFiles(dir = ROOT) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...codeFiles(full));
    } else if (entry.isFile() && CODE_FILE.test(entry.name)) {
      found.push(path.relative(ROOT, full).split(path.sep).join("/"));
    }
  }
  return found;
}

const rootList = () => listedFiles("NOTICE", "Modified upstream files (paths from the repository root):");

test("NOTICE lists existing files, and each listed code file opens with the change notice", () => {
  for (const relativePath of rootList()) {
    assert.ok(fs.existsSync(path.join(ROOT, relativePath)), `NOTICE lists missing file ${relativePath}`);
    if (CODE_FILE.test(relativePath)) {
      assert.ok(opensWithHeader(relativePath), `${relativePath} is listed in NOTICE but lacks the change notice`);
    }
  }
});

test("the plugin's NOTICE lists the same plugin files as the repository's NOTICE", () => {
  const fromRoot = rootList()
    .filter((relativePath) => relativePath.startsWith(PLUGIN_PREFIX))
    .map((relativePath) => relativePath.slice(PLUGIN_PREFIX.length));
  const fromPlugin = listedFiles(`${PLUGIN_PREFIX}NOTICE`, "Modified upstream files in this plugin directory:");
  assert.deepEqual([...fromPlugin].sort(), [...fromRoot].sort());
});

test("every code file that opens with the change notice is listed in NOTICE", () => {
  const listed = new Set(rootList());
  const unlisted = codeFiles().filter((relativePath) => opensWithHeader(relativePath) && !listed.has(relativePath));
  assert.deepEqual(unlisted, []);
});

// The lists themselves can only be checked against upstream's own commit, which a shallow CI
// checkout does not have: run the suite in a full clone before a release.
const UPSTREAM_COMMIT = "db52e28f4d9ded852ab3942cea316258ae4ef346";
const git = (...args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8", windowsHide: true });
const hasUpstream = git("cat-file", "-e", `${UPSTREAM_COMMIT}^{commit}`).status === 0;

test("every modified upstream file is listed in NOTICE", { skip: hasUpstream ? false : "upstream's commit is not in this clone" }, () => {
  const diff = git("diff", "--name-only", "--diff-filter=MT", "--no-renames", UPSTREAM_COMMIT, "--");
  assert.equal(diff.status, 0, diff.stderr);
  const listed = new Set(rootList());
  // The notices are where the modification is declared; they do not list themselves.
  const unlisted = diff.stdout.split("\n").filter((file) => file && file !== "NOTICE" && file !== "plugins/codex/NOTICE" && !listed.has(file));
  assert.deepEqual(unlisted, []);
});
