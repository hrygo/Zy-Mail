import assert from "node:assert/strict";
import test from "node:test";

import Fastify from "fastify";

import { emailTemplateStore } from "../src/services/email-template-profile.js";
import { renderEmailTemplate } from "../src/services/email-template-render.js";
import { emailTemplateRoutes } from "../src/webui/routes/email-templates.js";
import { sanitizeHumanComposeHtml } from "../src/services/human-compose-html.js";

const HOST = "127.0.0.1:12345";

async function buildApp() {
  const app = Fastify();
  await app.register(emailTemplateRoutes, {
    templateStore: emailTemplateStore,
    renderTemplate: renderEmailTemplate,
    sessionService: {
      validateHost: (host) => ({ ok: host === HOST }),
      authenticate: () => ({ ok: true }),
    },
  });
  return app;
}

function mutationHeaders() {
  return {
    host: HOST,
    "x-zymail-ui": "1",
    "content-type": "application/json",
    origin: `http://${HOST}`,
  };
}

test("email template routes expose valid templates only after local session checks", async (t) => {
  const app = await buildApp();
  t.after(() => app.close());

  const denied = await app.inject({
    method: "GET",
    url: "/api/email-templates",
    headers: { host: "example.invalid" },
  });
  assert.equal(denied.statusCode, 403);

  const response = await app.inject({
    method: "GET",
    url: "/api/email-templates",
    headers: { host: HOST },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  const ids = body.templates.map((template) => template.id);
  assert.ok(ids.includes("bank-office"));
  assert.ok(ids.includes("bank-notice"));
  assert.ok(ids.includes("bank-minutes"));
  assert.ok(body.templates.every((template) => template.valid === true));
  assert.equal(body.capabilities.dynamic_html, false);
});

test("email template render endpoint requires same-origin and returns sanitized static HTML", async (t) => {
  const app = await buildApp();
  t.after(() => app.close());

  const denied = await app.inject({
    method: "POST",
    url: "/api/email-templates/render",
    headers: { host: HOST, "content-type": "application/json" },
    payload: { template_id: "bank-office", source: "# 标题", source_format: "markdown" },
  });
  assert.equal(denied.statusCode, 403);

  const response = await app.inject({
    method: "POST",
    url: "/api/email-templates/render",
    headers: mutationHeaders(),
    payload: {
      template_id: "bank-office",
      source: "# 项目进展\n\n<script>alert(1)</script>\n\n- 完成任务",
      source_format: "markdown",
    },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.template_id, "bank-office");
  assert.equal(body.format, "markdown");
  assert.match(body.html, /项目进展/);
  assert.match(body.html, /#003584/i);
  assert.doesNotMatch(body.html, /<script|alert\(1\)/i);
  assert.equal(body.capabilities.dynamic_html, false);
  assert.equal(body.capabilities.interactive_controls, false);
});

test("email template render returns the same body the compose save path would persist", async (t) => {
  const app = await buildApp();
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/email-templates/render",
    headers: mutationHeaders(),
    payload: {
      template_id: "professional-formal",
      source: '<h2>版式核对</h2><p><span style="letter-spacing:2px">间距</span></p>'
        + '<section style="padding:12px"><p>区块</p></section>'
        + '<p><img src="https://example.test/logo.png" alt="logo"></p>'
        + '<p><a href="https://example.test/ref" target="_blank">资料链接</a></p>',
      source_format: "html",
    },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  // The preview must not advertise markup the save sanitizer drops: spans,
  // sections and images would otherwise disappear after the first autosave.
  assert.doesNotMatch(body.html, /<span|<section|<img|<font/i);
  assert.match(body.html, /版式核对/);
  assert.match(body.html, /间距/);
  assert.match(body.html, /区块/);
  assert.match(body.html, /资料链接/);
  assert.match(body.html, /https:\/\/example\.test\/ref/);
  // Idempotent under the save path: what the user approves is what is stored.
  assert.equal(sanitizeHumanComposeHtml(body.html), body.html);
});

test("email template render rejects unknown fields and invalid input without echoing source", async (t) => {
  const app = await buildApp();
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/email-templates/render",
    headers: mutationHeaders(),
    payload: {
      template_id: "bank-office",
      source: "SECRET-BODY",
      source_format: "text",
      unexpected: true,
    },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().code, "EMAIL_TEMPLATE_INPUT_INVALID");
  assert.doesNotMatch(response.body, /SECRET-BODY/);
});

test("email template render hides unexpected internal errors", async (t) => {
  const app = Fastify();
  await app.register(emailTemplateRoutes, {
    templateStore: emailTemplateStore,
    renderTemplate: () => {
      throw new Error("EACCES: permission denied, open '/private/template.html'");
    },
    sessionService: {
      validateHost: (host) => ({ ok: host === HOST }),
      authenticate: () => ({ ok: true }),
    },
  });
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/email-templates/render",
    headers: mutationHeaders(),
    payload: { template_id: "bank-office", source: "正文", source_format: "text" },
  });
  assert.equal(response.statusCode, 500);
  assert.equal(response.json().code, "EMAIL_TEMPLATE_INTERNAL_ERROR");
  assert.doesNotMatch(response.body, /private|EACCES|template\.html/i);
});
