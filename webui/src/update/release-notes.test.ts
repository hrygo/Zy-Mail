import { describe, expect, it } from "vitest";
import {
  parseReleaseInlineTokens,
  parseReleaseNotesBlocks,
  parseReleaseSummaryForUpgrade,
  RELEASE_HISTORY_MARKER,
} from "./release-notes";

const SAMPLE_CUMULATIVE_SUMMARY = [
  "覆盖版本 v1.20.2 → v1.20.3",
  "",
  "本次优化 WebUI 视觉一致性与模板体验。",
  "• 全站替换为矢量 SVG 图标",
  "• 统一草稿箱卡片与分页栏",
  "",
  RELEASE_HISTORY_MARKER,
  "## v1.20.2 (2026-11-22)",
  "全面升级写邮件与草稿箱体验、邮件旅程联动与顶栏更新一体化。",
  "• 写邮件与草稿箱全面改版",
  "## v1.20.1 (2026-11-21)",
  "完成 v1.20.0 发布前硬化与 DSH 版本恢复指引。",
  "• 激活子进程原子接管维护锁",
].join("\n");

describe("parseReleaseSummaryForUpgrade", () => {
  it("shows only the latest version notes for an adjacent single-step upgrade (1.20.2 -> 1.20.3)", () => {
    const parsed = parseReleaseSummaryForUpgrade({
      rawSummary: SAMPLE_CUMULATIVE_SUMMARY,
      targetVersion: "1.20.3",
      currentVersion: "1.20.2",
    });

    expect(parsed.isMultiVersionJump).toBe(false);
    expect(parsed.includedVersionCount).toBe(1);
    expect(parsed.skippedVersions).toHaveLength(0);
    expect(parsed.rangeLabel).toBe("覆盖版本 v1.20.2 → v1.20.3");
    expect(parsed.primaryBody).toContain("全站替换为矢量 SVG 图标");
    expect(parsed.primaryBody).not.toContain("写邮件与草稿箱全面改版");
  });

  it("includes skipped intermediate versions for a multi-version jump (1.20.1 -> 1.20.3)", () => {
    const parsed = parseReleaseSummaryForUpgrade({
      rawSummary: SAMPLE_CUMULATIVE_SUMMARY,
      targetVersion: "1.20.3",
      currentVersion: "1.20.1",
    });

    expect(parsed.isMultiVersionJump).toBe(true);
    expect(parsed.includedVersionCount).toBe(2);
    expect(parsed.rangeLabel).toBe("跨版本升级：v1.20.1 → v1.20.3（含 2 个版本更新）");
    expect(parsed.skippedVersions.map((v) => v.version)).toEqual(["1.20.2"]);
    expect(parsed.skippedVersions[0].body).toContain("写邮件与草稿箱全面改版");
  });

  it("includes all intermediate versions for a wider jump (1.20.0 -> 1.20.3)", () => {
    const parsed = parseReleaseSummaryForUpgrade({
      rawSummary: SAMPLE_CUMULATIVE_SUMMARY,
      targetVersion: "1.20.3",
      currentVersion: "1.20.0",
    });

    expect(parsed.isMultiVersionJump).toBe(true);
    expect(parsed.includedVersionCount).toBe(3);
    expect(parsed.skippedVersions.map((v) => v.version)).toEqual(["1.20.2", "1.20.1"]);
  });

  it("preserves legacy single-version release summaries without a history marker", () => {
    const parsed = parseReleaseSummaryForUpgrade({
      rawSummary: "覆盖版本 v1.18.0 → v1.19.0\n\n• 更新提醒\n• 自动重连",
      targetVersion: "1.19.0",
      currentVersion: "1.18.0",
    });

    expect(parsed.isMultiVersionJump).toBe(false);
    expect(parsed.skippedVersions).toHaveLength(0);
    expect(parsed.rangeLabel).toBe("覆盖版本 v1.18.0 → v1.19.0");
    expect(parsed.primaryBullets).toHaveLength(2);
  });
});

describe("parseReleaseNotesBlocks and parseReleaseInlineTokens", () => {
  it("parses headings, lists, paragraphs, and strips relative markdown links cleanly", () => {
    const blocks = parseReleaseNotesBlocks([
      "本次更新概述。",
      "",
      "本次优化与改进",
      "",
      "• **草稿箱统一**：与邮箱保持一致。",
      "- 支持 `zy-mail update check` 命令。",
      "",
      "## 安装和升级",
      "详见 [安装指南](INSTALL.md) 与 [在线文档](https://example.test/docs)。",
    ].join("\n"));

    expect(blocks.map((b) => b.kind)).toEqual(["paragraph", "heading", "list", "heading", "paragraph"]);
    expect(blocks[1]).toEqual({ kind: "heading", level: 2, text: "本次优化与改进" });
    expect(blocks[2]).toEqual({
      kind: "list",
      items: ["**草稿箱统一**：与邮箱保持一致。", "支持 `zy-mail update check` 命令。"],
    });

    const inline = parseReleaseInlineTokens("详见 [安装指南](INSTALL.md) 与 [在线文档](https://example.test/docs) 和 `cmd`。");
    expect(inline).toEqual([
      { kind: "text", text: "详见 " },
      { kind: "text", text: "安装指南" },
      { kind: "text", text: " 与 " },
      { kind: "link", label: "在线文档", href: "https://example.test/docs" },
      { kind: "text", text: " 和 " },
      { kind: "code", text: "cmd" },
      { kind: "text", text: "。" },
    ]);
  });
});
