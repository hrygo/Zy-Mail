import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { classifyOrgRelation, formatCandidateDept, RecipientPicker } from "./RecipientPicker";
import type { ContactCandidate, ContactSearchResponse } from "../workspace/types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function input(): HTMLInputElement {
  const node = container?.querySelector("input[aria-label='抄送']");
  if (!(node instanceof HTMLInputElement)) throw new Error("recipient input not found");
  return node;
}

test("searches local contacts after debounce and lets keyboard users select a Cc candidate", async () => {
  vi.useFakeTimers();
  const candidate: ContactCandidate = {
    name: "示例联系人",
    email: "contact@example.test",
    source: "oab (经理, 应用组)",
    duty: "经理",
    dept: "研发/应用组",
  };
  const api = { contacts: vi.fn().mockResolvedValue({ schema_version: 1, query: "示例联系人", candidates: [candidate], total: 1, request_id: "req_contact" }) };
  const onChange = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker field="cc" label="抄送" values={[]} disabled={false} api={api} onChange={onChange} />,
  ));

  await act(() => {
    const node = input();
    node.value = "示例联系人";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(280));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.contacts).toHaveBeenCalledWith("示例联系人", 12, expect.any(AbortSignal));
  expect(container?.querySelector("[data-testid='contact-option']")?.textContent).toContain("示例联系人");
  await act(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await act(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onChange).toHaveBeenCalledWith(["contact@example.test"]);
});

test("keeps manual address entry as a safe fallback and prevents duplicates", async () => {
  const api = { contacts: vi.fn().mockResolvedValue({ schema_version: 1, query: "", candidates: [], total: 0, request_id: "req_contact" }) };
  const changes: string[][] = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker
      field="to"
      label="收件人"
      values={["existing@example.test"]}
      disabled={false}
      api={api}
      onChange={(next) => changes.push(next)}
    />,
  ));
  await act(() => {
    const node = container?.querySelector("input[aria-label='收件人']") as HTMLInputElement;
    node.value = "existing@example.test, new@example.test";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => (container?.querySelector("input[aria-label='收件人']") as HTMLInputElement).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(changes.at(-1)).toEqual(["existing@example.test", "new@example.test"]);
});

test("highlights matched characters when searching with pinyin acronym initials or substrings", async () => {
  vi.useFakeTimers();
  const candidate: ContactCandidate = {
    name: "示例峰",
    email: "shilifeng@example.test",
    source: "oab",
    duty: "架构师",
  };
  const api = { contacts: vi.fn().mockResolvedValue({ schema_version: 1, query: "slf", candidates: [candidate], total: 1, request_id: "req_contact" }) };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker field="to" label="收件人" values={[]} disabled={false} api={api} onChange={vi.fn()} />,
  ));

  await act(() => {
    const node = container?.querySelector("input[aria-label='收件人']") as HTMLInputElement;
    node.value = "slf";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(280));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const highlight = container?.querySelector(".recipient-picker__highlight");
  expect(highlight).not.toBeNull();
  expect(highlight?.textContent).toBe("示例峰");
});

test("displays full multi-level org path in secondary line with slash title tooltip and preserves server order", async () => {
  vi.useFakeTimers();
  const candidates: ContactCandidate[] = [
    {
      name: "示例联系人",
      email: "same@example.test",
      source: "oab (处长, 平台组)",
      duty: "处长",
      dept: "总部/研发中心/平台架构/平台组/云平台组",
    },
    {
      name: "示例联系人",
      email: "other@example.test",
      source: "oab (经理, 办公室)",
      duty: "经理",
      dept: "东部分部/综合办公室",
    },
  ];
  const api = {
    contacts: vi.fn().mockResolvedValue({
      schema_version: 1,
      query: "示例联系人",
      candidates,
      total: 2,
      self_dept: "总部/研发中心/平台架构/平台组/云平台组",
      request_id: "req_org",
    }),
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker field="to" label="收件人" values={[]} disabled={false} api={api} onChange={vi.fn()} />,
  ));

  await act(() => {
    const node = container?.querySelector("input[aria-label='收件人']") as HTMLInputElement;
    node.value = "示例联系人";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const options = Array.from(container?.querySelectorAll("[data-testid='contact-option']") || []);
  expect(options).toHaveLength(2);
  expect(options[0].textContent).toContain("same@example.test");
  expect(options[1].textContent).toContain("other@example.test");

  const firstMeta = options[0].querySelector("small");
  expect(firstMeta?.getAttribute("title")).toBe("处长 · 总部/研发中心/平台架构/平台组/云平台组");
  expect(firstMeta?.textContent).toBe("处长 · 总部 / 研发中心 / 平台架构 / 平台组 / 云平台组");
  expect(options[0].textContent).toContain("本部门");

  const secondMeta = options[1].querySelector("small");
  expect(secondMeta?.getAttribute("title")).toBe("经理 · 东部分部/综合办公室");
  expect(secondMeta?.textContent).toBe("经理 · 东部分部 / 综合办公室");
});

test("classifyOrgRelation and formatCandidateDept handle 5-level hierarchies and legacy single segments", () => {
  const self5 = "总部/研发中心/平台架构/平台组/云平台组";
  expect(classifyOrgRelation(self5, self5)).toEqual({ kind: "same", label: "本部门" });
  expect(classifyOrgRelation(self5, `${self5}/核心团队`)).toEqual({ kind: "child", label: "下级部门" });
  expect(classifyOrgRelation(self5, "总部/研发中心/平台架构/平台组")).toEqual({ kind: "parent", label: "上级部门" });
  expect(classifyOrgRelation(self5, "总部/研发中心/平台架构/平台组/网络组")).toEqual({ kind: "sibling", label: "同级部门" });
  expect(classifyOrgRelation(self5, "东部分部/综合办公室")).toBeNull();
  expect(classifyOrgRelation("平台组", "平台组")).toEqual({ kind: "same", label: "本部门" });
  expect(classifyOrgRelation("平台组", "应用组")).toBeNull();
  expect(formatCandidateDept(" /总部 / 研发中心 / 平台组/ ")).toBe("总部 / 研发中心 / 平台组");
});

test("auto-highlights first unadded candidate for immediate Enter selection and marks cross-field duplicates", async () => {
  vi.useFakeTimers();
  const candidates: ContactCandidate[] = [
    {
      name: "张一",
      email: "zhang1@example.test",
      source: "oab",
      dept: "总部/研发中心/平台组",
    },
    {
      name: "张二",
      email: "zhang2@example.test",
      source: "oab",
      dept: "总部/研发中心/应用组",
    },
    {
      name: "张三",
      email: "zhang3@example.test",
      source: "oab",
      dept: "东部分部/综合办公室",
    },
  ];
  const api = {
    contacts: vi.fn().mockResolvedValue({
      schema_version: 1,
      query: "张",
      candidates,
      total: 3,
      self_dept: "总部/研发中心/平台组",
      request_id: "req_auto_active",
    }),
  };
  const onChange = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker
      field="cc"
      label="抄送"
      values={["zhang1@example.test"]}
      existingRecipients={{ to: ["zhang2@example.test"], cc: ["zhang1@example.test"], bcc: [] }}
      disabled={false}
      api={api}
      onChange={onChange}
    />,
  ));

  await act(() => {
    const node = input();
    node.value = "张";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const options = Array.from(container?.querySelectorAll("[data-testid='contact-option']") || []);
  expect(options).toHaveLength(3);
  expect(options[0].textContent).toContain("已添加");
  expect(options[0].textContent).toContain("本部门");
  expect(options[1].textContent).toContain("已在收件人");
  expect(options[1].textContent).toContain("同级部门");
  // First unadded candidate (index 1) is auto-highlighted instead of the already-added first row.
  expect(options[0].getAttribute("aria-selected")).toBe("false");
  expect(options[1].getAttribute("aria-selected")).toBe("true");

  await act(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onChange).toHaveBeenCalledWith(["zhang1@example.test", "zhang2@example.test"]);
});

test("preserves manual valid email on Enter unless navigated, avoids false error on blur, and shows empty status", async () => {
  vi.useFakeTimers();
  const api = {
    contacts: vi.fn()
      .mockResolvedValueOnce({
        schema_version: 1,
        query: "alice@example.test",
        candidates: [{ name: "Alice Backup", email: "alice.backup@example.com", source: "oab", dept: "总部/办公室" }],
        total: 1,
        request_id: "req_manual",
      })
      .mockResolvedValueOnce({
        schema_version: 1,
        query: "查无此人",
        candidates: [],
        total: 0,
        request_id: "req_empty",
      }),
  };
  const onChange = vi.fn();
  const onError = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker field="to" label="收件人" values={[]} disabled={false} api={api} onChange={onChange} onError={onError} />,
  ));

  const node = container?.querySelector("input[aria-label='收件人']") as HTMLInputElement;
  await act(() => {
    node.focus();
    node.value = "alice@example.test";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  // Pressing Enter without arrow navigation commits the exact valid email typed by the user.
  await act(() => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onChange).toHaveBeenCalledWith(["alice@example.test"]);

  // Typing a non-email name with no results shows empty state and blurring does not emit a format error.
  await act(() => {
    node.focus();
    node.value = "查无此人";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.querySelector(".recipient-picker__status")?.textContent).toContain("未找到匹配联系人");

  onError.mockClear();
  await act(() => {
    node.blur();
    node.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  expect(onError).not.toHaveBeenCalled();
  expect(container?.querySelector(".recipient-picker__suggestions")).toBeNull();
});

test("renders picked contact chips with Chinese name, initial avatar, org tooltip, and same-name disambiguation", async () => {
  vi.useFakeTimers();
  const api = {
    contacts: vi.fn().mockResolvedValue({
      schema_version: 1,
      query: "示例联系人",
      candidates: [
        { name: "示例联系人", email: "contact1@example.test", source: "oab", duty: "处长", dept: "总部/研发中心/平台组" },
        { name: "示例联系人", email: "contact2@example.test", source: "oab", duty: "经理", dept: "总部/研发中心/应用组" },
      ],
      total: 2,
      request_id: "req_chips",
    }),
  };
  let currentValues: string[] = [];
  const renderPicker = async (values: string[]) => {
    currentValues = values;
    await act(() => root?.render(
      <RecipientPicker
        field="to"
        label="收件人"
        values={currentValues}
        disabled={false}
        api={api}
        onChange={(next) => { void renderPicker(next); }}
      />,
    ));
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await renderPicker([]);

  const node = () => container?.querySelector("input[aria-label='收件人']") as HTMLInputElement;
  await act(() => {
    node().value = "示例联系人";
    node().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  // Pick first 示例联系人 -> chip shows "示例联系人" with avatar initial "示" and full org title.
  await act(() => node().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  let chips = Array.from(container?.querySelectorAll("[data-testid='recipient-chip']") || []);
  expect(chips).toHaveLength(1);
  expect(chips[0].textContent).toBe("示例联系人×");
  expect(chips[0].getAttribute("data-email")).toBe("contact1@example.test");
  expect(chips[0].getAttribute("title")).toBe("示例联系人 <contact1@example.test> · 处长 · 总部/研发中心/平台组");
  expect(chips[0].querySelector(".compose-recipient-chip__avatar")?.getAttribute("data-initial")).toBe("示");

  // Pick second 示例联系人 -> duplicate name in same field auto-disambiguates by leaf dept.
  await act(() => {
    node().value = "示例联系人";
    node().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(() => node().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  chips = Array.from(container?.querySelectorAll("[data-testid='recipient-chip']") || []);
  expect(chips).toHaveLength(2);
  expect(chips[0].textContent).toBe("示例联系人（平台组）×");
  expect(chips[1].textContent).toBe("示例联系人（应用组）×");
});

test("highlights department substring in secondary line without false pinyin highlight on dept text", async () => {
  vi.useFakeTimers();
  const api = {
    contacts: vi.fn().mockResolvedValue({
      schema_version: 1,
      query: "平台组",
      candidates: [
        {
          name: "赵四",
          email: "zhaosi@example.test",
          source: "oab",
          dept: "总部/研发中心/平台组",
        },
      ],
      total: 1,
      request_id: "req_dept_hl",
    }),
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker field="to" label="收件人" values={[]} disabled={false} api={api} onChange={vi.fn()} />,
  ));

  const node = container?.querySelector("input[aria-label='收件人']") as HTMLInputElement;
  await act(() => {
    node.value = "平台组";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const orgMark = container?.querySelector(".recipient-picker__option-org .recipient-picker__highlight");
  expect(orgMark?.textContent).toBe("平台组");
});

test("renders 已绑定 and 常用 selection badges alongside org badges and clears on empty query", async () => {
  vi.useFakeTimers();
  const api = {
    contacts: vi.fn().mockResolvedValue({
      schema_version: 1,
      query: "示例联系人",
      self_dept: "总部/研发中心/平台组",
      bound_emails: ["contact-bound@example.test"],
      frequent_emails: ["contact-freq@example.test"],
      candidates: [
        {
          name: "示例联系人",
          email: "contact-bound@example.test",
          source: "oab",
          dept: "总部/研发中心/平台组",
        },
        {
          name: "示例联系人",
          email: "contact-freq@example.test",
          source: "oab",
          dept: "东部分部/综合办公室",
        },
        {
          name: "示例联系人",
          email: "contact-plain@example.test",
          source: "oab",
          dept: "总部/研发中心/应用组",
        },
      ],
      total: 3,
      request_id: "req_selection_badges",
    }),
  };

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker field="to" label="收件人" values={[]} disabled={false} api={api} onChange={vi.fn()} />,
  ));

  const node = container?.querySelector("input[aria-label='收件人']") as HTMLInputElement;
  await act(() => {
    node.value = "示例联系人";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const options = Array.from(container?.querySelectorAll("[data-testid='contact-option']") || []);
  expect(options).toHaveLength(3);
  expect(options[0].querySelector(".recipient-picker__badge--bound")?.textContent).toBe("已绑定");
  expect(options[0].querySelector(".recipient-picker__badge--same")?.textContent).toBe("本部门");
  expect(options[1].querySelector(".recipient-picker__badge--frequent")?.textContent).toBe("常用");
  expect(options[1].querySelector(".recipient-picker__badge--same")).toBeNull();
  expect(options[2].querySelector(".recipient-picker__badge--bound")).toBeNull();
  expect(options[2].querySelector(".recipient-picker__badge--frequent")).toBeNull();
  expect(options[2].querySelector(".recipient-picker__badge--sibling")?.textContent).toBe("同级部门");

  await act(() => {
    node.value = "";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container?.querySelectorAll("[data-testid='contact-option']") || []).toHaveLength(0);
});

test("focuses empty input for zero-query co-occurring recommendations without stealing Tab", async () => {
  vi.useFakeTimers();
  const onChange = vi.fn();
  const api = {
    contacts: vi.fn().mockResolvedValue({
      schema_version: 1,
      query: "",
      self_dept: "总部/研发中心/平台组",
      cooccurring_emails: ["wang_co@example.test"],
      frequent_emails: ["bob_freq@example.test"],
      candidates: [
        {
          name: "示例联系人",
          email: "wang_co@example.test",
          source: "oab",
          dept: "总部/研发中心/平台组",
        },
        {
          name: "鲍勃",
          email: "bob_freq@example.test",
          source: "oab",
          dept: "东部分部/综合办公室",
        },
      ],
      total: 2,
      request_id: "req_zero_co",
    }),
  };

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker
      field="cc"
      label="抄送"
      values={[]}
      existingRecipients={{ to: ["alice@example.test"] }}
      disabled={false}
      api={api}
      onChange={onChange}
    />,
  ));

  const node = container?.querySelector("input[aria-label='抄送']") as HTMLInputElement;
  await act(() => {
    node.focus();
  });
  await act(() => vi.advanceTimersByTime(120));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(api.contacts).toHaveBeenCalledWith("", 8, expect.any(AbortSignal), ["alice@example.test"]);
  expect(container?.querySelector(".recipient-picker__section-header")?.textContent).toBe("常同组协作与常用联系人");

  const options = Array.from(container?.querySelectorAll("[data-testid='contact-option']") || []);
  expect(options).toHaveLength(2);
  expect(options[0].getAttribute("aria-selected")).toBe("false");
  expect(options[0].querySelector(".recipient-picker__badge--cooccurring")?.textContent).toBe("常同组");
  expect(options[0].querySelector(".recipient-picker__badge--same")?.textContent).toBe("本部门");
  expect(options[1].querySelector(".recipient-picker__badge--frequent")?.textContent).toBe("常用");

  // Pressing Tab when activeIndex is -1 must NOT select candidate 0.
  await act(() => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
  expect(onChange).not.toHaveBeenCalled();

  // Navigating with ArrowDown highlights candidate 0 and Enter confirms selection, then closes popover.
  await act(() => node.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await act(() => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onChange).toHaveBeenCalledWith(["wang_co@example.test"]);
  expect(container?.querySelectorAll("[data-testid='contact-option']") || []).toHaveLength(0);

  // Clicking empty input re-opens zero-query recommendations.
  await act(() => {
    node.click();
  });
  await act(() => vi.advanceTimersByTime(120));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container?.querySelectorAll("[data-testid='contact-option']") || []).toHaveLength(2);
});

test("highlights rare character pinyin matches (测试赟) and offsets suggestions during IME composition", async () => {
  vi.useFakeTimers();
  const api = {
    contacts: vi.fn().mockResolvedValue({
      schema_version: 1,
      query: "ceshiyun",
      candidates: [
        {
          name: "测试赟",
          email: "u1234@example.test",
          source: "oab",
          dept: "总部/研发中心",
        },
      ],
      total: 1,
      request_id: "req_rare_ime",
    }),
  };

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root?.render(
    <RecipientPicker field="to" label="收件人" values={[]} disabled={false} api={api} onChange={vi.fn()} />,
  ));

  const node = container?.querySelector("input[aria-label='收件人']") as HTMLInputElement;
  await act(() => {
    node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    node.value = "ceshiyun";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTime(200));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const mark = container?.querySelector(".recipient-picker__option-identity .recipient-picker__highlight");
  expect(mark?.textContent).toBe("测试赟");
  const suggestions = container?.querySelector(".recipient-picker__suggestions");
  expect(suggestions?.classList.contains("recipient-picker__suggestions--ime-offset")).toBe(true);

  await act(() => {
    node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  expect(suggestions?.classList.contains("recipient-picker__suggestions--ime-offset")).toBe(false);
});

test.each(["query", "context"])("only lets users choose current contact results after the %s changes", async (change) => {
  vi.useFakeTimers();
  const stale = { name: "原推荐联系人", email: "stale@example.test", source: "oab" };
  const current = { name: "当前联系人", email: "current@example.test", source: "oab" };
  let resolvePending!: (response: ContactSearchResponse) => void;
  const pending = new Promise<ContactSearchResponse>((resolve) => { resolvePending = resolve; });
  const api = {
    contacts: vi.fn()
      .mockResolvedValueOnce({ schema_version: 1, query: "", candidates: [stale], total: 1, request_id: "req_initial" })
      .mockReturnValueOnce(pending),
  };
  const onChange = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const render = (context: string) => root?.render(
    <RecipientPicker field="cc" label="抄送" values={[]} existingRecipients={{ to: [context] }} api={api} onChange={onChange} />,
  );
  const option = () => container?.querySelector<HTMLButtonElement>("[data-testid='contact-option']");
  const keydown = (key: string) => input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const query = change === "query" ? "当前" : "";
  const initialContext = "initial@example.test";
  const currentContext = change === "context" ? "other@example.test" : initialContext;

  await act(() => render(initialContext));
  await act(() => input().focus());
  await act(async () => vi.advanceTimersByTime(100));
  const staleOption = option();
  expect(staleOption?.textContent).toContain(stale.name);
  await act(() => keydown("ArrowDown"));

  await act(() => {
    if (change === "query") {
      input().value = query;
      input().dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      render(currentContext);
    }
  });
  expect(api.contacts).toHaveBeenCalledTimes(1);
  expect(option()).toBeNull();
  expect(input().hasAttribute("aria-activedescendant")).toBe(false);
  await act(() => staleOption?.click());
  expect(onChange).not.toHaveBeenCalled();

  await act(() => vi.advanceTimersByTime(180));
  expect(api.contacts).toHaveBeenLastCalledWith(query, query ? 12 : 8, expect.any(AbortSignal), [currentContext]);
  expect(option()).toBeNull();
  await act(() => keydown("ArrowDown"));
  await act(() => keydown("Enter"));
  expect(onChange).not.toHaveBeenCalled();

  await act(async () => {
    resolvePending({ schema_version: 1, query, candidates: [current], total: 1, request_id: "req_current" });
  });
  expect(option()?.textContent).toContain(current.name);
  await act(() => keydown("ArrowDown"));
  await act(() => keydown("Enter"));
  expect(onChange).toHaveBeenCalledExactlyOnceWith([current.email]);
});

test("exposes combobox role on recipient autocomplete input", async () => {
  const api = { contacts: vi.fn().mockResolvedValue({ schema_version: 1, query: "", candidates: [], total: 0, request_id: "req_cb" }) };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => {
    root?.render(<RecipientPicker field="cc" label="抄送" values={[]} api={api} onChange={vi.fn()} />);
  });
  expect(input().getAttribute("role")).toBe("combobox");
  expect(input().getAttribute("aria-autocomplete")).toBe("list");
});

test("CM-004: localizes source label 'local' to '本机联系人' and respects skipAutoZeroQuery once", async () => {
  vi.useFakeTimers();
  const api = {
    contacts: vi.fn().mockResolvedValue({
      schema_version: 1,
      query: "",
      candidates: [{ name: "张三", email: "zhang@example.com", source: "local" }],
      total: 1,
      request_id: "req_cm004",
    }),
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => {
    root?.render(<RecipientPicker field="cc" label="抄送" values={[]} api={api} onChange={vi.fn()} />);
  });

  input().dataset.skipAutoZeroQuery = "1";
  await act(() => input().focus());
  await act(async () => vi.advanceTimersByTime(150));
  expect(api.contacts).not.toHaveBeenCalled();

  await act(() => {
    input().blur();
    input().focus();
  });
  await act(async () => vi.advanceTimersByTime(150));
  expect(api.contacts).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("本机联系人");
  expect(container.textContent).not.toContain("local");
  vi.useRealTimers();
});

test("renders amber shield chip for protected recipients", async () => {
  const api = {
    contacts: vi.fn().mockResolvedValue({ schema_version: 1, query: "", candidates: [], total: 0, request_id: "req_prot" }),
  };
  const protectedSet = new Set(["vip@example.com"]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => {
    root?.render(
      <RecipientPicker
        field="to"
        label="收件人"
        values={["vip@example.com", "peer@example.com"]}
        protectedRecipients={protectedSet}
        api={api}
        onChange={vi.fn()}
      />,
    );
  });

  const chips = Array.from(container.querySelectorAll("[data-testid='recipient-chip']"));
  expect(chips).toHaveLength(2);
  expect(chips[0].classList.contains("compose-recipient-chip--protected")).toBe(true);
  expect(chips[0].getAttribute("data-protected")).toBe("true");
  expect(chips[0].querySelector(".compose-recipient-chip__shield")).not.toBeNull();
  expect(chips[0].getAttribute("title")).toContain("受保护收件人");
  expect(chips[1].classList.contains("compose-recipient-chip--protected")).toBe(false);
  expect(chips[1].getAttribute("data-protected")).toBeNull();
});

