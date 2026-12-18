import assert from "node:assert/strict";
import test from "node:test";

import { createGuideRoute, guideHtml, guideUrlFor } from "../src/guide-route.mjs";

test("guide route returns bundled static HTML with CSP and no Connection", async () => {
  const route = createGuideRoute();
  assert.equal(route.kind, "exact");
  assert.equal(route.path, "/dsh-mail/install-guide");
  const response = await route.resource();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(response.headers.get("content-security-policy"), /default-src 'none'/u);
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/u);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const html = await response.text();
  assert.match(html, /Zy-Mail/u);
  assert.doesNotMatch(html, /<script/iu);
  assert.doesNotMatch(html, /<form/iu);
});

test("guide HTML carries no external assets or absolute local paths", () => {
  assert.doesNotMatch(guideHtml, /<script/iu);
  assert.doesNotMatch(guideHtml, /https?:\/\//iu);
  assert.doesNotMatch(guideHtml, /\/Users\/|\/home\/|[A-Za-z]:\\\\/u);
  assert.match(guideHtml, /zy-mail onboard/u);
  assert.match(guideHtml, /zy-mail login/u);
  assert.match(guideHtml, /plugin_manager action=set_plugin target=include:dsh-mail enabled=true/u);
  assert.match(guideHtml, /焦点邮件直达条/u);
  assert.match(guideHtml, /交互式范围筛选栏/u);
  // No slash command is advertised: the guide documents the capsule only.
  assert.doesNotMatch(guideHtml, /\/zymail/u);
  assert.match(guideHtml, /键盘快捷键速查/u);
  assert.match(guideHtml, /zy-mail doctor --agent-json/u);
  assert.match(guideHtml, /zy-mail webui stop/u);
  assert.match(guideHtml, /状态指示灯与常见排障速查/u);
});

test("guide route rejects methods other than GET and HEAD", async () => {
  const route = createGuideRoute();
  const response = await route.resource({ method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
});

test("guide URL comes from the web server origin and is null without one", () => {
  assert.equal(guideUrlFor({ getOrigin: () => "http://127.0.0.1:65275" }), "http://127.0.0.1:65275/dsh-mail/install-guide");
  assert.equal(guideUrlFor({ getOrigin: () => { throw new Error("no origin"); } }), null);
  assert.equal(guideUrlFor(null), null);
});
