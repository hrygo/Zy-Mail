import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyRelease } from "../scripts/verify-release.js";

test("clean-worktree delegation imports the fixed source and preserves the verification context", async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "release source # % "));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const distDir = join(fixture, "dist # %");
  const fakeTmp = join(fixture, "temporary # %");
  const decoy = join(fixture, "unrelated cwd");
  for (const dir of [distDir, fakeTmp, join(decoy, "scripts")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(decoy, "package.json"), '{"type":"module"}');
  writeFileSync(join(decoy, "scripts", "verify-release.js"), 'export async function verifyRelease() { return { origin: "wrong-cwd" }; }');

  const version = "1.2.3";
  const artifacts = [`zymail-${version}.tgz`, `zymail-${version}-macos-linux.tar.gz`,
    `zymail-${version}-windows.zip`, `zymail-${version}-source.tar.gz`];
  for (const name of [...artifacts, "SHA256SUMS"]) writeFileSync(join(distDir, name), "");
  const sourceRevision = "a".repeat(40);
  writeFileSync(join(distDir, "release-manifest.json"), JSON.stringify({ schema_version: 2,
    name: "zymail", version, artifacts: artifacts.map((file) => ({ file })),
    build: { build_id: "invalid", source_revision: sourceRevision, schema_max: "",
      schema_fingerprint: "", schema_target: null, upgrade: null } }));

  const originalSpawn = childProcess.spawnSync;
  const originalTmp = process.env.TMPDIR;
  let worktree, modulePath, launched, removed = false;
  process.env.TMPDIR = fakeTmp;
  childProcess.spawnSync = (command, args, options) => {
    if (command === "git" && args[0] === "cat-file") {
      assert.deepEqual(args, ["cat-file", "-e", `${sourceRevision}^{commit}`]);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (command === "git" && args[0] === "rev-parse") return { status: 0, stdout: "b".repeat(40), stderr: "" };
    if (command === "git" && args[0] === "status") return { status: 0, stdout: "", stderr: "" };
    if (command === "git" && args[0] === "worktree" && args[1] === "add") {
      assert.deepEqual(args.slice(0, 3), ["worktree", "add", "--detach"]);
      assert.equal(args[4], sourceRevision);
      worktree = args[3];
      mkdirSync(join(worktree, "scripts"), { recursive: true });
      writeFileSync(join(worktree, "package.json"), '{"type":"module"}');
      modulePath = join(worktree, "scripts", "verify-release.js");
      writeFileSync(modulePath, `export async function verifyRelease({ distDir }) {
        return { origin: "pinned", moduleUrl: import.meta.url, distDir,
          clean: process.env.ZYMAIL_VERIFY_CLEAN_WORKTREE };
      }`);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (command === "git" && args[0] === "worktree" && args[1] === "remove") {
      assert.deepEqual(args, ["worktree", "remove", "--force", worktree]);
      removed = true;
      return { status: 0, stdout: "", stderr: "" };
    }
    if (command === process.execPath && args[0] === "--input-type=module") {
      assert.equal(options.cwd, worktree, "production still starts the verifier in the detached worktree");
      launched = { args, env: options.env, moduleRealpath: realpathSync(modulePath) };
      // A decoy cwd proves the ESM target itself is fixed rather than inferred
      // from the child cwd. Production still supplies worktree as cwd above.
      return originalSpawn(command, args, { ...options, cwd: decoy });
    }
    return originalSpawn(command, args, options);
  };
  syncBuiltinESMExports();
  try {
    const result = await verifyRelease({ distDir });
    assert.equal(result.origin, "pinned");
    assert.equal(fileURLToPath(result.moduleUrl), launched.moduleRealpath);
    assert.equal(result.distDir, resolve(distDir));
    assert.equal(result.clean, "1");
    assert.equal(launched.env.ZYMAIL_VERIFY_DIST_DIR, resolve(distDir));
    assert.ok(launched.args.includes(pathToFileURL(modulePath).href));
    assert.ok(removed);
    assert.equal(existsSync(worktree), false);
  } finally {
    childProcess.spawnSync = originalSpawn;
    syncBuiltinESMExports();
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
  }
});
