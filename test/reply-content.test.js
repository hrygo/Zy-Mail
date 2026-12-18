import assert from "node:assert/strict";
import test from "node:test";
import {
  REPLY_CONTENT_SEPARATOR,
  composeReplyContent,
} from "../src/auth/api-session.js";

const originalQuote = '<blockquote class="ReferenceQuote">原邮件</blockquote>';
const initialized = {
  isHtml: true,
  content: '<div class="signature">账户署名</div>' + originalQuote,
};

test("unsigned reply uses only the Coremail ReferenceQuote", () => {
  const result = composeReplyContent("<p>我的回复</p>", initialized);
  assert.equal(result, "<p>我的回复</p>" + REPLY_CONTENT_SEPARATOR + originalQuote);
});

test("reply content does not duplicate an already-present initialized quote", () => {
  const alreadyComposed = "<p>我的回复</p>" + originalQuote;
  const result = composeReplyContent(alreadyComposed, initialized);
  assert.equal(result, alreadyComposed);
});

test("reply content does not treat similar user text as the same quote", () => {
  const result = composeReplyContent("<p>ReferenceQuote 原邮件</p>", initialized);
  assert.equal((result.match(/ReferenceQuote/g) || []).length, 2);
});

test("reply content removes legacy initialized compose text and keeps the exact historical quote", () => {
  const quote = '<blockquote class="ReferenceQuote">转发 $&amp;<blockquote class="ReferenceQuote"><div data-mail-block="signature">历史署名</div></blockquote></blockquote>';
  const nestedInitialized = {
    isHtml: true,
    content: '<div class="signature">账户署名</div>' + quote,
  };
  const alreadyComposed = '<p>我的回复</p>' + nestedInitialized.content;
  const result = composeReplyContent(alreadyComposed, nestedInitialized);
  assert.equal(result, '<p>我的回复</p>' + quote);
});

test("reply content fails closed for missing, malformed, or plain-text initialization", () => {
  assert.throws(
    () => composeReplyContent("<p>reply</p>", { isHtml: true, content: "" }),
    (error) => error.code === "reply_init_content_missing",
  );
  assert.throws(
    () => composeReplyContent("<p>reply</p>", { isHtml: true, content: '<div class="signature">署名</div>' }),
    (error) => error.code === "reply_init_content_missing",
  );
  assert.throws(
    () => composeReplyContent("<p>reply</p>", { isHtml: true }),
    (error) => error.code === "reply_init_content_missing",
  );
  assert.throws(
    () => composeReplyContent("<p>reply</p>", { isHtml: false, content: "quoted" }),
    (error) => error.code === "reply_init_content_mode_unsupported",
  );
  assert.throws(
    () => composeReplyContent("<p>reply</p>", { isHtml: "true", content: "quoted" }),
    (error) => error.code === "reply_init_mode_missing",
  );
  assert.throws(
    () => composeReplyContent("<p>reply</p>", {
      isHtml: true,
      content: '<blockquote class="ReferenceQuote">one</blockquote><blockquote class="ReferenceQuote">two</blockquote>',
    }),
    (error) => error.code === "reply_init_content_missing",
  );
});

test("an unrecognized quote in an unsigned draft cannot replace the original quote", () => {
  assert.throws(
    () => composeReplyContent('<p>reply</p><blockquote class="ReferenceQuote">另一封邮件</blockquote>', initialized),
    (error) => error.code === "reply_user_quote_conflict",
  );
});
