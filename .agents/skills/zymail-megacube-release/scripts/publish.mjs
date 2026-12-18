#!/usr/bin/env node
import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";

import { withReleaseWriterLock } from "../../../../scripts/lib/release-writer-lock.js";
import {
  DSH_PLUGIN_PACKAGE_NAME, MAX_DSH_PLUGIN_PACKAGE_BYTES, onlineArtifactPaths, verifyDshPluginPackage, verifyOnlineArtifacts,
} from "../../../../scripts/verify-online-release.js";
import { ONLINE_RELEASE_ARTIFACT_NAMES, ONLINE_RELEASE_INDEX_NAME } from "../../../../src/release/online-index.js";
import { compareVersions, parseStableVersion } from "../../../../src/upgrade/policy.js";
import { MAX_UPDATE_ARCHIVE_BYTES } from "../../../../src/update/archive.js";
import { MAX_INDEX_PACKAGE_BYTES, measureUpdateArtifact } from "../../../../src/update/bundle.js";
import { createUpdateRegistry } from "../../../../src/update/registry.js";
import {
  inspectCandidateAcceptance, isSupportedSource, readStagedCandidate,
  verifyCandidateAcceptance,
} from "./candidate-acceptance.mjs";
import { stageReleaseLaunchers, verifyReleaseLaunchers } from "./launchers.mjs";
import { inspectPackagedUpgradeSource, requirePackagedUpgradeSource } from "./upgrade-source.mjs";

const megacubeRegistryUrl = process.env.ZYMAIL_MEGACUBE_REGISTRY_URL || "https://registry.example.invalid/zymail-registry/";
const channel = "development";
const indexTag = "dev";
const indexTagPath = distTagsPath(ONLINE_RELEASE_INDEX_NAME);
const latestTag = "latest";
const run = promisify(execFile);
const transientReadCodes = new Set([
  "UPDATE_REGISTRY_NETWORK", "UPDATE_REGISTRY_TIMEOUT",
  "ABORT_ERR", "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "EPIPE", "ETIMEDOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
]);
const transientReadStatuses = new Set([408, 502, 503, 504]);
const packagePaths = [
  [ONLINE_RELEASE_ARTIFACT_NAMES.application, "applicationPath"],
  [ONLINE_RELEASE_ARTIFACT_NAMES.macos_linux, "macosLinuxPath"],
  [ONLINE_RELEASE_ARTIFACT_NAMES.windows, "windowsPath"],
  [DSH_PLUGIN_PACKAGE_NAME, "dshPluginPath"],
  [ONLINE_RELEASE_INDEX_NAME, "indexPath"],
];
const latestPackages = packagePaths.map(([name]) => name);

function requireRelease(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}

function configuredAccount(env, variable) {
  const fallback = variable === "ZYMAIL_MEGACUBE_READER_ACCOUNT" ? "reader" : "publisher";
  const value = String(env?.[variable] ?? fallback).trim();
  requireRelease(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value), "MEGACUBE_CREDENTIAL_ACCOUNT_INVALID");
  return value;
}

async function readPassword(account, env, variable) {
  const directory = env.CREDENTIALS_DIRECTORY;
  let value = env[variable];
  if (value === undefined && directory !== undefined) {
    requireRelease(isAbsolute(directory), "MEGACUBE_CREDENTIALS_INVALID");
    value = await readFile(join(directory, account), "utf8").catch(() => undefined);
  }
  value = value?.replace(/\r?\n$/u, "");
  requireRelease(value, "MEGACUBE_CREDENTIALS_NOT_PROVISIONED");
  requireRelease(value.length <= 4096 && !/[\r\n\0]/u.test(value), "MEGACUBE_CREDENTIALS_INVALID");
  return value;
}

function registryRequest(registryUrl, path, { method = "GET", body, authorization, ca }) {
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = { accept: "application/json", "cache-control": "no-cache" };
  if (authorization) headers.authorization = authorization;
  if (payload !== null) {
    headers["content-type"] = "application/json";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, registryUrl), {
      method, headers, ca, rejectUnauthorized: true, agent: false, signal: AbortSignal.timeout(30_000),
    }, (res) => {
      const status = res.statusCode;
      if (status < 200 || status > 299) {
        res.destroy();
        reject(Object.assign(new Error("MEGACUBE_REGISTRY_HTTP_ERROR"), {
          code: status === 401 || status === 403 ? "MEGACUBE_AUTH_REJECTED" : "MEGACUBE_REGISTRY_HTTP_ERROR",
          status,
        }));
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) res.destroy(new Error("Registry response too large"));
        else chunks.push(chunk);
      });
      res.once("error", reject);
      res.once("end", () => {
        try { resolve(bytes ? JSON.parse(Buffer.concat(chunks)) : null); }
        catch (error) { reject(error); }
      });
    });
    req.once("error", reject);
    req.end(payload);
  });
}

async function authenticate(send, account, password) {
  const id = `org.couchdb.user:${account}`;
  // Basic auth makes Verdaccio use the existing account path with registration disabled.
  const response = await send(`-/user/${id}`, {
    method: "PUT",
    authorization: `Basic ${Buffer.from(`${account}:${password}`, "utf8").toString("base64")}`,
    body: { _id: id, name: account, password, type: "user", roles: [], date: new Date().toISOString() },
  });
  const token = response?.token;
  requireRelease(typeof token === "string" && token.length <= 8192 && /^[A-Za-z0-9._~+/-]+=*$/u.test(token),
    "MEGACUBE_AUTH_INVALID_TOKEN");
  const identity = await send("-/whoami", { authorization: `Bearer ${token}` });
  requireRelease(identity?.username === account, "MEGACUBE_AUTH_WRONG_IDENTITY");
  return token;
}

export async function authenticateMegacubePublisher({ registryUrl, ca, env = process.env, request = registryRequest }) {
  const send = (path, options) => request(registryUrl, path, { ...options, ca });
  const publisherAccount = configuredAccount(env, "ZYMAIL_MEGACUBE_PUBLISHER_ACCOUNT");
  return authenticate(send, publisherAccount, await readPassword(publisherAccount, env, "ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD"));
}

function artifactMaxBytes(name) {
  if (name === ONLINE_RELEASE_INDEX_NAME) return MAX_INDEX_PACKAGE_BYTES;
  if (name === DSH_PLUGIN_PACKAGE_NAME) return MAX_DSH_PLUGIN_PACKAGE_BYTES;
  return MAX_UPDATE_ARCHIVE_BYTES;
}

function distTagsPath(name) {
  return `-/package/${name.replace("/", "%2f")}/dist-tags`;
}

function packageVersionPath(name, version) {
  return `${name.replace("/", "%2f")}/${version}`;
}

async function readCurrentLatest({ version, caFile, registryUrl, request }) {
  const ca = await readFile(caFile);
  const send = (path) => retryRegistryRead(() => request(registryUrl, path, { ca }));
  const current = {};
  for (const name of latestPackages) {
    const tags = await send(distTagsPath(name)).catch((error) => {
      if (error?.status === 404) return {};
      throw error;
    });
    current[name] = tags?.[latestTag] ?? null;
    requireRelease(current[name] === null || compareVersions(current[name], version) <= 0, "MEGACUBE_LATEST_DOWNGRADE");
    try {
      await send(packageVersionPath(name, version));
    } catch (error) {
      if (error?.status === 404) requireRelease(false, "MEGACUBE_LATEST_VERSION_MISSING");
      throw error;
    }
  }
  requireRelease(latestPackages.every((name) => current[name] === version), "MEGACUBE_LATEST_USE_PRIVATE_RELEASE");
  return { status: "latest_current", version, tag: latestTag, before: current, after: current };
}

async function stageArtifacts(directory, version, scratch, historicalFourPack) {
  const paths = onlineArtifactPaths(directory, version);
  const staged = {};
  const artifacts = [];
  for (const [name, field] of packagePaths) {
    if (historicalFourPack && name === DSH_PLUGIN_PACKAGE_NAME) continue;
    const source = paths[field];
    const destination = join(scratch, basename(source));
    const maxBytes = artifactMaxBytes(name);
    const stat = await lstat(source);
    requireRelease(stat.isFile() && stat.size > 0 && stat.size <= maxBytes, "MEGACUBE_ARTIFACT_INVALID");
    await copyFile(source, destination);
    const { bytes, sha256 } = await measureUpdateArtifact(destination, { maxBytes });
    staged[field] = destination;
    artifacts.push({ name, version, source: destination, bytes, sha256, maxBytes });
  }
  return { staged, artifacts };
}

async function verifyApplicationManifest(path, version) {
  const { stdout } = await run("tar", ["-xOzf", path, "package/package.json"], {
    encoding: "utf8", maxBuffer: 512 * 1024, timeout: 30_000, env: { PATH: process.env.PATH },
  });
  const manifest = JSON.parse(stdout);
  requireRelease(manifest?.name === ONLINE_RELEASE_ARTIFACT_NAMES.application && manifest.version === version
    && !Object.hasOwn(manifest, "publishConfig") && manifest.private !== true, "MEGACUBE_ARTIFACT_WRONG_IDENTITY");
}

async function makePublisher(scratch, registryUrl, caFile, token) {
  const cwd = join(scratch, "publisher");
  await mkdir(cwd, { mode: 0o700 });
  const userConfig = join(cwd, "user.npmrc");
  const globalConfig = join(cwd, "global.npmrc");
  const url = new URL(registryUrl);
  await writeFile(userConfig, `//${url.host}${url.pathname}:_authToken=\${ZYMAIL_MEGACUBE_JOB_TOKEN}\n`, { mode: 0o600 });
  await writeFile(globalConfig, "", { mode: 0o600 });
  return async (artifact) => {
    try {
      await run("npm", [
        "publish", artifact.source, "--tag=candidate", "--ignore-scripts", "--provenance=false",
        "--registry", registryUrl, "--cafile", caFile, "--strict-ssl=true",
        "--userconfig", userConfig, "--globalconfig", globalConfig, "--cache", join(cwd, "cache"),
        "--fetch-retries=0", "--fetch-timeout=300000", "--logs-max=0", "--loglevel=silent", "--no-update-notifier",
      ], {
        cwd, timeout: 315_000, maxBuffer: 64 * 1024,
        env: { PATH: process.env.PATH, HOME: cwd, ZYMAIL_MEGACUBE_JOB_TOKEN: token },
      });
    } catch {
      throw Object.assign(new Error("MEGACUBE_NPM_PUBLISH_FAILED"), { code: "MEGACUBE_NPM_PUBLISH_FAILED" });
    }
  };
}

function checkDev(current, expected, version) {
  requireRelease(current === expected || current === version, "MEGACUBE_DEV_CHANGED");
  requireRelease(current === null || compareVersions(current, version) <= 0, "MEGACUBE_DEV_DOWNGRADE");
}

async function retryRegistryRead(read) {
  try {
    return await read();
  } catch (error) {
    const status = error?.status ?? error?.statusCode;
    if (!transientReadCodes.has(error?.code) && !transientReadStatuses.has(status)) throw error;
    await delay(500);
    return read();
  }
}

function releaseStatus(candidate, dev, acceptance, upgradeSource) {
  let nextAction = "run_acceptance";
  if (dev !== candidate.before && dev !== candidate.version) nextAction = "resolve_dev_change";
  else if (upgradeSource?.code) nextAction = "fix_upgrade_source";
  else if (dev === candidate.version) nextAction = "verify";
  else if (acceptance.status === "accepted") nextAction = "promote";
  return {
    status: "checked", channel, tag: indexTag, version: candidate.version,
    registry_url: candidate.registry_url, expected_dev: candidate.before, dev, acceptance,
    launcher_revision: candidate.launchers.revision,
    ...(upgradeSource && { upgrade_source: upgradeSource }), next_action: nextAction,
  };
}

export async function publishCandidate({ artifacts, expected, version, stageOnly, verifyOnly, historicalFourPack = false, resolveDev, download,
  publish, verify, verifyLaunchers, verifyAcceptance, promote }) {
  requireRelease(stageOnly || verifyOnly || typeof verifyAcceptance === "function", "MEGACUBE_ACCEPTANCE_REQUIRED");
  const before = await retryRegistryRead(resolveDev);
  if (verifyOnly) {
    if (!historicalFourPack) requireRelease(before === version, "MEGACUBE_DEV_CHANGED");
  } else checkDev(before, expected, version);
  const missing = [];
  const allowMissing = stageOnly && before !== version;
  for (const artifact of artifacts) {
    if (!await retryRegistryRead(() => download(artifact, { allowMissing }))) {
      requireRelease(allowMissing, "MEGACUBE_ARTIFACT_MISSING");
      missing.push(artifact);
    }
  }
  for (const artifact of missing) {
    await publish(artifact);
    const readBack = await retryRegistryRead(() => download(artifact, { allowMissing: false }));
    requireRelease(readBack, "MEGACUBE_ARTIFACT_MISSING");
  }
  const indexSha256 = await verify();
  const launchers = await verifyLaunchers?.();
  const acceptance = stageOnly || verifyOnly ? undefined : await verifyAcceptance({ indexSha256, launchers });
  requireRelease(stageOnly || verifyOnly || acceptance?.status === "accepted", "MEGACUBE_ACCEPTANCE_INVALID");
  const current = await retryRegistryRead(resolveDev);
  requireRelease(current === before, "MEGACUBE_DEV_CHANGED");
  if (!stageOnly && !verifyOnly && before !== version) await promote();
  const after = stageOnly || verifyOnly ? current : await retryRegistryRead(resolveDev);
  requireRelease(after === (stageOnly || verifyOnly ? before : version), "MEGACUBE_DEV_READBACK_FAILED");
  return {
    before, after, indexSha256, publishedCount: missing.length,
    ...(launchers && { launchers }), ...(acceptance && { acceptance }),
  };
}

export async function runRelease(args, env, registryUrl, requestRegistry = registryRequest, openReader = createUpdateRegistry,
  requestLauncher = request) {
  let phase = "input";
  let activePackage;
  let scratch;
  let authenticatedRead = false;
  try {
    const { values } = parseArgs({
      args,
      options: {
        directory: { type: "string" }, version: { type: "string" }, "expected-dev": { type: "string" },
        "key-id": { type: "string" }, "public-key": { type: "string" }, "ca-file": { type: "string" },
        "launcher-directory": { type: "string" }, "launcher-readback-directory": { type: "string" },
        "launcher-https": { type: "boolean", default: false }, "launcher-version": { type: "string" },
        "stage-only": { type: "boolean", default: false }, "acceptance-directory": { type: "string" },
        "verify-only": { type: "boolean", default: false }, "read-dev": { type: "boolean", default: false },
        "preflight-registry": { type: "boolean", default: false },
        status: { type: "boolean", default: false }, "staged-release": { type: "string" },
        "authenticated-read": { type: "boolean", default: false }, "set-latest": { type: "string" },
        "delivery-receipt": { type: "string" }, "latest-state": { type: "string" }, "launcher-base": { type: "string" },
        "latest-launcher-build": { type: "string" },
        "historical-four-pack": { type: "boolean", default: false },
      },
    });
    const { directory, version, "expected-dev": previous, "verify-only": verifyOnly,
      "key-id": keyId, "public-key": publicKey, "ca-file": caFile, "read-dev": readDev,
      status: statusOnly, "staged-release": stagedPath, "delivery-receipt": deliveryPath,
      "launcher-directory": launcherDirectory, "launcher-readback-directory": launcherReadbackDirectory,
      "launcher-version": launcherVersion,
      "launcher-https": launcherHttps, "stage-only": stageOnly, "acceptance-directory": acceptanceDirectory } = values;
    if (values["preflight-registry"]) {
      const allowed = ["preflight-registry", "version", "ca-file"];
      requireRelease(Object.entries(values).every(([name, value]) => value === false || allowed.includes(name))
        && version !== undefined && caFile && isAbsolute(caFile), "MEGACUBE_INPUT_INVALID");
      parseStableVersion(version);
      phase = "registry_preflight";
      const ca = await readFile(caFile);
      const packages = [];
      for (const [name] of packagePaths) {
        activePackage = name;
        const path = packageVersionPath(name, version);
        try {
          const manifest = await retryRegistryRead(() => requestRegistry(registryUrl, path, { method: "GET", ca }));
          requireRelease(manifest?.name === name && manifest.version === version, "MEGACUBE_REGISTRY_MANIFEST_INVALID");
          packages.push({ name, status: "readable" });
        } catch (error) {
          if ((error?.status ?? error?.statusCode) !== 404) throw error;
          packages.push({ name, status: "absent" });
        }
      }
      return { status: "preflight_passed", channel, version, packages };
    }
    const historicalFourPack = values["historical-four-pack"];
    const statePath = values["latest-state"];
    const launcherBase = values["launcher-base"];
    const launcherBuildPath = values["latest-launcher-build"];
    requireRelease(!historicalFourPack || verifyOnly, "MEGACUBE_INPUT_INVALID");
    const expected = previous === "absent" ? null : previous;
    const launcherDeliveryCount = Number(launcherHttps) + Number(launcherReadbackDirectory !== undefined);
    requireRelease(launcherVersion === undefined || (launcherHttps && /^\d+\.\d+\.\d+$/u.test(launcherVersion)),
      "MEGACUBE_INPUT_INVALID");
    const hasLauncherDirectory = launcherDirectory !== undefined;
    const readOnly = readDev || verifyOnly || statusOnly;
    authenticatedRead = values["authenticated-read"];
    const latestVersion = values["set-latest"];
    if (latestVersion !== undefined) {
      requireRelease(caFile && isAbsolute(caFile)
        && (statePath === undefined || isAbsolute(statePath))
        && (launcherBuildPath === undefined || isAbsolute(launcherBuildPath)), "MEGACUBE_INPUT_INVALID");
      requireRelease(directory === undefined && version === undefined && previous === undefined
        && keyId === undefined && publicKey === undefined && !readDev && !verifyOnly && !stageOnly && !statusOnly
        && !authenticatedRead && !hasLauncherDirectory && launcherDeliveryCount === 0,
      "MEGACUBE_INPUT_INVALID");
      parseStableVersion(latestVersion);
      phase = "latest_readback";
      requireRelease(![deliveryPath, stagedPath, acceptanceDirectory, statePath, launcherBase, launcherBuildPath]
        .some((value) => value !== undefined), "MEGACUBE_LATEST_USE_PRIVATE_RELEASE");
      return await readCurrentLatest({ version: latestVersion, caFile, registryUrl, request: requestRegistry });
    }
    requireRelease(caFile && isAbsolute(caFile) && deliveryPath === undefined && statePath === undefined
      && launcherBase === undefined && launcherBuildPath === undefined, "MEGACUBE_INPUT_INVALID");
    requireRelease(Number(readDev) + Number(verifyOnly) + Number(stageOnly) + Number(statusOnly) <= 1
      && (stagedPath !== undefined) === statusOnly
      && (acceptanceDirectory === undefined || (!readDev && !verifyOnly && !stageOnly && isAbsolute(acceptanceDirectory))),
      "MEGACUBE_INPUT_INVALID");
    requireRelease(!authenticatedRead || ((readDev || verifyOnly) && !hasLauncherDirectory), "MEGACUBE_INPUT_INVALID");
    if (readDev || statusOnly) {
      requireRelease(keyId === undefined && publicKey === undefined,
        "MEGACUBE_INPUT_INVALID");
      requireRelease(!hasLauncherDirectory && launcherDeliveryCount === 0, "MEGACUBE_INPUT_INVALID");
      requireRelease(statusOnly
        ? isAbsolute(stagedPath) && acceptanceDirectory && (directory === undefined || isAbsolute(directory))
        : [directory, version, previous].every((value) => value === undefined), "MEGACUBE_INPUT_INVALID");
    } else {
      requireRelease([directory, publicKey].every((path) => path && isAbsolute(path))
        && /^[A-Za-z0-9._-]{1,64}$/u.test(keyId ?? "") && (verifyOnly ? previous === undefined : previous !== undefined),
        "MEGACUBE_INPUT_INVALID");
      requireRelease(launcherDeliveryCount === Number(hasLauncherDirectory)
        && (!hasLauncherDirectory || isAbsolute(launcherDirectory))
        && (launcherReadbackDirectory === undefined || isAbsolute(launcherReadbackDirectory)), "MEGACUBE_INPUT_INVALID");
      parseStableVersion(version);
      if (!verifyOnly && expected !== null) parseStableVersion(expected);
    }

    phase = "credentials";
    const readerAccount = configuredAccount(env, "ZYMAIL_MEGACUBE_READER_ACCOUNT");
    const publisherAccount = configuredAccount(env, "ZYMAIL_MEGACUBE_PUBLISHER_ACCOUNT");
    const readerPassword = authenticatedRead ? await readPassword(readerAccount, env, "ZYMAIL_MEGACUBE_READER_PASSWORD") : null;
    const publisherPassword = readOnly ? null : await readPassword(publisherAccount, env, "ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD");

    let stagedCandidate;
    if (statusOnly) {
      phase = "staged_receipt";
      stagedCandidate = await readStagedCandidate(stagedPath);
      requireRelease(stagedCandidate.registry_url === registryUrl
        && (version === undefined || version === stagedCandidate.version) && (expected === undefined || expected === stagedCandidate.before),
      "MEGACUBE_STAGED_RECEIPT_MISMATCH");
    }

    let localRelease;
    let localLaunchers;
    if (!readDev && !statusOnly) {
      phase = "launcher_local_verification";
      requireRelease(verifyOnly || hasLauncherDirectory, "MEGACUBE_LAUNCHERS_REQUIRED");
      requireRelease(verifyOnly || stageOnly || acceptanceDirectory, "MEGACUBE_ACCEPTANCE_REQUIRED");
      if (hasLauncherDirectory) localLaunchers = await stageReleaseLaunchers(launcherDirectory, { allowPreviousNames: verifyOnly });
      phase = "local_verification";
      scratch = await mkdtemp(join(tmpdir(), "zymail-megacube-release-"));
      const { staged, artifacts } = await stageArtifacts(directory, version, scratch, historicalFourPack);
      const trustedKeys = { [keyId]: await readFile(publicKey, "utf8") };
      const verification = { stagingDir: scratch, trustedKeys, channel, expectedVersion: version };
      await verifyApplicationManifest(staged.applicationPath, version);
      const { index, indexSha256 } = await verifyOnlineArtifacts({ ...staged, ...verification });
      if (!verifyOnly && isSupportedSource(expected, index)) {
        phase = "upgrade_source_preflight";
        await requirePackagedUpgradeSource(staged.applicationPath, expected);
      }
      localRelease = { artifacts, verification, index, indexSha256 };
    }

    phase = "authentication";
    const ca = await readFile(caFile);
    const send = (path, options) => requestRegistry(registryUrl, path, { ...options, ca });
    const readerToken = authenticatedRead ? await authenticate(send, readerAccount, readerPassword) : null;
    const reader = openReader({
      config: { registryUrl, channel, indexTag, caFile,
        credential: authenticatedRead ? { service: "megacube-release", account: readerAccount } : null },
      ...(authenticatedRead && { getCredential: () => readerToken }),
    });

    async function readRegistryPath(path) {
      try { return await send(path, authenticatedRead ? { authorization: `Bearer ${readerToken}` } : {}); }
      catch (error) {
        if (error.status === 404) return undefined;
        throw error;
      }
    }

    async function resolveDev() {
      try { return await reader.resolveIndexVersion(); }
      catch (error) {
        if (error.code === "UPDATE_REGISTRY_NOT_FOUND") return null;
        throw error;
      }
    }

    if (readDev || statusOnly) {
      phase = "dev_readback";
      const dev = await retryRegistryRead(resolveDev);
      if (statusOnly) {
        phase = "candidate_acceptance";
        const acceptance = await inspectCandidateAcceptance(acceptanceDirectory, stagedCandidate);
        let upgradeSource;
        if (directory && isSupportedSource(stagedCandidate.before, stagedCandidate)) {
          phase = "upgrade_source_preflight";
          const { applicationPath } = onlineArtifactPaths(directory, stagedCandidate.version);
          const expectedApp = stagedCandidate.artifacts.find(({ name }) => name === ONLINE_RELEASE_ARTIFACT_NAMES.application);
          const actualApp = await measureUpdateArtifact(applicationPath, { maxBytes: expectedApp.bytes });
          requireRelease(actualApp.bytes === expectedApp.bytes && actualApp.sha256 === expectedApp.sha256,
            "MEGACUBE_ARTIFACT_DIGEST_MISMATCH");
          upgradeSource = await inspectPackagedUpgradeSource(applicationPath, stagedCandidate.before);
        }
        return releaseStatus(stagedCandidate, dev, acceptance, upgradeSource);
      }
      return { status: "read", channel, tag: indexTag, dev };
    }

    let latestBefore;
    if (stageOnly) {
      phase = "latest_readback";
      const latestReader = openReader({ config: { registryUrl, channel, indexTag: "latest", caFile, credential: null } });
      latestBefore = await retryRegistryRead(async () => {
        try { return await latestReader.resolveIndexVersion(); }
        catch (error) {
          if (error.code === "UPDATE_REGISTRY_NOT_FOUND") return null;
          throw error;
        }
      });
    }

    const { artifacts, verification, index, indexSha256: localIndexSha256 } = localRelease;
    const identity = {
      version, channel, tag: indexTag, registry_url: registryUrl,
      minimum_source_version: index.minimum_source_version, build_id: index.build_id,
      artifacts: artifacts.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
    };
    const publisherToken = verifyOnly ? null : await authenticate(send, publisherAccount, publisherPassword);
    const upload = stageOnly ? await makePublisher(scratch, registryUrl, caFile, publisherToken) : undefined;
    const downloaded = join(scratch, "readback");
    await mkdir(downloaded, { mode: 0o700 });
    phase = "dev_preflight";
    const result = await publishCandidate({
      artifacts, expected, version, stageOnly, verifyOnly, historicalFourPack, resolveDev,
      async publish(artifact) {
        phase = "artifact_publish";
        activePackage = artifact.name;
        await upload(artifact);
      },
      async download({ name, maxBytes, bytes, sha256, source }, { allowMissing }) {
        phase = "artifact_readback";
        activePackage = name;
        try {
          await reader.downloadPackage({
            name, version, maxBytes, expectedBytes: bytes, sha256, destination: join(downloaded, basename(source)),
          });
          return true;
        } catch (error) {
          if (allowMissing && error.code === "UPDATE_REGISTRY_NOT_FOUND") {
            const manifest = await readRegistryPath(packageVersionPath(name, version));
            if (manifest === undefined) return false;
          }
          throw error;
        }
      },
      async verify() {
        phase = "signature_readback";
        activePackage = undefined;
        const paths = onlineArtifactPaths(downloaded, version);
        if (historicalFourPack) delete paths.dshPluginPath;
        const remote = await verifyOnlineArtifacts({ ...paths, ...verification });
        if (remote.dshPlugin) {
          const expectedPlugin = artifacts.find(({ name }) => name === DSH_PLUGIN_PACKAGE_NAME);
          requireRelease(remote.dshPlugin.bytes === expectedPlugin.bytes && remote.dshPlugin.sha256 === expectedPlugin.sha256,
            "MEGACUBE_ARTIFACT_DIGEST_MISMATCH");
        }
        requireRelease(remote.indexSha256 === localIndexSha256, "MEGACUBE_INDEX_CHANGED");
        if (!localLaunchers) phase = "dev_recheck";
        return remote.indexSha256;
      },
      verifyLaunchers: localLaunchers && (async () => {
        phase = "launcher_readback";
        const receipt = await retryRegistryRead(() => verifyReleaseLaunchers({
          launchers: localLaunchers, readbackDirectory: launcherReadbackDirectory, registryUrl, channel, launcherVersion, ca,
        }));
        phase = "dev_recheck";
        return receipt;
      }),
      async verifyAcceptance({ indexSha256, launchers }) {
        phase = "candidate_acceptance";
        const proof = await verifyCandidateAcceptance(acceptanceDirectory, {
          ...identity, before: expected, index_sha256: indexSha256, launchers,
        });
        phase = "dev_recheck";
        return proof;
      },
      async promote() {
        phase = "dev_promotion";
        await send(`${indexTagPath}/${indexTag}`, {
          method: "PUT", body: version, authorization: `Bearer ${publisherToken}`,
        });
        phase = "dev_readback";
      },
    });
    const status = stageOnly ? "staged" : verifyOnly ? "verified" :
      result.before === result.after ? "already_current" : "promoted";
    return {
      status, ...identity, before: result.before, after: result.after,
      ...(stageOnly && { latest_before: latestBefore }),
      published_count: result.publishedCount, index_sha256: result.indexSha256,
      ...(historicalFourPack && { historical_four_pack: true }),
      ...(result.launchers && { launchers: result.launchers }),
      ...(result.acceptance && { acceptance: result.acceptance }),
    };
  } catch (error) {
    let code = error?.code;
    if (!/^(?:MEGACUBE|UPDATE|UPGRADE|DSH)_[A-Z0-9_]{1,64}$/u.test(code)) {
      code = transientReadCodes.has(code) ? "MEGACUBE_REGISTRY_NETWORK" : "MEGACUBE_OPERATION_FAILED";
    }
    const httpStatus = error?.status ?? error?.statusCode;
    if (!authenticatedRead && (code === "UPDATE_REGISTRY_AUTH_REQUIRED"
        || (phase === "artifact_readback" && code === "MEGACUBE_AUTH_REJECTED")
        || (phase === "registry_preflight" && (httpStatus === 401 || httpStatus === 403)))) {
      code = "MEGACUBE_ANONYMOUS_READ_REQUIRED";
    }
    return {
      status: "failed", phase, code,
      ...(activePackage && { package: activePackage }),
      ...(error?.launcher && { launcher: error.launcher }),
      ...(error?.platform && { platform: error.platform, scenario: error.scenario }),
      ...(phase === "upgrade_source_preflight" && error?.sourceVersion && { source_version: error.sourceVersion }),
      ...(Number.isInteger(httpStatus) && { http_status: httpStatus }),
    };
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Registry responses and subprocess errors can contain authentication data.
  const args = process.argv.slice(2);
  const readOnly = args.some((arg) => ["--verify-only", "--status", "--read-dev", "--set-latest", "--preflight-registry"].includes(arg));
  const execute = () => runRelease(args, process.env, megacubeRegistryUrl);
  const receipt = await (readOnly ? execute() : withReleaseWriterLock(megacubeRegistryUrl, execute)).catch((error) => ({
    status: "failed", phase: "lock",
    code: /^RELEASE_WRITE[A-Z_]+$/u.test(error?.code) ? error.code : "MEGACUBE_OPERATION_FAILED",
  }));
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  if (receipt.status === "failed") process.exitCode = 1;
}
