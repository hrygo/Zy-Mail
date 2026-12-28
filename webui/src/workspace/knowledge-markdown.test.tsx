import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vitest";

import { renderKnowledgeMarkdown } from "./knowledge-markdown";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

async function render(markdown: string) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<div>{renderKnowledgeMarkdown(markdown)}</div>));
  return container;
}

test("renders the SOP's bold section labels instead of raw asterisks", async () => {
  const el = await render("**是什么**\n\n科技条线制度与技术规范的征求意见采用统一回复链路。\n\n**依据**\n\n2026-09-07 本机邮箱所有者转发。");

  expect(el.textContent).not.toContain("*");
  expect(Array.from(el.querySelectorAll("strong"), (node) => node.textContent)).toEqual(["是什么", "依据"]);
  expect(Array.from(el.querySelectorAll("p"), (node) => node.textContent)).toEqual([
    "是什么",
    "科技条线制度与技术规范的征求意见采用统一回复链路。",
    "依据",
    "2026-09-07 本机邮箱所有者转发。",
  ]);
});

test("keeps the line breaks inside one paragraph", async () => {
  const el = await render("2026-09-07 转发\n2026-09-14 回复\n\n下一段");

  expect(el.querySelectorAll("p")[0]?.querySelectorAll("br")).toHaveLength(1);
  expect(el.querySelectorAll("p")[0]?.textContent).toBe("2026-09-07 转发2026-09-14 回复");
});

test("groups consecutive bullets into one list", async () => {
  const el = await render("- 第一条\n- 第二条\n\n收尾段落");

  expect(Array.from(el.querySelectorAll("ul > li"), (node) => node.textContent)).toEqual(["第一条", "第二条"]);
  expect(el.querySelector("p")?.textContent).toBe("收尾段落");
});

test("renders ordered lists, headings and inline code", async () => {
  const el = await render("# 摘要\n\n1. 执行 `zy-mail knowledge find`\n2. 复核命中；");

  expect(el.querySelector("h4")?.textContent).toBe("摘要");
  expect(el.querySelectorAll("ol > li")).toHaveLength(2);
  expect(el.querySelector("code")?.textContent).toBe("zy-mail knowledge find");
});

test("leaves unrecognized markup as literal text", async () => {
  const el = await render("5 * 3 = 15 且 ** 未闭合");

  expect(el.textContent).toBe("5 * 3 = 15 且 ** 未闭合");
  expect(el.querySelector("strong")).toBeNull();
});

test("an empty body renders nothing", async () => {
  const el = await render("   \n\n  ");

  expect(el.textContent).toBe("");
  expect(el.querySelector("p")).toBeNull();
});

test("renders blockquotes and fenced code blocks without interpreting raw HTML", async () => {
  const el = await render("> 第一行引用\n> 含 `行内代码`\n\n```\nnpm run ci\n<script>alert(1)</script>\n```");

  const quote = el.querySelector("blockquote");
  expect(quote).not.toBeNull();
  expect(quote?.querySelector("br")).not.toBeNull();
  expect(quote?.querySelector("code")?.textContent).toBe("行内代码");
  expect(quote?.textContent).toContain("第一行引用");

  const preCode = el.querySelector("pre > code");
  expect(preCode).not.toBeNull();
  expect(preCode?.textContent).toBe("npm run ci\n<script>alert(1)</script>");
  expect(el.querySelector("script")).toBeNull();
});
