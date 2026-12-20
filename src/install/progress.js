import { onlinePolicyHandoffMessage } from "./policy-actions.js";
import { NATIVE_INSTALLER_URL } from "./process.js";

export const INSTALL_PROGRESS_PREFIX = "ZYMAIL_INSTALL_PROGRESS ";
export const WORKBENCH_GUIDE = "在工作台打开「上手指南 → 早晨开工」。";
export const DAILY_HANDOFF_STATUS = "邮箱和工作台已就绪，日报待设置或核对。";
export const DAILY_HANDOFF_GUIDE = "在工作台打开「上手指南 → 早晨开工」。按页面提示把消息发到常用 Agent 的聊天框，请它设置日报或核对原有任务。也可稍后从「今日聚焦 → 晨间日报 → 定时设置」回来。";

const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const LOCAL_WEBUI_URL = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const INSTALL_STAGES = {
  target: "已确定目标版本",
  install: "正在运行 Zy-Mail 安装器",
  restore: "正在校验并展开安装文件",
  policy_check: "正在检查组织邮箱配置和收件人策略",
  npm: "正在通过 npm 准备程序依赖",
  offline_runtime: "正在校验并解包离线依赖",
  runtime_reused: "已复用此前准备的程序和依赖",
  browser_check: "正在检查内置浏览器组件（Chromium）",
  chromium_download: "正在下载 Chromium 组件",
  chromium_offline: "正在校验并解压 Chromium 离线包",
  browser_cache: "已复用缓存中的 Chromium",
  browser_download: "Chromium 已下载并通过启动检查",
  browser_offline_bundle: "Chromium 离线组件已通过启动检查",
  activate: "正在启动工作台服务",
  verify: "正在检查运行状态",
};
const ARTIFACTS = {
  index: "可用版本信息",
  application: "Zy-Mail 程序包",
  macos_linux: "平台安装包",
  windows: "Windows 安装包",
};
const TRANSFER_STAGES = { metadata: "正在读取", download: "正在下载", verified: "已校验" };
const ACTIVE = new Set([
  "install",
  "restore",
  "policy_check",
  "npm",
  "offline_runtime",
  "browser_check",
  "chromium_download",
  "chromium_offline",
  "activate",
  "verify",
]);
const ENHANCEMENT_LABELS = {
  classification: "分类偏好",
  obsidian: "Obsidian 笔记",
  feishu: "飞书通知",
  automation: "晨间日报",
};
const PHASE_LABELS = {
  configuration: "待填写基础配置（姓名与工作邮箱）",
  credentials: "待保存邮箱密码并完成首次登录",
  authentication: "待完成邮箱登录与二次验证（2FA）",
  browser: "待准备 Chromium 浏览器组件",
  service: "待修复或启动本地 WebUI 后台服务",
  enhancements: "待完成可选增强配置",
  handoff: "待完成交互交接",
};

function safeVersion(value) {
  return typeof value === "string" && value.length <= 50 && STABLE_VERSION.test(value) ? value : null;
}

export function safeWebuiUrl(value) {
  if (typeof value !== "string") return null;
  const match = LOCAL_WEBUI_URL.exec(value.trim());
  if (!match) return null;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? value.trim() : null;
}

export function supportsTerminalColor(stream = process.stdout) {
  return stream?.isTTY === true && process.env.TERM !== "dumb" && !process.env.NO_COLOR;
}

export function createTerminalStyle(stream = process.stdout) {
  const color = supportsTerminalColor(stream);
  const wrap = (open, close) => (color ? (value) => `${open}${value}${close}` : (value) => String(value));
  return {
    color,
    bold: wrap("\x1b[1m", "\x1b[22m"),
    dim: wrap("\x1b[2m", "\x1b[22m"),
    cyan: wrap("\x1b[36m", "\x1b[39m"),
    green: wrap("\x1b[32m", "\x1b[39m"),
    yellow: wrap("\x1b[33m", "\x1b[39m"),
    red: wrap("\x1b[31m", "\x1b[39m"),
  };
}

export function formatInstallBanner({ title, subtitle = "", stream = process.stdout } = {}) {
  const s = createTerminalStyle(stream);
  if (s.color) {
    return `\n${s.cyan("✦")} ${s.bold(title)}${subtitle ? `\n  ${s.dim(subtitle)}` : ""}\n`;
  }
  return `✦ ${title}${subtitle ? ` — ${subtitle}` : ""}`;
}

export function styleHumanResultLines(lines, status, stream = process.stdout) {
  const s = createTerminalStyle(stream);
  if (!s.color || !Array.isArray(lines)) return lines;
  const paintInline = (text) => String(text)
    .replace(/(https?:\/\/127\.0\.0\.1:\d{1,5}[^\s）)]*)/gu, (url) => s.cyan(url))
    .replace(/`([^`]+)`/gu, (_full, cmd) => `\`${s.cyan(cmd)}\``);

  return lines.map((line, index) => {
    if (index === 0) {
      if (status === "ready" || line.startsWith("🎉🎉")) return s.green(s.bold(line));
      if (status === "needs_user_action") return s.yellow(s.bold(line));
      return s.red(s.bold(line));
    }
    const field = /^(\s{2}(?:版本|工作台|服务管理|当前阶段|错误码|原因|备份路径))(\s+)(.+)$/u.exec(line);
    if (field) {
      const value = field[1].trim() === "工作台" ? s.cyan(field[3]) : paintInline(field[3]);
      return `${s.dim(field[1])}${field[2]}${value}`;
    }
    if (/^(?:下一步：|完成闭环（按顺序执行）：|Windows 完成闭环（按顺序执行）：|可选功能还没有开启.*)$/u.test(line)) {
      return s.bold(line);
    }
    const numbered = /^(\d+\.\s+)(.+)$/u.exec(line);
    if (numbered) return `${s.cyan(numbered[1])}${paintInline(numbered[2])}`;
    if (line.startsWith("- ")) return `${s.dim("- ")}${paintInline(line.slice(2))}`;
    if (line.startsWith("提示：")) return s.dim(paintInline(line));
    return paintInline(line);
  });
}

export function reportInstallProgress(listener, event) {
  try { listener?.(event); } catch { } // Progress is advisory.
}

export function parseInstallProgress(line) {
  if (line.length > 150 || !line.startsWith(INSTALL_PROGRESS_PREFIX)) return null;
  try {
    const { stage, percent, totalMiB } = JSON.parse(line.slice(INSTALL_PROGRESS_PREFIX.length));
    // Only installer phases and browser counters can reach the terminal from the child.
    if (typeof stage !== "string" || !Object.hasOwn(INSTALL_STAGES, stage)
      || stage === "install" || stage === "restore" || stage === "target") return null;
    return stage === "chromium_download" && Number.isInteger(percent) && percent >= 0 && percent <= 100
      && Number.isFinite(totalMiB) && totalMiB > 0 && totalMiB <= 4096 ? { stage, percent, totalMiB } : { stage };
  } catch {
    return null;
  }
}

function bytesLabel(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function artifactDisplayName(artifact, version) {
  if (artifact === "application") return version ? `Zy-Mail v${version} 程序包` : "Zy-Mail 程序包";
  if (artifact === "macos_linux") return version ? `平台安装包 v${version}` : "平台安装包";
  if (artifact === "windows") return version ? `Windows 安装包 v${version}` : "Windows 安装包";
  return ARTIFACTS[artifact] ?? "";
}

function prefixVerb(verb, target) {
  return /^[A-Za-z0-9]/u.test(target) ? `${verb} ${target}` : `${verb}${target}`;
}

function suffixState(target, state) {
  return /[A-Za-z0-9]$/u.test(target) ? `${target} ${state}` : `${target}${state}`;
}

function versionAvailabilityLabel(version) {
  return version ? `已确认当前渠道提供 Zy-Mail v${version}` : "已确认当前渠道的可用版本";
}

export function describeInstallProgress(event = {}, elapsed = 0) {
  const { stage, artifact, phase, receivedBytes, totalBytes, percent, totalMiB, version, sourceVersion, resume } = event;
  const ver = safeVersion(version);
  const srcVer = safeVersion(sourceVersion);

  if (artifact === "index" && phase === "verified") return `${versionAvailabilityLabel(ver)}。`;
  if (artifact && Object.hasOwn(ARTIFACTS, artifact) && Object.hasOwn(TRANSFER_STAGES, phase)) {
    const name = artifactDisplayName(artifact, ver);
    const label = phase === "verified" ? suffixState(name, TRANSFER_STAGES.verified) : prefixVerb(TRANSFER_STAGES[phase], name);
    const details = [];
    if (phase === "download" && Number.isSafeInteger(receivedBytes) && receivedBytes >= 0) {
      details.push(Number.isSafeInteger(totalBytes) && totalBytes > 0
        ? `${Math.floor(receivedBytes * 100 / totalBytes)}% · ${bytesLabel(receivedBytes)} / ${bytesLabel(totalBytes)}`
        : bytesLabel(receivedBytes));
    } else if (phase === "verified" && Number.isSafeInteger(totalBytes) && totalBytes > 0) {
      details.push(bytesLabel(totalBytes));
    }
    if (elapsed > 0) details.push(`已用时 ${elapsed} 秒`);
    return details.length ? `${label}（${details.join("，")}）` : `${label}。`;
  }

  if (stage === "target") {
    if (srcVer && ver) return `准备升级 Zy-Mail v${srcVer} → v${ver}`;
    if (ver) return `准备安装 Zy-Mail v${ver}`;
    return INSTALL_STAGES.target;
  }

  let label = Object.hasOwn(INSTALL_STAGES, stage) ? INSTALL_STAGES[stage] : null;
  if (!label) return null;
  if (stage === "restore" && ver) {
    label = resume === true ? `正在复核已保留的 Zy-Mail v${ver} 安装文件` : `正在校验并展开 Zy-Mail v${ver} 安装文件`;
  } else if (stage === "install") {
    if (srcVer && ver) label = `${resume === true ? "继续更新" : "正在升级"} Zy-Mail v${srcVer} → v${ver}`;
    else if (ver) label = `${resume === true ? "继续安装" : "正在安装"} Zy-Mail v${ver}`;
  } else if (stage === "verify" && ver) {
    label = `正在校验 Zy-Mail v${ver} 运行状态与工作台服务`;
  }

  const details = [];
  if (stage === "chromium_download" && percent !== undefined) details.push(`当前文件 ${percent}% · ${totalMiB} MiB`);
  if (elapsed > 0) details.push(`已用时 ${elapsed} 秒`);
  return details.length ? `${label}（${details.join("，")}）` : `${label}。`;
}

function progressGroup(event) {
  if (event.artifact) return `artifact:${event.artifact}`;
  if (event.stage === "browser_check" || event.stage?.startsWith("chromium_") || event.stage?.startsWith("browser_")) {
    return "browser";
  }
  return `stage:${event.stage}`;
}

function isGroupWaiting(event) {
  if (event.artifact) return event.phase !== "verified";
  return ACTIVE.has(event.stage);
}

function progressBar(percent, width, s) {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  const empty = width - filled;
  return `${s.cyan("━".repeat(filled))}${s.dim("─".repeat(empty))}`;
}

function settledLabel(event, s) {
  const ver = safeVersion(event.version);
  const srcVer = safeVersion(event.sourceVersion);
  if (event.artifact === "index") return versionAvailabilityLabel(ver);
  if (event.artifact) {
    const name = artifactDisplayName(event.artifact, ver);
    return suffixState(name, "已校验");
  }
  switch (event.stage) {
    case "restore":
      if (event.resume === true) return "已恢复并校验本次安装文件";
      return ver ? `Zy-Mail v${ver} 安装文件已校验并展开` : "安装文件已校验并展开";
    case "install":
      if (srcVer && ver) return `Zy-Mail v${srcVer} → v${ver} 安装器已完成`;
      return ver ? `Zy-Mail v${ver} 安装器已完成` : "Zy-Mail 安装器已完成";
    case "npm":
      return "已通过 npm 准备程序依赖";
    case "policy_check":
      return "已检查组织邮箱配置和收件人策略";
    case "offline_runtime":
      return "已解包并校验离线依赖";
    case "activate":
      return "已激活版本并注册工作台服务";
    case "verify":
      return ver ? `Zy-Mail v${ver} 运行状态与工作台服务已就绪` : "运行状态与工作台服务已就绪";
    case "browser_check":
      return "内置浏览器组件（Chromium）检查完成";
    case "chromium_download":
    case "browser_download":
      return "Chromium 已下载并通过启动检查";
    case "chromium_offline":
    case "browser_offline_bundle":
      return "Chromium 离线组件已通过启动检查";
    default:
      return describeInstallProgress(event).replace(/。$/u, "");
  }
}

export function createTerminalInstallProgress(output) {
  const tty = output?.isTTY === true && process.env.TERM !== "dumb";
  const s = createTerminalStyle(output);
  let group;
  let event;
  let groupStarted = 0;
  let lastShown = 0;
  let open = false;
  let frameIndex = 0;
  let knownVersion = null;
  let knownSourceVersion = null;
  let knownTotalBytes;

  function enrich(next) {
    const ver = safeVersion(next.version) ?? knownVersion;
    const srcVer = safeVersion(next.sourceVersion) ?? knownSourceVersion;
    if (ver) knownVersion = ver;
    if (srcVer) knownSourceVersion = srcVer;
    const totalBytes = Number.isSafeInteger(next.totalBytes) && next.totalBytes > 0
      ? next.totalBytes
      : (next.artifact && next.artifact === event?.artifact ? knownTotalBytes : undefined);
    knownTotalBytes = next.artifact ? totalBytes : undefined;
    return {
      ...next,
      ...(ver ? { version: ver } : {}),
      ...(srcVer ? { sourceVersion: srcVer } : {}),
      ...(totalBytes !== undefined ? { totalBytes } : {}),
    };
  }

  function formatTtyActive(current, elapsed) {
    const spinner = s.cyan(SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length]);
    const columns = Number.isInteger(output?.columns) ? output.columns : 100;
    const barWidth = columns >= 80 ? 16 : columns >= 64 ? 10 : 0;
    const ver = safeVersion(current.version);
    const dur = formatDuration(elapsed);

    if (current.artifact) {
      const name = artifactDisplayName(current.artifact, ver);
      const base = prefixVerb(TRANSFER_STAGES[current.phase], name);
      if (current.phase === "download" && Number.isSafeInteger(current.receivedBytes) && current.receivedBytes >= 0) {
        if (Number.isSafeInteger(current.totalBytes) && current.totalBytes > 0) {
          const pct = Math.min(100, Math.floor((current.receivedBytes * 100) / current.totalBytes));
          const stats = `${String(pct).padStart(3, " ")}% · ${bytesLabel(current.receivedBytes)} / ${bytesLabel(current.totalBytes)}${dur ? ` · ${dur}` : ""}`;
          const bar = barWidth > 0 ? `  ${progressBar(pct, barWidth, s)}` : "";
          return `  ${spinner} ${base}${bar}  ${s.dim(stats)}`;
        }
        const stats = `${bytesLabel(current.receivedBytes)}${dur ? ` · ${dur}` : ""}`;
        return `  ${spinner} ${base}  ${s.dim(stats)}`;
      }
      return `  ${spinner} ${base}${dur ? s.dim(` · ${dur}`) : ""}`;
    }

    if (current.stage === "chromium_download" && current.percent !== undefined) {
      const stats = `${String(current.percent).padStart(3, " ")}% · ${current.totalMiB} MiB${dur ? ` · ${dur}` : ""}`;
      const bar = barWidth > 0 ? `  ${progressBar(current.percent, barWidth, s)}` : "";
      return `  ${spinner} ${INSTALL_STAGES.chromium_download}${bar}  ${s.dim(stats)}`;
    }

    const text = describeInstallProgress(current).replace(/。$/u, "");
    return `  ${spinner} ${text}${dur ? s.dim(` (${dur})`) : ""}`;
  }

  function formatTtySettled(current, elapsed, outcome = "ready") {
    const dur = formatDuration(elapsed);
    const metaParts = [];
    if (current.artifact && current.artifact !== "index" && Number.isSafeInteger(current.totalBytes) && current.totalBytes > 0) {
      metaParts.push(bytesLabel(current.totalBytes));
    }
    if (dur) metaParts.push(dur);
    const meta = metaParts.length ? ` ${s.dim(`(${metaParts.join(" · ")})`)}` : "";

    if (outcome === "failed" || outcome === "needs_user_action") {
      const icon = outcome === "failed" ? s.red("✖") : s.yellow("●");
      const raw = describeInstallProgress(current, 0).replace(/。$/u, "");
      return `  ${icon} ${raw}${meta}`;
    }
    return `  ${s.green("✔")} ${settledLabel(current, s)}${meta}`;
  }

  function renderTtyTransition(nextGroup) {
    if (!open || !event) return;
    const elapsed = Math.floor((performance.now() - groupStarted) / 1000);
    let line;
    if (group === "stage:install" && nextGroup !== "stage:verify" && nextGroup !== "stage:restore") {
      const ver = safeVersion(event.version);
      const srcVer = safeVersion(event.sourceVersion);
      const label = event.resume === true
        ? describeInstallProgress(event).replace(/。$/u, "")
        : srcVer && ver ? `开始升级 Zy-Mail v${srcVer} → v${ver}`
          : ver ? `开始安装 Zy-Mail v${ver}` : "开始运行 Zy-Mail 安装器";
      line = `  ${s.cyan("▸")} ${label}…`;
    } else if (group === "stage:npm" && nextGroup === "stage:offline_runtime") {
      line = `  ${s.yellow("!")} 未能通过 npm 准备依赖，切换至离线依赖包`;
    } else {
      line = formatTtySettled(event, elapsed, "ready");
    }
    output.write(`\r\u001b[2K${line}\n`);
    open = false;
  }

  function render() {
    if (!event) return;
    const waiting = isGroupWaiting(event);
    const elapsed = Math.floor((performance.now() - groupStarted) / 1000);

    if (tty) {
      if (event.stage === "target") {
        const line = describeInstallProgress(event);
        output.write(`${open ? "\r\u001b[2K" : ""}  ${s.cyan("→")} ${s.bold(line)}\n`);
        open = false;
        lastShown = performance.now();
        return;
      }
      const line = waiting ? formatTtyActive(event, elapsed) : formatTtySettled(event, elapsed, "ready");
      output.write(`${open ? "\r\u001b[2K" : ""}${line}${waiting ? "" : "\n"}`);
      open = waiting;
      lastShown = performance.now();
      return;
    }

    // Non-TTY fallback: plain single lines, zero ANSI escape sequences or \r overwrites.
    const raw = describeInstallProgress(event, waiting ? elapsed : 0);
    if (!raw) return;
    const prefix = event.stage === "target" ? "→" : waiting ? "·" : "✔";
    output.write(`  ${prefix} ${raw}\n`);
    lastShown = performance.now();
  }

  const intervalMs = tty ? 120 : 5_000;
  const timer = setInterval(() => {
    if (!event || !isGroupWaiting(event)) return;
    if (tty) {
      frameIndex += 1;
      render();
    } else if (performance.now() - lastShown >= 4_900) {
      render();
    }
  }, intervalMs);
  timer.unref();

  return {
    report(next) {
      if (!next || !(Object.hasOwn(INSTALL_STAGES, next.stage) || Object.hasOwn(ARTIFACTS, next.artifact))) return;
      const nextGroup = progressGroup(next);
      const enriched = enrich(next);
      const prevPhase = event?.phase;
      const prevStage = event?.stage;
      const sameGroup = nextGroup === group;

      if (!sameGroup) {
        if (tty) renderTtyTransition(nextGroup);
        group = nextGroup;
        groupStarted = performance.now();
        frameIndex = 0;
        event = enriched;
        render();
        return;
      }

      event = enriched;
      const phaseChanged = Boolean(enriched.artifact && enriched.phase !== prevPhase);
      const stageChanged = Boolean(enriched.stage && enriched.stage !== prevStage);
      const finished = !isGroupWaiting(enriched);
      const transferEnded = (enriched.receivedBytes === enriched.totalBytes && Number.isSafeInteger(enriched.receivedBytes))
        || enriched.percent === 100;
      const throttleMs = tty ? 100 : 2_000;
      if (finished || phaseChanged || stageChanged || transferEnded || performance.now() - lastShown >= throttleMs) {
        render();
      }
    },
    close({ status } = {}) {
      clearInterval(timer);
      if (tty && open && event) {
        const elapsed = Math.floor((performance.now() - groupStarted) / 1000);
        if (status === "ready" || status === "failed" || status === "needs_user_action") {
          output.write(`\r\u001b[2K${formatTtySettled(event, elapsed, status)}\n`);
        } else {
          output.write("\n");
        }
        open = false;
      }
    },
  };
}

function resumeCommandFor() {
  return NATIVE_INSTALLER_URL;
}

function describeNextAction(action) {
  if (action?.command === "zy-mail onboard") return "完成基础配置与邮箱密码保存：zy-mail onboard";
  if (action?.command === "zy-mail login") return "完成邮箱登录与二次验证（2FA）：zy-mail login";
  if (action?.command === "zy-mail doctor --online") return "执行在线状态核验：zy-mail doctor --online";
  if (action?.command) return `执行命令：${action.command}`;
  if (action?.code === "INSTALL_PLAYWRIGHT_CHROMIUM") return "联网下载或放入 Chromium 可选离线包后继续";
  if (action?.code === "PROVIDE_CHROMIUM_OFFLINE_PACKAGE") return "将对应平台的 Chromium 离线包放入 packages/ 目录";
  return `请按提示完成交接项：${action?.code || "继续处理"}`;
}

export function isOnlineDailyHandoff({ status, data } = {}) {
  const actions = data?.next_actions;
  return status === "needs_user_action" && Boolean(safeWebuiUrl(data?.webui_url)) && !data.setup_url
    && Array.isArray(actions) && actions.length > 0 && actions.every((item) => item.code === "HANDOFF_AUTOMATION_TO_AGENT");
}

export function formatOnlineInstallSummary(result, {
  platform = process.platform, color = false, automationPromptSuppressed = false,
} = {}) {
  const s = {
    color,
    bold: color ? (v) => `\x1b[1m${v}\x1b[22m` : (v) => String(v),
    dim: color ? (v) => `\x1b[2m${v}\x1b[22m` : (v) => String(v),
    cyan: color ? (v) => `\x1b[36m${v}\x1b[39m` : (v) => String(v),
    green: color ? (v) => `\x1b[32m${v}\x1b[39m` : (v) => String(v),
    yellow: color ? (v) => `\x1b[33m${v}\x1b[39m` : (v) => String(v),
    red: color ? (v) => `\x1b[31m${v}\x1b[39m` : (v) => String(v),
  };
  const { status, code, message, data = {} } = result ?? {};
  const targetVersion = safeVersion(data.target_version);
  const sourceVersion = safeVersion(data.source_version);
  const versionTag = targetVersion ? `v${targetVersion}` : "";
  const versionFlow = sourceVersion && targetVersion
    ? `v${sourceVersion} → v${targetVersion}`
    : (versionTag || "当前版本");
  const webuiUrl = safeWebuiUrl(data.webui_url);
  const resumeCmd = resumeCommandFor(platform);
  const lines = [];

  const pushNextSteps = (steps) => {
    lines.push("");
    lines.push(s.bold("下一步："));
    steps.forEach((step, idx) => {
      lines.push(`  ${s.cyan(`${idx + 1}.`)} ${step}`);
    });
  };

  if (data.migration_handoff?.status === "pending" && data.migration_handoff.prompt) {
    lines.push(s.yellow(s.bold(`Zy-Mail${versionTag ? ` ${versionTag}` : ""} 已暂存，旧数据待迁移`)));
    lines.push("");
    lines.push(`  ${s.dim("版本")}      ${versionFlow}`);
    if (sourceVersion) lines.push(`  ${s.dim("活动版本")}  v${sourceVersion}`);
    if (data.migration_handoff.backup_path) {
      lines.push(`  ${s.dim("备份路径")}  ${data.migration_handoff.backup_path}`);
    }
    pushNextSteps([
      `将以下迁移提示词交给 AI 助手，在隔离副本核验后合入旧数据：\n     ${data.migration_handoff.prompt}`,
      `完成迁移和版本切换后验收：${s.cyan("zy-mail doctor --online")}`,
    ]);
    return `\n${lines.join("\n")}\n`;
  }

  if (status === "ready") {
    const headline = code === "UPDATE_ALREADY_CURRENT" ? message : sourceVersion && targetVersion
      ? `Zy-Mail 已更新至 v${targetVersion}`
      : `Zy-Mail${versionTag ? ` ${versionTag}` : ""} 安装完成`;
    lines.push(s.green(s.bold(headline)));
    lines.push("");
    lines.push(`  ${s.dim("版本")}      ${versionFlow}`);
    if (webuiUrl) lines.push(`  ${s.bold("打开工作台")}  ${s.cyan(webuiUrl)}`);
    else lines.push(`  查看工作台地址  ${s.cyan("zy-mail webui status")}`);

    const steps = [];
    if (!sourceVersion && code !== "UPDATE_ALREADY_CURRENT") steps.push(WORKBENCH_GUIDE);
    if (data.dsh_plugin?.status === "installed") {
      steps.push("重启 DSH 客户端（完全退出后重新打开）以加载邮件入口");
    } else if (data.dsh_plugin?.status === "deferred") {
      steps.push("先打开一次 DSH 完成初始化，再从 DSH 插件市场安装 dsh-coremail 邮件插件");
    }
    if (!sourceVersion && Array.isArray(data.disabled_enhancements) && data.disabled_enhancements.length) {
      const names = data.disabled_enhancements.map((id) => ENHANCEMENT_LABELS[id]).filter(Boolean);
      if (names.length) {
        steps.push(`按需开启可选功能（${names.join("、")}，不影响收发邮件）：${s.cyan("zy-mail onboard --enhancements")}`);
      }
    }
    if (safeVersion(data.policy_package_available?.version)) {
      steps.push(`已保留当前收件人名单；如需改用随包策略 v${data.policy_package_available.version}，请执行：${s.cyan("zy-mail policy update <zip>")}`);
    }
    if (steps.length) pushNextSteps(steps);
    if (!sourceVersion) {
      lines.push("");
      lines.push(`  ${s.dim("后续升级：点击工作台左上角版本号或运行 zy-mail update check 查看 GitHub Release 的最新版本。")}`);
    }
    return `\n${lines.join("\n")}\n`;
  }

  if (status === "needs_user_action") {
    const actions = Array.isArray(data.next_actions) ? data.next_actions : [];
    if (data.phase === "policy") {
      lines.push(s.yellow(s.bold(`⚠ Zy-Mail${versionTag ? ` ${versionTag}` : ""} 暂停安装，等待组织配置`)));
      lines.push("");
      lines.push(`  ${onlinePolicyHandoffMessage(data.error_code ?? code, actions)}`);
      lines.push("");
      lines.push("  部署完成后，请从 GitHub Releases 重新安装 Zy-Mail 原生安装包。");
      lines.push(`  ${s.cyan(resumeCmd)}`);
      return `\n${lines.join("\n")}\n`;
    }
    if (isOnlineDailyHandoff(result)) {
      lines.push(s.green(s.bold(DAILY_HANDOFF_STATUS)));
      lines.push("");
      lines.push(`  ${s.dim("版本")}      ${versionFlow}`);
      lines.push(`  ${s.bold("打开工作台")}  ${s.cyan(webuiUrl)}`);
      pushNextSteps([
        automationPromptSuppressed ? WORKBENCH_GUIDE : DAILY_HANDOFF_GUIDE,
        `完成后执行在线验收：${s.cyan("zy-mail doctor --online")}`,
      ]);
      return `\n${lines.join("\n")}\n`;
    }

    if (code === "UPDATE_DEVICE_POLICY_REQUIRED" || code === "UPDATE_NOT_CONFIGURED") {
      lines.push(s.yellow(s.bold(`⚠ Zy-Mail${versionTag ? ` ${versionTag}` : ""} 需要完成环境或策略交接`)));
      lines.push("");
      lines.push(`  ${s.dim("说明")}      ${message || "请按管理员指引继续。"}`);
      if (code === "UPDATE_DEVICE_POLICY_REQUIRED") {
        pushNextSteps([
          `若已有通过发布包或工作台安装的版本，请在工作台「软件更新」或运行 ${s.cyan("zy-mail update check")} 升级`,
          `若需使用设备托管渠道，请联系管理员下发设备更新策略（updates.json）后重试：${s.cyan(resumeCmd)}`,
        ]);
      } else {
        pushNextSteps([
          "请联系管理员下发 Zy-Mail 在线安装配置（updates.json），或从 GitHub Releases 下载 Zy-Mail 原生安装包",
          `配置完成后从 GitHub Releases 重新安装 Zy-Mail 原生安装包：${s.cyan(resumeCmd)}`,
        ]);
      }
      return `\n${lines.join("\n")}\n`;
    }

    lines.push(s.yellow(s.bold(`⚠ Zy-Mail${versionTag ? ` ${versionTag}` : ""} 还差一步操作即可完成`)));
    lines.push("");
    if (targetVersion) lines.push(`  ${s.dim("目标版本")}  ${versionFlow}`);
    if (data.phase) lines.push(`  ${s.dim("当前阶段")}  ${PHASE_LABELS[data.phase] || data.phase}`);
    if (message) lines.push(`  ${s.dim("说明")}      ${message}`);
    const steps = actions.map((action) => describeNextAction(action));
    if (/^zy-mail update apply --candidate [a-f0-9]{64}$/u.test(data.continue_command ?? "")) {
      const setupUrl = typeof data.setup_url === "string" && data.setup_url.endsWith("/setup")
        ? safeWebuiUrl(data.setup_url.slice(0, -6)) : null;
      if (data.setup_start_menu) steps.push("从 Windows 开始菜单打开「Zy-Mail 邮箱设置」。");
      if (setupUrl) steps.push(`打开邮箱设置：${s.cyan(`${setupUrl}/setup`)}`);
      steps.push(`在本机继续本次作业：${s.cyan(data.continue_command)}`);
    } else {
      steps.push(`完成后重新打开 Zy-Mail 原生 App，或从 GitHub Releases 重新安装：${s.cyan(resumeCmd)}`);
    }
    pushNextSteps(steps);
    return `\n${lines.join("\n")}\n`;
  }

  if (data.phase === "recovery_required") {
    lines.push(s.red(s.bold("Zy-Mail 安装需要协助恢复")), "");
    if (targetVersion) lines.push(`  ${s.dim("目标版本")}  ${versionFlow}`);
    if (typeof data.job_id === "string" && /^up_[a-f0-9-]{1,64}$/u.test(data.job_id)) {
      lines.push(`  ${s.dim("作业编号")}  ${data.job_id}`);
    }
    if (code) lines.push(`  ${s.dim("错误码")}    ${code}`);
    lines.push("", "  请保留当前作业，联系部署方核对恢复状态并提供上方信息。");
    return `\n${lines.join("\n")}\n`;
  }

  if (code === "UPDATE_TARGET_CHANGED") {
    if (data.reason === "no_newer_version") {
      lines.push(s.yellow(s.bold("⚠ 当前渠道暂无可安装的更新")), "", `  ${message}`);
    } else {
      lines.push(s.yellow(s.bold("⚠ 安装期间可用版本信息发生变化")), "");
      lines.push("  本次安装已停止。运行 zy-mail update check 可获取当前可用版本。", "");
      lines.push(`  ${s.cyan(resumeCmd)}`, "");
      lines.push("  如果再次出现，请将错误码发给软件分发方。");
      lines.push(`  ${s.dim("错误码")}    ${code}`);
    }
    return `\n${lines.join("\n")}\n`;
  }

  lines.push(s.red(s.bold(`✖ Zy-Mail${versionTag ? ` ${versionTag}` : ""} 安装未完成`)));
  lines.push("");
  if (targetVersion) lines.push(`  ${s.dim("目标版本")}  ${versionFlow}`);
  lines.push(`  ${s.dim("原因")}      ${message || "在线安装未完成。请检查本机安装状态后重试。"}`);
  if (code) lines.push(`  ${s.dim("错误码")}    ${code}`);
  pushNextSteps([
    `排查上述原因后从 GitHub Releases 重新安装 Zy-Mail 原生安装包：${s.cyan(resumeCmd)}`,
    `如需诊断本机环境与服务状态：${s.cyan("zy-mail doctor --online")}`,
  ]);
  return `\n${lines.join("\n")}\n`;
}
