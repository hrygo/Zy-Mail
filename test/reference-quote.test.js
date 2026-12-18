import assert from "node:assert/strict";
import test from "node:test";
import { analyzeReferenceQuotes, firstReferenceQuoteMarkup } from "../src/services/reference-quote.js";

test("treats historical nested ReferenceQuote blocks as one top-level quote", () => {
  const html = '<blockquote class="ReferenceQuote">outer<blockquote class="ReferenceQuote">inner</blockquote></blockquote>';
  const result = analyzeReferenceQuotes(html);

  assert.deepEqual({
    total: result.total,
    topLevel: result.topLevel,
    maxDepth: result.maxDepth,
    balanced: result.balanced,
  }, {
    total: 2,
    topLevel: 1,
    maxDepth: 2,
    balanced: true,
  });
  assert.equal(firstReferenceQuoteMarkup(html), html);
});

test("counts sibling ReferenceQuote blocks as duplicate top-level quotes", () => {
  const result = analyzeReferenceQuotes('<blockquote class="ReferenceQuote">one</blockquote><blockquote class="ReferenceQuote">two</blockquote>');
  assert.equal(result.total, 2);
  assert.equal(result.topLevel, 2);
  assert.equal(result.maxDepth, 1);
  assert.equal(result.balanced, true);
});

test("tracks ReferenceQuote ancestry through ordinary blockquotes", () => {
  const html = '<blockquote class="other">wrapper<blockquote class="ReferenceQuote">quote<blockquote class="other"><blockquote class="ReferenceQuote">history</blockquote></blockquote></blockquote></blockquote>';
  const result = analyzeReferenceQuotes(html);
  assert.equal(result.total, 2);
  assert.equal(result.topLevel, 1);
  assert.equal(result.maxDepth, 2);
  assert.equal(result.balanced, true);
});

test("marks unbalanced blockquote markup as unsafe", () => {
  const html = '<blockquote class="ReferenceQuote">incomplete';
  const result = analyzeReferenceQuotes(html);
  assert.equal(result.total, 1);
  assert.equal(result.topLevel, 0);
  assert.equal(result.balanced, false);
  assert.equal(firstReferenceQuoteMarkup(html), null);
});

test("recognizes ReferenceQuote as a case-insensitive class token", () => {
  const result = analyzeReferenceQuotes('<blockquote class="reply REFERENCEQUOTE quoted">mail</blockquote>');
  assert.equal(result.total, 1);
  assert.equal(result.topLevel, 1);
  assert.equal(result.balanced, true);
});
