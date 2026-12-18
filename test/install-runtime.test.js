import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { installPaths } from "../src/install/paths.js";
import { activateVersion, installRuntime, runtimeEntry, runtimeIdentityPath } from "../src/install/runtime.js";
import { createCliWrapperContent, writeCliWrapper } from "../src/install/wrapper.js";

const digest = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "zymail-runtime-"));
  return { home, paths: installPaths({ home, xdgDataHome: join(home, "data"), platform: "linux" }) };
}

test("runtime installation verifies before publishing the version directory", async () => {
  const { home, paths } = fixture();
  const events = [];
  try {
    const packagePath = join(home, "zymail.tgz");
    writeFileSync(packagePath, "package contents");
    const result = await installRuntime({
      version: "1.5.4",
      packagePath,
      paths,
      nodePath: process.execPath,
      installPackage: async ({ stageDir }) => {
        events.push("installed");
        const entry = join(stageDir, "node_modules", "zymail", "bin", "zy-mail.js");
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, "console.log('zy-mail v1.5.4')\n");
      },
      verifyCli: async ({ entryPath }) => {
        events.push("verified");
        return existsSync(entryPath);
      },
    });

    events.push("returned");
    assert.deepEqual(events, ["installed", "verified", "returned"]);
    assert.equal(existsSync(result.versionDir), true);
    assert.equal(existsSync(result.stageDir), false);
    const identity = JSON.parse(readFileSync(runtimeIdentityPath(result.versionDir), "utf8"));
    assert.equal(identity.schema_version, 1);
    assert.equal(identity.version, "1.5.4");
    assert.match(identity.package_sha256, /^sha256:[a-f0-9]{64}$/);
    assert.match(identity.entry_sha256, /^sha256:[a-f0-9]{64}$/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("runtime installation does not publish a failed candidate", async () => {
  const { home, paths } = fixture();
  try {
    await assert.rejects(() => installRuntime({
      version: "1.5.4",
      packagePath: join(home, "zymail.tgz"),
      paths,
      installPackage: async ({ stageDir }) => mkdirSync(stageDir, { recursive: true }),
      verifyCli: async () => false,
    }), /CLI_VERIFY_FAILED/);
    assert.equal(existsSync(join(paths.versionsDir, "1.5.4")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("activation restores the previous target after service failure", async () => {
  const { home, paths } = fixture();
  try {
    const oldDir = join(paths.versionsDir, "1.5.3");
    const nextDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(nextDir, { recursive: true });
    await activateVersion({ paths, versionDir: oldDir, verifyService: async () => true });

    const result = await activateVersion({ paths, versionDir: nextDir, verifyService: async () => false });
    assert.equal(result.ok, false);
    assert.equal(readlinkSync(paths.currentLink), oldDir);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("activation restores the previous target when service verification throws", async () => {
  const { home, paths } = fixture();
  try {
    const oldDir = join(paths.versionsDir, "1.5.3");
    const nextDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(nextDir, { recursive: true });
    await activateVersion({ paths, versionDir: oldDir });

    const result = await activateVersion({
      paths,
      versionDir: nextDir,
      verifyService: async () => { throw new Error("service command failed"); },
    });

    assert.equal(result.ok, false);
    assert.match(result.error.message, /service command failed/);
    assert.equal(readlinkSync(paths.currentLink), oldDir);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("activation rollback restores both current and previous version links", async () => {
  const { home, paths } = fixture();
  try {
    const firstDir = join(paths.versionsDir, "1.5.2");
    const oldDir = join(paths.versionsDir, "1.5.3");
    const nextDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(firstDir, { recursive: true });
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(nextDir, { recursive: true });

    await activateVersion({ paths, versionDir: firstDir, verifyService: async () => true });
    await activateVersion({ paths, versionDir: oldDir, verifyService: async () => true });
    const result = await activateVersion({ paths, versionDir: nextDir, verifyService: async () => false });

    assert.equal(result.ok, false);
    assert.equal(readlinkSync(paths.currentLink), oldDir);
    assert.equal(readlinkSync(paths.previousLink), firstDir);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("activation refuses to delete a non-link current path", async () => {
  const { home, paths } = fixture();
  try {
    mkdirSync(paths.currentLink, { recursive: true });
    writeFileSync(join(paths.currentLink, "keep.txt"), "keep");
    const nextDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(nextDir, { recursive: true });

    await assert.rejects(() => activateVersion({ paths, versionDir: nextDir }), /not a symbolic link/i);
    assert.equal(readFileSync(join(paths.currentLink, "keep.txt"), "utf8"), "keep");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI wrapper prefers the verified Node executable and falls back to PATH", () => {
  const { home, paths } = fixture();
  try {
    writeCliWrapper({ paths, nodePath: "/opt/node/bin/node", platform: "linux" });
    const content = readFileSync(paths.wrapperPath, "utf8");
    assert.match(content, /ZYMAIL_NODE='\/opt\/node\/bin\/node'/);
    assert.match(content, /command -v node/);
    // The flag keeps Node's ExperimentalWarning for `node:sqlite` out of the
    // output a person or an agent reads.
    assert.match(content, /exec "\$ZYMAIL_NODE" --disable-warning=ExperimentalWarning "\$ZYMAIL_ENTRY" "\$@"/);
    assert.match(content, /current\/node_modules\/zymail\/bin\/zy-mail\.js/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI wrapper falls back to PATH when the recorded Node executable cannot start", () => {
  const { home, paths } = fixture();
  try {
    const entryPath = join(paths.currentLink, "node_modules", "zymail", "bin", "zy-mail.js");
    mkdirSync(dirname(entryPath), { recursive: true });
    writeFileSync(entryPath, "console.log('zy-mail test')\n");

    const brokenNode = join(home, "broken-node");
    writeFileSync(brokenNode, "#!/bin/sh\nexit 78\n");
    chmodSync(brokenNode, 0o755);

    const binDir = join(home, "bin");
    mkdirSync(binDir);
    const fallbackNode = join(binDir, "node");
    writeFileSync(fallbackNode, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v26.12.1; exit 0; fi\nprintf '%s\\n' \"$*\"\n");
    chmodSync(fallbackNode, 0o755);

    writeCliWrapper({ paths, nodePath: brokenNode, platform: "linux" });
    const result = spawnSync(paths.wrapperPath, ["daily", "--agent-json"], {
      encoding: "utf8",
      env: { PATH: binDir },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `--disable-warning=ExperimentalWarning ${entryPath} daily --agent-json`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Windows CLI wrapper quotes native paths and escapes literal percent signs", () => {
  const content = createCliWrapperContent({
    paths: { currentLink: "C:\\Zy Mail & (^local!) %test%\\app\\current" },
    nodePath: "C:\\Program Files\\Node %local%\\node.exe",
    platform: "win32",
  });

  assert.ok(content.includes('set "ZYMAIL_NODE=C:\\Program Files\\Node %%local%%\\node.exe"\r\n'));
  assert.ok(content.includes('set "ZYMAIL_ENTRY=C:\\Zy Mail & (^local!) %%test%%\\app\\current\\node_modules\\zymail\\bin\\zy-mail.js"\r\n'));
});

test("native Windows CLI wrapper recovers from a missing or broken recorded Node", { skip: process.platform !== "win32" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-cmd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = {
    currentLink: join(root, "Zy Mail & (^local!) %test%", "current"),
    wrapperPath: join(root, "bin folder", "zy-mail.cmd"),
  };
  const recordedDir = join(root, "Recorded Node & (^local!) %test%");
  const fallbackDir = join(root, "PATH Node & (^local!) %test%");
  const recordedNode = join(recordedDir, "node.exe");
  const fallbackNode = join(fallbackDir, "node.exe");
  const entryPath = runtimeEntry(paths.currentLink);
  mkdirSync(recordedDir);
  mkdirSync(fallbackDir);
  mkdirSync(dirname(entryPath), { recursive: true });
  copyFileSync(process.execPath, recordedNode);
  copyFileSync(process.execPath, fallbackNode);
  writeFileSync(entryPath, [
    "process.stdout.write(JSON.stringify({ node: process.execPath, args: process.argv.slice(2) }));",
    "process.exitCode = 37;",
  ].join("\n"));
  writeCliWrapper({ paths, nodePath: recordedNode, platform: "win32" });

  const args = ["mail & calendar", "value|pipe", "caret^value", "quoted spaces", ""];
  const quotedArgs = args.map((value) => `"${value}"`).join(" ");
  const commandLine = `""${paths.wrapperPath}" ${quotedArgs}"`;
  const systemRoot = process.env.SystemRoot;
  const cmd = join(systemRoot, "System32", "cmd.exe");
  // Use cmd.exe only to exercise the user-facing batch launcher.
  const run = () => spawnSync(cmd, ["/d", "/s", "/v:on", "/c", commandLine], {
    cwd: root,
    env: { SystemRoot: systemRoot, Path: fallbackDir, TEMP: root, TMP: root, ERRORLEVEL: "999" },
    encoding: "utf8",
    timeout: 10_000,
    windowsVerbatimArguments: true,
  });
  const assertInvoked = (expectedNode) => {
    const result = run();
    assert.ifError(result.error);
    assert.equal(result.status, 37, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { node: expectedNode, args });
  };

  assertInvoked(recordedNode);
  rmSync(recordedNode);
  assertInvoked(fallbackNode);
  writeFileSync(recordedNode, "not a Windows executable");
  assertInvoked(fallbackNode);
  rmSync(fallbackNode);
  const unavailable = run();
  assert.ifError(unavailable.error);
  assert.equal(unavailable.status, 127, unavailable.stderr);
  assert.equal(unavailable.stdout, "");
  assert.match(unavailable.stderr, /^zy-mail runtime is unavailable; rerun the Zy-Mail installer\.\r?\n$/);
});

test("reinstalling the same verified version reuses the immutable runtime", async () => {
  const { home, paths } = fixture();
  try {
    const packagePath = join(home, "zymail.tgz");
    writeFileSync(packagePath, "package contents");
    const versionDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(dirname(runtimeEntry(versionDir)), { recursive: true });
    writeFileSync(runtimeEntry(versionDir), "existing");
    writeFileSync(runtimeIdentityPath(versionDir), JSON.stringify({
      schema_version: 1,
      version: "1.5.4",
      package_sha256: digest("package contents"),
      entry_sha256: digest("existing"),
    }));
    let installs = 0;

    const result = await installRuntime({
      version: "1.5.4",
      packagePath,
      paths,
      installPackage: async () => { installs += 1; },
      verifyCli: async ({ entryPath }) => entryPath === runtimeEntry(versionDir),
    });

    assert.equal(result.reused, true);
    assert.equal(installs, 0);
    assert.equal(readFileSync(runtimeEntry(versionDir), "utf8"), "existing");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("legacy same-version runtime without an identity marker is reinstalled", async () => {
  const { home, paths } = fixture();
  try {
    const packagePath = join(home, "zymail.tgz");
    writeFileSync(packagePath, "package contents");
    const versionDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(dirname(runtimeEntry(versionDir)), { recursive: true });
    writeFileSync(runtimeEntry(versionDir), "legacy entry");
    let installs = 0;

    const result = await installRuntime({
      version: "1.5.4",
      packagePath,
      paths,
      installPackage: async ({ stageDir }) => {
        installs += 1;
        const entry = join(stageDir, "node_modules", "zymail", "bin", "zy-mail.js");
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, "reinstalled entry");
      },
      verifyCli: async ({ entryPath }) => existsSync(entryPath),
    });

    assert.equal(installs, 1);
    assert.equal(result.reused, undefined);
    assert.equal(readFileSync(runtimeEntry(versionDir), "utf8"), "reinstalled entry");
    assert.equal(JSON.parse(readFileSync(runtimeIdentityPath(versionDir), "utf8")).package_sha256, digest("package contents"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("same-version installation rejects different package bytes before changing the runtime", async () => {
  const { home, paths } = fixture();
  try {
    const packagePath = join(home, "zymail.tgz");
    writeFileSync(packagePath, "new package contents");
    const versionDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(dirname(runtimeEntry(versionDir)), { recursive: true });
    writeFileSync(runtimeEntry(versionDir), "old entry");
    writeFileSync(runtimeIdentityPath(versionDir), JSON.stringify({
      schema_version: 1,
      version: "1.5.4",
      package_sha256: "sha256:" + "0".repeat(64),
      entry_sha256: "sha256:" + "0".repeat(64),
    }));
    let installs = 0;

    await assert.rejects(() => installRuntime({
      version: "1.5.4",
      packagePath,
      paths,
      installPackage: async ({ stageDir }) => {
        installs += 1;
        const entry = join(stageDir, "node_modules", "zymail", "bin", "zy-mail.js");
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, "new entry");
      },
      verifyCli: async ({ entryPath }) => existsSync(entryPath),
    }), /UPGRADE_BUILD_CONFLICT/);

    assert.equal(installs, 0);
    assert.equal(readFileSync(runtimeEntry(versionDir), "utf8"), "old entry");
    assert.equal(JSON.parse(readFileSync(runtimeIdentityPath(versionDir), "utf8")).package_sha256,
      "sha256:" + "0".repeat(64));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("force with requiredFiles repairs an incomplete same-version runtime", async () => {
  const { home, paths } = fixture();
  try {
    const packagePath = join(home, "zymail.tgz");
    writeFileSync(packagePath, "new package bytes");
    const versionDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(dirname(runtimeEntry(versionDir)), { recursive: true });
    writeFileSync(runtimeEntry(versionDir), "old entry");
    writeFileSync(runtimeIdentityPath(versionDir), JSON.stringify({
      schema_version: 1, version: "1.5.4",
      package_sha256: digest("old package bytes"), entry_sha256: digest("old entry"),
    }));
    let installs = 0;
    const result = await installRuntime({
      version: "1.5.4", packagePath, paths, force: true,
      requiredFiles: ["webui/dist/index.html"],
      installPackage: async ({ stageDir }) => {
        installs += 1;
        const entry = runtimeEntry(stageDir);
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, "new entry");
        const asset = join(dirname(dirname(entry)), "webui", "dist", "index.html");
        mkdirSync(dirname(asset), { recursive: true });
        writeFileSync(asset, "asset");
      },
      verifyCli: async ({ entryPath }) => existsSync(entryPath),
    });
    assert.equal(installs, 1);
    assert.equal(result.reused, undefined);
    assert.equal(readFileSync(runtimeEntry(versionDir), "utf8"), "new entry");
    assert.equal(readFileSync(join(versionDir, "node_modules", "zymail", "webui", "dist", "index.html"), "utf8"), "asset");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("force cannot override a same-version package conflict", async () => {
  const { home, paths } = fixture();
  try {
    const packagePath = join(home, "zymail.tgz");
    writeFileSync(packagePath, "new bytes");
    const versionDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(dirname(runtimeEntry(versionDir)), { recursive: true });
    writeFileSync(runtimeEntry(versionDir), "old entry");
    writeFileSync(runtimeIdentityPath(versionDir), JSON.stringify({
      schema_version: 1, version: "1.5.4",
      package_sha256: digest("old bytes"), entry_sha256: digest("old entry"),
    }));
    await assert.rejects(() => installRuntime({
      version: "1.5.4", packagePath, paths, force: true,
      installPackage: async () => assert.fail("conflict must precede npm install"),
      verifyCli: async () => true,
    }), /UPGRADE_BUILD_CONFLICT/);
    assert.equal(readFileSync(runtimeEntry(versionDir), "utf8"), "old entry");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("forced reinstall replaces a same-version runtime with the new package contents", async () => {
  const { home, paths } = fixture();
  try {
    const versionDir = join(paths.versionsDir, "1.5.4");
    mkdirSync(dirname(runtimeEntry(versionDir)), { recursive: true });
    writeFileSync(runtimeEntry(versionDir), "old bundle");
    let installs = 0;

    const result = await installRuntime({
      version: "1.5.4",
      packagePath: "/unused/package.tgz",
      paths,
      force: true,
      installPackage: async ({ stageDir }) => {
        installs += 1;
        const entry = join(stageDir, "node_modules", "zymail", "bin", "zy-mail.js");
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, "new bundle");
      },
      verifyCli: async ({ entryPath }) => existsSync(entryPath),
    });

    assert.equal(installs, 1);
    assert.equal(result.reused, undefined);
    assert.equal(readFileSync(runtimeEntry(versionDir), "utf8"), "new bundle");
    assert.equal(existsSync(result.stageDir), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
