import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeHumanComposeHtml } from "../src/services/human-compose-html.js";

test("human compose HTML keeps basic formatting and removes executable content", () => {
  const result = sanitizeHumanComposeHtml(`
    <p onclick="alert(1)">Hello <strong>world</strong></p>
    <script>alert(2)</script>
    <a href="javascript:alert(3)" style="color:red; background-image:url(https://evil.test/x)">unsafe</a>
    <a href="https://example.com" target="_blank">safe link</a>
  `);

  assert.match(result, /<p>Hello <strong>world<\/strong><\/p>/);
  assert.doesNotMatch(result, /script|onclick|javascript:|background-image|url\(/i);
  assert.match(result, /href="https:\/\/example\.com"/);
});

test("human compose HTML unwraps unknown formatting wrappers and blocks external images", () => {
  const result = sanitizeHumanComposeHtml(
    "<mark><span>kept text</span></mark><img src=\"https://tracker.test/pixel\" onerror=\"steal()\"><iframe src=\"https://evil.test\"></iframe>",
  );

  assert.match(result, /kept text/);
  assert.doesNotMatch(result, /<mark|<span|<iframe|onerror|tracker\.test/i);
});

test("human compose HTML preserves safe code blocks, callouts and formatting styles", () => {
  const result = sanitizeHumanComposeHtml(`
    <pre class="compose-code-block malicious-class" style="margin: 12px 0; padding: 12px 16px; border: 1px solid #ccc; font-family: monospace; white-space: pre-wrap;"><code class="compose-inline-code">console.log("hello");</code></pre>
    <blockquote class="compose-callout" style="margin: 10px 0; border-left: 4px solid blue;">Tip</blockquote>
  `);

  assert.match(result, /class="compose-code-block"/);
  assert.match(result, /class="compose-inline-code"/);
  assert.match(result, /class="compose-callout"/);
  assert.doesNotMatch(result, /malicious-class/);
  assert.match(result, /font-family:\s*monospace/);
  assert.match(result, /white-space:\s*pre-wrap/);
});

test("human compose HTML preserves mail-safe table layout and template block markers", () => {
  const result = sanitizeHumanComposeHtml(`
    <table role="presentation" width="720" cellpadding="0" cellspacing="0" border="0"
      style="width:100%;max-width:720px;border-collapse:collapse;background-color:#F4F7FB;"
      onclick="steal()">
      <tr><td height="4" bgcolor="#003584"> </td></tr>
      <tr><td bgcolor="javascript:alert(1)">unsafe color</td></tr>
      <tr><td align="center" valign="top" style="height:1px;border-top:1px solid #B8D2E7;">
        <div data-mail-block="body" style="width:100%;max-width:720px;line-height:1.75;">
          <h4>事项</h4><small>补充说明</small>
        </div>
        <div data-mail-block="private" style="color:red;">不应保留</div>
      </td></tr>
    </table>
  `);

  assert.match(result, /<table[^>]*role="presentation"/);
  assert.match(result, /<table[^>]*width="720"/);
  assert.match(result, /<table[^>]*cellpadding="0"/);
  assert.match(result, /<table[^>]*border="0"/);
  assert.match(result, /width:\s*100%/);
  assert.match(result, /max-width:\s*720px/);
  assert.match(result, /border-collapse:\s*collapse/);
  assert.match(result, /<td[^>]*height="4"/);
  assert.match(result, /<td[^>]*bgcolor="#003584"/);
  assert.doesNotMatch(result, /bgcolor="javascript:/);
  assert.match(result, /data-mail-block="body"/);
  assert.doesNotMatch(result, /data-mail-block="private"|onclick|steal\(\)/);
  assert.match(result, /<h4>事项<\/h4><small>补充说明<\/small>/);
});

test("human compose HTML keeps strikethrough tags and drops head/title metadata without leaking title text", () => {
  const result = sanitizeHumanComposeHtml(
    "<html><head><title>INTERNAL_PAGE_TITLE</title></head><body><p><del>删除</del><s>划线</s>正文</p></body></html>",
  );

  assert.doesNotMatch(result, /INTERNAL_PAGE_TITLE|<head|<title/i);
  assert.match(result, /<del>删除<\/del><s>划线<\/s>正文/);
});

