import { isStagedMigrationReceipt } from "../install/result.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { get } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Readable } from "node:stream";

import { waitForWebuiHealth } from "../install/health.js";
import { detectSkillHosts, inspectDshPlugin, readUserServiceStatus, verifySkillBundle } from "../platform/index.js";
import { validateSkillBundle } from "../skill/validator.js";
import { parseStableVersion } from "../upgrade/policy.js";
import { readMigrationHandoff, verifyMigrationHandoffBackup } from "../migration-v2/handoff.js";
import { readActiveReleaseRuntime, readVersionedReleaseRuntime } from "./install-source.js";

const MAX_HEALTH_BYTES = 128 * 1024;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const DEFAULT_CLI_VERIFY_TIMEOUT_MS = 10_000;
const WINDOWS_CLI_VERIFY_TIMEOUT_MS = 30_000;
const DEFAULT_ONLINE_HEALTH_TIMEOUT_MS = 10_000;
const WINDOWS_ONLINE_HEALTH_TIMEOUT_MS = 30_000;
const BUILD_ID = /^sha256:[a-f0-9]{32}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}\.(?:m?js|css)$/;

function failed(code) {
  return { ok: false, code: "UPDATE_INSTALL_" + code };
}

function validTarget(target) {
  if (typeof target?.build_id !== "string" || !BUILD_ID.test(target.build_id)
      || typeof target?.application_sha256 !== "string" || !SHA256.test(target.application_sha256)) return false;
  try { parseStableVersion(target.version); return true; } catch { return false; }
}

function matchesRuntime(runtime, target) {
  return runtime?.identity.version === target.version && runtime.identity.build_id === target.build_id
    && runtime.package_sha256 === "sha256:" + target.application_sha256;
}

function runActiveCli({ nodePath, runtime, paths, spawn, timeoutMs, args, maxBuffer = 64 * 1024 }) {
  const env = { ...process.env, ZYMAIL_HOME: paths.zymailHome };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return spawn(nodePath, [runtime.entry, ...args], {
    cwd: runtime.versionDir, env, encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function verifyCurrentCompletion(cli) {
  let code = "COMPLETION_CHECK_FAILED";
  try {
    const doctor = runActiveCli({
      ...cli, args: ["doctor", "--online", "--json"], timeoutMs: Math.max(cli.timeoutMs, 20_000), maxBuffer: 128 * 1024,
    });
    const report = JSON.parse(doctor.stdout);
    if (doctor.status === 0 && report?.overall === "ready") return null;
    if (doctor.status === 1 && typeof report?.overall === "string") code = "COMPLETION_REQUIRED";
  } catch { /* Keep subprocess diagnostics local. */ }
  return {
    ...failed(code), phase: "completion",
    next_actions: [{ code: "RETRY_COMPLETION_CHECK", command: "zy-mail doctor --online" }],
  };
}

function verifyInstalledSkill({ receipt, home, packageRoot }) {
  const hosts = detectSkillHosts({ home });
  const source = validateSkillBundle(join(packageRoot, "skill"));
  const manifest = { files: Object.entries(source.sha256).map(([path, sha256]) => ({ path, sha256 })) };
  const installed = receipt?.hosts;
  const bundleServed = Array.isArray(receipt?.skipped) && receipt.skipped.some((row) =>
    row.host === "dsh" && row.code === "SKILL_SERVED_BY_BUNDLE");
  if (receipt?.status === "skipped" && bundleServed && hosts.some((host) => host.id === "dsh")) {
    return inspectDshPlugin({ home, zyMailRoot: packageRoot }).ready === true ? 1 : 0;
  }
  if (receipt?.status !== "installed" || !Array.isArray(installed) || !installed.length
      || !Array.isArray(receipt.targets) || receipt.targets.length !== installed.length
      || new Set(installed).size !== installed.length) return 0;
  for (const [index, id] of installed.entries()) {
    const host = hosts.find((candidate) => candidate.id === id && candidate.deployable !== false);
    if (!host || host.path !== receipt.targets[index] || !lstatSync(host.path).isDirectory()
        || !verifySkillBundle({ host, manifest }).ok) return 0;
  }
  if (bundleServed && receipt.dsh_plugin?.status === "installed"
      && inspectDshPlugin({ home, zyMailRoot: packageRoot }).ready !== true) return 0;
  return installed.length;
}

function readLocalFile(path, maxBytes) {
  const file = lstatSync(path);
  if (!file.isFile() || file.size < 1 || file.size > maxBytes) throw new Error("Invalid acceptance file");
  const content = readFileSync(path);
  if (content.length !== file.size) throw new Error("Acceptance file changed while reading");
  return content;
}

async function configuredPort(paths) {
  try {
    const settings = readLocalFile(paths.config ?? join(paths.zymailHome, "config.toml"), MAX_HTML_BYTES);
    const { parseToml } = await import("../config.js");
    return parseToml(settings.toString("utf8")).webui?.port ?? 12345;
  } catch (error) {
    if (error?.code === "ENOENT") return 12345;
    throw error;
  }
}

function assetReferences(html) {
  const references = new Set();
  for (const [, name, raw] of html.matchAll(/<(script|link)\b([^>]*)>/giu)) {
    const attributes = Object.fromEntries([...raw.matchAll(/\s([a-z][a-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu)]
      .map(([, key, double, single]) => [key.toLowerCase(), double ?? single]));
    const ref = name.toLowerCase() === "script" ? attributes.src
      : ["stylesheet", "modulepreload"].includes(attributes.rel?.toLowerCase()) ? attributes.href : null;
    const asset = typeof ref === "string"
      ? ["/assets/", "./assets/", "assets/"].find((prefix) => ref.startsWith(prefix)) : null;
    if (!asset) continue;
    const filename = ref.slice(asset.length);
    if (ASSET_NAME.test(filename)) references.add(`/assets/${filename}`);
  }
  return [...references].sort();
}

function boundedHealth(body) {
  let bytes = 0;
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_HEALTH_BYTES) throw new Error("WebUI health exceeds its accepted size");
      controller.enqueue(chunk);
    },
  }));
}

function fetchLoopback(url, { signal }) {
  return new Promise((resolve, reject) => {
    // A separate, default agent connects directly even when the global
    // dispatcher is configured to proxy HTTP requests.
    get(url, { agent: false, signal }, (response) => {
      const status = response.statusCode ?? 502;
      if (status !== 200) {
        response.destroy();
        resolve(new Response(null, { status }));
        return;
      }
      const contentType = response.headers["content-type"];
      const body = Readable.toWeb(response);
      resolve(new Response(url.endsWith("/api/health") ? boundedHealth(body) : body, {
        status, headers: contentType ? { "content-type": contentType } : {},
      }));
    }).on("error", reject).on("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("Unexpected HTTP upgrade during loopback verification"));
    });
  });
}

async function readLoopback(fetchImpl, url, mime, maxBytes) {
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(5000), redirect: "error", cache: "no-store",
  });
  if (response.status !== 200 || !mime.test(response.headers.get("content-type") ?? "") || !response.body) {
    await response.body?.cancel();
    throw new Error("WebUI response does not match the requested resource");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > maxBytes) throw new Error("WebUI response exceeds its accepted size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function verifyWebuiAssets(packageRoot, port, fetchImpl) {
  const dist = join(packageRoot, "webui", "dist");
  const localIndex = join(dist, "index.html");
  if (realpathSync(localIndex) !== localIndex) return null;
  const expected = assetReferences(readLocalFile(localIndex, MAX_HTML_BYTES).toString("utf8"));
  if (!expected.length || expected.length > 24) return null;
  const root = "http://127.0.0.1:" + port;
  const homepage = await readLoopback(fetchImpl, root + "/", /^text\/html(?:;|$)/i, MAX_HTML_BYTES);
  const displayed = assetReferences(homepage.toString("utf8"));
  if (displayed.length !== expected.length || !expected.every((asset, index) => asset === displayed[index])) return null;

  const hashes = [];
  for (const asset of expected) {
    const localFile = join(dist, ...asset.slice(1).split("/"));
    if (realpathSync(localFile) !== localFile) return null;
    const local = readLocalFile(localFile, MAX_ASSET_BYTES);
    const mime = asset.endsWith(".css") ? /^text\/css(?:;|$)/i : /^(?:application|text)\/javascript(?:;|$)/i;
    const served = await readLoopback(fetchImpl, root + asset, mime, local.length);
    const digest = sha256(local);
    if (sha256(served) !== digest) return null;
    hashes.push(digest);
  }
  return hashes;
}

/** Verify the current installation using independent runtime and loopback evidence. */
export async function verifyOnlineInstall({
  paths, target, config, installerResult, installerExitCode, alreadyCurrent = false, home = paths?.home ?? homedir(),
  platform = process.platform, inspectService = readUserServiceStatus, fetchImpl = fetchLoopback,
  healthImpl = waitForWebuiHealth, spawn = spawnSync, port, cliTimeoutMs, healthTimeoutMs,
} = {}) {
  if (!validTarget(target)) return failed("TARGET_INVALID");
  const handoffReceipt = installerResult?.migration?.migration_handoff;
  if (handoffReceipt?.status === "pending") {
    if (!isStagedMigrationReceipt(installerResult, installerExitCode) ||
        installerResult.installation.version !== target.version) return failed("RECEIPT_NOT_READY");
    let stage = "MIGRATION_HANDOFF_INVALID";
    try {
      const loaded = readMigrationHandoff(handoffReceipt.handoff_path);
      if (loaded.handoff_path !== handoffReceipt.handoff_path ||
          loaded.source_version !== handoffReceipt.source_version ||
          loaded.target_version !== target.version) return failed(stage);
      stage = "MIGRATION_BACKUP_MISMATCH";
      await verifyMigrationHandoffBackup(loaded);
      stage = "SOURCE_RUNTIME_MISMATCH";
      const active = readActiveReleaseRuntime(paths);
      if (!active || active.identity.version !== loaded.source_version) return failed(stage);
      stage = "TARGET_RUNTIME_MISMATCH";
      const staged = readVersionedReleaseRuntime(loaded.target_runtime);
      if (!staged || !matchesRuntime(staged, target)) return failed(stage);
      stage = "SERVICE_UNREADY";
      const service = await inspectService({ paths, home });
      if (service?.ok !== true || service.active !== true) return failed(stage);
      return {
        ok: true,
        code: "OK",
        evidence: {
          version: loaded.source_version,
          staged_version: target.version,
          build_id: target.build_id,
          application_sha256: target.application_sha256,
          migration_handoff: loaded.handoff_path,
          migration_pending: true,
        },
      };
    } catch {
      return failed(stage);
    }
  }
  if (!alreadyCurrent && (installerExitCode !== 0 || installerResult?.exit_code !== 0 || installerResult.status !== "ready"
      || installerResult.completion?.overall !== "ready" || installerResult.installation?.status !== "installed"
      || installerResult.installation.version !== target.version)) return failed("RECEIPT_NOT_READY");

  let stage = "RUNTIME_MISMATCH";
  try {
    const runtime = readActiveReleaseRuntime(paths);
    if (!matchesRuntime(runtime, target)) return failed(stage);

    stage = "SERVICE_UNREADY";
    const service = await inspectService({ paths, home });
    if (service?.ok !== true || service.registered !== true || service.enabled !== true || service.active !== true) {
      return failed(stage);
    }

    const effectiveCliTimeoutMs = cliTimeoutMs
      ?? (platform === "win32" ? WINDOWS_CLI_VERIFY_TIMEOUT_MS : DEFAULT_CLI_VERIFY_TIMEOUT_MS);
    const effectiveHealthTimeoutMs = healthTimeoutMs
      ?? (platform === "win32" ? WINDOWS_ONLINE_HEALTH_TIMEOUT_MS : DEFAULT_ONLINE_HEALTH_TIMEOUT_MS);

    stage = "CLI_MISMATCH";
    const cli = {
      nodePath: config?.nodePath ?? process.execPath,
      runtime,
      paths,
      spawn,
      timeoutMs: effectiveCliTimeoutMs,
    };
    if (!isAbsolute(cli.nodePath) || !isAbsolute(paths.zymailHome)) return failed(stage);
    const observed = runActiveCli({ ...cli, args: ["--version"] });
    if (observed?.status !== 0 || observed.stdout?.trim() !== "zy-mail v" + target.version) return failed(stage);
    if (alreadyCurrent) {
      const failure = verifyCurrentCompletion(cli);
      if (failure) return failure;
    }

    stage = "SKILL_MISMATCH";
    const skillHosts = alreadyCurrent ? [] : verifyInstalledSkill({ receipt: installerResult.skill, home, packageRoot: runtime.packageRoot });
    if (!skillHosts) return failed(stage);

    stage = "HEALTH_MISMATCH";
    port ??= await configuredPort(paths);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return failed(stage);
    const health = await healthImpl({
      port, timeoutMs: effectiveHealthTimeoutMs, intervalMs: 100, expectedService: "zy-mail-webui",
      expectedIdentity: target, fetchImpl,
    });
    if (!health.ok) return failed(stage);

    stage = "WEBUI_MISMATCH";
    const hashes = await verifyWebuiAssets(runtime.packageRoot, port, fetchImpl);
    if (!hashes) return failed(stage);

    stage = "RUNTIME_MISMATCH";
    const current = readActiveReleaseRuntime(paths);
    if (!matchesRuntime(current, target) || current.entry !== runtime.entry
        || current.identity.entry_sha256 !== runtime.identity.entry_sha256) return failed(stage);
    return {
      ok: true,
      code: "OK",
      evidence: {
        version: target.version, build_id: target.build_id, application_sha256: target.application_sha256,
        cli_version: target.version, skill_hosts: skillHosts, webui_asset_sha256: hashes,
        webui_url: `http://127.0.0.1:${port}`,
      },
    };
  } catch {
    return failed(stage);
  }
}
