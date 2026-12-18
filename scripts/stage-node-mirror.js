#!/usr/bin/env node
/**
 * 暂存渠道私服所需的 Node.js 官方归档。
 *
 * 启动器在公网候选全部不可达时会回退到渠道配置的 `NODE_MIRROR_URL`，并按
 * `<NODE_MIRROR_URL>/<版本>/node-v<版本>-<平台>-<架构>.<扩展名>` 与
 * `<NODE_MIRROR_URL>/<版本>/SHASUMS256.txt>` 取文件。本脚本从公网镜像下载
 * 这些原始字节，逐项对照 `scripts/online-launcher-inputs.js` 的 `NODE_PINS`
 * 校验 SHA-256，最后生成可直接上传的 `<输出目录>/<版本>/` 布局。
 *
 * 用法：
 *   node scripts/stage-node-mirror.js --output /tmp/zymail-node-mirror \
 *     --platform darwin-x64 --platform linux-x64 --platform win-x64
 *
 * 脚本不保存任何上传凭据，也不连接渠道私服；上传由运维人员按输出提示执行。
 */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { NODE_PINS, NODE_PUBLIC_MIRRORS, NODE_VERSION } from "./online-launcher-inputs.js";

/** 归档下载可能持续数分钟，探测文件则应当快速失败。 */
const SHASUMS_TIMEOUT_MS = 30_000;
const ARCHIVE_TIMEOUT_MS = 600_000;
const SHASUMS_NAME = "SHASUMS256.txt";

/** 与其它发布脚本一致：以稳定错误码区分参数、网络、校验和本地写入失败。 */
export const STAGE_NODE_MIRROR_ERROR = Object.freeze({
  USAGE: "RELEASE_NODE_MIRROR_USAGE",
  UNAVAILABLE: "RELEASE_NODE_MIRROR_UNAVAILABLE",
  DOWNLOAD: "RELEASE_NODE_MIRROR_DOWNLOAD_FAILED",
  INTEGRITY: "RELEASE_NODE_MIRROR_INTEGRITY",
  SHASUMS: "RELEASE_NODE_MIRROR_SHASUMS",
  OUTPUT: "RELEASE_NODE_MIRROR_OUTPUT",
});

const PLATFORM_ALIASES = new Map([
  ["macos-arm64", "darwin-arm64"],
  ["macos-x64", "darwin-x64"],
  ["mac-arm64", "darwin-arm64"],
  ["mac-x64", "darwin-x64"],
  ["windows-arm64", "win-arm64"],
  ["windows-x64", "win-x64"],
]);

const USAGE = `用法：node scripts/stage-node-mirror.js --output <目录> [选项]

选项：
  --output <目录>       必填。生成 <目录>/<版本>/ 布局。
  --platform <平台>     可重复或用逗号分隔；默认全部平台。
                        可用：${Object.keys(NODE_PINS).join(", ")}。
  --mirror <地址>       可重复；默认按 NODE_PUBLIC_MIRRORS 顺序回退。
  --force               覆盖输出目录中已存在的同名文件。
  --list-platforms      列出平台、归档名和固定 SHA-256。
  -h, --help            显示本帮助。

示例：
  node scripts/stage-node-mirror.js --output /tmp/zymail-node-mirror \\
    --platform darwin-x64 --platform linux-x64 --platform win-x64
`;

export class StageNodeMirrorError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "StageNodeMirrorError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new StageNodeMirrorError(code, message, details);
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function normalizeVersion(version) {
  const value = String(version ?? "");
  if (!/^v\d+\.\d+\.\d+$/u.test(value)) {
    fail(STAGE_NODE_MIRROR_ERROR.USAGE, `版本必须形如 vX.Y.Z，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

/** Windows 官方发行包是 zip，其余平台是 tar.gz。 */
export function archiveName(version, platform) {
  const extension = String(platform).startsWith("win-") ? "zip" : "tar.gz";
  return `node-${version}-${platform}.${extension}`;
}

/** 解析官方 SHASUMS256.txt；忽略空行与注释，接受二进制的 `*文件名` 写法。 */
export function parseShasums(text) {
  const entries = new Map();
  for (const line of String(text).split(/\r?\n/u)) {
    const match = /^([0-9a-f]{64})[ \t]+\*?(.+?)\s*$/u.exec(line);
    if (match) entries.set(match[2], match[1]);
  }
  return entries;
}

function normalizePlatforms(input, pins) {
  const available = Object.keys(pins);
  if (available.length === 0) {
    fail(STAGE_NODE_MIRROR_ERROR.USAGE, "NODE_PINS 为空，无法确定要暂存的平台");
  }
  const requested = (Array.isArray(input) ? input : [input])
    .flatMap((value) => String(value ?? "").split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  const selected = [];
  for (const item of requested.length === 0 ? available : requested) {
    const expanded = item === "all" ? available : [PLATFORM_ALIASES.get(item) ?? item];
    for (const platform of expanded) {
      if (!(platform in pins)) {
        fail(STAGE_NODE_MIRROR_ERROR.USAGE,
          `不支持的平台 ${JSON.stringify(item)}；可用：${available.join(", ")}`);
      }
      if (!selected.includes(platform)) selected.push(platform);
    }
  }
  return selected;
}

function normalizeMirror(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    fail(STAGE_NODE_MIRROR_ERROR.USAGE, `镜像地址无效：${JSON.stringify(value)}`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    fail(STAGE_NODE_MIRROR_ERROR.USAGE,
      `镜像地址必须是不含凭据、查询串和片段的 HTTPS 地址：${JSON.stringify(value)}`);
  }
  return url.toString().replace(/\/+$/u, "");
}

function timeoutSignal(milliseconds) {
  return typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(milliseconds) : undefined;
}

async function request(url, { fetchImpl, timeoutMs }) {
  let response;
  try {
    response = await fetchImpl(url, { redirect: "follow", signal: timeoutSignal(timeoutMs) });
  } catch (error) {
    fail(STAGE_NODE_MIRROR_ERROR.DOWNLOAD, `请求失败：${url}`, { url, cause: error });
  }
  if (!response?.ok) {
    fail(STAGE_NODE_MIRROR_ERROR.DOWNLOAD,
      `HTTP ${response?.status ?? "未知"}：${url}`, { url, status: response?.status });
  }
  if (typeof response.url === "string" && response.url.length > 0 && !response.url.startsWith("https://")) {
    fail(STAGE_NODE_MIRROR_ERROR.DOWNLOAD,
      `拒绝非 HTTPS 重定向目标：${response.url}`, { url, redirected: response.url });
  }
  return response;
}

async function fetchText(url, options) {
  const response = await request(url, options);
  try {
    return await response.text();
  } catch (error) {
    fail(STAGE_NODE_MIRROR_ERROR.DOWNLOAD, `读取响应失败：${url}`, { url, cause: error });
  }
}

/** 把响应写入 part 文件，同时统计 uint64 字节数与 SHA-256。 */
async function writeResponse(response, path, url) {
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    if (response.body && typeof response.body.getReader === "function") {
      const tap = new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), tap, createWriteStream(path, { mode: 0o644 }));
    } else {
      const buffer = Buffer.from(await response.arrayBuffer());
      bytes = buffer.length;
      hash.update(buffer);
      await writeFile(path, buffer, { mode: 0o644 });
    }
  } catch (error) {
    const local = new Set(["ENOSPC", "EACCES", "EPERM", "EROFS", "EDQUOT"]);
    const code = local.has(error?.code) ? STAGE_NODE_MIRROR_ERROR.OUTPUT : STAGE_NODE_MIRROR_ERROR.DOWNLOAD;
    fail(code, `写入 ${path} 失败：${error.message}`, { url, cause: error });
  }
  return { bytes, sha256: hash.digest("hex") };
}

async function fetchArchive(url, path, options) {
  const response = await request(url, options);
  return writeResponse(response, path, url);
}

async function existingTargets(directory, names) {
  const found = [];
  for (const name of names) {
    let info;
    try {
      info = await lstat(resolve(directory, name));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      fail(STAGE_NODE_MIRROR_ERROR.OUTPUT, `无法检查 ${resolve(directory, name)}：${error.message}`);
    }
    if (info.isDirectory()) {
      fail(STAGE_NODE_MIRROR_ERROR.OUTPUT, `输出位置是目录而不是文件：${resolve(directory, name)}`);
    }
    found.push(name);
  }
  return found;
}

async function stageFromMirror({
  mirror, version, directory, targets, shasumsText, fetchImpl, force, logger,
}) {
  const parts = [];
  const shasumsPart = resolve(directory, `.${SHASUMS_NAME}.part-${process.pid}`);
  try {
    for (const target of targets) {
      const part = resolve(directory, `.${target.name}.part-${process.pid}`);
      parts.push({ part, final: resolve(directory, target.name) });
      logger?.(`  ${mirror}/${version}/${target.name}`);
      const result = await fetchArchive(`${mirror}/${version}/${target.name}`, part, {
        fetchImpl, timeoutMs: ARCHIVE_TIMEOUT_MS,
      });
      if (result.sha256 !== target.sha256) {
        fail(STAGE_NODE_MIRROR_ERROR.INTEGRITY,
          `${target.name} 的 SHA-256 不匹配：期望 ${target.sha256}，实际 ${result.sha256}`,
          { name: target.name, expected: target.sha256, actual: result.sha256, mirror });
      }
      target.bytes = result.bytes;
    }

    const shasumsBuffer = Buffer.from(shasumsText, "utf8");
    const shasums = { name: SHASUMS_NAME, bytes: shasumsBuffer.length, sha256: sha256Bytes(shasumsBuffer) };

    try {
      await writeFile(shasumsPart, shasumsBuffer, { mode: 0o644 });
      // 所有文件都下载并校验通过后才替换最终文件，失败时不留半套布局。
      for (const { part, final } of parts) {
        if (force) await rm(final, { force: true });
        await rename(part, final);
      }
      if (force) await rm(resolve(directory, SHASUMS_NAME), { force: true });
      await rename(shasumsPart, resolve(directory, SHASUMS_NAME));
    } catch (error) {
      fail(STAGE_NODE_MIRROR_ERROR.OUTPUT, `无法写入 ${directory}：${error.message}`, { cause: error });
    }

    return {
      version,
      mirror,
      directory,
      files: targets.map(({ platform, name, bytes, sha256 }) => ({ platform, name, bytes, sha256 })),
      shasums,
    };
  } finally {
    for (const { part } of parts) await rm(part, { force: true });
    await rm(shasumsPart, { force: true });
  }
}

/**
 * 下载并校验所选平台的归档，返回上传清单。
 *
 * `pins`、`mirrors` 和 `fetchImpl` 可注入，测试因此不需要联网或真实归档。
 */
export async function stageNodeMirror({
  outputDir,
  platforms,
  pins = NODE_PINS,
  mirrors = NODE_PUBLIC_MIRRORS,
  fetchImpl = globalThis.fetch,
  force = false,
  version = NODE_VERSION,
  logger = null,
} = {}) {
  if (typeof fetchImpl !== "function") {
    fail(STAGE_NODE_MIRROR_ERROR.USAGE, "当前运行时没有可用的 fetch");
  }
  if (typeof outputDir !== "string" || outputDir.trim() === "") {
    fail(STAGE_NODE_MIRROR_ERROR.USAGE, "--output 必须是目录路径");
  }
  const normalizedVersion = normalizeVersion(version);
  const selected = normalizePlatforms(platforms, pins);
  const targets = selected.map((platform) => {
    const pin = pins[platform];
    if (typeof pin?.archive !== "string" || !/^[0-9a-f]{64}$/u.test(pin.archive)) {
      fail(STAGE_NODE_MIRROR_ERROR.USAGE, `NODE_PINS 缺少 ${platform} 的有效 archive 哈希`);
    }
    return { platform, name: archiveName(normalizedVersion, platform), sha256: pin.archive };
  });

  const directory = resolve(outputDir, normalizedVersion);
  try {
    await mkdir(directory, { recursive: true });
  } catch (error) {
    fail(STAGE_NODE_MIRROR_ERROR.OUTPUT, `无法创建 ${directory}：${error.message}`);
  }
  const names = [...targets.map((target) => target.name), SHASUMS_NAME];
  const existing = await existingTargets(directory, names);
  if (existing.length > 0 && !force) {
    fail(STAGE_NODE_MIRROR_ERROR.OUTPUT,
      `${directory} 已包含 ${existing.join(", ")}；确认要覆盖时加 --force`, { existing });
  }

  const candidates = (Array.isArray(mirrors) ? mirrors : [mirrors]).map(normalizeMirror);
  if (candidates.length === 0) {
    fail(STAGE_NODE_MIRROR_ERROR.USAGE, "至少需要一个镜像地址");
  }

  const failures = [];
  for (const mirror of candidates) {
    logger?.(`尝试镜像 ${mirror}`);
    let shasumsText;
    try {
      shasumsText = await fetchText(`${mirror}/${normalizedVersion}/${SHASUMS_NAME}`, {
        fetchImpl, timeoutMs: SHASUMS_TIMEOUT_MS,
      });
    } catch (error) {
      failures.push({ mirror, kind: "network", reason: error.message });
      continue;
    }
    const entries = parseShasums(shasumsText);
    const mismatched = targets.filter((target) => entries.get(target.name) !== target.sha256);
    if (mismatched.length > 0) {
      failures.push({
        mirror,
        kind: "shasums",
        reason: `${SHASUMS_NAME} 缺少或不匹配：${mismatched.map((target) => target.name).join(", ")}`,
      });
      continue;
    }
    try {
      return await stageFromMirror({
        mirror, version: normalizedVersion, directory, targets, shasumsText, fetchImpl, force, logger,
      });
    } catch (error) {
      // 归档字节已到本地但摘要不符时不再尝试其它镜像：这可能是投毒或缓存损坏，
      // 必须让操作者看到确切的期望值与实际值。
      if (error.code === STAGE_NODE_MIRROR_ERROR.INTEGRITY
        || error.code === STAGE_NODE_MIRROR_ERROR.OUTPUT) throw error;
      failures.push({ mirror, kind: "download", reason: error.message });
    }
  }

  const code = failures.some((failure) => failure.kind === "shasums")
    ? STAGE_NODE_MIRROR_ERROR.SHASUMS
    : STAGE_NODE_MIRROR_ERROR.UNAVAILABLE;
  fail(code, `没有镜像能提供 ${normalizedVersion} 的完整固定归档`, { failures });
}

function listPlatforms(pins = NODE_PINS, version = NODE_VERSION) {
  const normalizedVersion = normalizeVersion(version);
  return Object.entries(pins).map(([platform, pin]) => ({
    platform,
    name: archiveName(normalizedVersion, platform),
    sha256: pin.archive,
  }));
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatReceipt(receipt) {
  const localDirectory = resolve(receipt.directory);
  const lines = [
    `Node.js 镜像暂存完成：${receipt.version}`,
    `来源：${receipt.mirror}`,
    `目录：${localDirectory}`,
    "",
  ];
  for (const file of receipt.files) {
    lines.push(`  ${file.name}  uint64_bytes=${file.bytes}  sha256=${file.sha256}`);
  }
  lines.push(`  ${receipt.shasums.name}  uint64_bytes=${receipt.shasums.bytes}  sha256=${receipt.shasums.sha256}`);
  lines.push(
    "",
    "上传（先导出 MEGACUBE_HOST 与 MEGACUBE_STATIC_ROOT；脚本不保存凭据）：",
    '  : "${MEGACUBE_HOST:?set MEGACUBE_HOST}"; : "${MEGACUBE_STATIC_ROOT:?set MEGACUBE_STATIC_ROOT}"',
    `  scp -r ${shellQuote(`${localDirectory}/`)} "$MEGACUBE_HOST:$MEGACUBE_STATIC_ROOT/"`,
    "",
    "匿名验证（NODE_MIRROR_URL 指向静态根，带或不带末尾 / 均可；内网 CA 未受信任时先 export CURL_CA_BUNDLE=<MegaCube CA>）：",
    `  curl --fail --silent --show-error "\${NODE_MIRROR_URL%/}/${receipt.version}/${SHASUMS_NAME}" >/dev/null`,
  );
  for (const file of receipt.files) {
    lines.push(`  curl --fail --silent --show-error --range 0-1023 `
    + `"\${NODE_MIRROR_URL%/}/${receipt.version}/${file.name}" -o /dev/null`);
  }
  return `${lines.join("\n")}\n`;
}

function parseCli(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        output: { type: "string" },
        platform: { type: "string", multiple: true },
        mirror: { type: "string", multiple: true },
        force: { type: "boolean", default: false },
        "list-platforms": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    fail(STAGE_NODE_MIRROR_ERROR.USAGE, error.message);
  }
  return values;
}

/** CLI 入口；返回进程退出码，便于单测直接调用。 */
export async function runStageNodeMirror(argv = process.argv.slice(2), {
  fetchImpl = globalThis.fetch,
  pins = NODE_PINS,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    stderr.write(`stage-node-mirror: ${error.code}: ${error.message}\n\n${USAGE}`);
    return 1;
  }
  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }
  if (options["list-platforms"]) {
    const rows = listPlatforms(pins);
    stdout.write(`${rows.map((row) => `${row.platform}\t${row.name}\t${row.sha256}`).join("\n")}\n`);
    return 0;
  }
  if (!options.output) {
    stderr.write(`stage-node-mirror: ${STAGE_NODE_MIRROR_ERROR.USAGE}: 缺少 --output\n\n${USAGE}`);
    return 1;
  }
  try {
    const receipt = await stageNodeMirror({
      outputDir: options.output,
      platforms: options.platform,
      pins,
      mirrors: options.mirror?.length ? options.mirror : NODE_PUBLIC_MIRRORS,
      fetchImpl,
      force: options.force,
      logger: (message) => stderr.write(`${message}\n`),
    });
    stdout.write(formatReceipt(receipt));
    return 0;
  } catch (error) {
    const code = error.code ?? "RELEASE_NODE_MIRROR_FAILED";
    stderr.write(`stage-node-mirror: ${code}: ${error.message}\n`);
    for (const failure of error.details?.failures ?? []) {
      stderr.write(`  ${failure.mirror}: ${failure.reason}\n`);
    }
    if (code === STAGE_NODE_MIRROR_ERROR.USAGE) stderr.write(`\n${USAGE}`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runStageNodeMirror();
}
