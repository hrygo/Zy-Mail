import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { runMigrations } from "../src/db/migrations/runner.js";
import {
  extractTokens,
  trainSpam,
  trainHam,
  untrainSpam,
  getBayesStats,
  getTokensStats,
} from "../src/services/spam-bayes-store.js";
import {
  detectSpam,
  isWhitelisted,
  evaluateHeuristics,
  evaluateBayes,
} from "../src/services/spam-detector.js";

test("whitelist protection guarantees internal and watched senders are never marked as spam", () => {
  const opts = { internalDomains: ["internal.example.org"], watchedSenders: ["partner.example.org"] };
  assert.equal(isWhitelisted("user@internal.example.org", opts), true);
  assert.equal(isWhitelisted("Leader <leader@internal.example.org>", opts), true);
  assert.equal(isWhitelisted("external@marketing.example.com", opts), false);

  const internalResult = detectSpam({
    from: "colleague@internal.example.org",
    subject: "重要通知：研讨会退订与注册优惠",
    text: "unsubscribe at click.tracking.example.org, view as web page",
  }, opts);
  assert.equal(internalResult.isSpam, false);
  assert.equal(internalResult.score, 0);
  assert.equal(internalResult.reason, "whitelisted_sender");
});

test("heuristics accurately identify marketing emails as spam", () => {
  const marketingMail = {
    from: "Data Vendor Inc. <noreply@marketing.example.com>",
    subject: "Firco™ Global WatchList® – Introducing New Rule Ownership and Control List",
    text: "To view this email as a web page, go here.\n\nThis email was sent by: Vendor Inc.\n1000 Main St, Suite 100",
    html: "<a href='https://click.marketing.example.com/?qs=123'>Click</a>",
  };

  const evalResult = evaluateHeuristics(marketingMail);
  assert.ok(evalResult.score >= 0.70, `Expected score >= 0.70, got ${evalResult.score}`);
  assert.ok(evalResult.matchedRules.includes("sender_noreply_or_system"));
  assert.ok(evalResult.matchedRules.includes("marketing_esp_signature"));
  assert.ok(evalResult.matchedRules.includes("commercial_event_or_marketing_keywords"));

  const detected = detectSpam(marketingMail);
  assert.equal(detected.isSpam, true);
  assert.ok(detected.score >= 0.70);
});

test("Bayes store performs incremental training, state recovery, and probability updates", () => {
  const db = createDatabase(":memory:");
  runMigrations(db, { appVersion: "1.15.21" });

  const initialStats = getBayesStats(db);
  assert.equal(initialStats.totalSpamDocs, 0);
  assert.equal(initialStats.totalHamDocs, 0);

  const spamMail = {
    from: "noreply@marketing.example.com",
    subject: "Exclusive offer discount webinar",
    text: "Click here to unsubscribe from this marketing newsletter.",
  };

  trainSpam(db, spamMail);

  const afterSpam = getBayesStats(db);
  assert.equal(afterSpam.totalSpamDocs, 1);
  assert.equal(afterSpam.totalHamDocs, 0);
  assert.ok(afterSpam.totalTokens > 0);

  const spamScore = evaluateBayes(db, {
    from: "noreply@marketing.example.com",
    subject: "Special webinar invitation",
    text: "unsubscribe from newsletter",
  });
  assert.ok(spamScore > 0.6, `Bayes spamScore should be elevated, got ${spamScore}`);

  // Test untrain
  untrainSpam(db, spamMail);
  const afterUntrain = getBayesStats(db);
  assert.equal(afterUntrain.totalSpamDocs, 0);

  db.close();
});
