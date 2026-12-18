#!/usr/bin/env node
/**
 * scripts/build-docs.js
 * Zero-dependency static site generator for Zy-Mail documentation.
 * Converts README.md and docs/*.md into beautiful, offline-ready HTML pages.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve, basename, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_NOTES_FILE } from "../src/release/bundle-layout.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const DOCS_DIR = resolve(PROJECT_ROOT, "docs");
const DIST_DIR = resolve(DOCS_DIR, "dist");

// Ensure output directory exists
mkdirSync(DIST_DIR, { recursive: true });

function escapeHtml(text) {
  return (text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/<[^>]*>/g, "")
    .replace(/[^\w\u4e00-\u9fa5\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

/**
 * Basic lightweight Markdown to HTML parser
 */
function parseMarkdown(md, currentDocSlug, linkTargets = new Map()) {
  const lines = md.split(/\r?\n/);
  const headings = [];
  const htmlChunks = [];

  let inCodeBlock = false;
  let codeLang = "";
  let codeContent = [];
  let inTable = false;
  let tableRows = [];
  let inList = false;
  let listType = "ul";

  function flushList() {
    if (inList) {
      htmlChunks.push(`</${listType}>`);
      inList = false;
    }
  }

  function flushTable() {
    if (inTable) {
      let tableHtml = '<div class="table-container"><table>';
      tableRows.forEach((row, idx) => {
        const isHeader = idx === 0;
        const tag = isHeader ? "th" : "td";
        tableHtml += "<tr>";
        row.forEach((cell) => {
          tableHtml += `<${tag}>${parseInline(cell.trim())}</${tag}>`;
        });
        tableHtml += "</tr>";
      });
      tableHtml += "</table></div>";
      htmlChunks.push(tableHtml);
      inTable = false;
      tableRows = [];
    }
  }

  function parseInline(str) {
    let out = escapeHtml(str);

    // Inline code: `code`
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");

    // Bold: **text**
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

    // Italic: *text*
    out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");

    // Images: ![alt](src)
    out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img alt="$1" src="$2" loading="lazy" />');

    // Links: [text](href)
    // 站点内所有页面平铺在 docs/dist 根目录：本地 Markdown 链接按文件名（忽略路径前缀）映射到
    // 目标页面；映射不到的目标（例如仓库根的开发者文档 AGENTS.md）降级为纯文本，绝不产出死链。
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, text, href) => {
      const external = /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/") || href.startsWith("#");
      if (external || !/\.md($|#)/i.test(href)) return `<a href="${href}">${text}</a>`;
      const anchor = href.includes("#") ? href.slice(href.indexOf("#")) : "";
      const target = linkTargets.get(basename(href.split("#")[0]).toLowerCase());
      return target ? `<a href="${target}${anchor}">${text}</a>` : text;
    });

    return out;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fenced code blocks
    if (line.startsWith("```")) {
      if (inCodeBlock) {
        const rawCode = codeContent.join("\n");
        const escaped = escapeHtml(rawCode);
        htmlChunks.push(
          `<div class="code-wrapper"><div class="code-header"><span class="code-lang">${codeLang || "text"}</span><button class="copy-btn" onclick="navigator.clipboard.writeText(this.closest('.code-wrapper').querySelector('code').innerText).then(()=>{this.textContent='Copied!';setTimeout(()=>this.textContent='Copy',2000)})">Copy</button></div><pre><code class="language-${codeLang}">${escaped}</code></pre></div>`
        );
        inCodeBlock = false;
        codeContent = [];
        codeLang = "";
      } else {
        flushList();
        flushTable();
        inCodeBlock = true;
        codeLang = line.slice(3).trim();
      }
      continue;
    }

    if (inCodeBlock) {
      codeContent.push(line);
      continue;
    }

    // Markdown Table
    if (line.trim().startsWith("|") && line.trim().endsWith("|")) {
      flushList();
      const cells = line
        .trim()
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((cell) => cell.replace(/\\\|/g, "|"));
      // Skip markdown table separator lines |---|---|
      if (cells.every((c) => /^[\s-:]+$/.test(c))) {
        continue;
      }
      if (!inTable) inTable = true;
      tableRows.push(cells);
      continue;
    } else {
      flushTable();
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      flushList();
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      const id = slugify(title);
      headings.push({ level, title, id });
      htmlChunks.push(`<h${level} id="${id}"><a href="#${id}" class="anchor">#</a>${parseInline(title)}</h${level}>`);
      continue;
    }

    // Callouts / Alerts: > [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING], > [!CAUTION]
    if (line.startsWith("> [!")) {
      flushList();
      const alertMatch = line.match(/^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i);
      if (alertMatch) {
        const type = alertMatch[1].toLowerCase();
        let alertContent = [];
        i++;
        while (i < lines.length && lines[i].startsWith(">")) {
          alertContent.push(lines[i].replace(/^>\s?/, ""));
          i++;
        }
        i--;
        htmlChunks.push(
          `<div class="callout callout-${type}"><div class="callout-title">${type.toUpperCase()}</div><div class="callout-body">${parseInline(alertContent.join(" "))}</div></div>`
        );
        continue;
      }
    }

    // Blockquote
    if (line.startsWith("> ")) {
      flushList();
      htmlChunks.push(`<blockquote><p>${parseInline(line.slice(2))}</p></blockquote>`);
      continue;
    }

    // Horizontal rule
    if (/^(\*{3,}|-{3,}|_{3,})$/.test(line.trim())) {
      flushList();
      htmlChunks.push("<hr />");
      continue;
    }

    // Unordered List
    if (/^\s*[-*+]\s+/.test(line)) {
      if (!inList || listType !== "ul") {
        flushList();
        inList = true;
        listType = "ul";
        htmlChunks.push("<ul>");
      }
      const itemText = line.replace(/^\s*[-*+]\s+/, "");
      htmlChunks.push(`<li>${parseInline(itemText)}</li>`);
      continue;
    }

    // Ordered List
    if (/^\s*\d+\.\s+/.test(line)) {
      if (!inList || listType !== "ol") {
        flushList();
        inList = true;
        listType = "ol";
        htmlChunks.push("<ol>");
      }
      const itemText = line.replace(/^\s*\d+\.\s+/, "");
      htmlChunks.push(`<li>${parseInline(itemText)}</li>`);
      continue;
    }

    flushList();

    // Paragraph
    if (line.trim().length > 0) {
      htmlChunks.push(`<p>${parseInline(line.trim())}</p>`);
    }
  }

  flushList();
  flushTable();

  return {
    contentHtml: htmlChunks.join("\n"),
    headings,
  };
}

function renderHtmlPage({ title, navLinks, currentSlug, contentHtml, headings }) {
  const navItemsHtml = navLinks
    .map(
      (link) =>
        `<a href="${link.href}" class="nav-item ${link.slug === currentSlug ? "active" : ""}">${link.title}</a>`
    )
    .join("\n");

  const tocItemsHtml = headings
    .filter((h) => h.level >= 2 && h.level <= 3)
    .map(
      (h) =>
        `<li class="toc-level-${h.level}"><a href="#${h.id}">${escapeHtml(h.title)}</a></li>`
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)} - Zy-Mail Documentation</title>
  <style>
    :root {
      --bg: #ffffff;
      --bg-alt: #f8fafc;
      --bg-code: #f1f5f9;
      --fg: #0f172a;
      --fg-muted: #64748b;
      --border: #e2e8f0;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --primary-light: #eff6ff;
      --sidebar-width: 260px;
      --toc-width: 240px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f172a;
        --bg-alt: #1e293b;
        --bg-code: #1e293b;
        --fg: #f8fafc;
        --fg-muted: #94a3b8;
        --border: #334155;
        --primary: #3b82f6;
        --primary-hover: #60a5fa;
        --primary-light: #1e3a8a;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--fg);
      line-height: 1.65;
      display: flex;
      min-height: 100vh;
    }
    a { color: var(--primary); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .sidebar {
      width: var(--sidebar-width);
      background: var(--bg-alt);
      border-right: 1px solid var(--border);
      padding: 24px 16px;
      position: fixed;
      top: 0;
      bottom: 0;
      left: 0;
      overflow-y: auto;
    }
    .brand {
      font-size: 18px;
      font-weight: 700;
      margin-bottom: 24px;
      padding-left: 8px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .nav-list { display: flex; flex-direction: column; gap: 4px; }
    .nav-item {
      padding: 8px 12px;
      border-radius: 6px;
      color: var(--fg-muted);
      font-size: 14px;
      font-weight: 500;
      transition: all 0.15s;
    }
    .nav-item:hover {
      background: var(--border);
      color: var(--fg);
      text-decoration: none;
    }
    .nav-item.active {
      background: var(--primary-light);
      color: var(--primary);
      font-weight: 600;
    }
    .main-wrapper {
      margin-left: var(--sidebar-width);
      margin-right: var(--toc-width);
      padding: 40px 48px;
      max-width: 860px;
      flex: 1;
    }
    .toc {
      width: var(--toc-width);
      position: fixed;
      top: 40px;
      right: 24px;
      padding: 16px;
      font-size: 13px;
      max-height: calc(100vh - 80px);
      overflow-y: auto;
    }
    .toc-title { font-weight: 600; margin-bottom: 8px; color: var(--fg-muted); }
    .toc ul { list-style: none; }
    .toc li { margin: 6px 0; }
    .toc li.toc-level-3 { padding-left: 12px; }
    .toc a { color: var(--fg-muted); }
    .toc a:hover { color: var(--primary); }
    h1, h2, h3, h4, h5, h6 { margin: 24px 0 12px; font-weight: 600; line-height: 1.3; }
    h1 { font-size: 32px; border-bottom: 1px solid var(--border); padding-bottom: 8px; margin-top: 0; }
    h2 { font-size: 22px; border-bottom: 1px solid var(--border); padding-bottom: 6px; margin-top: 32px; }
    h3 { font-size: 18px; margin-top: 24px; }
    p, ul, ol, blockquote, .table-container, .code-wrapper, .callout { margin: 14px 0; }
    ul, ol { padding-left: 24px; }
    li { margin: 4px 0; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.9em;
      background: var(--bg-code);
      padding: 2px 6px;
      border-radius: 4px;
    }
    .code-wrapper {
      background: var(--bg-alt);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
    .code-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 12px;
      background: var(--bg-code);
      border-bottom: 1px solid var(--border);
      font-size: 12px;
      color: var(--fg-muted);
    }
    .copy-btn {
      background: transparent;
      border: 1px solid var(--border);
      padding: 2px 8px;
      border-radius: 4px;
      cursor: pointer;
      color: var(--fg-muted);
      font-size: 11px;
    }
    .copy-btn:hover { background: var(--bg); color: var(--fg); }
    pre { padding: 12px 16px; overflow-x: auto; font-size: 13px; line-height: 1.5; }
    pre code { background: none; padding: 0; border-radius: 0; }
    .table-container { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { border: 1px solid var(--border); padding: 8px 12px; text-align: left; }
    th { background: var(--bg-alt); font-weight: 600; }
    blockquote {
      border-left: 4px solid var(--border);
      padding-left: 14px;
      color: var(--fg-muted);
    }
    .callout {
      padding: 12px 16px;
      border-radius: 6px;
      border-left: 4px solid;
    }
    .callout-note { background: #eff6ff; border-color: #3b82f6; }
    .callout-tip { background: #f0fdf4; border-color: #22c55e; }
    .callout-important { background: #f5f3ff; border-color: #8b5cf6; }
    .callout-warning { background: #fffbeb; border-color: #f59e0b; }
    .callout-caution { background: #fef2f2; border-color: #ef4444; }
    .callout-title { font-weight: 600; font-size: 12px; margin-bottom: 4px; }
    .anchor { opacity: 0; margin-right: 6px; color: var(--fg-muted); text-decoration: none; }
    h1:hover .anchor, h2:hover .anchor, h3:hover .anchor { opacity: 1; }
    @media (max-width: 960px) {
      .sidebar { display: none; }
      .toc { display: none; }
      .main-wrapper { margin-left: 0; margin-right: 0; padding: 24px; }
    }
  </style>
</head>
<body>
  <nav class="sidebar">
    <div class="brand">
      <span>✉️</span> Zy-Mail Docs
    </div>
    <div class="nav-list">
      ${navItemsHtml}
    </div>
  </nav>

  <main class="main-wrapper">
    ${contentHtml}
  </main>

  <aside class="toc">
    <div class="toc-title">On this page</div>
    <ul>
      ${tocItemsHtml}
    </ul>
  </aside>
</body>
</html>`;
}

/** 取 Markdown 文档首个一级标题作为页面标题，取不到就退回文件名。 */
function readDocTitle(source, fallback) {
  const heading = readFileSync(source, "utf-8").match(/^#\s+(.+)$/m);
  return heading ? heading[1].replace(/[*`]/g, "").trim() : fallback;
}

export function buildDocumentation() {
  console.log("Building static documentation website in docs/dist/...");

  const pages = [
    {
      source: resolve(PROJECT_ROOT, "README.md"),
      slug: "index",
      title: "Overview",
      outName: "index.html",
    },
    {
      source: resolve(DOCS_DIR, "USER_GUIDE.md"),
      slug: "user-guide",
      title: "User Guide",
      outName: "user-guide.html",
    },
    {
      source: resolve(DOCS_DIR, "ARCHITECTURE.md"),
      slug: "architecture",
      title: "Architecture",
      outName: "architecture.html",
    },
    {
      source: resolve(DOCS_DIR, "INSTALL.md"),
      slug: "install",
      title: "Installation",
      outName: "install.html",
    },
    {
      source: resolve(DOCS_DIR, "UPGRADE.md"),
      slug: "upgrade",
      title: "Upgrade",
      outName: "upgrade.html",
    },
    {
      source: resolve(DOCS_DIR, "QUICK_START.md"),
      slug: "quick-start",
      title: "Quick Start",
      outName: "quick-start.html",
    },
    {
      source: resolve(DOCS_DIR, "DEVELOPMENT.md"),
      slug: "development",
      title: "Development",
      outName: "development.html",
    },
    {
      source: resolve(PROJECT_ROOT, RELEASE_NOTES_FILE),
      slug: "release-notes",
      title: "Release Notes",
      outName: "release-notes.html",
    },
  ];

  const navLinks = pages.map((p) => ({
    title: p.title,
    href: p.outName,
    slug: p.slug,
  }));

  // 站点自洽：被站点页面链接到的 docs/ 文档也一并生成页面（不进侧栏导航），
  // 链接映射按文件名解析，与源文件里的相对路径前缀（docs/、../）无关。
  const linkTargets = new Map(pages.map((p) => [basename(p.source).toLowerCase(), p.outName]));
  const extraPages = [];
  const seenSources = new Set(pages.map((p) => p.source));
  let frontier = pages.filter((p) => existsSync(p.source)).map((p) => p.source);
  while (frontier.length > 0) {
    const next = [];
    for (const source of frontier) {
      for (const match of readFileSync(source, "utf-8").matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        const href = match[1];
        if (!/\.md($|#)/i.test(href) || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/") || href.startsWith("#")) continue;
        const target = resolve(dirname(source), href.split("#")[0]);
        if (!target.startsWith(`${DOCS_DIR}/`) || !existsSync(target) || seenSources.has(target)) continue;
        seenSources.add(target);
        const base = basename(target, ".md");
        const slug = base.toLowerCase().replace(/_/g, "-");
        const page = {
          source: target,
          slug,
          title: readDocTitle(target, base),
          outName: `${slug}.html`,
        };
        extraPages.push(page);
        linkTargets.set(basename(target).toLowerCase(), page.outName);
        next.push(target);
      }
    }
    frontier = next;
  }

  for (const page of [...pages, ...extraPages]) {
    if (!existsSync(page.source)) {
      console.warn(`Warning: Doc source file ${page.source} does not exist, skipping.`);
      continue;
    }

    const mdContent = readFileSync(page.source, "utf-8");
    const { contentHtml, headings } = parseMarkdown(mdContent, page.slug, linkTargets);
    const html = renderHtmlPage({
      title: page.title,
      navLinks,
      currentSlug: page.slug,
      contentHtml,
      headings,
    });

    const outPath = join(DIST_DIR, page.outName);
    writeFileSync(outPath, html, "utf-8");
    console.log(`  ✓ Built ${page.outName} (${(html.length / 1024).toFixed(1)} KB)`);
  }

  console.log("Documentation build completed successfully.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildDocumentation();
}
