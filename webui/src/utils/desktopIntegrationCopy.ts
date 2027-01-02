import { BRAND_DISPLAY_NAME } from "../brand";
import type { DesktopIntegrationStatus } from "./hostSurface";

export type IntegrationBadgeTone = "success" | "warning" | "danger" | "neutral";

export const INTEGRATION_ISSUE_MESSAGES: Record<string, string> = {
  CLI_WRAPPER_CONFLICT: `发现不是 ${BRAND_DISPLAY_NAME} App 管理的 zy-mail 命令。原文件已保留，未覆盖；请移走或重命名后重新检查。`,
  CLI_WRAPPER_CORRUPT: "zy-mail 命令的管理记录损坏，已停止改写。请导出脱敏诊断后处理旧记录。",
  CLI_WRAPPER_WRITE_FAILED: "无法写入 zy-mail 命令，请检查用户主目录权限。",
  CLI_WRAPPER_PATH_UPDATE_FAILED: "zy-mail 命令已写入，但无法更新终端命令路径；请检查终端配置权限。",
  CLI_WRAPPER_NOT_INSTALLED: "未能安装 App 自带的 zy-mail 命令。",
  DSH_PROFILE_BUSY: "DSH 正在使用或锁定了一个环境配置。已跳过写入；关闭 DSH 或稍后重新检查即可。",
  DSH_PLUGIN_MANAGER_BUSY: "DSH 正在执行插件操作。已跳过写入；完成或关闭 DSH 后重新检查。",
  DSH_PROFILE_INVALID: "某个 DSH 环境配置的描述文件无效，已保留原文件。",
  DSH_PATCH_UNSUPPORTED: "某个 DSH 环境配置的挂载配置格式无法安全更新，已保留原文件。",
  DSH_PLUGIN_VERIFY_FAILED: "dsh-mail 写入后未通过校验，已回滚本次改动。",
  SIDECAR_VERSION_MISMATCH: `App、产品包与 dsh-mail 版本不一致。请重新安装完整的 ${BRAND_DISPLAY_NAME} App。`,
  SIDECAR_ASSETS_UNAVAILABLE: `App 内嵌组件不完整。请重新安装完整的 ${BRAND_DISPLAY_NAME} App。`,
  DESKTOP_INTEGRATION_ROOT_MISSING: `App 内嵌组件目录不完整。请重新安装完整的 ${BRAND_DISPLAY_NAME} App。`,
  DESKTOP_INTEGRATION_TIMEOUT: "本次本机接入检查超时。可稍后重新检查。",
};

const INTEGRATION_STATUS_META: Record<string, { label: string; tone: IntegrationBadgeTone }> = {
  ready: { label: "已就绪", tone: "success" },
  installed: { label: "已同步", tone: "success" },
  synced: { label: "已同步", tone: "success" },
  unchanged: { label: "已是最新", tone: "success" },
  served_by_bundle: { label: "随包提供", tone: "success" },
  skipped: { label: "未检测到适用环境", tone: "neutral" },
  deferred: { label: "待宿主空闲后继续", tone: "warning" },
  attention: { label: "需处理", tone: "warning" },
  degraded: { label: "部分异常", tone: "warning" },
  missing: { label: "未安装", tone: "warning" },
  not_installed: { label: "未安装", tone: "warning" },
  conflict: { label: "存在冲突", tone: "danger" },
  failed: { label: "未完成", tone: "danger" },
  error: { label: "未完成", tone: "danger" },
  not_run: { label: "未执行", tone: "neutral" },
};

export function formatIntegrationStatus(status: string | undefined | null): {
  label: string;
  tone: IntegrationBadgeTone;
} {
  if (!status) return { label: "状态未知", tone: "neutral" };
  return INTEGRATION_STATUS_META[status] ?? { label: "状态未知", tone: "neutral" };
}

export function describeIntegrationIssue(code?: string | null, detail?: string | null): string {
  if (code && INTEGRATION_ISSUE_MESSAGES[code]) return INTEGRATION_ISSUE_MESSAGES[code];
  const concise = detail?.trim();
  return concise || "该组件尚未就绪。";
}

export function describeHostActivation(integration: DesktopIntegrationStatus): string {
  if (integration.status !== "ready") {
    return "邮箱本体不受影响；可点击右上角「重新检查接入」或导出脱敏诊断日志排查。";
  }
  switch (integration.hostActivation) {
    case "ready":
      return "本机命令行、技能与桌面插件均已生效";
    case "unverified":
      return "本地接入文件已就绪；如果正在使用 DSH 或其他 AI 助手，完整重启后即可生效";
    case "restart_required":
      return "本地接入文件已更新，请完整重启 DSH 或对应 AI 助手以加载新版本";
    case "not_applicable":
      return "本地接入已就绪，无需额外重启其他应用";
    default:
      return "本地接入文件已就绪；如 AI 助手尚未识别，请重启对应工具";
  }
}

export function describeCliIntegration(cli: DesktopIntegrationStatus["cli"]): string {
  if (cli.code && INTEGRATION_ISSUE_MESSAGES[cli.code]) {
    return INTEGRATION_ISSUE_MESSAGES[cli.code];
  }
  if (cli.status === "ready") {
    return cli.inPath
      ? "已配置完成，可在终端与 AI 助手中直接调用 zy-mail 命令"
      : "命令已安装，重新打开终端窗口后即可直接调用 zy-mail";
  }
  return cli.detail?.trim() || "命令尚未就绪，可点击右上角「重新检查接入」重试";
}

export function describeSkillsIntegration(skills: DesktopIntegrationStatus["skills"]): string {
  if (skills.code && INTEGRATION_ISSUE_MESSAGES[skills.code]) {
    return INTEGRATION_ISSUE_MESSAGES[skills.code];
  }
  const activeHosts = Array.from(
    new Set([...(skills.hosts ?? []), ...(skills.unchanged ?? [])].filter(Boolean)),
  );
  const skipped = (skills.skippedHosts ?? []).filter(Boolean);
  const hasDsh = skipped.includes("dsh");
  const otherSkipped = skipped.filter((host) => host !== "dsh");
  if (activeHosts.length > 0) {
    const notes: string[] = [];
    if (hasDsh) {
      notes.push("DSH 的技能由 dsh-mail 插件内置提供，无需单独同步");
    }
    if (otherSkipped.length > 0) {
      notes.push(`${otherSkipped.join("、")} 的技能由对应插件内置提供，无需单独同步`);
    }
    const skippedNote = notes.length > 0 ? `（${notes.join("；")}）` : "";
    return `已为以下 AI 工具同步技能：${activeHosts.join("、")}${skippedNote}`;
  }
  if (skipped.length > 0) {
    if (hasDsh && otherSkipped.length === 0) {
      return "DSH 的技能由 dsh-mail 插件内置提供，无需单独同步";
    }
    const labels = skipped.map((host) => (host === "dsh" ? "DSH" : host));
    return `${labels.join("、")} 的技能由对应插件内置提供，无需单独同步`;
  }
  if (skills.status === "skipped") {
    return "本机未检测到需要同步技能的 AI 工具";
  }
  return skills.detail?.trim() || "尚未完成技能同步，可点击右上角「重新检查接入」重试";
}

export function describeDshPluginIntegration(dshPlugin: DesktopIntegrationStatus["dshPlugin"]): {
  summary: string;
  tooltip?: string;
} {
  if (dshPlugin.code && INTEGRATION_ISSUE_MESSAGES[dshPlugin.code]) {
    return { summary: INTEGRATION_ISSUE_MESSAGES[dshPlugin.code] };
  }
  const profiles = (dshPlugin.profiles ?? []).filter(Boolean);
  if (profiles.length > 0) {
    if (profiles.length <= 4) {
      return {
        summary: `已关联 ${profiles.length} 个 DSH 环境（${profiles.join("、")}）`,
      };
    }
    return {
      summary: `已关联 ${profiles.length} 个 DSH 环境（${profiles.slice(0, 4).join("、")} 等）`,
      tooltip: `全部已关联环境：${profiles.join("、")}`,
    };
  }
  if (dshPlugin.status === "skipped" || dshPlugin.code === "DSH_NOT_DETECTED") {
    return { summary: "本机未检测到 DSH，不影响独立桌面端使用" };
  }
  return { summary: dshPlugin.detail?.trim() || "DSH 插件已就绪" };
}
