import assert from "node:assert/strict";
import test from "node:test";

import {
  validateEmailDraft,
  validateEmailTemplate,
} from "../src/services/email-template-validation.js";
import { emailTemplateStore } from "../src/services/email-template-profile.js";

const MODES = ["direct", "reply", "threaded-forward"];

function makeProfile(overrides = {}) {
  return {
    id: "professional-formal",
    manifest: {
      schemaVersion: 1,
      id: "professional-formal",
      name: "Professional formal",
      version: "1.0.0",
      modes: [...MODES],
    },
    style: {
      fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
      fontSize: "16px",
      lineHeight: 1.75,
      color: "#1f2937",
      backgroundColor: "#ffffff",
      accentColor: "#1d4ed8",
      maxWidth: "720px",
    },
    voice: "使用事实、简洁、正式的中文商务表达。",
    layout: [
      '<div data-mail-block="greeting">称谓</div>',
      '<div data-mail-block="body">正文</div>',
      '<div data-mail-block="closing">结语</div>',
    ].join(""),
    signature: "",
    ...overrides,
  };
}

function directHtml(body = "正文") {
  return [
    '<div data-mail-block="greeting"><p>您好：</p></div>',
    `<div data-mail-block="body"><p>${body}</p></div>`,
    '<div data-mail-block="closing"><p>谢谢。</p></div>',
  ].join("");
}

function replyHtml(body = "收到，周五反馈。") {
  return `<div data-mail-block="body"><p>${body}</p></div>`;
}

function assertInvalid(result, code) {
  assert.equal(result.valid, false);
  assert.ok(result.errors.length > 0);
  if (code) assert.ok(result.errors.some((error) => error.code === code), JSON.stringify(result.errors));
}

test("accepts safe direct, reply, and threaded-forward drafts", () => {
  const profile = makeProfile();
  assert.equal(validateEmailTemplate(profile).valid, true);
  for (const mode of MODES) {
    const html = mode === "direct" ? directHtml() : replyHtml();
    const result = validateEmailDraft(profile, { mode, html });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.valid, true);
  }
});

test("accepts the shipped professional-formal profile and a safe reply draft", () => {
  const profile = emailTemplateStore.load("professional-formal");
  assert.deepEqual(validateEmailTemplate(profile).errors, []);
  const result = validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="body"><p>收到，周五反馈。</p></div>',
  });
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
});

test("enforces mode-specific block counts and a single signature", () => {
  const profile = makeProfile();
  assertInvalid(validateEmailDraft(profile, {
    mode: "direct",
    html: '<div data-mail-block="body">正文</div><div data-mail-block="closing">再见</div>',
  }), "EMAIL_TEMPLATE_BLOCK_REQUIRED");
  assertInvalid(validateEmailDraft(profile, {
    mode: "direct",
    html: `${directHtml()}<div data-mail-block="body">重复正文</div>`,
  }), "EMAIL_TEMPLATE_BLOCK_COUNT");
  assertInvalid(validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="greeting">您好</div><div data-mail-block="greeting">再次您好</div><div data-mail-block="body">正文</div>',
  }), "EMAIL_TEMPLATE_BLOCK_COUNT");
  assertInvalid(validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="body">正文</div><div data-mail-block="signature">签名一</div><div data-mail-block="signature">签名二</div>',
  }), "EMAIL_TEMPLATE_SIGNATURE_COUNT");
  assert.equal(validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="greeting">您好</div><div data-mail-block="body">正文</div><div data-mail-block="closing">谢谢</div>',
  }).valid, true);
});

test("rejects ReferenceQuote and dangerous elements or attributes", () => {
  const profile = makeProfile();
  for (const html of [
    '<div data-mail-block="body"><blockquote class="ReferenceQuote">旧内容</blockquote></div>',
    '<div data-mail-block="body"><script>alert(1)</script></div>',
    '<div data-mail-block="body"><form action="https://example.invalid"><input></form></div>',
    '<div data-mail-block="body"><p onclick="alert(1)">正文</p></div>',
    '<div data-mail-block="body"><img src="https://example.invalid/a.png"></div>',
    '<div data-mail-block="body"><iframe src="https://example.invalid/"></iframe></div>',
  ]) {
    assertInvalid(validateEmailDraft(profile, { mode: "reply", html }));
  }
});

test("allows safe typography, tables, and HTTP HTTPS mailto links", () => {
  const profile = makeProfile();
  const html = [
    '<div data-mail-block="body" style="font-size:16px;line-height:1.75;color:#1f2937">',
    "<p><strong>重点</strong> <em>说明</em> <a href=\"https://example.invalid/a\" target=\"_blank\" rel=\"noopener\">网页</a> <a href=\"mailto:test@example.invalid\">邮件</a></p>",
    '<table role="presentation" cellpadding="0" cellspacing="0"><tbody><tr><td style="padding:8px;border:1px solid #ddd">单元格</td><td>内容</td></tr></tbody></table>',
    "</div>",
  ].join("");
  const result = validateEmailDraft(profile, { mode: "reply", html });
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);
});

test("allows safe Unicode font-family names", () => {
  const profile = makeProfile({
    style: { ...makeProfile().style, fontFamily: "思源黑体, sans-serif" },
  });
  const result = validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="body" style="font-family:思源黑体, sans-serif">正文</div>',
  });
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
});

test("rejects dangerous and entity-encoded URL protocols", () => {
  const profile = makeProfile();
  for (const href of [
    "javascript:alert(1)",
    "java&#115;cript:alert(1)",
    "data:text/html,alert(1)",
    "file:///tmp/example",
    "//example.invalid/resource",
  ]) {
    const html = `<div data-mail-block="body"><a href="${href}">链接</a></div>`;
    assertInvalid(validateEmailDraft(profile, { mode: "reply", html }), "EMAIL_TEMPLATE_URL_INVALID");
  }
});

test("rejects unsafe CSS declarations and non-allowlisted properties", () => {
  const profile = makeProfile();
  for (const style of [
    "background-image:url(https://example.invalid/a.png)",
    "width:expression(alert(1))",
    "color:\\6aavascript",
    "color:red;/* comment */font-weight:400",
    "@import url(https://example.invalid/style.css)",
    "position:fixed",
  ]) {
    const html = `<div data-mail-block="body" style="${style}">正文</div>`;
    assertInvalid(validateEmailDraft(profile, { mode: "reply", html }), "EMAIL_TEMPLATE_STYLE_INVALID");
  }
});

test("rejects malformed, oversized, overdeep, overlarge, and visually empty drafts", () => {
  const profile = makeProfile();
  assertInvalid(validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="body"><',
  }), "EMAIL_TEMPLATE_HTML_PARSE_ERROR");
  assertInvalid(validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="body">   &nbsp; </div>',
  }), "EMAIL_TEMPLATE_BODY_EMPTY");
  assertInvalid(validateEmailDraft(profile, {
    mode: "reply",
    html: `<div data-mail-block="body">${"x".repeat(1024 * 1024 + 1)}</div>`,
  }), "EMAIL_TEMPLATE_HTML_TOO_LARGE");

  let deep = '<div data-mail-block="body">正文';
  for (let index = 0; index < 65; index += 1) deep += "<span>";
  deep += "正文" + "</span>".repeat(65) + "</div>";
  assertInvalid(validateEmailDraft(profile, { mode: "reply", html: deep }), "EMAIL_TEMPLATE_HTML_TOO_DEEP");

  const manyNodes = `<div data-mail-block="body">${"<span>x</span>".repeat(10001)}</div>`;
  assertInvalid(validateEmailDraft(profile, { mode: "reply", html: manyNodes }), "EMAIL_TEMPLATE_HTML_TOO_LARGE");
});

test("validates a selected thread signature and still reports unsupported media", () => {
  const profile = makeProfile({ signature: '<div class="signature">模板签名</div>' });
  const result = validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="body">正文</div><div data-mail-block="signature">模板签名</div>',
  });
  assert.equal(result.valid, true);
  assert.equal(result.warnings.length, 0);

  const media = validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="body"><img alt="logo" src="cid:logo"></div>',
  });
  assert.ok(media.warnings.some((warning) => warning.code === "EMAIL_TEMPLATE_INLINE_MEDIA_UNSUPPORTED"));

  const cssMedia = validateEmailDraft(profile, {
    mode: "reply",
    html: '<div data-mail-block="body" style="background-image:url(https://example.invalid/logo.png)">正文</div>',
  });
  assertInvalid(cssMedia, "EMAIL_TEMPLATE_STYLE_INVALID");
  assert.ok(cssMedia.warnings.some((warning) => warning.code === "EMAIL_TEMPLATE_INLINE_MEDIA_UNSUPPORTED"));
});

test("validates manifest, style, voice, and layout shape without exposing values", () => {
  const base = makeProfile();
  const invalidProfiles = [
    { ...base, manifest: { ...base.manifest, schemaVersion: 2 } },
    { ...base, manifest: { ...base.manifest, modes: ["direct"] } },
    { ...base, style: { ...base.style, color: "" } },
    { ...base, style: { ...base.style, fontSize: 0 } },
    { ...base, voice: "   " },
    { ...base, layout: "" },
  ];
  for (const profile of invalidProfiles) {
    const result = validateEmailTemplate(profile);
    assertInvalid(result);
    assert.equal(result.errors.some((error) => error.message.includes("professional-formal")), false);
    assert.equal(result.errors.some((error) => error.message.includes("正文")), false);
  }

  const mediaProfile = makeProfile({
    layout: '<div data-mail-block="greeting">您好</div><div data-mail-block="body"><img src="cid:logo"></div><div data-mail-block="closing">谢谢</div>',
  });
  const mediaResult = validateEmailTemplate(mediaProfile);
  assert.ok(mediaResult.warnings.some((warning) => warning.code === "EMAIL_TEMPLATE_INLINE_MEDIA_UNSUPPORTED"));
});

test("fails closed for malformed options and hostile profile accessors", () => {
  const profile = makeProfile();

  const nullOptions = validateEmailDraft(profile, null);
  assertInvalid(nullOptions, "EMAIL_TEMPLATE_INPUT_INVALID");

  const hostileOptions = {};
  Object.defineProperty(hostileOptions, "html", {
    get() {
      throw new Error("private draft text");
    },
  });
  const hostileOptionsResult = validateEmailDraft(profile, hostileOptions);
  assertInvalid(hostileOptionsResult, "EMAIL_TEMPLATE_INPUT_INVALID");
  assert.equal(hostileOptionsResult.errors.some((error) => error.message.includes("private")), false);

  const hostileProfile = {};
  Object.defineProperty(hostileProfile, "manifest", {
    get() {
      throw new Error("private profile data");
    },
  });
  const hostileProfileResult = validateEmailTemplate(hostileProfile);
  assertInvalid(hostileProfileResult, "EMAIL_TEMPLATE_PROFILE_INVALID");
  assert.equal(hostileProfileResult.errors.some((error) => error.message.includes("private")), false);
});

test("requires a string signature while accepting an explicitly empty signature", () => {
  assert.equal(validateEmailTemplate(makeProfile({ signature: "" })).valid, true);
  assertInvalid(validateEmailTemplate(makeProfile({ signature: undefined })), "EMAIL_TEMPLATE_SIGNATURE_INVALID");
  assertInvalid(validateEmailTemplate(makeProfile({ signature: null })), "EMAIL_TEMPLATE_SIGNATURE_INVALID");
  assertInvalid(validateEmailTemplate(makeProfile({
    style: { ...makeProfile().style, fontFamily: "   " },
  })), "EMAIL_TEMPLATE_STYLE_INVALID");
});

test("allows strikethrough elements, bounded border-radius, and font-style while rejecting out-of-range values", () => {
  const profile = makeProfile();
  const validHtml = '<div data-mail-block="body"><p><s style="color:#5B6573;text-decoration:line-through;font-style:italic;">旧文本</s> <del>删除内容</del></p><pre style="border:1px solid #D5E1EF;border-radius:4px;"><code>const x = 1;</code></pre><blockquote style="border-left:4px solid #003584;border-radius:0 4px 4px 0;"><p style="margin:0;">提示</p></blockquote></div>';
  const validResult = validateEmailDraft(profile, { mode: "reply", html: validHtml });
  assert.equal(validResult.valid, true, JSON.stringify(validResult.errors));

  for (const style of ["border-radius:-2px", "border-radius:99px", "font-style:oblique-invalid"]) {
    assertInvalid(
      validateEmailDraft(profile, { mode: "reply", html: `<div data-mail-block="body"><p style="${style}">正文</p></div>` }),
      "EMAIL_TEMPLATE_STYLE_INVALID",
    );
  }
});
