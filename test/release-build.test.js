import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import {
  COMMON_USER_BUNDLE_FILES,
  PLATFORM_USER_BUNDLE_FILES,
  assertBundledHostVersion,
  assertNoMacMetadataInTar,
  npmPackageName,
  sharedManifestFiles,
  stagePlatformUserBundle,
  tarEntries,
  tarEntryNames,
} from "../scripts/build-release.js";
import { computeBuildIdentity } from "../src/release/build-identity.js";

const root = resolve(import.meta.dirname, "..");

function tarHeader(name, size, { mode = 0o644, type = "0", prefix = "" } = {}) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write(type, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) header.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/** 手工构造 tar.gz，用于在任意平台上稳定复现归档内容。 */
function makeTarGz(entries) {
  const blocks = [];
  for (const { name, content = "", mode = 0o644, type = "0", prefix = "" } of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    blocks.push(tarHeader(name, data.length, { mode, type, prefix }));
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    blocks.push(padded);
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function withTar(entries, run) {
  const dir = mkdtempSync(join(tmpdir(), "zymail-tar-"));
  try {
    const archive = join(dir, "bundle.tar.gz");
    writeFileSync(archive, makeTarGz(entries));
    return run(archive);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("parses npm pack JSON after lifecycle output on stdout", () => {
  const output = [
    "\u001b[36mvite v8.2.1 building client environment for production...\u001b[39m",
    "✓ built in 244ms",
    JSON.stringify([{
      filename: "zymail-1.6.0.tgz",
      files: [{ path: "package.json" }],
    }], null, 2),
  ].join("\n");

  assert.equal(npmPackageName(output), "zymail-1.6.0.tgz");
});

test("parses the object-shaped npm pack JSON emitted by npm 12", () => {
  const output = JSON.stringify({
    zymail: {
      id: "zymail@1.15.6",
      filename: "zymail-1.15.6.tgz",
      files: [{ path: "package.json" }, { path: "bin/zy-mail.js" }],
    },
  }, null, 2);

  assert.equal(npmPackageName(output), "zymail-1.15.6.tgz");
});

test("reports no filename when npm pack printed no usable payload", () => {
  assert.throws(() => npmPackageName("npm error code EUSAGE\n"), /npm pack returned no filename/);
});

test("tarEntryNames reads every entry, including macOS AppleDouble files", () => {
  withTar([
    { name: "./", content: "" },
    { name: "./bin/zy-mail.js", content: "#!/usr/bin/env node\n" },
    { name: "./._bin", content: "\0\0" },
  ], (archive) => {
    const names = tarEntryNames(archive);
    assert.deepEqual(names, ["./", "./bin/zy-mail.js", "./._bin"]);
  });
});

test("assertNoMacMetadataInTar fails closed on AppleDouble entries even though tar -t hides them", () => {
  withTar([
    { name: "./bin/zy-mail.js", content: "x" },
    { name: "./._bin/zy-mail.js", content: "x" },
  ], (archive) => {
    assert.throws(() => assertNoMacMetadataInTar(archive, "source bundle"), /RELEASE_BUILD_FAILED: source bundle contains 1 macOS metadata entries/);
  });
});

test("assertNoMacMetadataInTar fails closed on stray .DS_Store entries", () => {
  withTar([
    { name: "./webui/.DS_Store", content: "x" },
  ], (archive) => {
    assert.throws(() => assertNoMacMetadataInTar(archive, "macos-linux bundle"), /contains 1 macOS metadata entries/);
  });
});

test("assertNoMacMetadataInTar accepts a clean archive", () => {
  withTar([
    { name: "./", content: "" },
    { name: "./package.json", content: "{}\n" },
    { name: "./bin/zy-mail.js", content: "x" },
  ], (archive) => {
    assert.doesNotThrow(() => assertNoMacMetadataInTar(archive, "macos-linux bundle"));
  });
});

test("build release tar steps disable macOS AppleDouble metadata", () => {
  const source = readFileSync(resolve(root, "scripts/build-release.js"), "utf8");
  assert.match(source, /COPYFILE_DISABLE:\s*"1"/);
  const created = source.match(/"-czf"/g) || [];
  const guarded = source.match(/"-czf"[\s\S]*?env:\s*TAR_ENV_NO_MAC_METADATA/g) || [];
  assert.equal(created.length, 2);
  assert.equal(guarded.length, 2);
  assert.equal((source.match(/assertNoMacMetadataInTar\(/g) || []).length >= 2, true);
});

test("the npm package must carry a host bundle locked to the product version", () => {
  const workDir = mkdtempSync(join(tmpdir(), "zymail-bundle-version-"));
  const manifestPath = join(workDir, "package", "packages", "dsh-mail", "package.json");
  const write = (manifest) => {
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify(manifest));
  };
  try {
    write({ name: "dsh-coremail", version: "1.18.14", dependencies: { zymail: "1.18.14" } });
    assert.throws(() => assertBundledHostVersion(workDir, "1.18.15"), /RELEASE_BUNDLE_VERSION_MISMATCH/u);

    write({ name: "dsh-coremail", version: "1.18.15", dependencies: { zymail: "1.18.15" } });
    assert.equal(assertBundledHostVersion(workDir, "1.18.15"), "1.18.15");

    // 版本号对了、依赖没跟上，宿主同样会拒绝加载。
    write({ name: "dsh-coremail", version: "1.18.15", dependencies: { zymail: "1.18.14" } });
    assert.throws(() => assertBundledHostVersion(workDir, "1.18.15"), /RELEASE_BUNDLE_VERSION_MISMATCH/u);

    // 对外包名必须是 dsh-coremail；旧名或错名制品在构建期拒绝。
    write({ name: "dsh-mail", version: "1.18.15", dependencies: { zymail: "1.18.15" } });
    assert.throws(() => assertBundledHostVersion(workDir, "1.18.15"), /RELEASE_BUNDLE_NAME_MISMATCH/u);

    rmSync(dirname(manifestPath), { recursive: true, force: true });
    assert.throws(() => assertBundledHostVersion(workDir, "1.18.15"), /RELEASE_BUNDLE_MISSING/u);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("common and platform user bundle file lists are disjoint and assign launchers accurately", () => {
  const common = new Set(COMMON_USER_BUNDLE_FILES);
  const unix = new Set(PLATFORM_USER_BUNDLE_FILES["macos-linux"]);
  const windows = new Set(PLATFORM_USER_BUNDLE_FILES.windows);

  assert.equal(unix.has("install.sh"), true);
  assert.equal(unix.has("一键安装或更新.command"), false);
  assert.equal(unix.has("config/com.zymail.webui.plist"), false);
  assert.equal(windows.has("config/com.zymail.webui.plist"), false);
  assert.equal(windows.has("setup.ps1"), true);
  assert.equal(windows.has("一键安装或更新.bat"), false);
  assert.equal(windows.has("scripts/setup.ps1"), true);
  assert.equal(windows.has("scripts/windows-runtime-smoke.js"), true);
  assert.equal(common.has("scripts/prepare-webui.js"), false);

  for (const file of unix) {
    assert.equal(common.has(file), false, `common list must not contain unix-only ${file}`);
    assert.equal(windows.has(file), false, `windows list must not contain unix-only ${file}`);
  }
  for (const file of windows) {
    assert.equal(common.has(file), false, `common list must not contain windows-only ${file}`);
  }
});

test("sharedManifestFiles keeps identical common entries and excludes platform or divergent entries", () => {
  const sharedA = { path: "README.md", bytes: 10, sha256: "a".repeat(64) };
  const sharedB = { path: "skill/SKILL.md", bytes: 20, sha256: "b".repeat(64) };
  const unixOnly = { path: "install.sh", bytes: 30, sha256: "c".repeat(64) };
  const windowsOnly = { path: "setup.ps1", bytes: 40, sha256: "d".repeat(64) };
  const unixBuildInfo = { path: "build-info.json", bytes: 50, sha256: "e".repeat(64) };
  const windowsBuildInfo = { path: "build-info.json", bytes: 53, sha256: "f".repeat(64) };

  const shared = sharedManifestFiles([
    [sharedA, unixBuildInfo, unixOnly, sharedB],
    [sharedA, windowsBuildInfo, windowsOnly, sharedB],
  ]);

  assert.deepEqual(shared, [sharedA, sharedB]);
  assert.deepEqual(sharedManifestFiles([]), []);
});

test("tarEntries parses octal modes, UTF-8 PAX overrides, USTAR prefix, and GNU LongLink paths", () => {
  const paxPathRecord = (value) => {
    const body = `path=${value}\n`;
    let len = Buffer.byteLength(body) + 2;
    while (true) {
      const record = `${len} ${body}`;
      const actual = Buffer.byteLength(record);
      if (actual === len) return record;
      len = actual;
    }
  };
  withTar([
    { name: "./install.sh", content: "#!/bin/sh\n", mode: 0o755 },
    { name: "./PaxHeader/truncated", type: "x", content: paxPathRecord("./一键安装或更新.command") },
    { name: "./truncated", content: "#!/bin/bash\n", mode: 0o755 },
    { name: "file.js", prefix: "package/src", content: "export default 1;\n", mode: 0o644 },
    { name: "././@LongLink", type: "L", content: "./very/long/gnu/path/一键安装或更新.txt\0" },
    { name: "./very/long/gnu/path/", content: "long-body\n", mode: 0o644 },
  ], (archive) => {
    const regular = tarEntries(archive).filter((entry) => entry.type === "0");
    assert.deepEqual(
      regular.map((entry) => ({ name: entry.name, mode: entry.mode, text: entry.body.toString("utf8") })),
      [
        { name: "./install.sh", mode: 0o755, text: "#!/bin/sh\n" },
        { name: "./一键安装或更新.command", mode: 0o755, text: "#!/bin/bash\n" },
        { name: "package/src/file.js", mode: 0o644, text: "export default 1;\n" },
        { name: "./very/long/gnu/path/一键安装或更新.txt", mode: 0o644, text: "long-body\n" },
      ],
    );
  });
});

test("stagePlatformUserBundle fails fast on missing platform files in a custom sourceRoot", () => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-stage-platform-"));
  const commonRoot = join(dir, "common");
  const sourceRoot = join(dir, "empty-source");
  const destinationRoot = join(dir, "dest");
  mkdirSync(commonRoot, { recursive: true });
  mkdirSync(sourceRoot, { recursive: true });
  try {
    assert.throws(
      () => stagePlatformUserBundle({
        platform: "windows",
        commonRoot,
        destinationRoot,
        identity: { schema_version: 2, product: "zy-mail", version: "1.18.23" },
        version: "1.18.23",
        sourceRoot,
      }),
      /RELEASE_BUILD_FAILED: missing windows bundle file: setup\.ps1/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows platform staging binds both signed setup scripts before writing its manifest", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-signed-platform-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commonRoot = join(dir, "common");
  mkdirSync(commonRoot);
  for (const item of ["package.json", "skill", "contracts"]) cpSync(join(root, item), join(commonRoot, item), { recursive: true });
  const { version } = JSON.parse(readFileSync(join(commonRoot, "package.json"), "utf8"));
  const destinationRoot = join(dir, "signed");
  const identity = computeBuildIdentity({ version, buildKind: "windows", sourceRevision: "a".repeat(40) });
  const options = { platform: "windows", commonRoot, destinationRoot, version, identity };
  const signed = [];
  const signature = "\n# SIG # Begin signature block\n# Zml4dHVyZQ==\n# SIG # End signature block\n";
  const manifest = stagePlatformUserBundle({ ...options, signWindowsScript: (file) => {
    assert.equal(existsSync(join(destinationRoot, "release-manifest.json")), false);
    signed.push(file);
    appendFileSync(file, signature);
  } });
  assert.deepEqual(signed, [join(destinationRoot, "setup.ps1"), join(destinationRoot, "scripts", "setup.ps1")]);
  for (const path of ["setup.ps1", "scripts/setup.ps1"]) {
    const bytes = readFileSync(join(destinationRoot, path));
    assert.ok(bytes.toString("utf8").endsWith(signature));
    assert.deepEqual(manifest.files.find((file) => file.path === path), {
      path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  assert.throws(() => stagePlatformUserBundle({ ...options, destinationRoot: join(dir, "unsafe"),
    signWindowsScript: (file) => writeFileSync(file, "Write-Output 'changed'\n" + signature),
  }), /WINDOWS_SCRIPT_SIGNING_FAILED/u);
});
