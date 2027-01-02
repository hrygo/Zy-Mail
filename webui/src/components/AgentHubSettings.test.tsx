import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentHubSettings } from "./AgentHubSettings";
import { AgentHandoffProvider, type AgentsListResponse, type ProviderStatusDto } from "../agent-handoff";

function makeProvider(overrides: Partial<ProviderStatusDto>): ProviderStatusDto {
  return {
    providerId: "workbuddy",
    displayName: "WorkBuddy",
    priority: 0,
    enabled: false,
    isDefault: false,
    preferredTransport: "acp",
    activeTransport: "acp",
    customBinaryPath: null,
    minVersionHint: "1.0.0",
    installPageUrl: "https://www.workbuddy.ai/download",
    acpUpgradeCommand: null,
    health: {
      runtime: "acp_ready",
      auth: "likely_ready",
      cli: "ready",
      skill: "missing",
      cliFixCommand: null,
      loginHint: null,
    },
    ...overrides,
  };
}

function makeAllFiveResponse(overrides?: Partial<AgentsListResponse>): AgentsListResponse {
  // Intentionally unsorted to verify fixed P0..P4 rendering order.
  return {
    defaultProviderId: null,
    isDesktopShell: false,
    providers: [
      makeProvider({
        providerId: "opencode",
        displayName: "OpenCode",
        priority: 4,
        installPageUrl: "https://opencode.ai",
        health: { runtime: "not_installed", auth: "unknown", cli: "ready", skill: "missing", cliFixCommand: null, loginHint: null },
      }),
      makeProvider({
        providerId: "claude",
        displayName: "Claude",
        priority: 2,
        installPageUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
        health: { runtime: "headless_ready", auth: "unknown", cli: "needs_fix", skill: "outdated", cliFixCommand: "zy-mail install --payload-only", loginHint: null },
      }),
      makeProvider({
        providerId: "workbuddy",
        displayName: "WorkBuddy",
        priority: 0,
        installPageUrl: "https://www.workbuddy.ai/download",
        health: { runtime: "acp_ready", auth: "likely_ready", cli: "ready", skill: "missing", cliFixCommand: null, loginHint: null },
      }),
      makeProvider({
        providerId: "antigravity",
        displayName: "Antigravity",
        priority: 3,
        installPageUrl: "https://antigravity.google/download",
        health: { runtime: "outdated_binary", auth: "unknown", cli: "ready", skill: "missing", cliFixCommand: null, loginHint: null },
      }),
      makeProvider({
        providerId: "codex",
        displayName: "Codex",
        priority: 1,
        installPageUrl: "https://developers.openai.com/codex",
        health: { runtime: "acp_ready", auth: "verified", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null },
      }),
    ],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let originalClipboardDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  delete (window as unknown as Record<string, unknown>).__TAURI__;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderHub(props: Partial<React.ComponentProps<typeof AgentHubSettings>> = {}) {
  await act(async () => {
    root.render(<AgentHubSettings {...props} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("AgentHubSettings", () => {
  it("renders all 5 providers in fixed order with 4-dimension badges and browser-mode connect flow", async () => {
    let connected = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agents" || url === "/api/agents?refresh=1") {
        const res = makeAllFiveResponse({
          defaultProviderId: connected ? "workbuddy" : null,
        });
        if (connected) {
          const wb = res.providers.find((p) => p.providerId === "workbuddy")!;
          wb.enabled = true;
          wb.isDefault = true;
          wb.health.skill = "current";
        }
        return new Response(JSON.stringify(res), { status: 200 });
      }
      if (url === "/api/agents/workbuddy/connect" && init?.method === "POST") {
        connected = true;
        return new Response(
          JSON.stringify({
            provider: makeProvider({ providerId: "workbuddy", enabled: true, isDefault: true }),
            handshake: { transport: "acp", protocolVersion: 1, latencyMs: 80 },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderHub({ isStandaloneDesktop: false });

    const cards = Array.from(container.querySelectorAll<HTMLElement>('[data-testid^="agent-provider-card-"]'));
    expect(cards.map((el) => el.dataset.testid)).toEqual([
      "agent-provider-card-workbuddy",
      "agent-provider-card-codex",
      "agent-provider-card-claude",
      "agent-provider-card-antigravity",
      "agent-provider-card-opencode",
    ]);

    // 4-dimension health badges for WorkBuddy
    const wbHealth = container.querySelector('[data-testid="agent-health-workbuddy"]')!;
    expect(wbHealth.textContent).toContain("ACP 就绪");
    expect(wbHealth.textContent).toContain("已检测到登录");
    expect(wbHealth.textContent).toContain("CLI 就绪");
    expect(wbHealth.textContent).toContain("Skill 未部署");

    // Browser mode renders allowlisted <a> for not_installed OpenCode
    const openCodeLink = container.querySelector<HTMLAnchorElement>('[data-testid="agent-install-opencode"]');
    expect(openCodeLink?.tagName).toBe("A");
    expect(openCodeLink?.getAttribute("href")).toBe("https://opencode.ai");
    expect(openCodeLink?.getAttribute("rel")).toBe("noopener noreferrer");

    // One-click connect P0 WorkBuddy
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-connect-workbuddy"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/agents/workbuddy/connect",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "x-zymail-ui": "1" }),
      }),
    );
    expect(container.querySelector('[data-testid="agent-disconnect-workbuddy"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="agent-reverify-workbuddy"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="agent-sync-skill-workbuddy"]')).not.toBeNull();

    // Rescan hits ?refresh=1
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-hub-rescan"]')?.click();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/agents?refresh=1", expect.anything());
  });

  it("converges Tauri 5-state CLI wrapper before /connect: not_installed, needs_renewal, corrupt, conflict cancel & confirm", async () => {
    const scenarios: Array<{
      state: "installed" | "not_installed" | "needs_renewal" | "corrupt" | "conflict";
      confirmConflict?: boolean;
      expectInstallCall?: [string, Record<string, unknown> | undefined] | null;
      expectConnectCalled: boolean;
    }> = [
      { state: "installed", expectInstallCall: null, expectConnectCalled: true },
      { state: "not_installed", expectInstallCall: ["install_cli_wrapper", { force: false }], expectConnectCalled: true },
      { state: "needs_renewal", expectInstallCall: ["renew_cli_wrapper", undefined], expectConnectCalled: true },
      { state: "corrupt", expectInstallCall: ["install_cli_wrapper", { force: true }], expectConnectCalled: true },
      { state: "conflict", confirmConflict: false, expectInstallCall: null, expectConnectCalled: false },
      { state: "conflict", confirmConflict: true, expectInstallCall: ["install_cli_wrapper", { force: true }], expectConnectCalled: true },
    ];

    for (const scenario of scenarios) {
      const invokeMock = vi.fn(async (cmd: string) => {
        if (cmd === "get_cli_wrapper_status") {
          return { state: scenario.state, wrapperPath: "/Users/test/.local/bin/zy-mail" };
        }
        return { state: "installed" };
      });
      (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/agents") {
          return new Response(JSON.stringify(makeAllFiveResponse({ isDesktopShell: true })), { status: 200 });
        }
        if (url === "/api/agents/workbuddy/connect" && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              provider: makeProvider({ providerId: "workbuddy", enabled: true, isDefault: true }),
              handshake: { transport: "acp", protocolVersion: 1, latencyMs: 50 },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await act(async () => root.unmount());
      root = createRoot(container);
      await renderHub({ isStandaloneDesktop: true });

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="agent-connect-workbuddy"]')?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      if (scenario.state === "conflict") {
        const dialog = document.querySelector('[role="dialog"]');
        expect(dialog, "conflict should open confirmation modal").not.toBeNull();
        const targetLabel = scenario.confirmConflict ? "备份并接管" : "取消接入";
        const btn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
          (b) => b.textContent?.trim() === targetLabel,
        );
        await act(async () => {
          btn!.click();
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      expect(invokeMock).toHaveBeenCalledWith("get_cli_wrapper_status", undefined);
      if (scenario.expectInstallCall) {
        const [cmd, args] = scenario.expectInstallCall;
        expect(invokeMock).toHaveBeenCalledWith(cmd, args);
      } else {
        expect(invokeMock).not.toHaveBeenCalledWith("install_cli_wrapper", expect.anything());
        expect(invokeMock).not.toHaveBeenCalledWith("renew_cli_wrapper", expect.anything());
      }

      const connectCalls = fetchMock.mock.calls.filter(([u]) => u === "/api/agents/workbuddy/connect");
      expect(connectCalls).toHaveLength(scenario.expectConnectCalled ? 1 : 0);
    }
  });

  it("aborts without calling /connect when Tauri wrapper invoke fails and invokes open_agent_install_page in desktop mode", async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === "get_cli_wrapper_status") return { state: "corrupt" };
      if (cmd === "install_cli_wrapper") throw new Error("DISK_READONLY");
      if (cmd === "open_agent_install_page") return undefined;
      return null;
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke: invokeMock } };

    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/agents") {
        return new Response(JSON.stringify(makeAllFiveResponse({ isDesktopShell: true })), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderHub({ isStandaloneDesktop: true });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-connect-workbuddy"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/connect"))).toBe(false);
    expect(container.querySelector('[data-testid="agent-hub-error"]')?.textContent).toContain("DISK_READONLY");

    // Desktop mode "获取官方客户端" uses Tauri command open_agent_install_page
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-install-opencode"]')?.click();
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalledWith("open_agent_install_page", { providerId: "opencode" });
  });

  it("renders dual-transport badges, Headless L1 read-only banners, and acpUpgradeCommand for Codex & Claude", async () => {
    const response: AgentsListResponse = {
      defaultProviderId: "codex",
      isDesktopShell: false,
      providers: [
        makeProvider({
          providerId: "workbuddy",
          displayName: "WorkBuddy",
          priority: 0,
          enabled: true,
          activeTransport: "acp",
          health: { runtime: "acp_ready", auth: "verified", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null },
        }),
        makeProvider({
          providerId: "codex",
          displayName: "Codex",
          priority: 1,
          enabled: true,
          isDefault: true,
          preferredTransport: "headless",
          activeTransport: "headless",
          acpUpgradeCommand: "npm install -g @agentclientprotocol/codex-acp",
          installPageUrl: "https://developers.openai.com/codex",
          health: { runtime: "headless_ready", auth: "likely_ready", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null },
        }),
        makeProvider({
          providerId: "claude",
          displayName: "Claude Code",
          priority: 2,
          enabled: false,
          preferredTransport: "headless",
          activeTransport: "headless",
          acpUpgradeCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
          installPageUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
          health: { runtime: "headless_ready", auth: "unknown", cli: "ready", skill: "missing", cliFixCommand: null, loginHint: null },
        }),
        makeProvider({
          providerId: "antigravity",
          displayName: "Antigravity",
          priority: 3,
          enabled: false,
          activeTransport: null,
          minVersionHint: "agy CLI >= 2.0.0 支持 acp 子命令",
          installPageUrl: "https://antigravity.google/download",
          health: { runtime: "outdated_binary", auth: "unknown", cli: "ready", skill: "missing", cliFixCommand: null, loginHint: null },
        }),
        makeProvider({
          providerId: "opencode",
          displayName: "OpenCode",
          priority: 4,
          enabled: false,
          activeTransport: null,
          installPageUrl: "https://opencode.ai",
          health: { runtime: "not_installed", auth: "unknown", cli: "ready", skill: "missing", cliFixCommand: null, loginHint: null },
        }),
      ],
    };

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(response), { status: 200 })));
    await renderHub({ isStandaloneDesktop: false });

    // Transport badges
    expect(container.querySelector('[data-testid="agent-transport-badge-workbuddy"]')?.textContent).toBe("ACP 完整模式");
    expect(container.querySelector('[data-testid="agent-transport-badge-codex"]')?.textContent).toBe("Headless L1 只读模式");
    expect(container.querySelector('[data-testid="agent-transport-badge-claude"]')?.textContent).toBe("Headless L1 只读模式");
    expect(container.querySelector('[data-testid="agent-transport-badge-antigravity"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-transport-badge-opencode"]')).toBeNull();

    // Non-dual-mode WorkBuddy never renders headless banner
    expect(container.querySelector('[data-testid="agent-headless-banner-workbuddy"]')).toBeNull();

    // Enabled headless Codex shows L1 read-only banner, command, copy button, AND re-detect button
    const codexBanner = container.querySelector('[data-testid="agent-headless-banner-codex"]')!;
    expect(codexBanner).not.toBeNull();
    expect(codexBanner.textContent).toContain("L1 只读分析");
    expect(container.querySelector('[data-testid="agent-acp-upgrade-cmd-codex"]')?.textContent).toBe(
      "npm install -g @agentclientprotocol/codex-acp",
    );
    expect(container.querySelector('[data-testid="agent-copy-acp-cmd-codex"]')?.textContent).toContain("复制 ACP 适配器安装命令");
    expect(container.querySelector('[data-testid="agent-redetect-codex"]')?.textContent).toContain("重新检测");

    // Disabled headless Claude shows L1 banner, command, and copy button, but hides "重新检测" until enabled
    const claudeBanner = container.querySelector('[data-testid="agent-headless-banner-claude"]')!;
    expect(claudeBanner).not.toBeNull();
    expect(claudeBanner.textContent).toContain("L1 只读分析");
    expect(container.querySelector('[data-testid="agent-acp-upgrade-cmd-claude"]')?.textContent).toBe(
      "npm install -g @agentclientprotocol/claude-agent-acp",
    );
    expect(container.querySelector('[data-testid="agent-copy-acp-cmd-claude"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="agent-redetect-claude"]')).toBeNull();

    // Outdated binary shows minVersionHint and upgrade guidance
    const outdatedNotice = container.querySelector('[data-testid="agent-outdated-notice-antigravity"]')!;
    expect(outdatedNotice).not.toBeNull();
    expect(outdatedNotice.textContent).toContain("agy CLI >= 2.0.0 支持 acp 子命令");
    expect(outdatedNotice.textContent).toContain("请升级客户端");
    const upgradeLink = container.querySelector<HTMLAnchorElement>('[data-testid="agent-outdated-install-antigravity"]');
    expect(upgradeLink?.tagName).toBe("A");
    expect(upgradeLink?.getAttribute("href")).toBe("https://antigravity.google/download");
  });

  it("copies exact acpUpgradeCommand to clipboard with accessible live-region status feedback", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const response: AgentsListResponse = {
      defaultProviderId: "codex",
      isDesktopShell: false,
      providers: [
        makeProvider({
          providerId: "codex",
          displayName: "Codex",
          priority: 1,
          enabled: true,
          isDefault: true,
          preferredTransport: "headless",
          activeTransport: "headless",
          acpUpgradeCommand: "npm install -g @agentclientprotocol/codex-acp",
          health: { runtime: "headless_ready", auth: "likely_ready", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null },
        }),
        makeProvider({
          providerId: "claude",
          displayName: "Claude Code",
          priority: 2,
          enabled: true,
          preferredTransport: "headless",
          activeTransport: "headless",
          acpUpgradeCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
          health: { runtime: "headless_ready", auth: "likely_ready", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null },
        }),
      ],
    };

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(response), { status: 200 })));
    await renderHub({ isStandaloneDesktop: false });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-copy-acp-cmd-codex"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("npm install -g @agentclientprotocol/codex-acp");
    const notice = container.querySelector('[data-testid="agent-hub-notice"]')!;
    expect(notice).not.toBeNull();
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("已复制 Codex");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-copy-acp-cmd-claude"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("npm install -g @agentclientprotocol/claude-agent-acp");
    expect(container.querySelector('[data-testid="agent-hub-notice"]')?.textContent).toContain("已复制 Claude Code");
  });

  it("upgrades enabled headless Codex and Claude to ACP full mode via re-detect POST /connect with empty body {}", async () => {
    const state: Record<"codex" | "claude", ProviderStatusDto> = {
      codex: makeProvider({
        providerId: "codex",
        displayName: "Codex",
        priority: 1,
        enabled: true,
        isDefault: true,
        preferredTransport: "headless",
        activeTransport: "headless",
        customBinaryPath: "/opt/custom/codex-bin",
        acpUpgradeCommand: "npm install -g @agentclientprotocol/codex-acp",
        health: { runtime: "headless_ready", auth: "likely_ready", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null },
      }),
      claude: makeProvider({
        providerId: "claude",
        displayName: "Claude Code",
        priority: 2,
        enabled: true,
        isDefault: false,
        preferredTransport: "headless",
        activeTransport: "headless",
        customBinaryPath: null,
        acpUpgradeCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
        health: { runtime: "headless_ready", auth: "likely_ready", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null },
      }),
    };

    const connectBodies: Array<{ url: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agents") {
        return new Response(
          JSON.stringify({
            defaultProviderId: "codex",
            isDesktopShell: false,
            providers: [state.codex, state.claude],
          } satisfies AgentsListResponse),
          { status: 200 },
        );
      }
      if ((url === "/api/agents/codex/connect" || url === "/api/agents/claude/connect") && init?.method === "POST") {
        const providerId = url.includes("/codex/") ? "codex" : "claude";
        connectBodies.push({ url, body: JSON.parse(String(init.body ?? "{}")) });
        state[providerId] = {
          ...state[providerId],
          preferredTransport: "acp",
          activeTransport: "acp",
          acpUpgradeCommand: null,
          health: {
            ...state[providerId].health,
            runtime: "acp_ready",
          },
        };
        return new Response(
          JSON.stringify({
            provider: state[providerId],
            handshake: { transport: "acp", protocolVersion: 1, latencyMs: 65 },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderHub({ isStandaloneDesktop: false });

    expect(container.querySelector('[data-testid="agent-transport-badge-codex"]')?.textContent).toBe("Headless L1 只读模式");
    expect(container.querySelector('[data-testid="agent-headless-banner-codex"]')).not.toBeNull();

    // Click "重新检测" on Codex -> sends {} and transitions to ACP 完整模式
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-redetect-codex"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(connectBodies[0]).toEqual({ url: "/api/agents/codex/connect", body: {} });
    expect(container.querySelector('[data-testid="agent-transport-badge-codex"]')?.textContent).toBe("ACP 完整模式");
    expect(container.querySelector('[data-testid="agent-headless-banner-codex"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-hub-notice"]')?.textContent).toContain("升级为 ACP 完整模式");

    // Click "重新检测" on Claude -> sends {} and transitions to ACP 完整模式
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-redetect-claude"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(connectBodies[1]).toEqual({ url: "/api/agents/claude/connect", body: {} });
    expect(container.querySelector('[data-testid="agent-transport-badge-claude"]')?.textContent).toBe("ACP 完整模式");
    expect(container.querySelector('[data-testid="agent-headless-banner-claude"]')).toBeNull();
  });

  it("sends empty body {} for reverify and sync-skill while sending explicit string or null when saving/clearing custom binary path", async () => {
    let customBinaryPath: string | null = "/opt/existing/codex-acp";
    const connectRequests: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agents") {
        return new Response(
          JSON.stringify({
            defaultProviderId: "codex",
            isDesktopShell: false,
            providers: [
              makeProvider({
                providerId: "codex",
                displayName: "Codex",
                priority: 1,
                enabled: true,
                isDefault: true,
                preferredTransport: "acp",
                activeTransport: "acp",
                customBinaryPath,
                health: { runtime: "acp_ready", auth: "verified", cli: "ready", skill: "current", cliFixCommand: null, loginHint: null },
              }),
            ],
          } satisfies AgentsListResponse),
          { status: 200 },
        );
      }
      if (url === "/api/agents/codex/connect" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        connectRequests.push(parsed);
        if (Object.prototype.hasOwnProperty.call(parsed, "customBinaryPath")) {
          customBinaryPath = (parsed.customBinaryPath as string | null) ?? null;
        }
        return new Response(
          JSON.stringify({
            provider: makeProvider({
              providerId: "codex",
              displayName: "Codex",
              priority: 1,
              enabled: true,
              isDefault: true,
              customBinaryPath,
            }),
            handshake: { transport: "acp", protocolVersion: 1, latencyMs: 40 },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderHub({ isStandaloneDesktop: false });

    // Open custom path and type an unsaved draft value first
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-custom-path-toggle-codex"]')?.click();
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="agent-custom-path-input-codex"]')!;
    expect(input.value).toBe("/opt/existing/codex-acp");

    const nativeValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      nativeValueSetter.call(input, "/opt/unsaved/codex-acp");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Clicking "重新验证" MUST send {} (never leaking unsaved customBinaryPath)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-reverify-codex"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(connectRequests[0]).toEqual({});
    expect(Object.prototype.hasOwnProperty.call(connectRequests[0], "customBinaryPath")).toBe(false);

    // Clicking "同步 Skill" MUST also send {}
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-sync-skill-codex"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(connectRequests[1]).toEqual({});
    expect(Object.prototype.hasOwnProperty.call(connectRequests[1], "customBinaryPath")).toBe(false);

    // Explicitly saving custom path sends { customBinaryPath: "/opt/unsaved/codex-acp" }
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-custom-path-save-codex"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(connectRequests[2]).toEqual({ customBinaryPath: "/opt/unsaved/codex-acp" });

    // Clearing custom path and clicking "保存并接入" sends { customBinaryPath: null }
    await act(async () => {
      nativeValueSetter.call(input, "   ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="agent-custom-path-save-codex"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(connectRequests[3]).toEqual({ customBinaryPath: null });
  });

  it("does not loop GET /api/agents when mounted inside AgentHandoffProvider and surfaces ctx.error (B-05)", async () => {
    let agentGetCount = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/agents" || url === "/api/agents?refresh=1") {
        agentGetCount += 1;
        return new Response(JSON.stringify(makeAllFiveResponse()), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <AgentHandoffProvider>
          <AgentHubSettings isStandaloneDesktop={false} />
        </AgentHandoffProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Stable loadList dependency ([refreshAgents]) + in-flight dedup prevents infinite GET loops.
    expect(agentGetCount).toBeLessThanOrEqual(2);
    expect(container.querySelectorAll('[data-testid^="agent-provider-card-"]')).toHaveLength(5);

    // When Provider already holds initialAgents, mounting AgentHubSettings skips redundant GET /api/agents.
    agentGetCount = 0;
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <AgentHandoffProvider initialAgents={makeAllFiveResponse()}>
          <AgentHubSettings isStandaloneDesktop={false} />
        </AgentHandoffProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(agentGetCount).toBe(0);

    // When GET /api/agents fails inside AgentHandoffProvider, ctx.error must be visible in AgentHubSettings.
    const failingFetch = vi.fn(async (url: string) => {
      if (url === "/api/agents" || url === "/api/agents?refresh=1") {
        return new Response(
          JSON.stringify({ code: "AGENTS_UNAVAILABLE", message: "无法探测本机 Agent 服务" }),
          { status: 500 },
        );
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", failingFetch);
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <AgentHandoffProvider>
          <AgentHubSettings isStandaloneDesktop={false} />
        </AgentHandoffProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const errCallout = container.querySelector('[data-testid="agent-hub-error"]');
    expect(errCallout).not.toBeNull();
    expect(errCallout!.textContent).toContain("无法探测本机 Agent 服务");
  });

  it("R4-M24: preserves connect error message across background loadList refresh", async () => {
    const response = makeAllFiveResponse();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agents" || url === "/api/agents?refresh=1") {
        return new Response(JSON.stringify(response), { status: 200 });
      }
      if (url === "/api/agents/workbuddy/connect" && init?.method === "POST") {
        return new Response(JSON.stringify({ message: "握手超时，请检查客户端" }), { status: 500 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderHub({ isStandaloneDesktop: false });
    const connectBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-connect-workbuddy"]')!;
    expect(connectBtn).not.toBeNull();
    await act(async () => {
      connectBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const errCallout = container.querySelector('[data-testid="agent-hub-error"]');
    expect(errCallout).not.toBeNull();
    expect(errCallout!.textContent).toContain("握手超时，请检查客户端");
    // Background refresh ran after failed connect
    const agentGetCalls = fetchMock.mock.calls.filter(([url]) => String(url) === "/api/agents").length;
    expect(agentGetCalls).toBeGreaterThanOrEqual(2);
  });

  it("R5-M15: force-refreshes agents past coalescing on connect failure and ignores stale loadList responses", async () => {
    const initial = makeAllFiveResponse();
    const updated = makeAllFiveResponse();
    updated.providers = updated.providers.map((p) =>
      p.providerId === "workbuddy" ? { ...p, enabled: true, isDefault: true } : p,
    );
    updated.defaultProviderId = "workbuddy";

    const resolvers: Array<(res: Response) => void> = [];
    let getCount = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/agents" || url === "/api/agents?refresh=1") {
        getCount += 1;
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }
      if (url === "/api/agents/workbuddy/connect" && init?.method === "POST") {
        return new Response(JSON.stringify({ message: "连接中断" }), { status: 500 });
      }
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <AgentHandoffProvider>
          <AgentHubSettings isStandaloneDesktop={false} />
        </AgentHandoffProvider>,
      );
      await Promise.resolve();
    });

    // Resolve initial load so provider cards appear
    await act(async () => {
      resolvers[0](new Response(JSON.stringify(initial), { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const rescanBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-hub-rescan"]')!;
    await act(async () => {
      rescanBtn.click();
      await Promise.resolve();
    });
    expect(getCount).toBe(2);

    // Trigger connect failure while rescan #1 (getCount=2) is still pending:
    // { force: true } MUST start a fresh GET (getCount=3) bypassing inflight coalescing.
    const connectBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-connect-workbuddy"]')!;
    await act(async () => {
      connectBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getCount).toBe(3);

    // Resolve newer GET (index 2) first, then stale GET (index 1) -> stale must NOT overwrite or clear error
    await act(async () => {
      resolvers[2](new Response(JSON.stringify(updated), { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      resolvers[1](new Response(JSON.stringify(initial), { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="agent-hub-error"]')?.textContent).toContain("连接中断");
    expect(container.querySelector('[data-testid="agent-provider-card-workbuddy"]')?.textContent).toContain("已接入");
  });
});
