import { generateKeyPairSync, sign } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zipSync } from "fflate";
import { createOfflineBundle } from "../../src/install/offline.js";
import { digestOf, summarize } from "../../src/release/build-info.js";
import { writeUpdateArchive } from "../../src/update/archive.js";
import { measureFile, sha256 as hash } from "../../scripts/lib/coremail-forge-common.js";
import { releaseLockDigest } from "../../scripts/lib/coremail-forge-lock.js";

const json = (data) => Buffer.from(JSON.stringify(data));

export async function buildForgeClosureFixture(root, {
  target = "linux-x64", version = "1.22.3", sourceRevision: revision = "aa".repeat(20), pluginVersion = version,
  inline = true, online = false, executionArch, missingSeam, marketChanged, runtimeEntries = [], managedEntries, node: nodeInput,
  buildIdentity, officialSigningKeys, distributionAuthorization = "enterprise-redistribution-approved", browserEntries = {},
} = {}) {
  const os = target.startsWith("macos") ? "darwin" : target.startsWith("windows") ? "win32" : "linux";
  const arch = executionArch ?? (target.includes("arm64") ? "arm64" : "x64");
  const namedHash = `sha256:${"b".repeat(64)}`;
  const facts = {
    schema_version: 2, product: "zy-mail", version, source_revision: revision, schema_max: "001-test",
    schema_fingerprint: namedHash,
    schema_target: { epoch: 2, migration_head: "001-test", schema_hash: namedHash, schema_fingerprint: namedHash, checksum: namedHash },
    upgrade: { policy_hash: namedHash, catalog_hash: namedHash, migration_bundle_hash: namedHash,
      minimum_source_version: "1.21.0", source_range: `>=1.21.0 <${version}` },
  };
  const build = { ...(buildIdentity ?? { ...facts, build_id: digestOf(facts) }), build_kind: os === "win32" ? "windows" : "user" };
  const browsers = [
    { name: "chromium", revision: "1234", browserVersion: "148.0.0.0" },
    { name: "chromium-headless-shell", revision: "1234" },
    { name: "ffmpeg", revision: "1000" },
  ];
  const appRoot = "node_modules/zymail";
  const plugin = json({ name: "dsh-coremail", version: pluginVersion, dependencies: { zymail: version }, engines: { node: ">=22.16" } });
  const entryPath = "scripts/coremail-managed.js";
  const defaultManagedFiles = {
    [entryPath]: "fixture managed entry",
    ...Object.fromEntries(["product-worker", "dsh-host", "dsh-client", "dsh-transport", "dsh-granted-cli"].filter((name) => name !== missingSeam)
      .map((name) => [`src/managed/${name}.js`, `fixture ${name}`])),
    ...Object.fromEntries(["request", "result", "profile"].map((name) =>
      [`contracts/coremail-managed-${name}-v1.schema.json`, json({ $id: `https://schemas.example.invalid/coremail/coremail-managed-${name}-v1.schema.json` })])),
  };
  const offlineFiles = {
    [`${appRoot}/package.json`]: json({ name: "zymail", version, engines: { node: ">=22.16.0" }, dependencies: { "playwright-core": "1.60.0" } }),
    [`${appRoot}/bin/zy-mail.js`]: "fixture CLI",
    [`${appRoot}/skill/SKILL.md`]: "fixture skill",
    [`${appRoot}/webui/dist/index.html`]: "fixture WebUI",
    [`${appRoot}/packages/dsh-mail/package.json`]: plugin,
    [`${appRoot}/packages/dsh-mail/src/index.mjs`]: "fixture DSH Host",
    [`${appRoot}/packages/dsh-mail/src/email-routes.mjs`]: "fixture same-version DSH route",
    [`${appRoot}/packages/dsh-mail/cordis.patch.yml`]: "fixture DSH patch",
    [`${appRoot}/packages/dsh-mail/client.js`]: "fixture DSH Client",
    "node_modules/playwright-core/browsers.json": json({ browsers }),
    "node_modules/playwright-core/package.json": json({ name: "playwright-core", version: "1.60.0" }),
  };
  const fileEntries = (object) => Object.entries(object).map(([path, content]) => ({ path, content: Buffer.from(content) }));
  const companionEntries = managedEntries ?? fileEntries(defaultManagedFiles);
  const managedFiles = Object.fromEntries(companionEntries.map(({ path, content }) => [path, content]));
  const expandedFiles = new Map(fileEntries(offlineFiles).map((entry) => [entry.path, entry]));
  for (const entry of runtimeEntries) expandedFiles.set(entry.path, entry);
  if (inline) for (const entry of companionEntries) {
    const path = `${appRoot}/${entry.path}`;
    expandedFiles.set(path, { ...entry, path });
  }
  const descriptor = async (file, content) => {
    if (content) await writeFile(join(root, file), content);
    return { file, ...await measureFile(join(root, file)) };
  };
  const applicationName = `zymail-${version}.tgz`;
  const packagedApplication = [...expandedFiles.values()].filter(({ path }) => path.startsWith(`${appRoot}/`))
    .map((entry) => ({ ...entry, path: `package/${entry.path.slice(appRoot.length + 1)}` }));
  await writeUpdateArchive(join(root, applicationName), packagedApplication);
  const application = await descriptor(applicationName);
  const source = await descriptor(`zymail-${version}-source.tar.gz`, Buffer.from("source fixture"));
  const offlinePath = `packages/zymail-${version}-offline.tgz`;
  const { archive: offline } = createOfflineBundle({ version, files: [...expandedFiles.values()] });
  const playwright = JSON.parse(expandedFiles.get("node_modules/playwright-core/package.json").content);
  const browserMetadata = JSON.parse(expandedFiles.get("node_modules/playwright-core/browsers.json").content);
  const expectedBrowser = Object.fromEntries(["chromium", "chromium-headless-shell", "ffmpeg"]
    .map((name) => [name, browserMetadata.browsers.find((browser) => browser.name === name)]));
  const platformEntries = {
    "build-info.json": json(build), [offlinePath]: offline,
    "packages/SHA256SUMS": "fixture sums",
    ...(os === "win32" ? {
      "setup.ps1": "fixture launcher",
      "scripts/setup.ps1": "fixture installer",
      "scripts/windows-runtime-smoke.js": "fixture smoke",
    } : { "install.sh": "fixture launcher", "config/com.zymail.webui.plist": "fixture service metadata" }),
  };
  const embeddedApplication = `packages/${application.file}`;
  const appBytes = await readFile(join(root, application.file));
  const platformFiles = fileEntries({ ...platformEntries, [embeddedApplication]: appBytes });
  const platformManifest = {
    schema_version: 2, product: "zy-mail", cli_version: version, skill_version: version,
    minimum_cli_version: version, contract_version: "1.0",
    build: summarize(build),
    files: platformFiles.map(({ path, content }) => ({ path, bytes: content.length, sha256: hash(content) })),
  };
  const manifestBytes = json(platformManifest);
  platformEntries["release-manifest.json"] = manifestBytes;
  const platformFile = online ? `zymail-release-install-${os === "win32" ? "windows" : "unix"}-${version}.tgz`
    : `zymail-${version}-${os === "win32" ? "windows.zip" : "macos-linux.tar.gz"}`;
  const entries = fileEntries(platformEntries).map((entry) => entry.path === "install.sh" ? { ...entry, mode: 0o755 } : entry);
  if (online) {
    const payloadPath = join(root, "platform-payload.tgz");
    await writeUpdateArchive(payloadPath, entries);
    await writeUpdateArchive(join(root, platformFile), fileEntries({
      "package/package.json": json({ name: `@zymail-release/install-${os === "win32" ? "windows" : "unix"}`, version }),
      "package/release-payload.tgz": await readFile(payloadPath),
    }));
  } else if (os === "win32") {
    await writeFile(join(root, platformFile), zipSync(Object.fromEntries(
      platformFiles.concat({ path: "release-manifest.json", content: manifestBytes })
        .map(({ path, content }) => [path, content]),
    )));
  } else {
    await writeUpdateArchive(join(root, platformFile), [...entries, { path: embeddedApplication, content: appBytes }]);
  }
  const platform = await descriptor(platformFile);
  const manifest = await descriptor("release-manifest.json", json({
    schema_version: 2, version, build: summarize(build), artifacts: [platform, source, application],
  }));
  let officialTrust;
  const originals = [platform, application];
  if (online) {
    const keys = officialSigningKeys ?? generateKeyPairSync("ed25519");
    officialTrust = { keyId: "fixture-official", publicKey: keys.publicKey, channel: "development" };
    const artifact = (source, name, platform = false) => ({
      name, version, bytes: source.bytes, sha256: source.sha256,
      ...(platform ? { release_manifest_sha256: hash(manifestBytes) } : {}),
    });
    const index = json({
      schema_version: 1, key_id: officialTrust.keyId, channel: officialTrust.channel, issued_at: "2026-12-02T00:00:00Z",
      version, build_id: build.build_id, source_revision: revision, minimum_source_version: build.upgrade.minimum_source_version,
      source_range: build.upgrade.source_range, release_summary: "fixture release",
      artifacts: {
        application: artifact(application, "zymail"),
        macos_linux: artifact(platform, "@zymail-release/install-unix", true),
        windows: artifact(platform, "@zymail-release/install-windows", true),
      },
    });
    const indexFile = `zymail-release-index-${version}.tgz`;
    await writeUpdateArchive(join(root, indexFile), fileEntries({
      "package/package.json": json({ name: "@zymail-release/index", version }),
      "package/release.json": index, "package/release.sig": sign(null, index, keys.privateKey),
    }));
    const marketFile = `dsh-coremail-${version}.tgz`;
    const marketFiles = Object.fromEntries([...expandedFiles].map(([name, entry]) => [name, entry.content])
      .filter(([name]) => name.startsWith(`${appRoot}/packages/dsh-mail/`))
      .map(([name, content]) => [name.replace(`${appRoot}/packages/dsh-mail/`, "package/"), content]));
    if (marketChanged) marketFiles["package/src/email-routes.mjs"] = "different market route";
    await writeUpdateArchive(join(root, marketFile), fileEntries(marketFiles));
    originals.push(await descriptor(indexFile), await descriptor(marketFile), await descriptor("unrelated-launcher.sh", "fixture launcher"));
  } else {
    originals.push(source, manifest);
  }
  const sums = await descriptor("SHA256SUMS", originals.map(({ file, sha256 }) => `${sha256}  ${file}\n`).join(""));
  const lock = { schema: "coremail-forge-lock-v1", repository_id: 14, release_id: 21, tag: `v${version}`,
    version, source_revision: revision, assets: [...originals, sums].map(({ file: name, ...item }, index) => ({ id: index + 1, name, ...item })) };

  const chromePaths = [
    `chromium-${expectedBrowser.chromium.revision}/${os === "win32" ? "chrome.exe" : os === "darwin" ? "Chromium.app/Contents/MacOS/Chromium" : "chrome"}`,
    `chromium_headless_shell-${expectedBrowser["chromium-headless-shell"].revision}/chrome-headless-shell${os === "win32" ? ".exe" : ""}`,
    `ffmpeg-${expectedBrowser.ffmpeg.revision}/ffmpeg${os === "win32" ? ".exe" : ""}`,
  ];
  const dirs = chromePaths.map((path) => path.split("/")[0]);
  const chromeFiles = Object.fromEntries([...chromePaths, ...dirs.map((dir) => `${dir}/INSTALLATION_COMPLETE`)]
    .map((path) => [path, Buffer.from("fixture payload")]));
  Object.assign(chromeFiles, browserEntries);
  const chromeRows = fileEntries(chromeFiles).map(({ path, content }) => ({ path, bytes: content.length, mode: 0o644, sha256: hash(content) }));
  chromeFiles["chromium-manifest.json"] = json({
    schema: 1, product: "zymail-chromium", version, playwright_version: playwright.version, platform: os, arch,
    revisions: Object.fromEntries(Object.entries(expectedBrowser).map(([name, browser]) => [name, browser.revision])),
    directories: dirs, file_count: chromeRows.length, total_bytes: chromeRows.reduce((sum, item) => sum + item.bytes, 0), files: chromeRows,
  });
  await writeUpdateArchive(join(root, "browser.tgz"), fileEntries(chromeFiles));
  const nodeVersion = nodeInput?.version ?? "24.21.0";
  const sqliteVersion = nodeInput?.sqliteVersion ?? "3.53.4";
  if (nodeInput?.path) await copyFile(nodeInput.path, join(root, "node.bin"));
  const node = await descriptor("node.bin", nodeInput?.path ? null : Buffer.from("synthetic node"));
  const chromium = await descriptor("browser.tgz");
  const native = await descriptor("native.json", json({ schema: "coremail-forge-native-v1", target,
    dependencies: [{ name: "fixture-library", version: "1.0.0", delivery: "target-system", architecture: arch }] }));
  let managed = null;
  if (!inline) {
    const files = companionEntries.map(({ path, content }) => ({ path, bytes: content.length, sha256: hash(content) }));
    await writeUpdateArchive(join(root, "managed.tgz"), [...companionEntries, {
      path: "managed-manifest.json", content: json({
        schema: "coremail-forge-managed-companion-v1", protocol: "coremail-managed-v1", release_id: 21, version, target,
        platform_sha256: platform.sha256, offline_sha256: hash(offline), source_revision: revision,
        release_lock_sha256: releaseLockDigest(lock), files,
      }),
    }]);
    managed = { artifact: await descriptor("managed.tgz"), source_revision: revision };
  }
  const hashes = { coremail: hash(offline), "dsh-mail": hash(expandedFiles.get(`${appRoot}/packages/dsh-mail/package.json`).content), node: node.sha256, chromium: chromium.sha256,
    native: native.sha256, managed: managed?.artifact.sha256 ?? hash(managedFiles[entryPath]) };
  const origin = "c".repeat(64);
  const notice = await descriptor("NOTICE.txt", "fixture license and redistributable source");
  const distribution = await descriptor("distribution.json", json({
    schema: "coremail-forge-distribution-v1", release_id: lock.release_id, target,
    items: Object.entries(hashes).map(([role, sha256]) => ({
      role, sha256, source: ["coremail", "dsh-mail", "managed"].includes(role) ? `git:${revision}` : `sha256:${origin}`,
      license: "LicenseRef-Fixture", authorization: distributionAuthorization, notice,
    })),
  }));
  const targetReceipt = await descriptor("receipt.json", json({
    schema: "coremail-forge-platform-receipt-v1", evidence: "synthetic", release_id: lock.release_id,
    target, version, platform_sha256: platform.sha256, artifacts: hashes,
    node_version: nodeVersion, sqlite_version: sqliteVersion, node_sqlite: "memory-round-trip",
    chromium: "launch-ok", native: "verified", offline_prepare: "verified", dsh_host_version: "0.2.2-rc.5",
    dsh: "managed-lifecycle-ok", execution: { node: arch, chromium: arch, dsh: arch },
  }));
  const spec = { schema: "coremail-forge-target-v1", evidence: "synthetic", target,
    components: {
      managed,
      node: { artifact: node, version: nodeVersion, architecture: arch, source_sha256: origin, delivery: "bundled" },
      chromium: { artifact: chromium, version: expectedBrowser.chromium.browserVersion, architecture: arch, source_sha256: origin },
      native: { artifact: native, source_sha256: origin },
    },
    distribution, target_receipt: targetReceipt,
  };
  return { lock, spec, root, officialTrust, managedFiles };
}
