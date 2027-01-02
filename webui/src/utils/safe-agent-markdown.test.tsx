import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { marked } from "marked";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractMailReplyDraftText, SafeAgentMarkdown } from "./safe-agent-markdown";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("safe-agent-markdown", () => {
  it("R4-M18: skips empty/whitespace-only mail-reply fences and uses subsequent non-empty block or fallback", () => {
    const mdWithSecond = [
      "说明文字",
      "```mail-reply",
      "   ",
      "```",
      "```mail-reply",
      "您好，这是有效回复。",
      "```",
    ].join("\n");
    expect(extractMailReplyDraftText(mdWithSecond)).toBe("您好，这是有效回复。");

    const mdOnlyEmpty = ["说明文字", "```mail-reply", "\n  \n", "```"].join("\n");
    expect(extractMailReplyDraftText(mdOnlyEmpty)).toBe(mdOnlyEmpty.trim());
  });

  it("R4-M23: falls back to plain <pre className='agent-markdown__fallback'> when marked.lexer throws", async () => {
    const spy = vi.spyOn(marked, "lexer").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const source = "fallback **text** <script>alert(1)</script>";
    await act(async () => {
      root.render(<SafeAgentMarkdown markdown={source} />);
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const pre = container.querySelector("pre.agent-markdown__fallback");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toBe(source);
    expect(container.querySelector("script")).toBeNull();
  });

  it("R4-M23: caps AST nesting depth at 24 and renders deeper tokens as plain text", async () => {
    const deeplyNested = `${"> ".repeat(35)}deep-leaf`;
    await act(async () => {
      root.render(<SafeAgentMarkdown markdown={deeplyNested} />);
    });
    expect(container.querySelectorAll("blockquote").length).toBeLessThanOrEqual(25);
    expect(container.textContent).toContain("deep-leaf");
  });

  it("R4-N05: decodes numeric entity &amp; back to literal & without double-escaping", async () => {
    await act(async () => {
      root.render(<SafeAgentMarkdown markdown="1 &#x26; 2 and &#38; and &#65;" />);
    });
    expect(container.textContent).toBe("1 & 2 and & and A");
  });

  it("R5-N04: decodes numeric char refs directly without touching bare & or literal &amp;, substituting U+FFFD for invalid code points", async () => {
    await act(async () => {
      root.render(
        <SafeAgentMarkdown markdown={"a & b, &amp;, &#65;, &#x42;, &#0;, &#xD800;, &#xDFFF;, &#x110000;"} />,
      );
    });
    expect(container.textContent).toBe("a & b, &amp;, A, B, \uFFFD, \uFFFD, \uFFFD, \uFFFD");
  });
});
