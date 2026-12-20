import { installerResumeCommand } from "./process.js";

const INSTALL_POLICY_ACTION_CODES = new Set([
  "INSTALL_PRIVATE_POLICY_PACKAGE",
  "INSTALL_INTERNAL_PROFILE_POLICY",
]);

const ONLINE_POLICY_REASONS = new Map([
  ["PROFILE_UNAVAILABLE", "当前账户需要组织邮箱配置。"],
  ["PROFILE_INVALID", "组织邮箱配置未通过校验。"],
  ["POLICY_INVALID", "组织收件人策略未通过校验。"],
  ["POLICY_EXPIRED", "组织收件人策略已过期。"],
  ["POLICY_INCOMPATIBLE", "组织收件人策略与此版本不兼容。"],
  ["POLICY_PACKAGE_UNAVAILABLE", "无法读取组织策略包。"],
  ["POLICY_PACKAGE_INVALID", "组织策略包未通过校验。"],
  ["POLICY_SIGNATURE_INVALID", "组织策略包未通过签名校验。"],
]);

export function onlinePolicyHandoffMessage(code, actions) {
  const reason = ONLINE_POLICY_REASONS.get(code) ??
    (actions?.some((action) => action?.code === "REPLACE_INSTALLED_POLICY_PACKAGE")
      ? "当前账户的组织收件人策略需要更新。"
      : "当前账户的组织邮箱配置或收件人策略尚未就绪。");
  if (actions?.some((action) => action?.command === "zy-mail policy install <zip>")) {
    return `${reason} 请联系软件分发方领取包含组织邮箱配置的策略 ZIP，在新终端运行 zy-mail policy install 并传入 ZIP 的本机路径。`;
  }
  if (actions?.some((action) => action?.code === "REPLACE_INSTALLED_POLICY_PACKAGE")) {
    return `${reason} 请联系软件分发方领取单独下发的策略 ZIP，更新本机策略后重试。`;
  }
  return `${reason} 请联系软件分发方为当前账户部署组织邮箱配置和有效的收件人策略。`;
}

export function replacePolicyCommand() {
  return "zy-mail policy update <zip>";
}

export function reconcilePolicyActions(actions = [], policy = {}, { platform = process.platform } = {}) {
  const available = policy?.policy_package_available;
  if (!available?.version || !Array.isArray(actions)) return actions;
  return actions.map((item) => {
    if (!INSTALL_POLICY_ACTION_CODES.has(item?.code)) return item;
    if (policy.policy_ready === true) {
      return {
        ...item,
        command: installerResumeCommand(platform),
        description: "收件人策略已保留。请联系软件分发方补齐组织邮箱配置，再重新安装 Zy-Mail 原生安装包。",
      };
    }
    return policyFailureAction(policy.policy_error || "POLICY_INVALID", { platform });
  });
}

/**
 * Recoverable policy stage failures. The old single action pointed every code at
 * `zy-mail policy status`, a read that cannot change anything, so an agent looped.
 */
export function policyFailureAction(code, { platform = process.platform } = {}) {
  if (code === "POLICY_INVALID") {
    return {
      code: "REPLACE_INSTALLED_POLICY_PACKAGE",
      command: "zy-mail policy update <zip>",
      interactive: true,
      secret: false,
      description: "本机收件人策略无法解析，原文件已保留。请领取单独下发的策略 ZIP，运行 zy-mail policy update <zip>。",
    };
  }
  if (code === "POLICY_EXPIRED") {
    return {
      code: "REPLACE_INSTALLED_POLICY_PACKAGE",
      command: "zy-mail policy update <zip>",
      interactive: true,
      secret: false,
      description: "本机收件人策略已过期。请领取单独下发的新策略 ZIP，运行 zy-mail policy update <zip>。",
    };
  }
  if (code === "PROFILE_UNAVAILABLE" || code === "PROFILE_INVALID") {
    return {
      code: "INSTALL_PRIVATE_POLICY_PACKAGE",
      command: installerResumeCommand(platform),
      interactive: false,
      secret: false,
      description: "请联系软件分发方补齐组织邮箱配置，再重新安装 Zy-Mail 原生安装包。已有收件人策略会原样保留。",
    };
  }
  return {
    code: "INSTALL_PRIVATE_POLICY_PACKAGE",
    command: installerResumeCommand(platform),
    interactive: false,
    secret: false,
    description: `本次安装未应用任何策略（${code || "未知原因"}）。请从 GitHub Releases 重新安装 Zy-Mail 原生安装包并完成首次启动向导，或向软件分发方领取策略 ZIP 后运行 zy-mail policy update <zip>。`,
  };
}
