/**
 * Spam detection service combining rule-based heuristics and incremental Naive Bayes.
 * Guarantees zero external API cost and strict internal whitelist protection.
 */

import { extractTokens, getBayesStats, getTokensStats } from "./spam-bayes-store.js";
import { WATCHED_SENDERS, MY_EMAIL } from "../constants.js";

function getDefaultInternalDomains() {
  const atIdx = String(MY_EMAIL || "").indexOf("@");
  return atIdx !== -1 ? [String(MY_EMAIL).slice(atIdx + 1).toLowerCase()] : [];
}

/**
 * Extract email address from string.
 */
function parseEmail(addr = "") {
  const match = String(addr).match(/<([^>]+)>/) || String(addr).match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
  return match ? match[1].toLowerCase().trim() : String(addr).toLowerCase().trim();
}

/**
 * Check if sender is internal or whitelisted.
 */
export function isWhitelisted(fromAddr = "", options = {}) {
  const email = parseEmail(fromAddr);
  if (!email) return false;

  const internalDomains = options.internalDomains || getDefaultInternalDomains();
  const isInternal = internalDomains.some((d) => d && email.endsWith(`@${d.toLowerCase()}`));
  if (isInternal) return true;

  const watched = options.watchedSenders || WATCHED_SENDERS || [];
  if (watched.some((w) => email.includes(w.toLowerCase()))) return true;

  return false;
}

/**
 * Check if the user has previously replied or sent mail to this address.
 */
export function hasOutboundHistory(db, fromAddr = "") {
  if (!db) return false;
  const email = parseEmail(fromAddr);
  if (!email) return false;

  try {
    const row = db.prepare(`
      SELECT 1 FROM emails
      WHERE direction = 'outbound' AND (to_addr LIKE ? OR cc_addr LIKE ?)
      LIMIT 1
    `).get(`%${email}%`, `%${email}%`);
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Heuristic rule evaluation for spam.
 */
export function evaluateHeuristics({ from = "", subject = "", text = "", html = "", headers = [] } = {}) {
  let score = 0;
  const matchedRules = [];
  const cleanFrom = parseEmail(from);
  const [user, domain] = cleanFrom.split("@");
  const fullContent = `${subject}\n${text}\n${html}`.toLowerCase();

  // 1. Sender user prefix
  if (user && /(noreply|no-reply|donotreply|newsletter|marketing|promo|notification|notice|system-notice|bulletin)/.test(user)) {
    score += 0.35;
    matchedRules.push("sender_noreply_or_system");
  }

  // 2. Unsubscribe signals
  const hasUnsubscribeText = /unsubscribe|退订|取消订阅|opt-out|退订邮件|点击退订|如不想继续接收/.test(fullContent);
  const hasUnsubHeader = Array.isArray(headers) && headers.some((h) =>
    (h.name && String(h.name).toLowerCase() === "list-unsubscribe") ||
    (h[0] && String(h[0]).toLowerCase() === "list-unsubscribe")
  );
  if (hasUnsubscribeText || hasUnsubHeader) {
    score += 0.35;
    matchedRules.push("has_unsubscribe");
  }

  // 3. Third-party marketing distribution (ESP) signatures
  if (
    /view (this email )?as a web page|在浏览器中查看|网页查看/.test(fullContent) ||
    /this email was sent (to|by):?|您收到此邮件是因为|此邮件由.*发送/.test(fullContent) ||
    /click\.[a-z0-9.-]+\.[a-z]{2,}/.test(fullContent)
  ) {
    score += 0.20;
    matchedRules.push("marketing_esp_signature");
  }

  // 4. Commercial marketing / generic advisory keywords
  if (
    /watchlist|firco|webinar|研讨会|峰会|高峰论坛|限时特惠|免费领取|公开课|诚邀您|邀您莅临/.test(fullContent)
  ) {
    score += 0.20;
    matchedRules.push("commercial_event_or_marketing_keywords");
  }

  return {
    score: Math.min(1.0, score),
    matchedRules,
  };
}

/**
 * Calculate Naive Bayes score using Graham combined probability.
 */
export function evaluateBayes(db, { from = "", subject = "", text = "", tokens } = {}) {
  if (!db) return null;

  const stats = getBayesStats(db);
  if (stats.totalSpamDocs === 0 && stats.totalHamDocs === 0) {
    return null; // Not enough training data
  }

  const tokenList = tokens || extractTokens(text, { from, subject });
  if (tokenList.length === 0) return null;

  const tokenCounts = getTokensStats(db, tokenList);
  const spamDocs = Math.max(1, stats.totalSpamDocs);
  const hamDocs = Math.max(1, stats.totalHamDocs);

  const probabilities = [];

  for (const token of tokenList) {
    const data = tokenCounts.get(token);
    if (!data || (data.spamCount === 0 && data.hamCount === 0)) continue;

    // Laplace smoothing: P(W|S) and P(W|H)
    const pWS = (data.spamCount + 1) / (spamDocs + 2);
    const pWH = (data.hamCount + 1) / (hamDocs + 2);
    const pSW = pWS / (pWS + pWH);

    // Filter tokens close to 0.5 (neutral)
    const deviation = Math.abs(pSW - 0.5);
    if (deviation >= 0.1) {
      probabilities.push({ token, prob: pSW, deviation });
    }
  }

  if (probabilities.length === 0) return 0.5;

  // Select top 15 tokens with highest deviation
  probabilities.sort((a, b) => b.deviation - a.deviation);
  const topTokens = probabilities.slice(0, 15).map((p) => p.prob);

  // Graham combined probability formula:
  // P = (p1 * p2 * ... * pn) / ((p1 * ... * pn) + ((1 - p1) * ... * (1 - pn)))
  let pProduct = 1.0;
  let qProduct = 1.0;

  for (const p of topTokens) {
    const clamped = Math.max(0.01, Math.min(0.99, p));
    pProduct *= clamped;
    qProduct *= (1.0 - clamped);
  }

  const combined = pProduct / (pProduct + qProduct);
  return Number.isFinite(combined) ? combined : 0.5;
}

/**
 * Main detection function.
 */
export function detectSpam(email = {}, options = {}) {
  const from = email.from || email.from_addr || "";
  const to = email.to || email.to_addr || "";
  const cc = email.cc || email.cc_addr || "";
  const subject = email.subject || "";
  const text = email.text || email.textBody || email.text_body || "";
  const html = email.html || email.htmlBody || email.html_body || "";
  const headers = email.headers || [];
  const db = options.db;

  // 1. Whitelist protection
  if (isWhitelisted(from, options)) {
    return {
      isSpam: false,
      score: 0,
      heuristicScore: 0,
      bayesScore: null,
      reason: "whitelisted_sender",
      matchedRules: ["whitelist_domain_or_sender"],
      confidence: 1.0,
    };
  }

  // 2. Outbound contact history
  if (db && hasOutboundHistory(db, from)) {
    return {
      isSpam: false,
      score: 0,
      heuristicScore: 0,
      bayesScore: null,
      reason: "outbound_contact_history",
      matchedRules: ["prior_outbound_communication"],
      confidence: 0.95,
    };
  }

  // 3. Heuristic evaluation
  const heuristics = evaluateHeuristics({ from, subject, text, html, headers });

  // 4. Naive Bayes evaluation
  const bayesScore = db ? evaluateBayes(db, { from, subject, text }) : null;

  // 5. Combined decision
  let finalScore = heuristics.score;
  let confidence = heuristics.score;

  if (bayesScore !== null) {
    // 50% heuristic + 50% bayes
    finalScore = (heuristics.score * 0.5) + (bayesScore * 0.5);
    confidence = Math.max(heuristics.score, bayesScore);
  }

  const isSpam =
    finalScore >= 0.65 ||
    heuristics.score >= 0.70 ||
    (bayesScore !== null && bayesScore >= 0.85);

  let reason = "normal";
  if (isSpam) {
    reason = heuristics.score >= 0.70
      ? `heuristic_rules: ${heuristics.matchedRules.join(", ")}`
      : `bayes_classified (score=${bayesScore?.toFixed(2)})`;
  }

  return {
    isSpam,
    score: Math.round(finalScore * 100) / 100,
    heuristicScore: Math.round(heuristics.score * 100) / 100,
    bayesScore: bayesScore !== null ? Math.round(bayesScore * 100) / 100 : null,
    reason,
    matchedRules: heuristics.matchedRules,
    confidence: Math.round(confidence * 100) / 100,
  };
}
