import type { UpdateStatusLike } from "./update-presentation";

type UpdateCandidate = {
  candidate_id: string;
  version: string;
  release_summary: string;
  minimum_source_version: string;
};

type MigrationHandoff = {
  status: "pending" | "completed" | "superseded";
  source_version: string;
  target_version: string;
  handoff_path?: string;
  guide_path?: string;
  backup_path?: string;
  prompt?: string;
};

export type WorkbenchUpdateApplyStatus = {
  candidate_id: string;
  target_version: string;
  state: "running" | "ready" | "needs_user_action" | "failed";
  phase: string;
  message: string;
  started_at: string | null;
  updated_at: string | null;
  error_code: string | null;
  job_id: string | null;
  resume_available: boolean;
  migration_handoff?: MigrationHandoff | null;
  download?: { received_bytes: number; total_bytes: number };
  next_actions?: Array<{ code: string; interactive?: boolean; command?: string }>;
};

export type WorkbenchPublicReleaseAsset = {
  name: string;
  bytes: number;
  sha256: string;
  download_url: string;
};

export type WorkbenchPublicRelease = {
  schema: "zymail-release-latest-v1";
  source: "github-release-latest";
  status: "available" | "up_to_date";
  current_version: string;
  target_version: string;
  tag: string;
  release_url: string;
  checksum_manifest?: { name: string; bytes: number; sha256: string; download_url: string };
  installer_asset?: WorkbenchPublicReleaseAsset | null;
  cli_asset?: WorkbenchPublicReleaseAsset | null;
  dsh_asset?: WorkbenchPublicReleaseAsset | null;
};

export type WorkbenchUpdateStatus = {
  status: UpdateStatusLike["status"];
  current_version: string | null;
  candidate: UpdateCandidate | null;
  previous_candidate: UpdateCandidate | null;
  last_attempt_at?: string | null;
  last_success_at: string | null;
  error: { code: string } | null;
  apply?: WorkbenchUpdateApplyStatus | null;
  public_release?: WorkbenchPublicRelease | null;
  public_release_error?: { code: string } | null;
};

const updateErrorHints: Readonly<Record<string, string>> = {
  UPDATE_ACTIVE_IDENTITY_UNAVAILABLE: "尚未确认当前安装身份。",
  UPDATE_CHECK_BUSY: "另一项检查正在运行。",
  UPDATE_CHECK_INTERRUPTED: "上次检查中断。可立即重试，工作台也会稍后自动检查。",
  UPDATE_CHECK_NOT_RUN: "工作台会自动检查，也可以立即检查。",
  UPDATE_CHECK_PAUSED: "安装正在维护，维护完成后继续检查。",
  UPDATE_CONFIG_INVALID: "请联系部署方检查在线更新配置。",
  UPDATE_CONFIG_UNTRUSTED: "请联系部署方检查在线更新配置权限。",
  UPDATE_BUILD_CONFLICT: "发布版本与本机版本的校验信息不一致，请联系部署方。",
  UPDATE_INDEX_INVALID: "发布信息无法校验，请联系部署方。",
  UPDATE_REGISTRY_INVALID_METADATA: "更新服务返回的发布信息有误，请联系部署方。",
  UPDATE_INDEX_UNTRUSTED: "更新签名核验失败，请联系部署方。",
  UPDATE_REGISTRY_AUTH_REQUIRED: "请联系部署方维护更新源凭据。",
  UPDATE_REGISTRY_CA_INVALID: "请联系部署方检查更新源证书配置。",
  UPDATE_REGISTRY_NETWORK: "暂时连不上更新服务。当前版本可继续使用，网络恢复后可重试检查。",
  UPDATE_REGISTRY_NOT_FOUND: "当前渠道暂无可读取的发布版本，请联系部署方。",
  UPDATE_REGISTRY_PROXY_ERROR: "请联系部署方检查更新源代理配置。",
  UPDATE_REGISTRY_TIMEOUT: "更新服务响应超时。当前版本可继续使用，稍后可再次检查。",
  UPDATE_REGISTRY_UNAVAILABLE: "更新服务暂时繁忙。当前版本可继续使用，工作台会稍后重试。",
  UPDATE_TARGET_CHANGED: "发布版本已变化，请重新检查更新。",
  UPDATE_SOURCE_CHANGED: "本机安装已变化，请重新检查更新。",
  UPDATE_PLATFORM_UNSUPPORTED: "当前系统没有对应的安装包，请联系部署方。",
  UPDATE_STATUS_WRITE_FAILED: "无法保存检查结果。请检查磁盘空间后重试。",
  UPDATE_IN_PROGRESS: "另一个安装或更新作业正在运行，请稍后查看进度。",
  UPDATE_TRANSACTION_CONFLICT: "本机还有未完成的安装作业，请联系部署方核对。",
  UPGRADE_RECOVERY_REQUIRED: "请联系部署方核对升级恢复状态。",
  LOCAL_SESSION_REQUIRED: "请刷新工作台以恢复本地会话，再重试。",
  PLAYWRIGHT_BROWSER_LAUNCH_FAILED: "浏览器认证组件冷启动自检超时或启动失败，请点击下方「继续更新」重试。",
  PLAYWRIGHT_BROWSER_INSTALL_REQUIRED: "浏览器认证组件尚未就绪，请重试更新或按提示完成安装。",
  PLAYWRIGHT_SYSTEM_DEPS_REQUIRED: "浏览器认证组件缺少 Linux 系统依赖，请在本机终端安装后点击「继续更新」重试。",
  UPDATE_CHROMIUM_MIRROR_REQUIRED: "当前未配置受管 Chromium 镜像，请联系部署方配置镜像后重试更新。",
};

export function updateErrorHint(code?: string | null) {
  return code && Object.hasOwn(updateErrorHints, code) ? updateErrorHints[code] : undefined;
}

export function needsFreshUpdateCheck(code?: string | null) {
  return code === "UPDATE_TARGET_CHANGED" || code === "UPDATE_SOURCE_CHANGED";
}

export function canStartNewUpdate(apply?: WorkbenchUpdateApplyStatus | null) {
  return !needsFreshUpdateCheck(apply?.error_code) && apply?.phase !== "recovery_required"
    && apply?.state !== "needs_user_action";
}

export function isUpdateCheckRunning(status?: WorkbenchUpdateStatus | null) {
  const elapsed = Date.now() - Date.parse(status?.last_attempt_at ?? "");
  return status?.error?.code === "UPDATE_CHECK_INTERRUPTED" && elapsed >= 0 && elapsed < 35_000;
}

export const updateHandoffInstructions: ReadonlyMap<string, string> = new Map([
  ["CONFIG_REQUIRED", "在本机终端运行 zy-mail onboard，按提示填写邮箱信息。"],
  ["STORE_CREDENTIALS", "在本机终端运行 zy-mail onboard，按提示保存邮箱密码。"],
  ["HANDOFF_AUTOMATION_TO_AGENT", "打开「今日聚焦 → 晨间日报 → 定时设置」，按页面提示把消息发到常用 Agent 的聊天框，让它设置日报或核对原有任务。"],
  ["CONFIGURE_ENHANCEMENTS", "在本机终端运行 zy-mail onboard --enhancements，完成已启用的增强配置。"],
  ["INSTALL_LARK_CLI", "从组织批准的软件源安装 lark-cli，然后在本机终端运行 lark-cli auth login。"],
  ["AUTHENTICATE_LARK_CLI", "在本机终端运行 lark-cli auth login，按提示完成飞书授权。"],
  ["RETRY_ONLINE_VERIFICATION", "在本机终端运行 zy-mail doctor --online 重新核验。核验通过后可继续。"],
  ["RETRY_PLAYWRIGHT_PROBE", "浏览器组件启动自检未完成（常见于杀毒软件扫描或首次冷启动超过超时限制）。请直接点击下方「已完成操作，继续更新」重试。"],
  ["INSTALL_PLAYWRIGHT_CHROMIUM", "浏览器认证组件尚未安装完成，请检查网络或代理设置后点击继续更新重试。"],
  ["INSTALL_PLAYWRIGHT_SYSTEM_DEPS", "请在本机终端安装 Chromium 所需系统依赖后，再点击继续更新。"],
  ["CONFIGURE_MANAGED_CHROMIUM", "请联系部署方配置受管 Chromium 镜像后重试更新。"],
  ["RETRY_COMPLETION_CHECK", "请点击继续更新重新核验升级状态，或在本机终端运行 zy-mail doctor --online。"],
  ["INSTALL_INTERNAL_PROFILE_POLICY", "联系部署方获取并安装组织邮箱配置和收件人策略。"],
  ["INSTALL_PRIVATE_POLICY_PACKAGE", "联系部署方获取并安装适用于本机的组织策略包。"],
  ["REPLACE_INSTALLED_POLICY_PACKAGE", "联系部署方获取新的组织策略包，按指引更新后再继续。"],
]);
export const KNOWN_UPDATE_HANDOFF_CODES: ReadonlySet<string> = new Set(updateHandoffInstructions.keys());
