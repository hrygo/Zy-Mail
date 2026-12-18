import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CountText, formatCount, StatusBadge, type CountUnit, type StatusTone } from "./index";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("StatusBadge", () => {
  it("renders every semantic tone with its visible label", async () => {
    const tones: StatusTone[] = ["neutral", "info", "success", "warning", "danger"];
    await act(async () => {
      root.render(
        <div>
          {tones.map((tone) => (
            <StatusBadge key={tone} tone={tone} title={`提示-${tone}`}>
              状态-{tone}
            </StatusBadge>
          ))}
        </div>,
      );
    });

    for (const tone of tones) {
      const badge = container.querySelector<HTMLElement>(`.zy-badge--${tone}[data-tone="${tone}"]`);
      expect(badge?.textContent).toBe(`状态-${tone}`);
      expect(badge?.getAttribute("title")).toBe(`提示-${tone}`);
    }
  });
});

describe("CountText", () => {
  it("renders scope + value + unit across all supported units", async () => {
    const cases: Array<[CountUnit, string]> = [
      ["work", "项工作"],
      ["action_item", "条待办"],
      ["email", "封邮件"],
      ["knowledge_entry", "条知识"],
      ["update_job", "次更新"],
      ["draft", "封草稿"],
    ];

    await act(async () => {
      root.render(
        <div>
          {cases.map(([unit], idx) => (
            <CountText key={unit} value={idx + 1} unit={unit} scope="matching-query" />
          ))}
        </div>,
      );
    });

    const nodes = Array.from(container.querySelectorAll(".zy-count"));
    expect(nodes).toHaveLength(cases.length);
    cases.forEach(([, label], idx) => {
      expect(nodes[idx]?.textContent).toBe(`当前查询 ${idx + 1} ${label}`);
      expect(nodes[idx]?.getAttribute("data-scope")).toBe("matching-query");
    });
  });

  it("renders unknown counts explicitly instead of coercing null or NaN to zero", async () => {
    expect(formatCount(null, "draft")).toBe("数量未知");
    expect(formatCount(undefined, "work")).toBe("数量未知");
    expect(formatCount(Number.NaN, "email")).toBe("数量未知");

    await act(async () => {
      root.render(
        <div>
          <CountText value={null} unit="draft" scope="loaded" />
          <CountText value={5} unit="draft" scope="all-local" />
        </div>,
      );
    });

    const nodes = Array.from(container.querySelectorAll(".zy-count"));
    expect(nodes[0]?.textContent).toBe("已加载 数量未知");
    expect(nodes[1]?.textContent).toBe("全部 5 封草稿");
  });
});
