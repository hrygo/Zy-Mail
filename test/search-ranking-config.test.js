import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import {
  createSearchIndexSchema,
  initSchema,
  isFtsAvailable,
  rebuildEmailsFts,
  setSearchIndexStatus,
} from "../src/db/index.js";
import { listEmails } from "../src/webui/services/email-query.js";
import {
  DEFAULT_SEARCH_RANKING,
  resolveSearchRanking,
} from "../src/services/search-ranking.js";

function prepareReadySearchIndex(db, t) {
  const created = createSearchIndexSchema(db);
  if (!created || !isFtsAvailable(db)) {
    t.skip("SQLite build does not include FTS5 trigram support");
    return false;
  }
  assert.equal(rebuildEmailsFts(db), true);
  setSearchIndexStatus(db, "ready");
  return true;
}

describe("search ranking configuration", () => {
  it("falls back to the tuned defaults for an absent or empty section", () => {
    assert.deepEqual(resolveSearchRanking(undefined), DEFAULT_SEARCH_RANKING);
    assert.deepEqual(resolveSearchRanking({}), DEFAULT_SEARCH_RANKING);
    assert.deepEqual(resolveSearchRanking(null), DEFAULT_SEARCH_RANKING);
  });

  it("maps config.toml keys onto ranking parameters", () => {
    const resolved = resolveSearchRanking({
      rank_field_sender: 5,
      rank_field_subject: 4,
      rank_field_body: 3,
      rank_field_attachment_names: 2,
      rank_field_attachment_summaries: 1,
      rank_tf_saturation: 2,
      rank_recency_half_life_days: 30,
      rank_recency_floor: 0.5,
    });
    assert.deepEqual(resolved.fieldWeights, { 1: 5, 2: 4, 3: 3, 4: 2, 5: 1 });
    assert.equal(resolved.tfSaturation, 2);
    assert.equal(resolved.recencyHalfLifeDays, 30);
    assert.equal(resolved.recencyFloor, 0.5);
  });

  it("ignores unknown keys and repairs values that would break ordering", () => {
    const resolved = resolveSearchRanking({
      rank_field_body: "not a number",
      rank_recency_floor: 35,
      rank_recency_half_life_days: 0,
      rank_tf_saturation: -5,
      rank_something_else: 99,
    });
    assert.equal(resolved.fieldWeights[3], DEFAULT_SEARCH_RANKING.fieldWeights[3]);
    assert.equal(resolved.recencyFloor, 1, "a floor above 1 clamps to 1");
    assert.equal(resolved.recencyHalfLifeDays, 1, "a zero/negative half-life clamps to 1");
    assert.equal(resolved.tfSaturation, 0.1, "a non-positive saturation clamps to the floor");
  });

  it("applies a configured recency floor to real ordering", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const insert = (subject, body, date) => Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES (?, '普通发件人', 'sender@example.com', ?, ?, 'inbound')
    `).run(subject, date, body).lastInsertRowid);

    // "strong" matches in two fields, "weak" matches only the subject. With the
    // default 45-day half-life the recent weak mail wins; flattening the recency
    // floor to 1.0 removes the time term and the strong mail takes the top.
    //
    // The two dates are relative to now on purpose. Written as absolute dates
    // they quietly aged: once the "recent" message passed the 45-day half-life
    // its recency factor fell under the 0.35 floor and the strong message won
    // on term frequency alone, so the test asserted the opposite of the
    // behaviour it was written to protect.
    const daysAgo = (days) => new Date(Date.now() - days * 86400000)
      .toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" })
      .replace(" ", "T") + "+08:00";
    const strong = insert(
      "排needle 主题",
      "排needle 排needle 排needle 排needle 排needle",
      daysAgo(300),
    );
    const weak = insert("排needle 日常", "无关键词正文", daysAgo(5));

    const byDefault = listEmails(db, { keyword: "排needle", limit: 5 }).results.map((row) => row.id);
    assert.deepEqual(byDefault, [weak, strong], "recency decides with the default floor");

    const withoutRecency = listEmails(db, { keyword: "排needle", limit: 5, ranking: { rank_recency_floor: 1.0 } })
      .results.map((row) => row.id);
    assert.deepEqual(withoutRecency, [strong, weak], "rank_recency_floor = 1.0 removes the time term");
    db.close();
  });

  it("applies configured field weights to real ordering", (t) => {
    const db = createDatabase(":memory:");
    initSchema(db);
    if (!prepareReadySearchIndex(db, t)) {
      db.close();
      return;
    }

    const insert = (subject, body) => Number(db.prepare(`
      INSERT INTO emails(subject, from_name, from_addr, date, text_body, direction)
      VALUES (?, '普通发件人', 'sender@example.com', '2026-09-20T10:00:00+08:00', ?, 'inbound')
    `).run(subject, body).lastInsertRowid);

    const subjectHit = insert("排needle 主题命中", "无关键词正文");
    const bodyHit = insert("普通主题", "排needle 排needle 排needle 排needle 排needle");

    const byDefault = listEmails(db, { keyword: "排needle", limit: 5 }).results.map((row) => row.id);
    assert.deepEqual(byDefault, [subjectHit, bodyHit], "subject outranks body by default");

    // Promoting the body weight past the subject weight flips the order, which
    // is only possible if the configured weights really reach the ORDER BY.
    const flipped = listEmails(db, {
      keyword: "排needle",
      limit: 5,
      ranking: { rank_field_body: 9, rank_field_subject: 1 },
    })
      .results.map((row) => row.id);
    assert.deepEqual(flipped, [bodyHit, subjectHit]);
    db.close();
  });
});
