import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import {
  KnowledgePolicySettings,
  evaluateKnowledgePolicyPreview,
  findDuplicateChannelIds,
  findShadowedChannelIds,
  validateTrustChannel,
} from "./KnowledgePolicySettings";
import type { KnowledgeTrustChannel } from "./types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function setNativeInputValue(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype =
    input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

test("policy saves use the loaded version and a conflict stays visible without losing unsaved edits", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const api = {
    getKnowledgePolicy: vi
      .fn()
      .mockResolvedValueOnce({ version: 3, account_namespace: "test", channels: [] })
      .mockResolvedValueOnce({ version: 5, account_namespace: "test", channels: [] }),
    updateKnowledgePolicy: vi
      .fn()
      .mockRejectedValueOnce({ code: "REVISION_CONFLICT" })
      .mockResolvedValueOnce({
        version: 6,
        account_namespace: "test",
        channels: [
          {
            channel_id: "channel-1",
            source_match: { sender: "rules@example.com", subject_prefix: "[制度]" },
            knowledge_types: ["formal_rule", "decision"],
            scope: "personal",
            enabled: true,
          },
        ],
      }),
  };

  await act(async () => {
    root?.render(<KnowledgePolicySettings api={api} />);
    await Promise.resolve();
  });

  await act(async () => {
    container
      ?.querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });

  expect(api.updateKnowledgePolicy).toHaveBeenCalledWith(3, []);
  expect(container.querySelector("[role=alert]")?.textContent).toContain("其他页面修改");

  // Add a new channel and verify conflict recovery preserves the draft and saves with the synced version.
  const addButton = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("添加可信来源"),
  );
  await act(async () => {
    addButton?.click();
  });
  const senderInput = container.querySelector<HTMLInputElement>('input[type="email"]')!;
  await act(async () => {
    setNativeInputValue(senderInput, "rules@example.com");
  });

  await act(async () => {
    container
      ?.querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });

  // Trigger another conflict so rebase button appears while draft is present.
  api.updateKnowledgePolicy.mockRejectedValueOnce({ code: "REVISION_CONFLICT" });
  await act(async () => {
    container
      ?.querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });

  const rebaseButton = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("同步最新版本并保留当前草稿"),
  );
  expect(rebaseButton).toBeDefined();
  await act(async () => {
    rebaseButton?.click();
    await Promise.resolve();
  });

  expect(container.querySelector<HTMLInputElement>('input[type="email"]')?.value).toBe(
    "rules@example.com",
  );
  expect(container.textContent).toContain("已同步服务器最新版本 v5");
});

test("separates Hindsight runtime status from the trust policy form for both unconfigured and configured states", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  const apiUnconfigured = {
    getKnowledgePolicy: vi.fn().mockResolvedValue({
      version: 1,
      account_namespace: "test",
      channels: [],
    }),
    updateKnowledgePolicy: vi.fn(),
    getHindsightStatus: vi.fn().mockResolvedValue({
      state: "sync_deferred",
      configured: false,
      allow_write: false,
    }),
  };

  await act(async () => {
    root?.render(<KnowledgePolicySettings api={apiUnconfigured} />);
    await Promise.resolve();
  });

  const hindsightRegion = container.querySelector('[aria-label="外部记忆增强运行状态"]');
  const form = container.querySelector('form[aria-label="知识可信来源"]');
  expect(hindsightRegion).not.toBeNull();
  expect(form).not.toBeNull();
  expect(form?.contains(hindsightRegion)).toBe(false);
  expect(hindsightRegion?.textContent).toContain("可选 Hindsight：未启用");

  const apiConfigured = {
    ...apiUnconfigured,
    getHindsightStatus: vi.fn().mockResolvedValue({
      state: "verified",
      configured: true,
      allow_write: true,
    }),
  };
  await act(async () => {
    root?.render(<KnowledgePolicySettings api={apiConfigured} />);
    await Promise.resolve();
  });
  expect(container.querySelector('[aria-label="外部记忆增强运行状态"]')?.textContent).toContain(
    "可选 Hindsight：最近同步已核验",
  );
});

test("supports rule creation, validation, duplicate detection, toggle, remove with undo, and discard changes", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  const existing: KnowledgeTrustChannel = {
    channel_id: "channel-existing",
    source_match: { sender: "notice@example.com", subject_prefix: "[通知]" },
    knowledge_types: ["formal_rule", "decision"],
    scope: "personal",
    enabled: true,
  };

  const api = {
    getKnowledgePolicy: vi.fn().mockResolvedValue({
      version: 2,
      account_namespace: "test",
      channels: [existing],
    }),
    updateKnowledgePolicy: vi.fn().mockImplementation(async (version: number, channels: KnowledgeTrustChannel[]) => ({
      version: version + 1,
      account_namespace: "test",
      channels,
    })),
  };

  await act(async () => {
    root?.render(<KnowledgePolicySettings api={api} />);
    await Promise.resolve();
  });

  // Add second rule with duplicate sender + subject_prefix
  const addButton = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("添加可信来源"),
  );
  await act(async () => {
    addButton?.click();
  });

  const fieldsets = container.querySelectorAll("fieldset");
  expect(fieldsets).toHaveLength(2);

  const secondInputs = fieldsets[1].querySelectorAll("input");
  await act(async () => {
    setNativeInputValue(secondInputs[0], "NOTICE@example.com");
    setNativeInputValue(secondInputs[1], "[通知]");
  });

  expect(container.textContent).toContain("重复规则");

  // Submitting while duplicate exists should be blocked locally without calling API
  await act(async () => {
    container
      ?.querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(api.updateKnowledgePolicy).not.toHaveBeenCalled();
  expect(container.querySelector("[role=alert]")?.textContent).toContain("重复规则");

  // Fix prefix and uncheck both knowledge types to verify inline validation blocks empty knowledge_types
  await act(async () => {
    setNativeInputValue(secondInputs[1], "[决议]");
  });
  expect(container.textContent).not.toContain("重复规则");

  const typeCheckboxes = fieldsets[1].querySelectorAll<HTMLInputElement>(
    '.knowledge-policy-rule__types input[type="checkbox"]',
  );
  await act(async () => {
    typeCheckboxes[0]?.click();
    typeCheckboxes[1]?.click();
  });
  expect(container.textContent).toContain("至少勾选一种允许单源沉淀的知识类型");
  await act(async () => {
    typeCheckboxes[1]?.click();
  });
  expect(container.textContent).not.toContain("至少勾选一种允许单源沉淀的知识类型");

  // Remove first channel and undo removal
  const removeButtons = Array.from(container.querySelectorAll("button")).filter((button) =>
    button.textContent?.includes("移除此来源"),
  );
  await act(async () => {
    removeButtons[0]?.click();
  });
  expect(container.querySelectorAll("fieldset")).toHaveLength(1);
  expect(container.textContent).toContain("撤销移除");

  const undoButton = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("撤销移除"),
  );
  await act(async () => {
    undoButton?.click();
  });
  expect(container.querySelectorAll("fieldset")).toHaveLength(2);

  // Save valid rules
  await act(async () => {
    container
      ?.querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(api.updateKnowledgePolicy).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("可信来源已保存");
});

test("deterministic preview and validation helpers explain matching, shadowing, and non-capture reasons without LLM calls", () => {
  const channel: KnowledgeTrustChannel = {
    channel_id: "channel-rule-1",
    source_match: { sender: "rules@example.com", subject_prefix: "[制度]" },
    knowledge_types: ["formal_rule"],
    scope: "personal",
    enabled: true,
  };

  expect(validateTrustChannel(channel)).toBeNull();
  expect(
    validateTrustChannel({
      ...channel,
      source_match: { sender: "invalid-email" },
    }),
  ).toContain("完整的发件邮箱地址");
  expect(
    findDuplicateChannelIds([
      channel,
      { ...channel, channel_id: "channel-rule-2", source_match: { sender: "RULES@example.com", subject_prefix: "[制度]" } },
    ]).size,
  ).toBe(2);

  // Prefix shadowing: an unconditional rule for the same sender and types covers the prefixed rule
  const shadowed = findShadowedChannelIds([
    {
      channel_id: "channel-broad",
      source_match: { sender: "rules@example.com" },
      knowledge_types: ["formal_rule", "decision"],
      scope: "personal",
      enabled: true,
    },
    channel,
  ]);
  expect(shadowed.has("channel-rule-1")).toBe(true);
  expect(shadowed.has("channel-broad")).toBe(false);

  // 1. Matched original continuing formal_rule
  const okPreview = evaluateKnowledgePolicyPreview(
    {
      sender: "Rules@Example.com",
      subject: "[制度] 发布双人复核",
      type: "formal_rule",
      original: true,
      hasLongLivedBasis: true,
      hasIndependentOriginals: false,
    },
    [channel],
  );
  expect(okPreview.eligible).toBe(true);
  expect(okPreview.matchedChannels).toHaveLength(1);

  // 2. Forwarded subject is rejected even if sender matches
  const forwardedPreview = evaluateKnowledgePolicyPreview(
    {
      sender: "rules@example.com",
      subject: "Fwd: [制度] 发布双人复核",
      type: "formal_rule",
      original: true,
      hasLongLivedBasis: true,
      hasIndependentOriginals: false,
    },
    [channel],
  );
  expect(forwardedPreview.eligible).toBe(false);
  expect(forwardedPreview.reasons.map((r) => r.code)).toContain(
    "trusted_original_channel_required",
  );

  // 3. Observation requires independent originals regardless of trust channel
  const observationBlocked = evaluateKnowledgePolicyPreview(
    {
      sender: "rules@example.com",
      subject: "[制度] 观察记录",
      type: "observation",
      original: true,
      hasLongLivedBasis: true,
      hasIndependentOriginals: false,
    },
    [channel],
  );
  expect(observationBlocked.eligible).toBe(false);
  expect(observationBlocked.reasons.map((r) => r.code)).toContain(
    "independent_original_support_required",
  );
});
