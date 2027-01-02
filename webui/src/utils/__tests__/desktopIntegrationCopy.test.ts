import { describe, expect, it } from "vitest";
import {
  describeCliIntegration,
  describeDshPluginIntegration,
  describeHostActivation,
  describeSkillsIntegration,
  formatIntegrationStatus,
} from "../desktopIntegrationCopy";
import type { DesktopIntegrationStatus } from "../hostSurface";

const BASE_INTEGRATION: DesktopIntegrationStatus = {
  schemaVersion: 1,
  appVersion: "2.6.0",
  status: "ready",
  checkedAtEpochSeconds: 1798700000,
  hostActivation: "unverified",
  cli: {
    status: "ready",
    state: "installed",
    wrapperPath: "/Users/test/.local/bin/zy-mail",
    inPath: true,
    pathIntegration: "unchanged",
  },
  skills: {
    status: "unchanged",
    code: "SKILL_ALREADY_CURRENT",
    hosts: [],
    unchanged: ["agents", "codex", "claude", "workbuddy"],
    skippedHosts: ["dsh"],
  },
  dshPlugin: {
    status: "unchanged",
    code: "DSH_PLUGIN_CURRENT",
    profiles: ["desktop", "web", "headless", "acp", "custom-desktop", "media", "ptc-static-ab", "sdk"],
    hostActivation: "unverified",
  },
};

describe("desktopIntegrationCopy", () => {
  it("maps every integration status code to plain Chinese without leaking raw English", () => {
    const cases: Array<[string | undefined | null, string, string]> = [
      ["ready", "已就绪", "success"],
      ["installed", "已同步", "success"],
      ["synced", "已同步", "success"],
      ["unchanged", "已是最新", "success"],
      ["served_by_bundle", "随包提供", "success"],
      ["skipped", "未检测到适用环境", "neutral"],
      ["deferred", "待宿主空闲后继续", "warning"],
      ["attention", "需处理", "warning"],
      ["degraded", "部分异常", "warning"],
      ["missing", "未安装", "warning"],
      ["not_installed", "未安装", "warning"],
      ["conflict", "存在冲突", "danger"],
      ["failed", "未完成", "danger"],
      ["error", "未完成", "danger"],
      ["not_run", "未执行", "neutral"],
      ["unknown", "状态未知", "neutral"],
      ["", "状态未知", "neutral"],
      [null, "状态未知", "neutral"],
      ["unexpected_future_enum", "状态未知", "neutral"],
    ];
    for (const [raw, label, tone] of cases) {
      expect(formatIntegrationStatus(raw), `status=${String(raw)}`).toEqual({ label, tone });
    }
  });

  it("translates hostActivation states into plain restart/readiness guidance", () => {
    expect(describeHostActivation({ ...BASE_INTEGRATION, hostActivation: "ready" }))
      .toContain("均已生效");
    expect(describeHostActivation({ ...BASE_INTEGRATION, hostActivation: "unverified" }))
      .toContain("完整重启后即可生效");
    expect(describeHostActivation({ ...BASE_INTEGRATION, hostActivation: "restart_required" }))
      .toContain("请完整重启 DSH");
    expect(describeHostActivation({ ...BASE_INTEGRATION, hostActivation: "not_applicable" }))
      .toContain("无需额外重启");
    expect(describeHostActivation({ ...BASE_INTEGRATION, hostActivation: "other" }))
      .not.toContain("other");
    expect(describeHostActivation({ ...BASE_INTEGRATION, status: "attention" }))
      .toContain("邮箱本体不受影响");
  });

  it("combines skills.hosts and skills.unchanged and notes DSH bundle delivery", () => {
    const desc = describeSkillsIntegration(BASE_INTEGRATION.skills);
    expect(desc).toContain("agents");
    expect(desc).toContain("codex");
    expect(desc).toContain("claude");
    expect(desc).toContain("workbuddy");
    expect(desc).toContain("DSH 的技能由 dsh-mail 插件内置提供，无需单独同步");
    expect(desc).not.toContain("DSH 直接随插件提供");
    expect(desc).not.toContain("重复写入");
    expect(desc).not.toContain("暂未检测到需同步的宿主副本");

    expect(describeSkillsIntegration({
      status: "skipped",
      hosts: [],
      unchanged: [],
      skippedHosts: ["dsh"],
    })).toBe("DSH 的技能由 dsh-mail 插件内置提供，无需单独同步");

    expect(describeSkillsIntegration({
      status: "skipped",
      hosts: [],
      unchanged: [],
      skippedHosts: [],
    })).toContain("未检测到需要同步技能的 AI 工具");
  });

  it("summarizes long DSH profile lists with tooltip and omits restart wording", () => {
    const manyUnverified = describeDshPluginIntegration(BASE_INTEGRATION.dshPlugin);
    expect(manyUnverified.summary).toBe("已关联 8 个 DSH 环境（desktop、web、headless、acp 等）");
    expect(manyUnverified.summary).not.toContain("重启");
    expect(manyUnverified.tooltip).toContain("ptc-static-ab");
    expect(manyUnverified.tooltip).toContain("sdk");

    const manyRestart = describeDshPluginIntegration({
      ...BASE_INTEGRATION.dshPlugin,
      hostActivation: "restart_required",
    });
    expect(manyRestart.summary).toBe("已关联 8 个 DSH 环境（desktop、web、headless、acp 等）");
    expect(manyRestart.summary).not.toContain("重启");

    const few = describeDshPluginIntegration({
      ...BASE_INTEGRATION.dshPlugin,
      profiles: ["desktop", "web"],
      hostActivation: "ready",
    });
    expect(few.summary).toBe("已关联 2 个 DSH 环境（desktop、web）");
    expect(few.tooltip).toBeUndefined();

    const fallback = describeDshPluginIntegration({
      status: "ready",
      profiles: [],
      hostActivation: "unverified",
    });
    expect(fallback.summary).toBe("DSH 插件已就绪");
    expect(fallback.summary).not.toContain("重启");

    const skipped = describeDshPluginIntegration({
      status: "skipped",
      code: "DSH_NOT_DETECTED",
      profiles: [],
      hostActivation: "not_applicable",
    });
    expect(skipped.summary).toContain("本机未检测到 DSH");
  });

  it("formats CLI integration copy without PATH/Wrapper jargon", () => {
    const ready = describeCliIntegration(BASE_INTEGRATION.cli);
    expect(ready).toContain("终端与 AI 助手中直接调用 zy-mail 命令");
    expect(ready).not.toContain("PATH");
    expect(ready).not.toContain("Wrapper");

    const pendingPath = describeCliIntegration({ ...BASE_INTEGRATION.cli, inPath: false });
    expect(pendingPath).toContain("重新打开终端窗口");

    const conflict = describeCliIntegration({ ...BASE_INTEGRATION.cli, status: "attention", code: "CLI_WRAPPER_CONFLICT" });
    expect(conflict).toContain("原文件已保留，未覆盖");
  });
});
