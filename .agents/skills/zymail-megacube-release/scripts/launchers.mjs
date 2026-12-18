import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { request } from "node:https";
import { join } from "node:path";

import { LAUNCHER_NAMES, launcherRevision, launcherRevisionDownloadBase, MAX_LAUNCHER_BYTES } from "../../../../scripts/lib/release-launcher-location.js";
import { measureUpdateArtifact } from "../../../../src/update/bundle.js";

const previousNames = ["install.sh", "setup.ps1"];

function launcherError(code, launcher, status) {
  return Object.assign(new Error(code), { code, launcher, status });
}

async function measureLauncher(directory, name, original) {
  const path = join(directory, name);
  const stat = await lstat(path, { bigint: true }).catch(() => null);
  if (!stat?.isFile()) throw launcherError("MEGACUBE_LAUNCHER_FILE_INVALID", name);
  if (original && stat.dev === original.device && stat.ino === original.inode) {
    throw launcherError("MEGACUBE_LAUNCHER_READBACK_NOT_INDEPENDENT", name);
  }
  const measured = await measureUpdateArtifact(path, { maxBytes: MAX_LAUNCHER_BYTES }).catch(() => {
    throw launcherError("MEGACUBE_LAUNCHER_FILE_INVALID", name);
  });
  return { name, ...measured, device: stat.dev, inode: stat.ino };
}

export async function stageReleaseLaunchers(directory, { allowPreviousNames = false } = {}) {
  const entries = allowPreviousNames ? await readdir(directory).catch(() => []) : [];
  const names = previousNames.every((name) => entries.includes(name))
    && LAUNCHER_NAMES.every((name) => !entries.includes(name)) ? previousNames : LAUNCHER_NAMES;
  const launchers = [];
  for (const name of names) launchers.push(await measureLauncher(directory, name));
  return launchers;
}

async function readHttpsLauncher(url, expected, ca, requestHttps, keepBytes) {
  const { name } = expected;
  try {
    const response = await new Promise((resolve, reject) => {
      const req = requestHttps(url, {
        method: "GET", ca, rejectUnauthorized: true, agent: false, signal: AbortSignal.timeout(30_000),
        headers: { "accept-encoding": "identity", "cache-control": "no-cache" },
      }, resolve);
      req.once("error", reject);
      req.end();
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw launcherError("MEGACUBE_LAUNCHER_HTTP_ERROR", name, response.statusCode);
    }
    const hash = createHash("sha256");
    const chunks = keepBytes ? [] : null;
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > expected.bytes) throw launcherError("MEGACUBE_LAUNCHER_DIGEST_MISMATCH", name);
      hash.update(chunk);
      chunks?.push(chunk);
    }
    return { bytes, sha256: hash.digest("hex"), ...(chunks && { body: Buffer.concat(chunks, bytes) }) };
  } catch (error) {
    error.launcher = name;
    throw error;
  }
}

export async function verifyReleaseLaunchers({ launchers, readbackDirectory, registryUrl, channel, launcherVersion, publicBase, ca,
  requestHttps = request, savePublicReadback }) {
  const revision = launcherRevision(launchers);
  const base = readbackDirectory ? null : publicBase ?? launcherRevisionDownloadBase({ registryUrl, channel, revision, launcherVersion });
  const artifacts = [];
  for (const expected of launchers) {
    const { name, bytes, sha256 } = expected;
    const url = base ? new URL(`${base}/${name}`) : undefined;
    const remote = url ? await readHttpsLauncher(url, expected, ca, requestHttps, Boolean(savePublicReadback))
      : await measureLauncher(readbackDirectory, name, expected);
    if (remote.bytes !== bytes || remote.sha256 !== sha256) {
      throw launcherError("MEGACUBE_LAUNCHER_DIGEST_MISMATCH", name);
    }
    if (url && savePublicReadback) await savePublicReadback(name, remote.body);
    artifacts.push({ name, bytes, sha256, ...(url && { url: url.href }) });
  }
  return { delivery: readbackDirectory ? "managed_distribution" : "public_https", revision, artifacts };
}
