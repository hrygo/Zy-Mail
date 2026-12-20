#!/usr/bin/env node
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { extractUpdateArchive } from "../src/update/archive.js";
import { measureUpdateArtifact, readReleaseIndexPackage, restoreReleaseRoot } from "../src/update/bundle.js";
import { verifyOfflineProduct } from "./build-offline-bundle.mjs";

import { DSH_PLUGIN_PACKAGE_NAME, MAX_DSH_PLUGIN_PACKAGE_BYTES } from "../src/release/bundle-layout.js";

export { DSH_PLUGIN_PACKAGE_NAME, MAX_DSH_PLUGIN_PACKAGE_BYTES };

const dshPluginFiles = new Set([
  "package/package.json", "package/cordis.patch.yml", "package/client.js", "package/icon.svg",
  "package/README.md", "package/DEVELOPMENT.md", "package/assets/install-guide.html",
  "package/locale/en.json", "package/locale/zh.json",
  ...[
    "abortable", "coexistence-attach", "config", "desktop-ipc", "email-routes", "forge", "guide-route", "host-node",
    "index", "launch", "native-app", "offline", "runner", "setup", "skill", "status", "url",
  ].map((name) => `package/src/${name}.mjs`),
]);

export async function verifyDshPluginPackage({ pluginPath, expectedVersion, signal }) {
  const scratch = await mkdtemp(join(tmpdir(), "verify-dsh-plugin-"));
  try {
    if (!/^\d+\.\d+\.\d+$/u.test(expectedVersion)) throw new Error("Invalid expected market package version");
    const options = { maxBytes: MAX_DSH_PLUGIN_PACKAGE_BYTES, signal };
    const fact = await measureUpdateArtifact(pluginPath, options);
    const unpacked = join(scratch, "contents");
    await extractUpdateArchive(pluginPath, unpacked, {
      allowPaths: dshPluginFiles, maxArchiveBytes: options.maxBytes, maxExpandedBytes: 8 * 1024 * 1024, signal,
    });
    const manifest = JSON.parse(await readFile(join(unpacked, "package/package.json"), "utf8"));
    const patch = (await readFile(join(unpacked, "package/cordis.patch.yml"), "utf8"))
      .split(/\r?\n/u).filter((line) => line.trim() && !line.trimStart().startsWith("#"))
      .map((line) => line.trimEnd()).join("\n");
    if (manifest?.name !== DSH_PLUGIN_PACKAGE_NAME || manifest.version !== expectedVersion
      || manifest.dependencies?.zymail !== expectedVersion || Object.keys(manifest.dependencies).length !== 1
      || manifest.private === true || manifest.type !== "module" || manifest.main !== "./src/index.mjs"
      || manifest.dsh?.bundle?.patch !== "./cordis.patch.yml"
      || Object.keys(manifest.scripts ?? {}).length !== 0 || [
        "publishConfig", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies",
        "overrides",
      ].some((key) => Object.hasOwn(manifest, key))
      || patch !== "- insert:\n    - id: dsh-mail\n      name: ./src/index.mjs\n      config: {}\n      disabled: false") {
      throw new Error("The market package identity, dependencies or host patch are invalid");
    }
    const verified = await measureUpdateArtifact(pluginPath, options);
    if (fact.bytes !== verified.bytes || fact.sha256 !== verified.sha256) throw new Error("The market package changed");
    return { name: DSH_PLUGIN_PACKAGE_NAME, version: expectedVersion, ...fact };
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Object.assign(new Error("DSH_PLUGIN_PACKAGE_INVALID: invalid market package", { cause: error }), {
      code: "DSH_PLUGIN_PACKAGE_INVALID",
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function verifyPlatformOfflineProduct({ releaseRoot, applicationPath, index }) {
  const offlinePackage = join(releaseRoot, "packages", `zymail-${index.version}-offline.tgz`);
  try {
    await lstat(offlinePackage);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  verifyOfflineProduct({
    tarball: applicationPath, offlinePackage, version: index.version,
    allowInternalPolicy: index.channel === "production",
    allowDefaultPolicy: index.channel === "development",
  });
}

export async function verifyOnlineArtifacts({
  indexPath, applicationPath, macosLinuxPath, windowsPath, dshPluginPath, stagingDir, trustedKeys, channel,
  expectedVersion, signal,
}) {
  const scratch = await mkdtemp(join(stagingDir, "verify-online-"));
  try {
    const signed = await readReleaseIndexPackage({
      packagePath: indexPath, stagingDir: scratch, expectedVersion, trustedKeys, channel, signal,
    });
    for (const [platform, companionPath] of [["macos_linux", macosLinuxPath], ["windows", windowsPath]]) {
      const { releaseRoot } = await restoreReleaseRoot({
        index: signed.index, platform, applicationPath, companionPath, stagingDir: scratch, signal,
      });
      await verifyPlatformOfflineProduct({ releaseRoot, applicationPath, index: signed.index });
    }
    if (!dshPluginPath) return signed;
    const dshPlugin = await verifyDshPluginPackage({ pluginPath: dshPluginPath, expectedVersion: signed.index.version, signal });
    return { ...signed, dshPlugin };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function onlineArtifactPaths(directory, version) {
  return {
    applicationPath: join(directory, `zymail-${version}.tgz`),
    macosLinuxPath: join(directory, `zymail-release-install-unix-${version}.tgz`),
    windowsPath: join(directory, `zymail-release-install-windows-${version}.tgz`),
    dshPluginPath: join(directory, `${DSH_PLUGIN_PACKAGE_NAME}-${version}.tgz`),
    indexPath: join(directory, `zymail-release-index-${version}.tgz`),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    directory: { type: "string" }, version: { type: "string" }, channel: { type: "string" },
    "key-id": { type: "string" }, "public-key": { type: "string" }, "historical-four-pack": { type: "boolean" },
  } });
  if (!values.directory || !/^\d+\.\d+\.\d+$/.test(values.version ?? "")
      || !["development", "production"].includes(values.channel) || !values["key-id"] || !values["public-key"]) {
    throw new Error("Expected --directory, --version, --channel, --key-id and --public-key");
  }
  const paths = onlineArtifactPaths(values.directory, values.version);
  if (values["historical-four-pack"]) delete paths.dshPluginPath;
  const result = await verifyOnlineArtifacts({
    ...paths, stagingDir: tmpdir(), expectedVersion: values.version,
    channel: values.channel, trustedKeys: { [values["key-id"]]: await readFile(values["public-key"], "utf8") },
  });
  process.stdout.write(`${JSON.stringify({ version: result.index.version, index_sha256: result.indexSha256, ...(result.dshPlugin && { dshPlugin: result.dshPlugin }) })}\n`);
}
