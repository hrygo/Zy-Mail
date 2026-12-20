#!/usr/bin/env node
/**
 * Assembles the end-user delivery folder: a three-step instruction sheet, the channel
 * certificate, the product manual and the quick-start image. Everything is verified by
 * a checksum manifest so the handoff can be re-checked without rebuilding.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import https from "node:https";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { REGISTRY_TRANSPORT_HTTPS, REGISTRY_TRANSPORT_MANAGED_HTTP } from "../src/release/channel-manifest.js";
import { hasMarketplaceDelivery } from "./lib/private-release-receipts.js";
import { buildInstallCommands, LAUNCHER_FILES } from "./print-install-command.js";
import {
  launcherRevision, launcherRevisionDownloadBase, MAX_LAUNCHER_BYTES, readLauncherBuildFacts, readLauncherOriginals,
} from "./lib/release-launcher-location.js";
import { readReleaseEnvironment, readReleaseUpdateProfile } from "./release-update-profile.js";

export const DELIVERY_FILES = {
  steps: "Zy-Mail 安装步骤.md",
  certificate: "Zy-Mail 根证书.pem",
  manual: "Zy-Mail 用户手册.pdf",
  quickStart: "Zy-Mail 快速上手.png",
  checksums: "SHA256SUMS",
};

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;
const CERTIFICATE_NAME = DELIVERY_FILES.certificate;

export function stepsMarkdown({ commands, hasCertificate, registryTransport = REGISTRY_TRANSPORT_HTTPS }) {
  const certificateStep = hasCertificate
    ? `把 **${DELIVERY_FILES.certificate}** 与本文档保存到同一个文件夹。证书用于确认安装脚本来自 Zy-Mail 官方分发源，请勿改名，也不要添加 \`.txt\` 后缀。`
    : "本渠道使用公网证书，无需单独保存证书文件，可直接进入第二步。";
  const installNote = hasCertificate
    ? `在保存这两个文件的文件夹里打开终端并执行对应命令（证书路径为当前目录下的 \`${CERTIFICATE_NAME}\`）：\n\n`
      + "- **macOS**：在访达中右键该文件夹 → 选择「新建位于文件夹位置的终端标签页」。\n"
      + "- **Windows**：在文件夹空白处按住 `Shift` 右键 → 选择「在此处打开 PowerShell 窗口」（或在地址栏输入 `powershell` 后回车）。"
    : "在任意目录打开终端（macOS / Linux）或 PowerShell（Windows），执行对应命令即可：";
  const managedHttp = registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP;
  const market = hasMarketplaceDelivery(registryTransport, commands.index_tag);
  if (commands.index_tag) return `# Zy-Mail 安装与更新

适用于 Windows、macOS 和 Linux。本渠道跟踪 \`${commands.index_tag}\`。

## 1. 准备安装

${certificateStep}${managedHttp ? "\n\n企业 IT 须先在设备策略中配置信任的发布渠道。启动器按该策略核验签名清单和安装包。" : ""}

## 2. 运行对应命令

${installNote}

macOS / Linux（终端）

\`\`\`sh
${commands.shell}
\`\`\`

Windows（PowerShell）

\`\`\`powershell
${commands.windows}
\`\`\`

命令校验启动器摘要，按需准备 Node.js 和浏览器组件，再安装当前渠道的签名版本。网络恢复后可重跑同一条命令。企业设备若提示脚本策略受限，请联系企业 IT 获取适用的已签名入口。

## 3. 登录邮箱

按引导填写公开身份；登录与二次验证在原生 Zy-Mail App 中完成。可运行 \`zy-mail doctor --online --json\` 核验就绪状态；无头环境可运行 \`zy-mail webui\` 启动一次性受保护审批页。

## 日常更新

在工作台查看更新说明并确认一次，或重跑上面的命令。已绑定同源同公钥公网 \`dev\` 的设备可通过正式 \`latest\` 命令接入个人渠道。

${market ? `## DeepSeek Harness

在 DSH 插件市场从本渠道的软件源安装或更新 \`dsh-coremail\`。插件会解析同版本 Zy-Mail。在邮件面板完成首配和浏览器登录后确认「准备并启动」。更新后按面板提示重载插件。
` : managedHttp ? `## DeepSeek Harness

企业 IT 可提供受信 HTTPS 插件市场或通过软件中心交付经签名核验的离线插件包。
` : ""}`;
  return `# Zy-Mail 安装步骤

适用于 macOS、Linux 与 Windows 的**首次安装**（全程约 2–5 分钟，不影响电脑上已有软件）。安装完成后请保留本文档，日后换机或重装时可按同样步骤执行。

## 第一步：保存证书${hasCertificate ? "" : "（本渠道无需证书）"}

${certificateStep}

## 第二步：执行安装命令

${installNote}

macOS / Linux（终端）：

\`\`\`bash
${commands.shell}
\`\`\`

Windows（PowerShell）：

\`\`\`powershell
${commands.windows}
\`\`\`

安装脚本会自动准备独立的 Node.js 运行环境（优先复用本机已装的兼容版本），下载并校验当前渠道的 Zy-Mail，然后启动原生 Zy-Mail App。如因网络波动中途退出，直接重跑同一条命令即可，已下载并校验的安装包会自动复用，不会重复下载。

## 第三步：完成邮箱配置

安装完成后会引导打开原生 Zy-Mail App（无头环境可运行 \`zy-mail webui\` 启动一次性受保护审批页）。按引导或运行 \`zy-mail onboard\` 填写姓名、工作邮箱，并在原生 App 中完成登录与二次验证，密码仅保存在本机系统密钥环中。

配置完成后，运行 \`zy-mail doctor\` 显示就绪即可开始使用。

## 首次安装之后：使用平台自身的自动更新

本文档与命令只用于**首次安装**。安装完成后，Zy-Mail 会通过平台自身的在线更新继续升级，不需要再下载安装脚本或重跑上面的命令：

- **工作台更新**：后台自动检查新版本，点击左上角版本号即可查看说明并确认安装；
- **终端更新**：需要主动检查时运行 \`zy-mail update check\`；
- **安全回退**：更新失败会自动保留当前可用版本并给出提示，按提示重试即可。

只有在卸载重装、更换电脑或迁移数据时，才需要重新走一遍这三步。

## 交付文件

| 文件 | 用途 |
| --- | --- |
| ${DELIVERY_FILES.steps} | 本文档（首次安装三步指南） |
${hasCertificate ? `| ${DELIVERY_FILES.certificate} | 渠道根证书，安装命令用它校验下载来源 |\n` : ""}| ${DELIVERY_FILES.manual} | 用户手册，含完整配置项与日常使用说明 |
| ${DELIVERY_FILES.quickStart} | 快速上手图，可打印或分享给团队成员 |
| ${DELIVERY_FILES.checksums} | 上述文件的 SHA-256 校验清单 |

## 常见问题

- **提示证书不受信任（curl 报 60 / 77）或「当前目录缺少证书文件」**：确认终端是在证书所在文件夹打开的，且证书文件名仍为 \`${CERTIFICATE_NAME}\`（未被改名或加上 \`.txt\`）。
- **Windows 提示无法加载脚本**：请复制本文档里的完整命令（保留 \`-ExecutionPolicy Bypass\`），不要直接双击 \`.ps1\` 文件。
- **公司网络需要代理**：先在当前终端设置代理环境变量，再重跑同一条命令（支持 \`NO_PROXY\`，证书校验保持生效）：
  - macOS / Linux：\`export HTTPS_PROXY=http://代理地址:端口\`
  - Windows PowerShell：\`$env:HTTPS_PROXY="http://代理地址:端口"\`
- **审批页面没有自动打开**：原生 Zy-Mail App 是默认审批界面；无头环境可在终端运行 \`zy-mail webui\` 启动一次性受保护审批页，或运行 \`zy-mail doctor\` 查看状态。
- **安装到一半退出**：直接重跑同一条命令，已下载并校验的安装包会自动复用，不会重复下载。
`;
}

function requireVersion(version) {
  if (!VERSION_PATTERN.test(version)) throw new Error(`VERSION_INVALID: 版本号必须是 x.y.z，收到 ${version}`);
  return version;
}

function outputUnsafe(reason, options) {
  return new Error(`DELIVERY_OUTPUT_UNSAFE: ${reason}`, options);
}

async function outputEntry(output) {
  try {
    return await lstat(output);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function checksumManifest(files) {
  return files.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join("");
}

async function readDeliveryFile(output, name, bytes) {
  const path = join(output, name);
  const info = await lstat(path);
  if (!info.isFile() || info.size !== bytes) throw outputUnsafe(`${name} 的文件类型或大小不一致`);
  return readFile(path);
}

/** Verifies the exact persisted delivery set and canonical checksum manifest against a receipt. */
export async function verifyDeliveryFiles(output, files, { hasCertificate } = {}) {
  if (typeof output !== "string" || !isAbsolute(output) || typeof hasCertificate !== "boolean") {
    throw outputUnsafe("需要交付目录的绝对路径和证书类型");
  }
  const outputPath = resolve(output);
  if (!(await outputEntry(outputPath))?.isDirectory()) throw outputUnsafe(`输出路径不是普通目录 ${outputPath}`);

  const names = Object.values(DELIVERY_FILES)
    .filter((name) => name !== DELIVERY_FILES.checksums && (hasCertificate || name !== CERTIFICATE_NAME))
    .sort();
  if (!Array.isArray(files) || files.length !== names.length) throw outputUnsafe("回执文件清单不完整");
  const byName = new Map();
  for (const file of files) {
    if (!names.includes(file?.name) || byName.has(file.name) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0
      || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(file.sha256)) {
      throw outputUnsafe("回执文件清单含未知、重复或无效记录");
    }
    byName.set(file.name, file);
  }

  const entries = await readdir(outputPath, { withFileTypes: true });
  if (entries.length !== names.length + 1
    || entries.some((entry) => !entry.isFile() || !(byName.has(entry.name) || entry.name === DELIVERY_FILES.checksums))) {
    throw outputUnsafe(`交付目录的文件集合或类型不一致 ${outputPath}`);
  }

  const ordered = names.map((name) => byName.get(name));
  for (const { name, bytes, sha256 } of ordered) {
    const contents = await readDeliveryFile(outputPath, name, bytes);
    if (sha256Buffer(contents) !== sha256) throw outputUnsafe(`${name} 的 SHA-256 不一致`);
  }
  const expected = Buffer.from(checksumManifest(ordered));
  const actual = await readDeliveryFile(outputPath, DELIVERY_FILES.checksums, expected.length);
  if (!actual.equals(expected)) throw outputUnsafe(`${DELIVERY_FILES.checksums} 的内容不一致`);
}

async function publishDelivery(staging, output, files, hasCertificate) {
  const existing = await outputEntry(output);
  if (existing && !existing.isDirectory()) throw outputUnsafe(`输出路径不是普通目录 ${output}`);
  try {
    // A directory rename cannot replace a non-empty directory, including one
    // installed by a concurrent build after the destination check above.
    await rename(staging, output);
    return true;
  } catch (error) {
    const current = await outputEntry(output);
    if (!current) throw error;
    if (current.isDirectory() && (await readdir(output)).length === 0) {
      throw outputUnsafe(`无法原子就位，已保留空输出目录 ${output}。请指定尚未创建的输出路径`, { cause: error });
    }
    await verifyDeliveryFiles(output, files, { hasCertificate });
    return false;
  }
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function fetchHttpsBytes(urlString, { ca = null } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const parsed = new URL(urlString);
    if (parsed.protocol !== "https:") {
      rejectPromise(new Error(`DELIVERY_LAUNCHER_UNREACHABLE: 拒绝非 HTTPS 地址 ${urlString}`));
      return;
    }
    const req = https.get(parsed, {
      ca: ca || undefined, rejectUnauthorized: true, signal: AbortSignal.timeout(15_000),
      headers: { "accept-encoding": "identity", "cache-control": "no-cache" },
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        res.destroy();
        rejectPromise(new Error(
          `DELIVERY_LAUNCHER_UNREACHABLE: 公网启动器不可用 (${urlString} 返回 HTTP ${status})；请核对已部署的启动器修订和领取地址`,
        ));
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_LAUNCHER_BYTES) {
          res.destroy(new Error(`DELIVERY_LAUNCHER_INVALID: 公网启动器过大 (${urlString})`));
        } else chunks.push(chunk);
      });
      res.once("error", rejectPromise);
      res.once("end", () => resolvePromise(Buffer.concat(chunks, bytes)));
    });
    req.on("error", (error) => {
      rejectPromise(new Error(`DELIVERY_LAUNCHER_UNREACHABLE: 公网启动器校验失败 (${urlString}): ${error.message}`));
    });
  });
}

/**
 * Verifies that both published launchers are live at `<base>/Zy-Mail-install.{sh,ps1}`
 * over HTTPS with the channel CA, satisfy basic format contracts (shebang / UTF-8 BOM),
 * and match the archived originals byte-for-byte.
 */
export async function verifyRemoteLaunchers({
  base,
  ca = null,
  expectedLaunchers,
  fetchImpl = fetchHttpsBytes,
} = {}) {
  const verified = [];
  for (const [kind, name] of [["shell", LAUNCHER_FILES.shell], ["windows", LAUNCHER_FILES.windows]]) {
    const url = `${base}/${name}`;
    const body = await fetchImpl(url, { ca });
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw new Error(`DELIVERY_LAUNCHER_INVALID: 公网启动器内容为空 (${url})`);
    }
    if (kind === "shell" && !body.subarray(0, 2).equals(Buffer.from("#!"))) {
      throw new Error(`DELIVERY_LAUNCHER_INVALID: ${url} 缺少有效 shell shebang`);
    }
    if (kind === "windows" && !(body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf)) {
      throw new Error(`DELIVERY_LAUNCHER_INVALID: ${url} 缺少 UTF-8 BOM`);
    }
    const sha256 = sha256Buffer(body);
    const expected = expectedLaunchers.find((launcher) => launcher.name === name);
    if (!expected || body.length !== expected.bytes || sha256 !== expected.sha256) {
      throw new Error(`DELIVERY_LAUNCHER_DIGEST_MISMATCH: 公网 ${url} 与原件的长度或 SHA-256 不一致`);
    }
    verified.push({ name, url, bytes: body.length, sha256 });
  }
  return verified;
}

/** Builds or reuses the delivery folder and returns its receipt. */
export async function buildDelivery({
  version,
  output,
  pdfPath,
  pngPath,
  profile = null,
  verifyRemote = false,
  launcherOriginalsDir,
  expectedLauncherRevision,
  launcherBase,
  fetchImpl = fetchHttpsBytes,
} = {}) {
  const resolvedVersion = requireVersion(version);
  const outputPath = resolve(output);
  const outputParent = dirname(outputPath);
  if (outputParent === outputPath) throw outputUnsafe(`输出路径是文件系统根目录 ${outputPath}`);
  const resolvedProfile = profile ?? readReleaseUpdateProfile();
  if (!launcherOriginalsDir) throw new Error("DELIVERY_LAUNCHER_ORIGINAL_INVALID: 需要已验收的启动器原件目录");
  const expectedLaunchers = await readLauncherOriginals(launcherOriginalsDir);
  const revision = launcherRevision(expectedLaunchers);
  if (expectedLauncherRevision !== undefined && expectedLauncherRevision !== revision) {
    throw new Error("DELIVERY_LAUNCHER_REVISION_MISMATCH: 启动器原件与已验收候选的修订不一致");
  }
  const { registry_url: registryUrl, channel, index_tag: indexTag, registry_transport: registryTransport } = resolvedProfile.profile;
  const immutableBase = indexTag && (launcherBase ?? launcherRevisionDownloadBase({ registryUrl, channel, revision }));
  const commands = buildInstallCommands({
    registryUrl,
    caFile: resolvedProfile.ca ? CERTIFICATE_NAME : null,
    channel, indexTag,
    version: resolvedVersion,
    ...(immutableBase && { launcherReceipt: {
      launcher_revision: revision, launchers: expectedLaunchers.map((file) => ({ ...file, url: `${immutableBase}/${file.name}` })),
    } }),
  });

  for (const [label, path] of [[DELIVERY_FILES.manual, pdfPath], [DELIVERY_FILES.quickStart, pngPath]]) {
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size === 0) throw new Error("empty");
    } catch {
      throw new Error(`DELIVERY_INPUT_MISSING: ${label} 缺少来源文件 ${path}`);
    }
  }

  let remoteLaunchers = null;
  if (verifyRemote) {
    remoteLaunchers = await verifyRemoteLaunchers({
      base: commands.base,
      ca: resolvedProfile.ca ?? null,
      expectedLaunchers,
      fetchImpl,
    });
  }

  await mkdir(outputParent, { recursive: true });
  const staging = await mkdtemp(join(outputParent, ".zymail-delivery-"));
  const hasCertificate = Boolean(resolvedProfile.ca);
  const files = [];
  let moved = false;
  try {
    await writeFile(join(staging, DELIVERY_FILES.steps), stepsMarkdown({ commands, hasCertificate, registryTransport }), "utf8");
    if (hasCertificate) await writeFile(join(staging, DELIVERY_FILES.certificate), resolvedProfile.ca, "utf8");
    await copyFile(pdfPath, join(staging, DELIVERY_FILES.manual));
    await copyFile(pngPath, join(staging, DELIVERY_FILES.quickStart));

    for (const name of (await readdir(staging)).sort()) {
      const contents = await readFile(join(staging, name));
      if (contents.length === 0) throw new Error(`DELIVERY_INPUT_MISSING: ${name} 的来源文件为空`);
      files.push({ name, bytes: contents.length, sha256: sha256Buffer(contents) });
    }
    await writeFile(join(staging, DELIVERY_FILES.checksums), checksumManifest(files), "utf8");
    moved = await publishDelivery(staging, outputPath, files, hasCertificate);
  } finally {
    if (!moved) await rm(staging, { recursive: true, force: true });
  }
  return {
    version: resolvedVersion,
    channel,
    ...(indexTag && { index_tag: indexTag, commands }),
    launcher_revision: revision,
    output: outputPath,
    files,
    ...(remoteLaunchers ? { remote_launchers: remoteLaunchers } : {}),
  };
}

/** Deliveries live in the primary worktree, including when built in a linked release checkout. */
export function primaryDeliveryCheckout(checkout) {
  if (!existsSync(join(checkout, ".git"))) return checkout;
  try {
    const listing = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], { cwd: checkout, encoding: "utf8" });
    const [primary, ...attributes] = listing.split("\0\0", 1)[0].split("\0");
    if (primary.startsWith("worktree ") && !attributes.includes("bare")) return primary.slice("worktree ".length);
  } catch {
    // Require an explicit destination instead of silently writing to a linked checkout.
  }
  throw new Error("DELIVERY_OUTPUT_REQUIRED: 无法定位主工作树，请指定 --output 与 --launcher-originals");
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let options;
  try {
    options = parseArgs({ options: {
      version: { type: "string" }, output: { type: "string" }, pdf: { type: "string" }, png: { type: "string" },
      "launcher-originals": { type: "string" }, "launcher-build": { type: "string" },
      "env-file": { type: "string" }, "launcher-base": { type: "string" },
      "release-status": { type: "string" }, "skip-remote-check": { type: "boolean" },
      json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    } }).values;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  if (options.help) {
    process.stdout.write(
      "用法: node scripts/build-delivery.js [--version x.y.z] [--env-file 文件] [--output 目录] [--pdf 路径] [--png 路径] [--launcher-originals 目录] [--launcher-build 回执] [--launcher-base HTTPS目录] [--release-status 回执] [--skip-remote-check] [--json]\n"
      + "默认输出到主工作树的 delivery/<版本>/，启动器原件默认取主工作树的 dist/launchers/。正式交付回读安装入口并校验启动器原件摘要。\n",
    );
    return 0;
  }
  try {
    if (options["skip-remote-check"] && !options.output) {
      throw new Error("DELIVERY_OUTPUT_REQUIRED: 预览必须通过 --output 指定独立目录");
    }
    const sourceVersion = JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
    const version = requireVersion(options.version ?? sourceVersion);
    const primary = options.output && options["launcher-originals"] ? root : primaryDeliveryCheckout(root);
    const environment = options["env-file"] && readReleaseEnvironment({ envFile: options["env-file"] });
    const profile = environment ? environment.updateProfile : readReleaseUpdateProfile();
    let expectedLauncherRevision;
    if (options["release-status"] !== undefined) {
      const status = JSON.parse(await readFile(options["release-status"], "utf8"));
      if (options["skip-remote-check"] || version !== sourceVersion
        || status?.status !== "checked" || status.version !== version || status.dev !== version
        || status.acceptance?.status !== "accepted" || status.channel !== profile.profile.channel
        || status.registry_url !== profile.profile.registry_url || !/^[a-f0-9]{64}$/u.test(status.launcher_revision ?? "")) {
        throw new Error("DELIVERY_RELEASE_STATUS_MISMATCH: 源码版本、渠道或候选验收状态与交付不匹配");
      }
      expectedLauncherRevision = status.launcher_revision;
    }
    if (options["launcher-build"] !== undefined) {
      const build = JSON.parse(await readFile(options["launcher-build"], "utf8"));
      const { channel, index_tag: indexTag } = profile.profile;
      expectedLauncherRevision = readLauncherBuildFacts(build, { channel, indexTag }).revision;
    }
    const manifest = await buildDelivery({
      version,
      profile,
      output: resolve(options.output ?? join(primary, "delivery", version)),
      pdfPath: resolve(options.pdf ?? join(root, "docs", "product_guide.pdf")),
      pngPath: resolve(options.png ?? join(root, "docs", "quick-start-4k.png")),
      verifyRemote: !options["skip-remote-check"],
      launcherOriginalsDir: resolve(options["launcher-originals"] ?? join(primary, "dist", "launchers")),
      expectedLauncherRevision,
      launcherBase: options["launcher-base"] ?? (environment?.launcherBase
        ? `${environment.launcherBase}/${expectedLauncherRevision ?? launcherRevision(
          await readLauncherOriginals(resolve(options["launcher-originals"] ?? join(primary, "dist", "launchers"))))}`
        : undefined),
    });
    if (options.json) process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    else {
      process.stdout.write(`交付目录：${manifest.output}\n渠道：${manifest.channel}\n`);
      process.stdout.write(`启动器修订：${manifest.launcher_revision}\n`);
      for (const file of manifest.files) process.stdout.write(`  ${file.bytes.toString().padStart(9)}  ${file.sha256}  ${file.name}\n`);
      if (manifest.remote_launchers) {
        process.stdout.write("公网启动器校验：OK\n");
        for (const item of manifest.remote_launchers) {
          process.stdout.write(`  ${item.bytes.toString().padStart(9)}  ${item.sha256}  ${item.url}\n`);
        }
      }
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
