#!/usr/bin/env node
import { execFile, spawnSync } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { RELEASE_NOTES_FILE, UNIX_RELEASE_EXECUTABLE_FILES } from "../src/release/bundle-layout.js";
import { compareVersions } from "../src/upgrade/policy.js";
import {
  MAX_RELEASE_INDEX_BYTES, ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME, validateReleaseIndex,
} from "../src/release/online-index.js";
import {
  applicationEntry, inspectPlatformRelease, measureUpdateArtifact, PLATFORM_MANIFEST_FILE,
} from "../src/update/bundle.js";
import { writeUpdateArchive } from "../src/update/archive.js";
import { buildOnlineBootstrap } from "./build-online-bootstrap.js";
import { readReleaseUpdateProfile } from "./release-update-profile.js";
import { onlineArtifactPaths, verifyOnlineArtifacts, verifyPlatformOfflineProduct } from "./verify-online-release.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function requireOutsideCheckout(outputDir) {
  if (!isAbsolute(outputDir)) throw new Error("The online release output directory must be absolute");
  const root = await realpath(ROOT);
  const parent = await realpath(dirname(outputDir));
  const destination = join(parent, basename(outputDir));
  const rel = relative(root, destination);
  if (!rel || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) {
    throw new Error("The online release output must be outside the source checkout");
  }
  return destination;
}

function packageMetadata(name, version) {
  return { path: "package/package.json", content: Buffer.from(`${JSON.stringify({ name, version })}\n`) };
}

export const RELEASE_HISTORY_MARKER = "--- 历史版本摘要 ---";

function stripInlineMarkdown(text) {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .trim();
}

export function extractChangelogHistoryEntries(changelog, targetVersion, maxEntries = 4) {
  if (!changelog || typeof changelog !== "string") return [];
  const normalized = changelog.replace(/\r\n/g, "\n");
  const headingRe = /^## v(\d+\.\d+\.\d+)(?:\s*\(([^)]+)\))?\s*$/gmu;
  const matches = [...normalized.matchAll(headingRe)];
  const entries = [];
  for (let i = 0; i < matches.length && entries.length < maxEntries; i += 1) {
    const version = matches[i][1];
    const date = matches[i][2]?.trim() || "";
    if (compareVersions(version, targetVersion) >= 0) continue;
    const start = (matches[i].index ?? 0) + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : normalized.length;
    const section = normalized.slice(start, end).trim();
    const lines = section.split("\n").map((l) => l.trim()).filter(Boolean);
    const intro = lines.find((l) => !l.startsWith("-") && !l.startsWith("#") && !/^[✨🔧🚀⚠️]/u.test(l));
    const bullets = lines
      .filter((l) => l.startsWith("- "))
      .slice(0, 3)
      .map((l) => {
        const clean = stripInlineMarkdown(l.slice(2));
        return `• ${clean.length > 90 ? `${clean.slice(0, 90)}…` : clean}`;
      });
    const parts = [];
    if (intro) {
      const cleanIntro = stripInlineMarkdown(intro);
      parts.push(cleanIntro.length > 140 ? `${cleanIntro.slice(0, 140)}…` : cleanIntro);
    }
    if (bullets.length > 0) parts.push(...bullets);
    if (parts.length > 0) {
      entries.push({ version, date, body: parts.join("\n") });
    }
  }
  return entries;
}

export function releaseSummaryFromNotes(notes, { changelog, maxHistoryVersions = 4, maxChars = 3900 } = {}) {
  const normalized = notes.replace(/\r\n/g, "\n");
  const coverage = /^# [^\n]*[（(]v(\d+\.\d+\.\d+) *→ *v(\d+\.\d+\.\d+)[）)] *(?:\n|$)/iu.exec(normalized);
  // Strip the generic install/upgrade footer before embedding into the signed
  // index for the in-app "软件更新" modal: already-installed users clicking the
  // update button do not need first-time installation instructions or dead
  // relative markdown links.
  const withoutInstallFooter = normalized.replace(/\n## 安装和升级\s*(?:\n[\s\S]*)?$/u, "");
  const report = withoutInstallFooter
    .replace(/^# [^\n]*\n/u, "")
    .replace(/^\s*发布日期：[^\n]*\n/u, "")
    .replace(/^#{2,6} +/gmu, "")
    .replace(/^- +/gmu, "• ")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .trim();
  if (!report || /\bTODO\b/u.test(report)) throw new Error("The user release notes are unfinished");
  const primary = coverage ? `覆盖版本 v${coverage[1]} → v${coverage[2]}\n\n${report}` : report;
  if (!changelog || !coverage) return primary;

  const history = extractChangelogHistoryEntries(changelog, coverage[2], maxHistoryVersions);
  if (history.length === 0) return primary;

  let combined = `${primary}\n\n${RELEASE_HISTORY_MARKER}`;
  let appended = 0;
  for (const entry of history) {
    const header = entry.date ? `## v${entry.version} (${entry.date})` : `## v${entry.version}`;
    const block = `\n${header}\n${entry.body}`;
    if ([...(combined + block)].length > maxChars) break;
    combined += block;
    appended += 1;
  }
  return appended > 0 ? combined : primary;
}

async function packDshPluginArtifact({ sourceDir, scratch }) {
  const run = promisify(execFile);
  try {
    await run("npm", [
      "pack", resolve(sourceDir), "--ignore-scripts", "--pack-destination", scratch, "--offline",
      "--userconfig", join(scratch, "npm-user"), "--globalconfig", join(scratch, "npm-global"),
      "--cache", join(scratch, "npm-cache"), "--logs-max=0", "--loglevel=silent", "--no-update-notifier",
    ], {
      cwd: scratch, timeout: 30_000, maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH, HOME: scratch, COPYFILE_DISABLE: "1" },
    });
  } catch {
    throw new Error("Could not pack the standard DSH market package");
  }
}

export async function buildOnlineArtifacts({
  npmPackage, unixRoot, windowsRoot, outputDir, channel, keyId, releaseSummary, signIndex, trustedKeys,
  issuedAt = new Date().toISOString(), updateProfile, windowsScriptSigner, writeOnly = false,
  dshPluginSourceDir = join(ROOT, "packages/dsh-mail"),
}) {
  if (writeOnly && (channel !== "production" || updateProfile)) {
    throw new Error("Write-only builds require production and no online launcher profile");
  }
  const destination = await requireOutsideCheckout(outputDir);
  const roots = { macos_linux: unixRoot, windows: windowsRoot };
  const unix = await inspectPlatformRelease({ root: unixRoot, platform: "macos_linux", channel });
  const windows = await inspectPlatformRelease({ root: windowsRoot, platform: "windows", channel });
  const { version, build_id, source_revision, upgrade } = unix.build;
  if (windows.build.build_id !== build_id) throw new Error("The platform releases came from different builds");
  const application = await measureUpdateArtifact(npmPackage);
  for (const layout of [unix, windows]) {
    const entry = layout.manifest.files.find((file) => file.path === applicationEntry(version));
    if (entry.bytes !== application.bytes || entry.sha256 !== application.sha256) {
      throw new Error("The platform release references a different npm artifact");
    }
  }

  const scratch = await mkdtemp(join(dirname(destination), ".zymail-online-"));
  const files = onlineArtifactPaths(scratch, version);
  try {
    await copyFile(npmPackage, files.applicationPath, constants.COPYFILE_EXCL);
    const artifacts = { application: { name: ONLINE_RELEASE_ARTIFACT_NAMES.application, version, ...application } };
    for (const [platform, info, output] of [
      ["macos_linux", unix, files.macosLinuxPath], ["windows", windows, files.windowsPath],
    ]) {
      const root = roots[platform];
      await verifyPlatformOfflineProduct({ releaseRoot: root, applicationPath: files.applicationPath, index: { channel, version } });
      const payload = join(scratch, `${platform}.tgz`);
      const names = [PLATFORM_MANIFEST_FILE, ...info.manifest.files.map((file) => file.path)]
        .filter((path) => path !== applicationEntry(version));
      await writeUpdateArchive(payload, names.map((path) => ({
        path, file: join(root, path),
        ...(process.platform === "win32" && UNIX_RELEASE_EXECUTABLE_FILES.includes(path) ? { mode: 0o755 } : {}),
      })));
      const name = ONLINE_RELEASE_ARTIFACT_NAMES[platform];
      await writeUpdateArchive(output, [
        packageMetadata(name, version),
        { path: "package/release-payload.tgz", file: payload },
      ]);
      artifacts[platform] = {
        name, version, ...await measureUpdateArtifact(output), release_manifest_sha256: info.manifestSha256,
      };
    }
    const index = validateReleaseIndex({
      schema_version: 1, key_id: keyId, channel, issued_at: issuedAt, version, build_id, source_revision,
      minimum_source_version: upgrade.minimum_source_version, source_range: upgrade.source_range,
      artifacts, release_summary: releaseSummary,
    });
    const json = Buffer.from(`${JSON.stringify(index, null, 2)}\n`);
    if (json.length > MAX_RELEASE_INDEX_BYTES) throw new Error("The release index exceeds its size limit");
    const signature = await signIndex(json);
    await writeUpdateArchive(files.indexPath, [
      packageMetadata(ONLINE_RELEASE_INDEX_NAME, version),
      { path: "package/release.json", content: json },
      { path: "package/release.sig", content: signature },
    ]);
    await packDshPluginArtifact({ sourceDir: dshPluginSourceDir, scratch });
    const { dshPlugin } = await verifyOnlineArtifacts({
      ...files, stagingDir: scratch, expectedVersion: version, trustedKeys, channel,
    });

    const launcherRoot = join(scratch, "launchers");
    let launcherBuild;
    if (updateProfile) {
      await mkdir(launcherRoot);
      launcherBuild = await buildOnlineBootstrap({ channel, updateProfile, windowsScriptSigner,
        output: join(scratch, "bootstrap-online.mjs"), launchers: launcherRoot,
      });
    }
    const result = { ...onlineArtifactPaths(destination, version), dshPlugin };
    await mkdir(destination, { mode: 0o700 });
    try {
      for (const key of Object.keys(files)) await copyFile(files[key], result[key], constants.COPYFILE_EXCL);
      if (launcherBuild) {
        const launcherDirectory = join(destination, "launchers");
        await mkdir(launcherDirectory);
        for (const name of Object.keys(launcherBuild.launchers)) {
          await copyFile(join(launcherRoot, name), join(launcherDirectory, name), constants.COPYFILE_EXCL);
        }
        return { ...result, launcherDirectory, launchers: launcherBuild.launchers };
      }
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    output: { type: "string" }, channel: { type: "string" }, "key-id": { type: "string" },
    "summary-file": { type: "string" }, signer: { type: "string" }, "public-key": { type: "string" },
    "internal-config": { type: "string" }, "with-launchers": { type: "boolean" },
    "env-file": { type: "string" }, "write-only": { type: "boolean" }, "windows-script-signer": { type: "string" },
  } });
  if (!values.output || !isAbsolute(values.signer ?? "")
      || !["production", "development"].includes(values.channel)
      || !values["key-id"] || !values["public-key"]
      || (values.channel === "production" && !values["internal-config"])
      || (values["write-only"] && (values.channel !== "production" || values["with-launchers"]))) {
    throw new Error("Expected --output, --channel, --key-id, --signer, --public-key and production --internal-config");
  }
  const outputDir = await requireOutsideCheckout(values.output);
  const signer = await realpath(values.signer);
  if (!(await lstat(signer)).isFile()) throw new Error("The signing adapter must be an executable file");
  const keyId = values["key-id"];
  const trustedKeys = { [keyId]: await readFile(values["public-key"], "utf8") };
  const writeOnly = values["write-only"] ?? false;
  const updateProfile = writeOnly ? null : readReleaseUpdateProfile(undefined, { envFile: values["env-file"] });
  const profileKey = updateProfile?.profile.trusted_keys[keyId];
  if (updateProfile && (updateProfile.profile.channel !== values.channel || !profileKey ||
      !createPublicKey(profileKey).equals(createPublicKey(trustedKeys[keyId])))) {
    throw new Error("The signing channel and public key must match the selected release update profile");
  }
  const releaseSummary = values["summary-file"]
    ? await readFile(values["summary-file"], "utf8")
    : releaseSummaryFromNotes(await readFile(join(ROOT, RELEASE_NOTES_FILE), "utf8"), {
        changelog: await readFile(join(ROOT, "CHANGELOG.md"), "utf8").catch(() => undefined),
      });
  const scratch = await mkdtemp(join(tmpdir(), "zymail-release-inputs-"));
  try {
    const { buildRelease } = await import("./build-release.js");
    await buildRelease({
      outputDir: join(scratch, "release"),
      verify: false,
      internalConfigPath: values["internal-config"],
      onlineDevelopment: values.channel === "development",
      updateProfile,
      windowsScriptSigner: values["windows-script-signer"],
      onPlatformBundles: async (platforms) => {
        const result = await buildOnlineArtifacts({
          ...platforms, outputDir, channel: values.channel, keyId, trustedKeys, releaseSummary, writeOnly,
          ...(values["with-launchers"] && { updateProfile, windowsScriptSigner: values["windows-script-signer"] }),
          signIndex: (json) => {
            const signed = spawnSync(signer, [], {
              input: json, stdio: ["pipe", "pipe", "ignore"], cwd: scratch, maxBuffer: 1024, timeout: 30_000,
            });
            if (signed.status !== 0 || !Buffer.isBuffer(signed.stdout) || signed.stdout.length !== 64) {
              throw new Error("The signing adapter did not return a raw Ed25519 signature");
            }
            return signed.stdout;
          },
        });
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      },
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
