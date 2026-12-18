import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, posix } from "node:path";
import test from "node:test";

import {
  candidateCliPaths,
  cleanupCliEntrypoints,
  resolveNpmGlobalPrefix,
} from "../src/install/cli-cleanup.js";

function packageEntry(root, platform = process.platform) {
  const entry = join(root, "node_modules", "zymail", "bin", "zy-mail.js");
  mkdirSync(join(root, "node_modules", "zymail", "bin"), { recursive: true });
  writeFileSync(join(root, "node_modules", "zymail", "package.json"), JSON.stringify({ name: "zymail" }));
  writeFileSync(entry, "#!/usr/bin/env node\n");
  if (platform !== "win32") chmodSync(entry, 0o755);
  return entry;
}

test("candidate CLI paths use the platform delimiter and npm global prefix", () => {
  assert.deepEqual(
    candidateCliPaths({
      platform: "linux",
      pathValue: ["/first/bin", "/second/bin"].join(posix.delimiter),
      npmPrefix: "/npm/global",
    }),
    ["/first/bin/zy-mail", "/second/bin/zy-mail", "/npm/global/bin/zy-mail"],
  );

  assert.deepEqual(
    candidateCliPaths({
      platform: "win32",
      pathValue: "C:\\Tools;D:\\Apps",
      npmPrefix: "C:\\Users\\tester\\AppData\\Roaming\\npm",
    }),
    [
      "C:\\Tools\\zy-mail.cmd",
      "C:\\Tools\\zy-mail.ps1",
      "C:\\Tools\\zy-mail",
      "D:\\Apps\\zy-mail.cmd",
      "D:\\Apps\\zy-mail.ps1",
      "D:\\Apps\\zy-mail",
      "C:\\Users\\tester\\AppData\\Roaming\\npm\\zy-mail.cmd",
      "C:\\Users\\tester\\AppData\\Roaming\\npm\\zy-mail.ps1",
      "C:\\Users\\tester\\AppData\\Roaming\\npm\\zy-mail",
    ],
  );
});

test("npm prefix discovery uses argument arrays and the platform shim", () => {
  const calls = [];
  const nodePath = "C:\\Program Files\\nodejs\\node.exe";
  const npmEntry = "C:\\Tools\\node_modules\\npm\\bin\\npm-cli.js";
  const prefix = resolveNpmGlobalPrefix({
    platform: "win32",
    npmCommand: "npm.cmd",
    env: { Path: "C:\\Tools" },
    nodePath,
    readFileImpl: () => '"%_prog%" "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*',
    existsImpl: (path) => path === "C:\\Tools\\npm.cmd" || path === npmEntry,
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: "C:\\Users\\tester\\AppData\\Roaming\\npm\r\n" };
    },
  });

  assert.equal(prefix, "C:\\Users\\tester\\AppData\\Roaming\\npm");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, nodePath);
  assert.deepEqual(calls[0].args, [npmEntry, "prefix", "-g"]);
  assert.equal(calls[0].options.shell, undefined);
  assert.equal(calls[0].options.windowsVerbatimArguments, undefined);
});

test("cleanup removes only owned old entries and preserves the active wrapper", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-cli-cleanup-"));
  try {
    const oldPackageRoot = join(root, "old");
    const oldEntry = packageEntry(oldPackageRoot);
    const oldLink = join(root, "old-bin", "zy-mail");
    mkdirSync(join(root, "old-bin"), { recursive: true });
    symlinkSync(oldEntry, oldLink);

    const currentPackageRoot = join(root, "current");
    const currentEntry = packageEntry(currentPackageRoot);
    const activeLink = join(root, "active-bin", "zy-mail");
    mkdirSync(join(root, "active-bin"), { recursive: true });
    symlinkSync(currentEntry, activeLink);

    const unrelated = join(root, "other-bin", "zy-mail");
    mkdirSync(join(root, "other-bin"), { recursive: true });
    writeFileSync(unrelated, "#!/bin/sh\necho unrelated\n");
    chmodSync(unrelated, 0o755);

    const result = cleanupCliEntrypoints({
      pathValue: [join(root, "old-bin"), join(root, "active-bin"), join(root, "other-bin")].join(delimiter),
      keepPaths: [activeLink],
    });

    assert.deepEqual(result.removed, [oldLink]);
    assert.equal(lstatSync(activeLink).isSymbolicLink(), true);
    assert.equal(result.retained.some((item) => item.path === activeLink && item.reason === "active_entrypoint"), true);
    assert.equal(readFileSync(unrelated, "utf8"), "#!/bin/sh\necho unrelated\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup preserves a project wrapper outside the current user's trusted directories", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-cli-cleanup-foreign-"));
  try {
    const wrapper = join(root, "foreign", "bin", "zy-mail");
    mkdirSync(join(root, "foreign", "bin"), { recursive: true });
    writeFileSync(wrapper, "#!/bin/sh\nexec node /Users/other/.local/share/zy-mail/current/node_modules/zymail/bin/zy-mail.js\n");
    chmodSync(wrapper, 0o755);

    const result = cleanupCliEntrypoints({
      pathValue: join(root, "foreign", "bin"),
      trustedDirs: [join(root, "current", "bin")],
    });

    assert.deepEqual(result.removed, []);
    assert.equal(result.retained.some((item) => item.reason === "project_wrapper_outside_trusted_dir"), true);
    assert.equal(readFileSync(wrapper, "utf8").includes("/Users/other/.local/share/zy-mail/current"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup recognizes portable Windows npm shims without executing them", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-cli-cleanup-win-"));
  try {
    const binDir = join(root, "npm");
    mkdirSync(binDir, { recursive: true });
    const shim = join(binDir, "zy-mail.cmd");
    writeFileSync(shim, "@echo off\r\nnode_modules\\zymail\\bin\\zy-mail.js %*\r\n");

    const result = cleanupCliEntrypoints({
      platform: "win32",
      pathValue: binDir,
      candidatePaths: [shim],
      keepPaths: [],
    });

    assert.deepEqual(result.removed, [shim]);
    assert.equal(result.errors.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup reports a failed owned removal without deleting unrelated files", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-cli-cleanup-error-"));
  try {
    const entry = packageEntry(join(root, "package"));
    const link = join(root, "bin", "zy-mail");
    mkdirSync(join(root, "bin"), { recursive: true });
    symlinkSync(entry, link);
    const result = cleanupCliEntrypoints({
      pathValue: join(root, "bin"),
      fsOps: {
        lstatSync: (path) => {
          if (path === link) return { isSymbolicLink: () => true };
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
        readlinkSync: () => entry,
        unlinkSync: () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); },
      },
    });

    assert.equal(result.status, "needs_user_action");
    assert.equal(result.errors[0].path, link);
    assert.equal(result.errors[0].code, "EACCES");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
