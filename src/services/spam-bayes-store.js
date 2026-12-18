/**
 * Incremental Naive Bayes storage and token management for spam classification.
 * Stores word counts in SQLite spam_tokens and spam_stats tables.
 */

const STOP_WORDS = new Set([
  "the", "be", "to", "of", "and", "a", "in", "that", "have", "i",
  "it", "for", "not", "on", "with", "he", "as", "you", "do", "at",
  "this", "but", "his", "by", "from", "they", "we", "say", "her", "she",
  "or", "an", "will", "my", "one", "all", "would", "there", "their", "what",
  "so", "up", "out", "if", "about", "who", "get", "which", "go", "me",
  "when", "make", "can", "like", "time", "no", "just", "him", "know", "take",
  "people", "into", "year", "your", "good", "some", "could", "them", "see", "other",
  "than", "then", "now", "look", "only", "come", "its", "over", "think", "also",
  "back", "after", "use", "two", "how", "our", "work", "first", "well", "way",
  "even", "new", "want", "because", "any", "these", "give", "day", "most", "us"
]);

/**
 * Extract normalized tokens from email components.
 * Returns an array of unique tokens (Bernoulli model).
 */
export function extractTokens(text = "", { from = "", from_addr = "", subject = "", text_body = "", html = "", html_body = "" } = {}) {
  const tokens = new Set();
  const rawFrom = from || from_addr || "";
  const rawText = `${text || text_body || ""} ${html || html_body || ""}`;

  // 1. Process From address
  const cleanFrom = String(rawFrom).trim().toLowerCase();
  const emailMatch = cleanFrom.match(/<([^>]+)>/) || cleanFrom.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
  if (emailMatch) {
    const fullEmail = emailMatch[1].toLowerCase();
    const [user, domain] = fullEmail.split("@");
    if (user) {
      tokens.add(`user:${user}`);
      if (user.includes("noreply") || user.includes("no-reply") || user.includes("donotreply")) {
        tokens.add("feature:noreply");
      }
    }
    if (domain) {
      tokens.add(`domain:${domain}`);
      const parts = domain.split(".");
      if (parts.length >= 2) {
        tokens.add(`parent_domain:${parts.slice(-2).join(".")}`);
      }
    }
  }

  // 2. High-signal semantic indicators
  const combined = `${subject}\n${text}`.toLowerCase();

  if (/unsubscribe|退订|取消订阅|opt-out|退订邮件/.test(combined)) {
    tokens.add("feature:unsubscribe");
  }
  if (/view (this email )?as a web page|在浏览器中查看|网页查看/.test(combined)) {
    tokens.add("feature:view_online");
  }
  if (/this email was sent (to|by)|您收到此邮件是因为|此邮件由.*发送/.test(combined)) {
    tokens.add("feature:sent_by_esp");
  }
  if (/click\.[a-z0-9.-]+\.[a-z]{2,}/.test(combined) || /https?:\/\/[a-z0-9.-]+\/track/i.test(combined)) {
    tokens.add("feature:click_tracking");
  }

  // 3. Subject words (higher importance)
  const subjectWords = String(subject).toLowerCase().match(/[a-zA-Z0-9_.-]{3,30}/g) || [];
  for (const w of subjectWords) {
    if (!STOP_WORDS.has(w) && !/^\d+$/.test(w)) {
      tokens.add(`subj:${w}`);
    }
  }

  // 4. English words from body
  const bodyWords = String(text).toLowerCase().match(/[a-zA-Z0-9_.-]{3,30}/g) || [];
  for (const w of bodyWords) {
    if (!STOP_WORDS.has(w) && !/^\d+$/.test(w) && w.length <= 25) {
      tokens.add(`word:${w}`);
    }
  }

  // 5. Chinese character 2-4 grams
  const cjkMatches = String(`${subject} ${text}`).match(/[\u4e00-\u9fa5]{2,6}/g) || [];
  for (const cjk of cjkMatches) {
    if (cjk.length <= 4) {
      tokens.add(`cjk:${cjk}`);
    } else {
      // Split into 2-grams
      for (let i = 0; i < cjk.length - 1; i++) {
        tokens.add(`cjk:${cjk.slice(i, i + 2)}`);
      }
    }
  }

  return Array.from(tokens);
}

/**
 * Train Bayes model with a spam document.
 */
export function trainSpam(db, doc = {}) {
  const { tokens, subject = "" } = doc;
  const from = doc.from || doc.from_addr || "";
  const text = doc.text || doc.text_body || doc.textBody || "";
  const html = doc.html || doc.html_body || doc.htmlBody || "";
  const tokenList = tokens || extractTokens(text, { from, subject, html });
  if (tokenList.length === 0) return;

  const updateToken = db.prepare(`
    INSERT INTO spam_tokens (token, spam_count, ham_count, updated_at)
    VALUES (?, 1, 0, datetime('now'))
    ON CONFLICT(token) DO UPDATE SET
      spam_count = spam_count + 1,
      updated_at = datetime('now')
  `);

  const updateStats = db.prepare(`
    INSERT INTO spam_stats (key, value)
    VALUES ('total_spam_docs', 1)
    ON CONFLICT(key) DO UPDATE SET value = value + 1
  `);

  const tx = db.transaction(() => {
    for (const token of tokenList) {
      updateToken.run(token);
    }
    updateStats.run();
  });
  tx();
}

/**
 * Train Bayes model with a ham (legitimate) document.
 */
export function trainHam(db, doc = {}) {
  const { tokens, subject = "" } = doc;
  const from = doc.from || doc.from_addr || "";
  const text = doc.text || doc.text_body || doc.textBody || "";
  const html = doc.html || doc.html_body || doc.htmlBody || "";
  const tokenList = tokens || extractTokens(text, { from, subject, html });
  if (tokenList.length === 0) return;

  const updateToken = db.prepare(`
    INSERT INTO spam_tokens (token, spam_count, ham_count, updated_at)
    VALUES (?, 0, 1, datetime('now'))
    ON CONFLICT(token) DO UPDATE SET
      ham_count = ham_count + 1,
      updated_at = datetime('now')
  `);

  const updateStats = db.prepare(`
    INSERT INTO spam_stats (key, value)
    VALUES ('total_ham_docs', 1)
    ON CONFLICT(key) DO UPDATE SET value = value + 1
  `);

  const tx = db.transaction(() => {
    for (const token of tokenList) {
      updateToken.run(token);
    }
    updateStats.run();
  });
  tx();
}

/**
 * Revert a previously trained spam document.
 */
export function untrainSpam(db, doc = {}) {
  const { tokens, subject = "" } = doc;
  const from = doc.from || doc.from_addr || "";
  const text = doc.text || doc.text_body || doc.textBody || "";
  const html = doc.html || doc.html_body || doc.htmlBody || "";
  const tokenList = tokens || extractTokens(text, { from, subject, html });
  if (tokenList.length === 0) return;

  const updateToken = db.prepare(`
    UPDATE spam_tokens
    SET spam_count = MAX(0, spam_count - 1),
        updated_at = datetime('now')
    WHERE token = ?
  `);

  const updateStats = db.prepare(`
    UPDATE spam_stats
    SET value = MAX(0, value - 1)
    WHERE key = 'total_spam_docs'
  `);

  const tx = db.transaction(() => {
    for (const token of tokenList) {
      updateToken.run(token);
    }
    updateStats.run();
  });
  tx();
}

/**
 * Get aggregate statistics from spam_stats.
 */
export function getBayesStats(db) {
  try {
    const rows = db.prepare("SELECT key, value FROM spam_stats").all();
    let totalSpamDocs = 0;
    let totalHamDocs = 0;
    for (const row of rows) {
      if (row.key === "total_spam_docs") totalSpamDocs = row.value;
      if (row.key === "total_ham_docs") totalHamDocs = row.value;
    }
    const tokenRow = db.prepare("SELECT COUNT(*) as count FROM spam_tokens").get();
    return {
      totalSpamDocs,
      totalHamDocs,
      totalTokens: tokenRow?.count || 0
    };
  } catch {
    return { totalSpamDocs: 0, totalHamDocs: 0, totalTokens: 0 };
  }
}

/**
 * Query token counts for a given list of tokens.
 */
export function getTokensStats(db, tokens) {
  if (!tokens || tokens.length === 0) return new Map();
  const map = new Map();

  // Query in chunks of 500
  const chunkSize = 500;
  for (let i = 0; i < tokens.length; i += chunkSize) {
    const chunk = tokens.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db.prepare(`
      SELECT token, spam_count, ham_count
      FROM spam_tokens
      WHERE token IN (${placeholders})
    `).all(...chunk);

    for (const row of rows) {
      map.set(row.token, {
        spamCount: row.spam_count,
        hamCount: row.ham_count,
      });
    }
  }

  return map;
}
