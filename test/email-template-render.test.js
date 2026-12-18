import assert from "node:assert/strict";
import test from "node:test";

import {
  detectEmailSourceFormat,
  renderEmailTemplate,
} from "../src/services/email-template-render.js";
import { emailTemplateStore } from "../src/services/email-template-profile.js";
import { sanitizeHumanComposeHtml } from "../src/services/human-compose-html.js";

function profile(overrides = {}) {
  return {
    id: "bank-office",
    manifest: {
      schemaVersion: 1,
      id: "bank-office",
      name: "日常办公",
      version: "1.0.0",
      modes: ["direct", "reply", "threaded-forward"],
    },
    style: {
      fontFamily: "'Microsoft YaHei', 'PingFang SC', sans-serif",
      fontSize: "16px",
      lineHeight: 1.75,
      color: "#172B4D",
      backgroundColor: "#FFFFFF",
      accentColor: "#003584",
      maxWidth: "720px",
      secondaryColor: "#195E99",
      softColor: "#EEF4FB",
      borderColor: "#B8D2E7",
      mutedColor: "#5B6573",
      dangerColor: "#C00000",
      codeBackgroundColor: "#F4F7FB",
      sectionStyle: "rule",
      tableStyle: "bordered",
    },
    voice: "正式、清晰。",
    layout: `
      <div style="box-sizing:border-box;max-width:720px;margin:0 auto;padding:24px;background:#FFFFFF;">
        <div data-mail-block="greeting" style="margin:0 0 16px;">您好：</div>
        <div data-mail-block="body" style="margin:0 0 16px;">模板正文占位</div>
        <div data-mail-block="closing" style="margin:0;">谢谢。</div>
      </div>
    `,
    signature: "",
    provenance: {},
    ...overrides,
  };
}

test("renders Markdown into a themed, email-ready body", () => {
  const result = renderEmailTemplate({
    profile: profile(),
    source: [
      "# 项目进展",
      "",
      "请关注以下事项。",
      "",
      "- 已完成需求确认",
      "- 下周提交方案",
      "",
      "| 事项 | 状态 |",
      "| --- | --- |",
      "| 方案评审 | 进行中 |",
    ].join("\n"),
    format: "markdown",
  });

  assert.equal(result.format, "markdown");
  assert.match(result.html, /<h1[^>]*color:\s*#003584/i);
  assert.match(result.html, /<strong>项目进展<\/strong>|<h1[^>]*>项目进展<\/h1>/);
  assert.match(result.html, /<ul[^>]*margin:/);
  assert.match(result.html, /<th[^>]*background-color:\s*#EEF4FB;color:#003584/i);
  assert.match(result.html, /方案评审/);
  assert.doesNotMatch(result.html, /模板正文占位/);
  assert.equal(result.validation.valid, true);
});

test("escapes plain text and strips executable Markdown HTML", () => {
  const text = renderEmailTemplate({
    profile: profile(),
    source: "第一段 <script>alert(1)</script>\n第二行",
    format: "text",
  });
  assert.match(text.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(text.html, /<script/i);

  const markdown = renderEmailTemplate({
    profile: profile(),
    source: '<img src="https://tracker.invalid/p.gif" onerror="alert(1)">\n\n[危险](javascript:alert(1))',
    format: "markdown",
  });
  assert.doesNotMatch(markdown.html, /<img|onerror|javascript:/i);
  assert.match(markdown.html, /危险/);
});

test("preserves safe HTML input and rejects unsupported formats or empty source", () => {
  const html = renderEmailTemplate({
    profile: profile(),
    source: "<h2>审阅意见</h2><p>请于周五前反馈。</p>",
    format: "html",
  });
  assert.match(html.html, /<h2[^>]*>审阅意见<\/h2>/);
  assert.throws(
    () => renderEmailTemplate({ profile: profile(), source: "正文", format: "rtf" }),
    /EMAIL_TEMPLATE_RENDER_FORMAT_INVALID/,
  );
  assert.throws(
    () => renderEmailTemplate({ profile: profile(), source: "  \n", format: "text" }),
    /EMAIL_TEMPLATE_RENDER_SOURCE_REQUIRED/,
  );
});

test("infers common source formats from imported filenames", () => {
  assert.equal(detectEmailSourceFormat("brief.md"), "markdown");
  assert.equal(detectEmailSourceFormat("brief.MARKDOWN"), "markdown");
  assert.equal(detectEmailSourceFormat("brief.txt"), "text");
  assert.equal(detectEmailSourceFormat("brief.html"), "html");
  assert.equal(detectEmailSourceFormat("brief.rtf"), null);
});

test("injects an optional signature into its layout slot", () => {
  const result = renderEmailTemplate({
    profile: profile({
      signature: "<p><strong>示例用户</strong></p><p>示例部门</p>",
      layout: `
        <div style="max-width:720px;">
          <div data-mail-block="greeting">您好：</div>
          <div data-mail-block="body">模板正文占位</div>
          <div data-mail-block="closing">谢谢。</div>
          <div data-mail-signature-slot="true">
            <div data-mail-block="signature"></div>
          </div>
        </div>
      `,
    }),
    source: "正文内容",
    format: "text",
  });

  assert.match(result.html, /示例用户/);
  assert.match(result.html, /示例部门/);
  assert.equal((result.html.match(/data-mail-block="signature"/g) || []).length, 1);
  assert.doesNotMatch(result.html, /data-mail-signature-slot/);
});

test("accepts telephone links in an installed signature", () => {
  const result = renderEmailTemplate({
    profile: profile({
      signature: '<p>联系人：<a href="tel:15515880125">15515880125</a></p>',
    }),
    source: "正文内容",
    format: "text",
  });

  assert.match(result.html, /href="tel:15515880125"/);
  assert.equal(result.validation.valid, true);
});

test("the installed signature preserves HTML formatting and owns one signature block", () => {
  const base = emailTemplateStore.load("bank-office");
  const signature = '<div data-mail-block="signature"><p><span style="color:#123456">定制 HTML 签名</span></p></div>';
  const { html } = renderEmailTemplate({
    profile: { ...base, signature, provenance: { ...base.provenance, "signature.html": "install" } },
    source: '<p>正文</p><div data-mail-block="signature">旧签名</div>',
    format: "html",
  });
  assert.match(html, /<span style="color:#123456">定制 HTML 签名<\/span>/);
  assert.equal((html.match(/data-mail-block="signature"/g) || []).length, 1);
  assert.doesNotMatch(html, /旧签名/);
});

test("an empty installed or template signature clears the signature already in the draft", () => {
  const base = emailTemplateStore.load("bank-office");
  for (const origin of ["install", "user"]) {
    const { html } = renderEmailTemplate({
      profile: { ...base, signature: "", provenance: { ...base.provenance, "signature.html": origin } },
      source: '<p>正文</p><div data-mail-block="signature">旧签名</div>',
      format: "html",
    });
    assert.doesNotMatch(html, /旧签名/);
    assert.match(html, /<div data-mail-block="signature"><\/div>/);
  }
});

test("built-in office templates retain their visual layout after compose persistence sanitization", () => {
  for (const id of ["bank-office", "bank-notice", "bank-minutes"]) {
    const rendered = renderEmailTemplate({
      profile: { ...emailTemplateStore.load(id), signature: "" },
      source: "## 本周进展\n\n- 已完成事项\n- 下周计划",
      format: "markdown",
    });
    const persisted = sanitizeHumanComposeHtml(rendered.html);

    assert.match(persisted, /data-mail-block="body"/);
    assert.match(persisted, /role="presentation"/);
    assert.match(persisted, /width:\s*100%/);
    assert.match(persisted, /max-width:\s*720px/);
    assert.match(persisted, /border-collapse:\s*collapse/);
    assert.match(persisted, /已完成事项/);
    assert.doesNotMatch(persisted, /data-mail-signature-slot/);
    assert.doesNotMatch(persisted, /data-mail-block="signature"/);
  }
});

test("built-in office templates carry no recipient-visible chrome or author hints", () => {
  for (const id of ["bank-office", "bank-notice", "bank-minutes"]) {
    const { html } = renderEmailTemplate({
      profile: { ...emailTemplateStore.load(id), signature: "" },
      source: "正文内容。",
      format: "markdown",
    });
    assert.doesNotMatch(html, /企业邮件|会议纪要与项目进展|通知与提醒|日常办公/, id);
    assert.doesNotMatch(html, /请核对|请在此填写|必要信息|请写明/, id);
    assert.doesNotMatch(html, /margin:0 auto/, id);
  }
});

test("re-applying a template restyles the rendered body instead of nesting layouts", () => {
  const signature = "<p>示例用户</p>";
  const first = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-notice"), signature },
    source: "张总：\n\n## 进展\n\n- 已完成",
    format: "markdown",
  });
  const again = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-minutes"), signature },
    source: first.html,
    format: "html",
  });
  assert.equal((again.html.match(/data-mail-block="body"/g) || []).length, 1);
  assert.equal((again.html.match(/data-mail-block="greeting"/g) || []).length, 1);
  assert.equal((again.html.match(/data-mail-block="signature"/g) || []).length, 1);
  assert.equal((again.html.match(/示例用户/g) || []).length, 1);
  assert.match(again.html, /data-mail-block="greeting"[^>]*>张总：</);
  assert.doesNotMatch(again.html, /各位：/);
  assert.match(again.html, /border-bottom:1px solid #D5E1EF;color:#003584/);
  assert.equal(again.validation.valid, true);
});

test("moves a source salutation and sign-off into the layout blocks without duplicating defaults", () => {
  const { html, validation } = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-office"), signature: "" },
    source: "各位领导：\n\n现将本周情况汇报如下。\n\n此致\n敬礼",
    format: "markdown",
  });
  assert.match(html, /data-mail-block="greeting"[^>]*>各位领导：</);
  assert.match(html, /data-mail-block="closing"[^>]*>此致<br>敬礼</);
  assert.doesNotMatch(html, /您好：|谢谢。/);
  assert.match(html, /data-mail-block="body"[^>]*><p[^>]*>现将本周情况汇报如下。<\/p>/);
  assert.equal(validation.valid, true);

  const titled = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-office"), signature: "" },
    source: "项目汇总：\n\n第一项。",
    format: "markdown",
  });
  assert.match(titled.html, /data-mail-block="greeting"[^>]*>您好：</);
  assert.match(titled.html, /项目汇总：/);

  const singleGreetingLine = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-office"), signature: "" },
    source: "<p>你好，这是一封直接撰写的单段正文。</p>",
    format: "html",
  });
  assert.equal(singleGreetingLine.validation.valid, true);
  assert.match(singleGreetingLine.html, /你好，这是一封直接撰写的单段正文。/);
});

test("paragraphs inside quotes, list items and cells add no trailing gap", () => {
  const { html } = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-notice"), signature: "" },
    source: "> 重要：请于周五前反馈。\n\n- 第一项\n\n- 第二项",
    format: "markdown",
  });
  assert.match(html, /<blockquote[^>]*border-left:4px solid #C00000[^>]*>\s*<p style="margin:0;/);
  assert.match(html, /<li[^>]*>\s*<p style="margin:0;/);
});

test("multi-paragraph quotes, nested lists and trailing blocks maintain vertical rhythm", () => {
  const { html, validation } = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-office"), signature: "" },
    source: [
      "# 主标题",
      "",
      "> 第一段说明。",
      ">",
      "> 第二段补充。",
      "",
      "- 外层一",
      "  - 内层一",
      "  - 内层二",
      "- 外层二",
      "",
      "```sh",
      "echo ok",
      "```",
      "",
      "---",
      "",
      "收尾段落。",
    ].join("\n"),
    format: "markdown",
  });

  assert.equal(validation.valid, true);
  assert.match(html, /<h1 style="margin:0 0 16px;/);
  assert.match(html, /<p style="margin:0 0 8px;[^"]*">第一段说明。<\/p>\s*<p style="margin:0;[^"]*">第二段补充。<\/p>/);
  assert.match(html, /<ul style="margin:6px 0 4px;padding-left:20px;/);
  assert.match(html, /<li style="margin:0;[^"]*">内层二<\/li>/);
  assert.match(html, /<code[^>]*>echo ok<\/code><\/pre>/);
  assert.match(html, /<hr style="[^"]*height:0;"/);
  assert.match(html, /<p style="margin:0;[^"]*">收尾段落。<\/p>/);
});

test("separates layout table borders from data tables and preserves Markdown column alignment", () => {
  const markdown = [
    "| 项目 | 负责人 | 截止日期 |",
    "| :--- | :---: | ---: |",
    "| 阶段一 | 张三 | 2026-11-10 |",
    "| 阶段二 | 李四 | 2026-11-25 |",
  ].join("\n");

  const office = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-office"), signature: "" },
    source: markdown,
    format: "markdown",
  });
  assert.match(office.html, /<table role="presentation"[^>]*border:0;border-collapse:collapse;border-spacing:0;/);
  assert.match(office.html, /<td style="padding:0;border:0;text-align:left;vertical-align:top;/);
  const officeDataTable = office.html.match(/<table(?![^>]*role="presentation")[^>]*cellpadding="0"[^>]*cellspacing="0"[^>]*border="0"[^>]*>/)?.[0] || "";
  assert.ok(officeDataTable, "content data table must exist");
  assert.match(office.html, /<th align="center" style="[^"]*text-align:center;"/);
  assert.match(office.html, /<td align="right" style="[^"]*text-align:right;"/);
  assert.match(office.html, /<td align="left" style="[^"]*background-color:#F8FBFE;[^"]*">阶段二<\/td>/);

  const minutes = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-minutes"), signature: "" },
    source: markdown,
    format: "markdown",
  });
  assert.match(minutes.html, /border-top:2px solid #003584;border-bottom:1px solid #D5E1EF;/);
  assert.match(minutes.html, /<th align="center" style="[^"]*border:0;border-bottom:1px solid #003584;background-color:transparent;[^"]*text-align:center;"/);
  assert.match(minutes.html, /<td align="left" style="padding:9px 12px;border:0;border-bottom:1px solid #E6EEF7;[^"]*">阶段一<\/td>/);
  assert.match(minutes.html, /<td align="left" style="padding:9px 12px;border:0;border-bottom:0;[^"]*">阶段二<\/td>/);
});

test("supports GFM strikethrough, task lists, HTML <s>, contentEditable divs, and blocks <title> leaks", () => {
  const md = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-office"), signature: "" },
    source: "关注 ~~旧方案~~，按新方案执行。\n\n- [x] 已完成\n- [ ] 待跟进",
    format: "markdown",
  });
  assert.equal(md.validation.valid, true);
  assert.match(md.html, /<del style="[^"]*text-decoration:line-through;">旧方案<\/del>/);
  assert.match(md.html, /☑ 已完成/);
  assert.match(md.html, /☐ 待跟进/);

  const htmlDraft = renderEmailTemplate({
    profile: { ...emailTemplateStore.load("bank-office"), signature: "" },
    source: "<html><head><title>LEAKED_DOC_TITLE</title></head><body><div><br></div><div>各位：</div><div>请确认 <s>已取消事项</s>。</div><div>补充一行。</div><div><br></div><div>谢谢。</div><div><br></div></body></html>",
    format: "html",
  });
  assert.equal(htmlDraft.validation.valid, true);
  assert.doesNotMatch(htmlDraft.html, /LEAKED_DOC_TITLE/);
  assert.match(htmlDraft.html, /data-mail-block="greeting"[^>]*>各位：</);
  assert.match(htmlDraft.html, /data-mail-block="closing"[^>]*>谢谢。</);
  assert.match(htmlDraft.html, /<div style="margin:0 0 12px;[^"]*">请确认 <s style="[^"]*text-decoration:line-through;">已取消事项<\/s>。<\/div><div style="margin:0;[^"]*">补充一行。<\/div>/);
});

test("professional-formal uses neutral fallbacks, scaled headings, transparent outer surface, and compact signature styling", () => {
  const { html, validation } = renderEmailTemplate({
    profile: {
      ...emailTemplateStore.load("professional-formal"),
      signature: '<p><strong>示例用户</strong></p><p><a href="mailto:user@example.test">user@example.test</a></p><p style="margin:6px 0;color:#64748b;">自定义样式行</p>',
    },
    source: "### 小节\n\n`code` 说明。\n\n> 提示内容",
    format: "markdown",
  });

  assert.equal(validation.valid, true);
  assert.doesNotMatch(html, /#195E99|#B8D2E7|#EEF4FB|background:#ffffff/i);
  assert.match(html, /<h3[^>]*font-size:17px;/);
  assert.match(html, /<code[^>]*font-size:14px;/);
  assert.match(html, /data-mail-block="signature"[^>]*><p style="margin:0 0 4px;line-height:1\.65;"><strong style="color:#1f2937;font-weight:700;">示例用户<\/strong><\/p><p style="margin:0 0 4px;line-height:1\.65;"><a href="mailto:user@example\.test" style="color:#1d4ed8;text-decoration:underline;">user@example\.test<\/a><\/p><p style="margin:6px 0;color:#64748b;">自定义样式行<\/p>/);
});

test("renders CJK punctuation bold, signature layout tables with border:0, and nowrap compact ID columns", () => {
  const markdown = [
    "**首次进入：**先识别邮箱是否连接。",
    "",
    "**日常处理：**`code` 与 **正常粗体** 同步支持。",
    "",
    "```md",
    "**代码块内：**不应被解析为粗体",
    "```",
    "",
    "| 编号 | 主要文件与定位 | 状态 |",
    "| --- | --- | --- |",
    "| S01 | `webui/src/components/MailDetail.tsx` 说明文本 | P0 |",
    "| S02 | `src/services/email-template-render.js` 说明文本 | P1 |",
  ].join("\n");

  const { html, validation } = renderEmailTemplate({
    profile: {
      ...emailTemplateStore.load("bank-minutes"),
      signature: '<table><tr><td style="padding:0 0 8px;">签名人</td></tr><tr><td style="padding:0;border-bottom:1px solid #d5e1ef;">部门</td></tr></table>',
    },
    source: markdown,
    format: "markdown",
  });

  assert.equal(validation.valid, true);
  assert.match(html, /<strong[^>]*>首次进入：<\/strong>先识别邮箱是否连接。/);
  assert.match(html, /<strong[^>]*>日常处理：<\/strong><code/);
  assert.match(html, /\*\*代码块内：\*\*不应被解析为粗体/);
  assert.match(html, /<th style="[^"]*word-break:keep-all;white-space:nowrap;[^"]*text-align:left;">编号<\/th>/);
  assert.match(html, /<th style="[^"]*word-break:keep-all;vertical-align:top;text-align:left;">主要文件与定位<\/th>/);
  assert.match(html, /<td style="[^"]*white-space:nowrap;[^"]*text-align:left;">S01<\/td>/);
  assert.match(html, /<td style="[^"]*white-space:nowrap;[^"]*text-align:left;">P0<\/td>/);
  assert.match(html, /data-mail-block="signature"[^>]*><table[^>]*role="presentation"[^>]*style="border:0;border-collapse:collapse;border-spacing:0;"/);
  assert.match(html, /<td style="padding:0 0 8px;border:0;">签名人<\/td>/);
  assert.match(html, /<td style="padding:0;border-bottom:1px solid #d5e1ef;">部门<\/td>/);
});
