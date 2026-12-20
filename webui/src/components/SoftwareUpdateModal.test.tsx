import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SoftwareUpdateModal, type WorkbenchUpdateApplyStatus, type WorkbenchUpdateStatus, updateErrorHint } from "./SoftwareUpdateModal";

const candidate = {
  candidate_id: "a".repeat(64),
  version: "1.19.0",
  minimum_source_version: "1.18.0",
  release_summary: "发行摘要",
};
const available: WorkbenchUpdateStatus = {
  status: "available",
  current_version: "1.18.1",
  candidate,
  previous_candidate: null,
  last_success_at: "2026-11-19T00:00:00.000Z",
  error: null,
};
const running: WorkbenchUpdateApplyStatus = {
  candidate_id: candidate.candidate_id,
  target_version: candidate.version,
  state: "running",
  phase: "preparing",
  message: "正在下载更新包（40%）",
  started_at: "2026-11-19T00:01:00.000Z",
  updated_at: "2026-11-19T00:01:05.000Z",
  error_code: null,
  job_id: "up_1",
  resume_available: false,
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onApplyUpdate = vi.fn();
const onCheckUpdate = vi.fn();
const onReloadPage = vi.fn();
const render = (props: Partial<ComponentProps<typeof SoftwareUpdateModal>>) => act(async () => {
  root.render(<SoftwareUpdateModal
    status={available}
    opener={null}
    onApplyUpdate={onApplyUpdate}
    onCheckUpdate={onCheckUpdate}
    onClose={vi.fn()}
    onLater={vi.fn()}
    onReconnectUpdate={vi.fn()}
    onReloadPage={onReloadPage}
    {...props}
  />);
});
const findButton = (label: string) => Array.from(host.querySelectorAll("button")).find((button) => button.textContent === label);
const click = (label: string) => act(async () => {
  const button = findButton(label);
  expect(button, label).toBeDefined();
  button!.click();
});

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

test("offers installation for an old source and keeps cached release notes read-only after check failure", async () => {
  await render({ status: { ...available, current_version: "1.17.9" } });
  expect(host.textContent).toContain("v1.19.0");
  expect(host.querySelector(".update-card__versions--pair")).not.toBeNull();
  expect(host.querySelector(".update-card__version-arrow")).not.toBeNull();
  expect(findButton("开始更新")).not.toBeUndefined();

  await render({ status: { ...available, status: "up_to_date", candidate: null } });
  expect(host.querySelector(".update-card__versions--pair")).toBeNull();

  await render({ checking: true, status: { ...available, status: "up_to_date", candidate: null } });
  expect(host.querySelector(".update-card__checking-bar")?.textContent).toContain("正在向更新源查询当前渠道的最新版本。");

  await render({ status: {
    ...available,
    status: "check_failed",
    candidate: null,
    previous_candidate: candidate,
    error: { code: "UPDATE_REGISTRY_NETWORK" },
  } });
  expect(host.textContent).toContain("上次确认的更新内容");
  expect(host.textContent).toContain("当前版本可继续使用");
  expect(host.querySelector("time")?.dateTime).toBe(available.last_success_at);
  expect(findButton("开始更新")).toBeUndefined();
  await click("重试检查");
  expect(onCheckUpdate).toHaveBeenCalledTimes(1);
  expect(onApplyUpdate).not.toHaveBeenCalled();
});

test("shows the assisted migration handoff without presenting the update as ready to reload", async () => {
  await render({ status: { ...available, apply: {
    ...running,
    state: "ready",
    phase: "ready",
    message: "新版本已安装，旧数据待迁移。",
    resume_available: false,
    migration_handoff: {
      status: "pending",
      source_version: "1.17.9",
      target_version: candidate.version,
      handoff_path: "/tmp/handoff.json",
      guide_path: "/tmp/MIGRATION_GUIDE.md",
      backup_path: "/tmp/mail.db",
      prompt: "请处理迁移交接",
    },
  } } });
  expect(host.textContent).toContain("数据迁移待执行");
  expect(host.textContent).toContain("旧版本和旧数据仍在运行");
  expect(host.querySelector(".update-card__notice--warning")).not.toBeNull();
  const copyButtons = Array.from(host.querySelectorAll("button")).filter((btn) => btn.textContent === "复制迁移提示词");
  expect(copyButtons).toHaveLength(1);
  expect(copyButtons[0]?.closest("footer")).not.toBeNull();
  expect(host.querySelectorAll("footer .btn-primary")).toHaveLength(1);
  expect(findButton("检查更新")).toBeUndefined();
  expect(findButton("刷新工作台")).toBeUndefined();
  expect(findButton("开始更新")).toBeUndefined();
});

test("previews three points, keeps complete signed notes expandable, and places confirmation in the footer", async () => {
  await render({ status: { ...available, candidate: { ...candidate,
    release_summary: "覆盖版本 v1.18.0 → v1.19.0\n\n• 更新提醒\n• 自动重连\n• 保留草稿\n• 第四项改动",
  } } });
  expect(host.textContent).toContain("覆盖版本 v1.18.0 → v1.19.0");
  expect(host.querySelectorAll(".update-card__summary > ul > li")).toHaveLength(3);
  expect(host.querySelector("details")?.open).toBe(false);
  expect(host.querySelectorAll("details ul.update-card__bullets > li")).toHaveLength(4);
  expect(host.querySelector("details")?.textContent).toContain("第四项改动");
  expect(findButton("开始更新")?.closest("footer")).not.toBeNull();
});

test("tailors cumulative release notes to the installed version (1.20.1 vs 1.20.2 upgrading to 1.20.3)", async () => {
  const cumulativeSummary = [
    "覆盖版本 v1.20.2 → v1.20.3",
    "",
    "• 全站矢量 SVG 图标",
    "",
    "--- 历史版本摘要 ---",
    "## v1.20.2 (2026-11-22)",
    "• 写邮件与草稿箱全面改版",
    "## v1.20.1 (2026-11-21)",
    "• 激活子进程原子接管维护锁",
  ].join("\n");

  await render({
    status: {
      ...available,
      current_version: "1.20.2",
      candidate: { ...candidate, version: "1.20.3", release_summary: cumulativeSummary },
    },
  });
  expect(host.textContent).toContain("覆盖版本 v1.20.2 → v1.20.3");
  expect(host.querySelector(".update-card__skipped-history")).toBeNull();
  expect(host.textContent).not.toContain("写邮件与草稿箱全面改版");

  await render({
    status: {
      ...available,
      current_version: "1.20.1",
      candidate: { ...candidate, version: "1.20.3", release_summary: cumulativeSummary },
    },
  });
  expect(host.textContent).toContain("跨版本升级：v1.20.1 → v1.20.3（含 2 个版本更新）");
  const skipped = host.querySelector(".update-card__skipped-history");
  expect(skipped).not.toBeNull();
  expect(skipped?.textContent).toContain("v1.20.2");
  expect(skipped?.textContent).toContain("写邮件与草稿箱全面改版");
  expect(skipped?.textContent).not.toContain("激活子进程原子接管维护锁");

  await render({
    status: {
      ...available,
      current_version: "1.20.3",
      candidate: {
        ...candidate,
        version: "1.20.4",
        release_summary: "覆盖版本 v1.20.3 → v1.20.4\n\n本次优化与改进\n\n• **草稿箱**：与邮箱一致\n• 支持 `zy-mail` 命令\n• 第三项\n• 第四项\n\n安装和升级\n\n详见 [安装指南](INSTALL.md)。",
      },
    },
  });
  const fullDetails = host.querySelector("details");
  expect(fullDetails?.querySelectorAll("h4.update-card__section-title")).toHaveLength(2);
  expect(fullDetails?.querySelectorAll("ul.update-card__bullets li")).toHaveLength(4);
  expect(fullDetails?.querySelector("code.update-card__inline-code")?.textContent).toBe("zy-mail");
  expect(fullDetails?.textContent).toContain("详见 安装指南。");
  expect(fullDetails?.textContent).not.toContain("(INSTALL.md)");
});

test("reports file progress, elapsed time, and reconnect without retaining a stale percentage", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-11-19T00:01:05.000Z"));
  await render({ status: { ...available, apply: { ...running, download: { received_bytes: 400, total_bytes: 1000 } } } });
  expect(host.querySelector('li[aria-current="step"]')?.textContent).toContain("下载与校验");
  expect(host.querySelector(".update-card__download-header")?.textContent).toContain("40%");
  expect(host.querySelector("progress")?.value).toBe(400);
  expect(host.querySelector("progress")?.max).toBe(1000);
  expect(findButton("检查更新")).toBeUndefined();

  const onReconnectUpdate = vi.fn();
  await render({
    status: { ...available, apply: { ...running, phase: "installing" } },
    reconnecting: true,
    reconnectDelayed: true,
    onReconnectUpdate,
  });
  await act(async () => vi.advanceTimersByTime(2000));
  expect(host.querySelector('li[aria-current="step"]')?.textContent).toContain("安装与重启");
  expect(host.textContent).toContain("正在重连本地工作台");
  expect(host.textContent).toContain("已用时 0 分 7 秒");
  expect(host.querySelector("progress")).toBeNull();
  await click("立即重连");
  expect(onReconnectUpdate).toHaveBeenCalledTimes(1);

  await render({ status: { ...available, apply: { ...running, phase: "verifying" } } });
  expect(host.querySelector('li[aria-current="step"]')?.textContent).toContain("核验新版");
});

test("requires showing login instructions before resuming the retained candidate", async () => {
  const apply: WorkbenchUpdateApplyStatus = { ...running, state: "needs_user_action", phase: "handoff",
    message: "需要先完成邮箱登录验证。", resume_available: true, error_code: "COMPLETE_2FA",
    next_actions: [{ code: "COMPLETE_2FA", interactive: true }],
  };
  const status = { ...available, apply };
  await render({ status });
  expect(findButton("登录完成，检查并继续更新")).toBeUndefined();
  await click("完成邮箱登录");
  expect(document.activeElement?.id).toBe("software-update-login");
  expect(host.querySelector(".update-card__login-command code")?.textContent).toBe("zy-mail login");
  expect(host.querySelectorAll(".update-card__login-steps > li")).toHaveLength(3);
  expect(host.textContent).toContain("Playwright 认证浏览器");
  expect(host.textContent).toContain("不会占用你日常 Chrome");
  expect(host.textContent).toContain("Session 已验证保存");
  expect(findButton("复制登录命令")).toBeDefined();
  expect(onApplyUpdate).not.toHaveBeenCalled();

  const clipboardWrite = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboardWrite } });
  await click("复制登录命令");
  expect(clipboardWrite).toHaveBeenCalledWith("zy-mail login");
  expect(host.textContent).toContain("登录命令已复制");
  expect(findButton("已复制，去终端运行")).toBeDefined();

  await click("登录完成，检查并继续更新");
  expect(onApplyUpdate).toHaveBeenCalledWith(apply.candidate_id, apply.target_version);

  await render({ status: { ...status, apply: { ...apply, job_id: "up_2" } } });
  expect(findButton("完成邮箱登录")).toBeDefined();
  expect(findButton("登录完成，检查并继续更新")).toBeUndefined();
});

test("allows retained retries and suppresses all install actions during recovery", async () => {
  const apply: WorkbenchUpdateApplyStatus = { ...running, state: "failed", phase: "failed", resume_available: true };
  await render({ status: { ...available, apply } });
  await click("继续更新");
  expect(onApplyUpdate).toHaveBeenCalledWith(candidate.candidate_id, candidate.version);

  await render({ status: { ...available, apply: { ...apply, phase: "recovery_required",
    resume_available: false, error_code: "UPGRADE_RECOVERY_REQUIRED" } } });
  expect(host.textContent).toContain("联系部署方");
  expect(host.textContent).toContain("up_1");
  expect(host.textContent).toContain("UPGRADE_RECOVERY_REQUIRED");
  expect(host.querySelector("footer")?.textContent).toBe("");
});

test("treats recovery_required as support-needed even when running flag or state is still set", async () => {
  await render({
    running: true,
    status: {
      ...available,
      apply: {
        ...running,
        state: "running",
        phase: "recovery_required",
        resume_available: true,
        error_code: "UPGRADE_RECOVERY_REQUIRED",
      },
    },
  });
  expect(host.querySelector(".update-card__status-badge")?.getAttribute("data-tone")).toBe("danger");
  expect(host.querySelector(".update-card__notice--danger")).not.toBeNull();
  expect(host.querySelector(".update-card__versions--grid")).not.toBeNull();
  expect(host.textContent).toContain("更新需要协助恢复");
  expect(host.textContent).not.toContain("正在更新软件");
  expect(host.querySelector(".update-card__progress-box")).toBeNull();
  expect(host.textContent).toContain("up_1");
  expect(host.textContent).toContain("UPGRADE_RECOVERY_REQUIRED");
  expect(host.querySelector("footer")?.textContent).toBe("");
});

test("explains an automation handoff and sends unknown handoffs to deployment support", async () => {
  const apply: WorkbenchUpdateApplyStatus = { ...running, state: "needs_user_action", phase: "handoff",
    message: "尚需完成配置或邮箱登录后继续。", resume_available: true,
    next_actions: [{ code: "HANDOFF_AUTOMATION_TO_AGENT", interactive: true }],
  };
  await render({ status: { ...available, apply } });
  expect(host.querySelector(".update-card__notice--warning")).not.toBeNull();
  expect(host.textContent).toContain("今日聚焦 → 晨间日报 → 定时设置");
  await click("已完成操作，继续更新");
  expect(onApplyUpdate).toHaveBeenCalledWith(candidate.candidate_id, candidate.version);

  await render({ status: { ...available, apply: { ...apply, next_actions: [], error_code: "UPDATE_INSTALL_HANDOFF" } } });
  expect(host.textContent).toContain("请联系部署方");
  expect(host.textContent).toContain("up_1");
  expect(findButton("已完成操作，继续更新")).toBeUndefined();
  expect(host.querySelector("footer")?.textContent).toBe("");
  expect(host.textContent).not.toContain("本次更新内容");
});

test("requires a fresh check instead of offering retry when a failed update is not resumable", async () => {
  await render({
    status: {
      ...available,
      apply: {
        ...running,
        state: "failed",
        phase: "failed",
        resume_available: false,
        error_code: "UPDATE_DOWNLOAD_FAILED",
      },
    },
  });
  expect(host.textContent).toContain("更新未完成");
  expect(findButton("继续更新")).toBeUndefined();
  expect(findButton("开始更新")).toBeUndefined();
  expect(findButton("重试更新")).toBeUndefined();
  await click("重新检查更新");
  expect(onCheckUpdate).toHaveBeenCalledTimes(1);
  expect(onApplyUpdate).not.toHaveBeenCalled();
});

test("distinguishes verified service from the current browser version and waits for a manual reload", async () => {
  await render({ verifiedVersion: candidate.version, status: {
    ...available, status: "up_to_date", current_version: candidate.version, candidate: null,
    apply: { ...running, state: "ready", phase: "ready" },
  } });
  expect(host.textContent).toContain("服务版本");
  expect(host.textContent).toContain("当前页面");
  expect(host.querySelectorAll(".update-card__step--done")).toHaveLength(3);
  expect(onReloadPage).not.toHaveBeenCalled();
  await click("刷新工作台");
  expect(onReloadPage).toHaveBeenCalledTimes(1);
});

test("explains RETRY_PLAYWRIGHT_PROBE and allows resuming instead of sending user to support", async () => {
  const apply: WorkbenchUpdateApplyStatus = {
    candidate_id: candidate.candidate_id,
    target_version: candidate.version,
    state: "needs_user_action",
    phase: "handoff",
    message: "Zy-Mail v1.21.0 的浏览器组件自检未完成（PLAYWRIGHT_BROWSER_LAUNCH_FAILED），请重试继续更新。",
    started_at: "2026-11-24T04:54:42.131Z",
    updated_at: "2026-11-24T04:56:28.319Z",
    error_code: "PLAYWRIGHT_BROWSER_LAUNCH_FAILED",
    job_id: null,
    resume_available: true,
    next_actions: [{ code: "RETRY_PLAYWRIGHT_PROBE", interactive: false }],
  };
  await render({ status: { ...available, apply } });
  expect(host.textContent).toContain("更新需要你完成一步操作");
  expect(host.textContent).toContain("浏览器组件启动自检未完成");
  expect(host.textContent).not.toContain("请联系部署方核对更新状态");
  await click("已完成操作，继续更新");
  expect(onApplyUpdate).toHaveBeenCalledWith(candidate.candidate_id, candidate.version);
});

test("names missing Linux browser dependencies and a missing Chromium mirror", async () => {
  expect(updateErrorHint("PLAYWRIGHT_SYSTEM_DEPS_REQUIRED")).toContain("Linux 系统依赖");
  expect(updateErrorHint("UPDATE_CHROMIUM_MIRROR_REQUIRED")).toContain("Chromium 镜像");
  const base: WorkbenchUpdateApplyStatus = {
    candidate_id: candidate.candidate_id,
    target_version: candidate.version,
    state: "needs_user_action",
    phase: "handoff",
    message: "安装未完成。",
    started_at: "2026-11-24T04:54:42.131Z",
    updated_at: "2026-11-24T04:56:28.319Z",
    error_code: "PLAYWRIGHT_SYSTEM_DEPS_REQUIRED",
    job_id: null,
    resume_available: true,
    next_actions: [{ code: "INSTALL_PLAYWRIGHT_SYSTEM_DEPS", interactive: false }],
  };
  await render({ status: { ...available, apply: base } });
  expect(host.textContent).toContain("请在本机终端安装 Chromium 所需系统依赖");
  expect(host.textContent).not.toContain("浏览器组件自检未完成");

  await render({ status: { ...available, apply: {
    ...base, error_code: "UPDATE_CHROMIUM_MIRROR_REQUIRED",
    next_actions: [{ code: "CONFIGURE_MANAGED_CHROMIUM", interactive: true }],
  } } });
  expect(host.textContent).toContain("配置受管 Chromium 镜像");
});


test("shows verified public GitHub Release guidance without a managed channel", async () => {
  const publicRelease = {
    schema: "zymail-release-latest-v1" as const,
    source: "github-release-latest" as const,
    status: "available" as const,
    current_version: "2.0.3",
    target_version: "2.1.0",
    tag: "v2.1.0",
    release_url: "https://github.com/hrygo/Zy-Mail/releases/tag/v2.1.0",
    checksum_manifest: { name: "SHA256SUMS", bytes: 128, sha256: "c".repeat(64),
      download_url: "https://github.com/hrygo/Zy-Mail/releases/download/v2.1.0/SHA256SUMS" },
    installer_asset: { name: "Zy-Mail-aarch64.dmg", bytes: 1024, sha256: "d".repeat(64),
      download_url: "https://github.com/hrygo/Zy-Mail/releases/download/v2.1.0/Zy-Mail-aarch64.dmg" },
  };
  const notConfigured: WorkbenchUpdateStatus = {
    status: "not_configured",
    current_version: "2.0.3",
    candidate: null,
    previous_candidate: null,
    last_success_at: null,
    error: null,
    public_release: publicRelease,
    public_release_error: null,
  };

  await render({ status: notConfigured });
  expect(host.textContent).toContain("发现可用更新");
  expect(host.textContent).toContain("v2.1.0");
  expect(host.querySelector('a[href="https://github.com/hrygo/Zy-Mail/releases/download/v2.1.0/Zy-Mail-aarch64.dmg"]')?.textContent)
    .toContain("Zy-Mail-aarch64.dmg");
  expect(host.querySelector('a[href="https://github.com/hrygo/Zy-Mail/releases/tag/v2.1.0"]')).not.toBeNull();
  expect(host.textContent).toContain("SHA256SUMS");
  expect(findButton("开始更新")).toBeUndefined();
  await click("检查更新");
  expect(onCheckUpdate).toHaveBeenCalledTimes(1);
  expect(onApplyUpdate).not.toHaveBeenCalled();

  await render({ status: { ...notConfigured, public_release: { ...publicRelease, status: "up_to_date", target_version: "2.0.3" } } });
  expect(host.textContent).toContain("已是最新版本");

  await render({ status: { ...notConfigured, public_release: null,
    public_release_error: { code: "UPDATE_REGISTRY_TIMEOUT" } } });
  expect(host.textContent).toContain("暂时无法检查更新");
  expect(host.textContent).toContain("更新服务响应超时");
});
