import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { discoverTestFiles } from "../scripts/lib/test-discovery.js";

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("discoverTestFiles includes untracked tests, respects gitignore, filters subdirs and supports includeUntracked: false", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-discover-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "test", "knowledge-v2"), { recursive: true });
  mkdirSync(join(root, "test", "dir-shaped.test.js"), { recursive: true });
  mkdirSync(join(root, "packages", "dsh-mail", "test"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "test/ignored*.test.js\n");
  writeFileSync(join(root, "test", "tracked.test.js"), "// tracked\n");
  writeFileSync(join(root, "test", "deleted.test.js"), "// to be deleted from working tree\n");
  writeFileSync(join(root, "packages", "dsh-mail", "test", "tracked.test.mjs"), "// tracked plugin\n");

  git(root, "init");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  git(root, "add", ".gitignore", "test/tracked.test.js", "test/deleted.test.js", "packages/dsh-mail/test/tracked.test.mjs");
  git(root, "commit", "-m", "initial");

  // Add untracked valid tests (not staged or committed), ignored test, nested test, and remove a tracked file.
  writeFileSync(join(root, "test", "untracked-new.test.js"), "// untracked\n");
  writeFileSync(join(root, "packages", "dsh-mail", "test", "untracked-plugin.test.mjs"), "// untracked plugin\n");
  writeFileSync(join(root, "test", "ignored-tmp.test.js"), "// ignored by gitignore\n");
  writeFileSync(join(root, "test", "knowledge-v2", "nested.test.js"), "// nested suite runs separately\n");
  unlinkSync(join(root, "test", "deleted.test.js"));

  assert.deepEqual(discoverTestFiles(root).sort(), [
    "packages/dsh-mail/test/tracked.test.mjs",
    "packages/dsh-mail/test/untracked-plugin.test.mjs",
    "test/tracked.test.js",
    "test/untracked-new.test.js",
  ]);

  assert.deepEqual(discoverTestFiles(root, { includeUntracked: false }).sort(), [
    "packages/dsh-mail/test/tracked.test.mjs",
    "test/deleted.test.js",
    "test/tracked.test.js",
  ]);
});

test("discoverTestFiles honors gitignore even when zero tracked/valid tests remain and deduplicates unmerged conflicts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-discover-edge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "test/ignored*.test.js\n");
  writeFileSync(join(root, "test", "only.test.js"), "// base\n");
  git(root, "init");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  git(root, "add", ".gitignore", "test/only.test.js");
  git(root, "commit", "-m", "base");

  // Simulate unmerged conflict (stages 1 & 2) for test/only.test.js; git ls-files emits duplicates.
  const blob1 = git(root, "hash-object", "-w", "test/only.test.js").trim();
  writeFileSync(join(root, "test", "only.test.js"), "// ours\n");
  const blob2 = git(root, "hash-object", "-w", "test/only.test.js").trim();
  git(root, "update-index", "--force-remove", "test/only.test.js");
  execFileSync("git", ["-c", "commit.gpgsign=false", "update-index", "--index-info"], {
    cwd: root,
    input: `100644 ${blob1} 1\ttest/only.test.js\n100644 ${blob2} 2\ttest/only.test.js\n`,
    encoding: "utf8",
  });
  assert.deepEqual(discoverTestFiles(root), ["test/only.test.js"]);

  // Now delete test/only.test.js and leave only a .gitignore-excluded test file: must return [] (not leak ignored file).
  git(root, "update-index", "--force-remove", "test/only.test.js");
  unlinkSync(join(root, "test", "only.test.js"));
  writeFileSync(join(root, "test", "ignored-only.test.js"), "// must stay ignored\n");
  assert.deepEqual(discoverTestFiles(root), []);
});

test("discoverTestFiles normalizes backslash and trailing-slash keys and falls back when directory is not a git repo", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-discover-nongit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "test", "nested"), { recursive: true });
  mkdirSync(join(root, "packages", "dsh-mail", "test"), { recursive: true });
  writeFileSync(join(root, "test", "a.test.js"), "// a\n");
  writeFileSync(join(root, "test", "nested", "b.test.js"), "// nested\n");
  writeFileSync(join(root, "packages", "dsh-mail", "test", "c.test.mjs"), "// c\n");

  const customDirs = new Map([
    ["test/", ".test.js"],
    ["packages\\dsh-mail\\test\\", ".test.mjs"],
  ]);
  assert.deepEqual(discoverTestFiles(root, { testDirectories: customDirs }).sort(), [
    "packages/dsh-mail/test/c.test.mjs",
    "test/a.test.js",
  ]);
});
