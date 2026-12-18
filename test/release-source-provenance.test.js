import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import * as releaseBuilder from "../scripts/build-release.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..");

function git(root, ...args) {
  const result = spawnSync("git", [
    "-c", "user.name=Release Fixture",
    "-c", "user.email=release@example.invalid",
    "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=",
    ...args,
  ], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "zymail-provenance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "entry.js"), "export const value = 1;\n");
  writeFileSync(join(root, ".gitignore"), "dist/\ndata/\nnode_modules/\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture baseline");
  return { root, revision: git(root, "rev-parse", "HEAD") };
}

test("release provenance accepts a clean commit and ignored build outputs", (t) => {
  const { root, revision } = fixture(t);
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "output.txt"), "generated\n");
  assert.equal(releaseBuilder.assertReleaseSource(root, revision), revision);
});

test("release provenance rejects unstaged source edits", (t) => {
  const { root, revision } = fixture(t);
  appendFileSync(join(root, "src", "entry.js"), "// changed after commit\n");
  assert.throws(() => releaseBuilder.assertReleaseSource(root, revision), /RELEASE_SOURCE_DIRTY.*src\/entry\.js/);
});

test("release provenance rejects staged edits even when the worktree matches HEAD", (t) => {
  const { root, revision } = fixture(t);
  appendFileSync(join(root, "src", "entry.js"), "// staged\n");
  git(root, "add", "src/entry.js");
  writeFileSync(join(root, "src", "entry.js"), "export const value = 1;\n");
  assert.throws(() => releaseBuilder.assertReleaseSource(root, revision), /RELEASE_SOURCE_DIRTY/);
});

test("release provenance rejects deleted tracked input", (t) => {
  const { root, revision } = fixture(t);
  rmSync(join(root, "src", "entry.js"));
  assert.throws(() => releaseBuilder.assertReleaseSource(root, revision), /RELEASE_SOURCE_DIRTY/);
});

test("release provenance rejects untracked production input and preserves Unicode paths", (t) => {
  const { root, revision } = fixture(t);
  writeFileSync(join(root, "src", "新增 module.js"), "export const value = 2;\n");
  assert.throws(() => releaseBuilder.assertReleaseSource(root, revision), /RELEASE_SOURCE_DIRTY.*新增 module\.js/);
});

test("release provenance rejects a changed HEAD after source was fixed", (t) => {
  const { root, revision } = fixture(t);
  git(root, "commit", "--allow-empty", "-qm", "later commit");
  assert.throws(() => releaseBuilder.assertReleaseSource(root, revision), /RELEASE_SOURCE_CHANGED/);
});

test("release provenance fails closed without Git metadata", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-no-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => releaseBuilder.assertReleaseSource(root, "a".repeat(40)), /RELEASE_SOURCE_UNAVAILABLE/);
});

test("dirty release build refuses before replacing existing artifacts", { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-dirty-build-"));
  // The fixture clones a git checkout under root; background git housekeeping
  // can briefly hold files open while teardown runs. Retry transient cleanup
  // failures, but still fail honestly if the directory never clears.
  t.after(async () => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        rmSync(root, { recursive: true, force: true });
        return;
      } catch (error) {
        if (error?.code !== "ENOTEMPTY" && error?.code !== "EBUSY") throw error;
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  });
  const checkout = join(root, "checkout");
  git(PROJECT_ROOT, "clone", "--local", "--no-hardlinks", "--no-checkout", PROJECT_ROOT, checkout);
  git(checkout, "checkout", "--detach", git(PROJECT_ROOT, "rev-parse", "HEAD"));
  // Exercise the current builder, while every fixture input is committed.
  // This stays useful before the fix itself has been committed.
  const builderInputs = ["scripts/build-release.js", "src/release/bundle-layout.js"];
  for (const path of builderInputs) copyFileSync(join(PROJECT_ROOT, path), join(checkout, path));
  git(checkout, "add", ...builderInputs);
  git(checkout, "commit", "--allow-empty", "-qm", "current builder fixture");
  symlinkSync(join(PROJECT_ROOT, "node_modules"), join(checkout, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  appendFileSync(join(checkout, "src", "cli", "command-schemas.js"), "\n// uncommitted runtime change\n");
  const outputDir = join(root, "dist");
  mkdirSync(outputDir);
  const existing = join(outputDir, "zymail-0.0.1.tgz");
  writeFileSync(existing, "existing artifact\n");
  const builder = await import(pathToFileURL(join(checkout, "scripts", "build-release.js")).href);
  await assert.rejects(builder.buildRelease({ outputDir, verify: false }), /RELEASE_SOURCE_DIRTY/);
  assert.equal(readFileSync(existing, "utf8"), "existing artifact\n");
});
