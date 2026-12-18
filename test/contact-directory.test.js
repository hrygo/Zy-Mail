import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import {
  COOCCURRENCE_ACTIVE_THRESHOLD,
  COOCCURRENCE_MAX_GROUP_SIZE,
  CONTACT_OUTPUT_LIMIT,
  HISTORY_ACTIVE_THRESHOLD,
  computeCooccurrencePairWeight,
  computeGroupAttenuation,
  computeOrgProximity,
  computeSelectionDecay,
  extractEmailsFromHeader,
  mergeContactCandidates,
  normalizeOrgPath,
  parseOrgSegments,
  parseTimestampMs,
  recommendLocalContactsDetailed,
  resolveContactQuery,
  resolveUserOrgPath,
  searchLocalContactCandidates,
  searchLocalContactsDetailed,
} from "../src/services/contact-directory.js";
import { upsertContactBinding } from "../src/services/contact-bindings.js";

test("searchLocalContactCandidates merges and deduplicates local contact sources", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
    .run("contact1@example.invalid", "示例联系人", "处长", "研发/数据平台");
  db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
    .run("contact2@example.invalid", "示例联系人", "经理", "研发/应用组");
  db.prepare("INSERT INTO entities (type, name, email_addr) VALUES ('person', '示例联系人', 'contact1@example.invalid')").run();

  try {
    const candidates = searchLocalContactCandidates(db, "示例联系人");
    assert.deepEqual(candidates.map((candidate) => candidate.email), [
      "contact1@example.invalid",
      "contact2@example.invalid",
    ]);
    assert.equal(candidates[0].duty, "处长");
    assert.equal(candidates[0].dept, "研发/数据平台");
  } finally {
    db.close();
  }
});

test("searchLocalContactCandidates matches Chinese, full Pinyin, and acronym initials", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
    .run("shilifeng@example.invalid", "示例峰", "总监", "办公室");
  db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
    .run("shilitao@example.invalid", "示例涛", "工程师", "平台组");
  db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
    .run("zengshili@example.invalid", "曾示例", "经理", "财务处");

  try {
    // 1. 拼音首字母匹配 (Acronym)
    const slf = searchLocalContactCandidates(db, "slf");
    assert.equal(slf.length, 1);
    assert.equal(slf[0].name, "示例峰");
    assert.equal(slf[0].email, "shilifeng@example.invalid");

    const slt = searchLocalContactCandidates(db, "slt");
    assert.equal(slt.length, 1);
    assert.equal(slt[0].name, "示例涛");

    // 2. 全拼及前缀匹配 (Full pinyin)
    const shilitao = searchLocalContactCandidates(db, "shilitao");
    assert.equal(shilitao.length, 1);
    assert.equal(shilitao[0].name, "示例涛");

    const shilifeng = searchLocalContactCandidates(db, "shilifeng");
    assert.equal(shilifeng.length, 1);
    assert.equal(shilifeng[0].name, "示例峰");

    // 3. 多音字匹配 (曾: zeng / ceng)
    const zsl = searchLocalContactCandidates(db, "zsl");
    assert.equal(zsl.length, 1);
    assert.equal(zsl[0].name, "曾示例");

    const csl = searchLocalContactCandidates(db, "csl");
    assert.equal(csl.length, 1);
    assert.equal(csl[0].name, "曾示例");

    // 4. 中文字符部分匹配
    const samplePeak = searchLocalContactCandidates(db, "例峰");
    assert.equal(samplePeak.length, 1);
    assert.equal(samplePeak[0].name, "示例峰");
  } finally {
    db.close();
  }
});

test("searchLocalContactCandidates covers the whole archive while it is small", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const insert = db.prepare("INSERT INTO emails (message_id, subject, from_addr, from_name) VALUES (?, ?, ?, ?)");
  insert.run("legacy-1", "更早的来信", "legacy@example.invalid", "老同事");
  // 只当过收件人的人：既不在通讯簿，也从没当过发件人
  insert.run("outbound-1", "发出去的邮件", "me@example.invalid", "我");
  db.prepare("UPDATE emails SET to_addr = ? WHERE message_id = ?")
    .run("欧阳远端 <oyyd@example.invalid>", "outbound-1");
  for (let index = 0; index < 600; index += 1) {
    insert.run(`recent-${index}`, "近期来信", `recent${index}@example.invalid`, `近期发件人${index}`);
  }

  try {
    // 601 封之前的老发件人不再被"最近 500 封"窗口挡掉（本机就有 13 个这样的外部发件人查不到）
    const legacy = searchLocalContactCandidates(db, "老同事");
    assert.deepEqual(legacy.map((candidate) => candidate.email), ["legacy@example.invalid"]);
    const newest = searchLocalContactCandidates(db, "recent599");
    assert.equal(newest.length, 1);
    assert.equal(newest[0].email, "recent599@example.invalid");
    // 同一查询重复执行结果稳定
    assert.deepEqual(searchLocalContactCandidates(db, "recent599"), newest);
    // 只当过收件人的人现在也能按拼音搜到（旧的 `to_addr LIKE ?` 预筛只认中文字面）
    const recipientOnly = searchLocalContactCandidates(db, "oyyd");
    assert.deepEqual(recipientOnly.map((candidate) => candidate.email), ["oyyd@example.invalid"]);
    assert.equal(recipientOnly[0].name, "欧阳远端");
  } finally {
    db.close();
  }
});

test("searchLocalContactCandidates keeps the newest name for a repeated address", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const insert = db.prepare("INSERT INTO emails (message_id, subject, from_addr, from_name) VALUES (?, ?, ?, ?)");
  insert.run("old", "改名前的来信", "same@example.invalid", "旧名字");
  insert.run("new", "改名后的来信", "same@example.invalid", "新名字");

  try {
    const candidates = searchLocalContactCandidates(db, "新名字");
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].name, "新名字");
    assert.equal(candidates[0].email, "same@example.invalid");
    // 旧名字不再是返回的姓名（同一地址在 SQL 侧已按 MAX(id) 归一到最近一条）
    assert.deepEqual(searchLocalContactCandidates(db, "旧名字"), []);
  } finally {
    db.close();
  }
});

test("searchLocalContactCandidates bounds history reads once the archive grows", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const insert = db.prepare("INSERT INTO emails (message_id, subject, from_addr, from_name) VALUES (?, ?, ?, ?)");
  db.exec("BEGIN");
  insert.run("legacy-1", "更早的来信", "legacy@example.invalid", "老同事");
  for (let index = 0; index < 20000; index += 1) {
    insert.run(`bulk-${index}`, "近期来信", `bulk${index % 200}@example.invalid`, `批量发件人${index % 200}`);
  }
  db.exec("COMMIT");

  try {
    // 超过全量阈值的存档退回"最近 5,000 行"：窗口外的老发件人不再返回，
    // 最近出现过的照常命中，于是查询延迟只跟预算有关、跟邮箱大小无关。
    assert.deepEqual(searchLocalContactCandidates(db, "老同事"), []);
    const recent = searchLocalContactCandidates(db, "批量发件人7");
    assert.ok(recent.some((candidate) => candidate.email === "bulk7@example.invalid"));
  } finally {
    db.close();
  }
});

test("searchLocalContactCandidates honours an explicit result limit", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  const insert = db.prepare("INSERT INTO oab_contacts (email, name) VALUES (?, ?)");
  for (let index = 0; index < 30; index += 1) {
    insert.run(`wang${index}@example.invalid`, `王样例${index}`);
  }

  try {
    const all = searchLocalContactCandidates(db, "王样例");
    const limited = searchLocalContactCandidates(db, "王样例", { limit: 5 });
    assert.equal(all.length, 30);
    assert.equal(limited.length, 5);
    assert.deepEqual(limited, all.slice(0, 5));
    // 非法上限表示"不截断"，保持旧调用方（CLI 查询、重名绑定）拿全量候选
    assert.equal(searchLocalContactCandidates(db, "王样例", { limit: 0 }).length, 30);
  } finally {
    db.close();
  }
});

function duplicateNameDb() {
  const db = createDatabase(":memory:");
  initSchema(db);
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare("INSERT INTO oab_contacts (email, name, duty) VALUES (?, ?, ?)")
    .run("contact1@example.invalid", "示例联系人", "处长");
  db.prepare("INSERT INTO oab_contacts (email, name, duty) VALUES (?, ?, ?)")
    .run("contact2@example.invalid", "示例联系人", "经理");
  return db;
}

test("ambiguity is decided on every candidate, not on the page that is returned", () => {
  // This is the divergence that made the MCP surface unsafe. It trimmed the
  // candidate list first and then asked "is more than one left?", so a caller
  // that asked for a single candidate saw a genuine duplicate resolve as
  // unique — and an agent that trusted it mailed the wrong person.
  const db = duplicateNameDb();
  try {
    const one = resolveContactQuery({ db, query: "示例联系人", limit: 1 });
    assert.equal(one.count, 2);
    assert.equal(one.returned, 1);
    assert.equal(one.truncated, true);
    assert.equal(one.ambiguous, true);
    assert.equal(one.binding_required, true);
    assert.equal(one.default_contact, null);
    assert.equal(one.resolution_status, "ambiguous");
    assert.match(one.truncated_hint, /--limit/u);

    // Widening the page does not change the verdict, only how much is shown.
    const all = resolveContactQuery({ db, query: "示例联系人", all: true });
    assert.equal(all.count, 2);
    assert.equal(all.returned, 2);
    assert.equal(all.truncated, false);
    assert.equal(all.truncated_hint, undefined);
    assert.equal(all.ambiguous, true);
  } finally {
    db.close();
  }
});

test("a binding resolves a duplicate name the same way on every entry", () => {
  const db = duplicateNameDb();
  try {
    assert.equal(resolveContactQuery({ db, query: "示例联系人" }).resolution_status, "ambiguous");

    upsertContactBinding(db, { displayName: "示例联系人", email: "contact2@example.invalid" });
    const bound = resolveContactQuery({ db, query: "示例联系人" });
    assert.equal(bound.resolution_status, "bound");
    assert.equal(bound.ambiguous, false);
    assert.equal(bound.binding_required, false);
    assert.equal(bound.default_contact.email, "contact2@example.invalid");
    // The candidates are still listed: binding answers which one to use, it
    // does not hide that the name is shared.
    assert.equal(bound.count, 2);
  } finally {
    db.close();
  }
});

test("a query that is already an address is not re-decided by name search", () => {
  const db = duplicateNameDb();
  try {
    const explicit = resolveContactQuery({ db, query: "someone.else@example.invalid" });
    assert.equal(explicit.resolution_status, "explicit");
    assert.equal(explicit.ambiguous, false);
    assert.equal(explicit.default_contact.email, "someone.else@example.invalid");
    assert.equal(explicit.default_contact.source, "explicit");

    // An address that also matches a stored contact still resolves to what
    // was written, not to a directory ranking.
    const stored = resolveContactQuery({ db, query: "contact1@example.invalid" });
    assert.equal(stored.resolution_status, "explicit");
    assert.equal(stored.default_contact.email, "contact1@example.invalid");
  } finally {
    db.close();
  }
});

test("a name with one match resolves, and a name with none says so", () => {
  const db = duplicateNameDb();
  db.prepare("INSERT INTO oab_contacts (email, name) VALUES (?, ?)").run("lilei@example.invalid", "李雷");
  try {
    // A name only one person carries. Not "示例联系人16": that string matches
    // nothing at all, because the matcher scores a name against the query and
    // neither the Chinese form nor the address prefix contains it.
    const unique = resolveContactQuery({ db, query: "李雷" });
    assert.equal(unique.resolution_status, "unique");
    assert.equal(unique.ambiguous, false);
    assert.equal(unique.default_contact.email, "lilei@example.invalid");

    const missing = resolveContactQuery({ db, query: "不存在的人" });
    assert.equal(missing.resolution_status, "missing");
    assert.equal(missing.ambiguous, false);
    assert.equal(missing.binding_required, false);
    assert.equal(missing.default_contact, null);
  } finally {
    db.close();
  }
});

test("the output ceiling is a default, not a resolution", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  const insert = db.prepare("INSERT INTO oab_contacts (email, name) VALUES (?, ?)");
  for (let index = 0; index < CONTACT_OUTPUT_LIMIT + 5; index += 1) {
    insert.run(`many${index}@example.invalid`, `王many${index}`);
  }
  try {
    const capped = resolveContactQuery({ db, query: "王many" });
    assert.equal(capped.count, CONTACT_OUTPUT_LIMIT + 5);
    assert.equal(capped.returned, CONTACT_OUTPUT_LIMIT);
    assert.equal(capped.truncated, true);
    // Still ambiguous: a page boundary must never look like a decision.
    assert.equal(capped.ambiguous, true);

    // A nonsense ceiling falls back to the shared default rather than
    // silently returning everything.
    assert.equal(resolveContactQuery({ db, query: "王many", limit: -3 }).returned, CONTACT_OUTPUT_LIMIT);
    assert.equal(resolveContactQuery({ db, query: "王many", limit: 0 }).returned, CONTACT_OUTPUT_LIMIT);
    assert.equal(resolveContactQuery({ db, query: "王many", limit: 3 }).returned, 3);
  } finally {
    db.close();
  }
});

function createOabSchema(db) {
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
}

test("parseOrgSegments, normalizeOrgPath, and computeOrgProximity handle org hierarchy edges", () => {
  assert.deepEqual(parseOrgSegments(" /总部 / 研发中心 / 平台组 / "), ["总部", "研发中心", "平台组"]);
  assert.equal(normalizeOrgPath(" /总部 / 研发中心 / 平台组 / "), "总部/研发中心/平台组");
  assert.deepEqual(parseOrgSegments(null), []);
  assert.equal(normalizeOrgPath("   /   "), "");

  const self = ["总部", "研发中心", "平台组"];
  assert.deepEqual(computeOrgProximity(self, ["总部", "研发中心", "平台组"]), {
    orgLcp: 3,
    hasOrg: 1,
    orgDistance: 0,
  });
  assert.deepEqual(computeOrgProximity(self, ["总部", "研发中心", "平台组", "云平台组"]), {
    orgLcp: 3,
    hasOrg: 1,
    orgDistance: 1,
  });
  assert.deepEqual(computeOrgProximity(self, ["总部", "研发中心"]), {
    orgLcp: 2,
    hasOrg: 1,
    orgDistance: 1,
  });
  assert.deepEqual(computeOrgProximity(self, ["总部", "研发中心", "应用组"]), {
    orgLcp: 2,
    hasOrg: 1,
    orgDistance: 2,
  });
  assert.deepEqual(computeOrgProximity(self, []), {
    orgLcp: 0,
    hasOrg: 0,
    orgDistance: Number.MAX_SAFE_INTEGER,
  });
  assert.deepEqual(computeOrgProximity([], ["总部", "研发中心"]), {
    orgLcp: 0,
    hasOrg: 1,
    orgDistance: 0,
  });
});

test("searchLocalContactCandidates prioritizes org hierarchy across duplicate names, prefixes, initials, and dept queries", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");

  // Intentionally insert distant contacts first so insertion order works against the desired ranking.
  insert.run("ext_oab@example.invalid", "王强", "顾问", "");
  insert.run("branch@example.invalid", "王强", "专员", "东部分部/业务部");
  insert.run("hq_other@example.invalid", "王强", "专员", "总部/业务部/授信组");
  insert.run("sibling@example.invalid", "王强", "工程师", "总部/研发中心/应用组");
  insert.run("parent@example.invalid", "王强", "总经理", "总部/研发中心");
  insert.run("child@example.invalid", "王强", "组长", "总部/研发中心/平台组/云平台组");
  insert.run("same@example.invalid", "王强", "处长", "总部/研发中心/平台组");
  insert.run("self@example.invalid", "本人", "架构师", "总部/研发中心/平台组");
  db.prepare("INSERT INTO emails (message_id, subject, from_addr, from_name) VALUES (?, ?, ?, ?)")
    .run("ext-msg-1", "外部来信", "ext_mail@example.invalid", "王强");

  try {
    const expectedOrder = [
      "same@example.invalid",
      "child@example.invalid",
      "parent@example.invalid",
      "sibling@example.invalid",
      "hq_other@example.invalid",
      "branch@example.invalid",
      "ext_oab@example.invalid",
      "ext_mail@example.invalid",
    ];
    for (const query of ["王强", "wq", "wangqiang"]) {
      const results = searchLocalContactCandidates(db, query, { userEmail: "SELF@EXAMPLE.INVALID" });
      assert.deepEqual(
        results.map((candidate) => candidate.email),
        expectedOrder,
        `query "${query}" should rank by org proximity`,
      );
    }

    // Department keyword query should also sort matching org members by proximity.
    const deptResults = searchLocalContactCandidates(db, "业务", { userEmail: "self@example.invalid" });
    assert.deepEqual(deptResults.map((candidate) => candidate.email), [
      "hq_other@example.invalid",
      "branch@example.invalid",
    ]);

    // Explicit userEmail: null disables user org bias.
    const unbiased = searchLocalContactCandidates(db, "王强", { userEmail: null });
    assert.equal(unbiased[0].email, "branch@example.invalid");

    // Explicit userDept overrides email lookup.
    const branchPerspective = searchLocalContactCandidates(db, "王强", { userDept: "东部分部/业务部" });
    assert.equal(branchPerspective[0].email, "branch@example.invalid");
  } finally {
    db.close();
  }
});

test("prefix search ranks longer same-org names ahead of shorter external names, and keeps shorter names first within the same unit", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insert.run("other_two@example.invalid", "王刚", "专员", "东部分部/综合办公室");
  insert.run("same_three@example.invalid", "王小强", "工程师", "总部/研发中心/平台组");
  insert.run("same_two@example.invalid", "王磊", "工程师", "总部/研发中心/平台组");
  insert.run("me@example.invalid", "本人", "架构师", "总部/研发中心/平台组");

  try {
    const byChinesePrefix = searchLocalContactCandidates(db, "王", { userEmail: "me@example.invalid" });
    assert.deepEqual(byChinesePrefix.map((candidate) => candidate.email), [
      "same_two@example.invalid",
      "same_three@example.invalid",
      "other_two@example.invalid",
    ]);

    const byPinyinPrefix = searchLocalContactCandidates(db, "wang", { userEmail: "me@example.invalid" });
    assert.deepEqual(byPinyinPrefix.map((candidate) => candidate.email), [
      "same_two@example.invalid",
      "same_three@example.invalid",
      "other_two@example.invalid",
    ]);
  } finally {
    db.close();
  }
});

test("equal-distance sibling units cluster by OAB org order", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insert.run("a1@example.invalid", "张甲", "工程师", "总部/研发中心/研发一组");
  insert.run("b1@example.invalid", "张乙", "工程师", "总部/研发中心/研发二组");
  // Added later to the table, but belongs to 研发一处 so it must cluster with a1 before b1.
  insert.run("a2@example.invalid", "张丙", "工程师", "总部/研发中心/研发一组");
  insert.run("me@example.invalid", "本人", "主管", "总部/研发中心/规划组");

  try {
    const results = searchLocalContactCandidates(db, "张", { userEmail: "me@example.invalid" });
    assert.deepEqual(results.map((candidate) => candidate.email), [
      "a1@example.invalid",
      "a2@example.invalid",
      "b1@example.invalid",
    ]);
  } finally {
    db.close();
  }
});

test("single-segment historical dept degrades gracefully while multi-segment paths distinguish same leaf names across branches", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insert.run("other_leaf@example.invalid", "陈晨", "专员", "业务部");
  insert.run("same_leaf@example.invalid", "陈晨", "工程师", "平台组");
  insert.run("me_leaf@example.invalid", "本人", "架构师", "平台组");

  try {
    const legacy = searchLocalContactCandidates(db, "陈晨", { userEmail: "me_leaf@example.invalid" });
    assert.deepEqual(legacy.map((candidate) => candidate.email), [
      "same_leaf@example.invalid",
      "other_leaf@example.invalid",
    ]);
  } finally {
    db.close();
  }

  const db2 = createDatabase(":memory:");
  initSchema(db2);
  createOabSchema(db2);
  const insert2 = db2.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insert2.run("nanyang_office@example.invalid", "陈晨", "主任", "东部分部/综合办公室");
  insert2.run("hq_other@example.invalid", "陈晨", "经理", "总部/信息技术部");
  insert2.run("hq_office@example.invalid", "陈晨", "主管", "总部/办公室");
  insert2.run("me_hq@example.invalid", "本人", "科员", "总部/办公室");

  try {
    const multi = searchLocalContactCandidates(db2, "陈晨", { userEmail: "me_hq@example.invalid" });
    assert.deepEqual(multi.map((candidate) => candidate.email), [
      "hq_office@example.invalid",
      "hq_other@example.invalid",
      "nanyang_office@example.invalid",
    ]);
  } finally {
    db2.close();
  }
});

test("internal contacts matched only via historical email alias inherit OAB org priority and dept", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insert.run("me@example.invalid", "本人", "架构师", "总部/研发中心/平台组");
  insert.run("colleague@example.invalid", "赵四", "工程师", "总部/研发中心/平台组");
  db.prepare("INSERT INTO emails (message_id, subject, from_addr, from_name) VALUES (?, ?, ?, ?)")
    .run("m-1", "外部协作", "external_nick@example.invalid", "阿四");
  db.prepare("INSERT INTO emails (message_id, subject, from_addr, from_name) VALUES (?, ?, ?, ?)")
    .run("m-2", "内部协作", "colleague@example.invalid", "阿四");

  try {
    const results = searchLocalContactCandidates(db, "阿四", { userEmail: "me@example.invalid" });
    assert.deepEqual(results.map((candidate) => candidate.email), [
      "colleague@example.invalid",
      "external_nick@example.invalid",
    ]);
    assert.equal(results[0].dept, "总部/研发中心/平台组");
    assert.equal(results[0].duty, "工程师");
  } finally {
    db.close();
  }
});

test("resolveContactQuery keeps org sorting (including extraCandidates) and normalizes location without changing ambiguity or binding", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
  insert.run("me@example.invalid", "本人", "架构师", "总部/研发中心/平台组");
  insert.run("wang_other@example.invalid", "示例联系人", "经理", "东部分部/综合办公室");
  insert.run("wang_sibling@example.invalid", "示例联系人", "工程师", "总部/研发中心/应用组");

  try {
    const merged = mergeContactCandidates([], [
      { name: "示例联系人", email: "wang_live@example.invalid", source: "oab:live", location: "/总部/研发中心/平台组/" },
    ]);
    assert.equal(merged[0].dept, "总部/研发中心/平台组");
    assert.equal("location" in merged[0], false);

    const resolved = resolveContactQuery({
      db,
      query: "示例联系人",
      userEmail: "me@example.invalid",
      extraCandidates: [
        { name: "示例联系人", email: "wang_live@example.invalid", source: "oab:live", dept: "平台组", location: "/总部/研发中心/平台组" },
      ],
    });
    assert.equal(resolved.ambiguous, true);
    assert.equal(resolved.binding_required, true);
    assert.deepEqual(resolved.contacts.map((contact) => contact.email), [
      "wang_live@example.invalid",
      "wang_sibling@example.invalid",
      "wang_other@example.invalid",
    ]);
    assert.equal(resolved.contacts[0].dept, "总部/研发中心/平台组");

    upsertContactBinding(db, { displayName: "示例联系人", email: "wang_other@example.invalid" });
    const bound = resolveContactQuery({
      db,
      query: "示例联系人",
      userEmail: "me@example.invalid",
    });
    assert.equal(bound.resolution_status, "bound");
    assert.equal(bound.default_contact.email, "wang_other@example.invalid");
  } finally {
    db.close();
  }
});

test("resolveUserOrgPath resolves normalized user org path from OAB, explicit userDept, or returns empty safely", () => {
  assert.equal(resolveUserOrgPath(null), "");
  assert.equal(resolveUserOrgPath(null, { userDept: " /总部 / 研发中心 / 平台组/ " }), "总部/研发中心/平台组");

  const db = createDatabase(":memory:");
  initSchema(db);
  try {
    // Before oab_contacts exists, returns empty string safely.
    assert.equal(resolveUserOrgPath(db, { userEmail: "me@example.invalid" }), "");

    createOabSchema(db);
    db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
      .run("me@example.invalid", "本人", "架构师", " /总部/研发中心/平台组/云组 ");

    assert.equal(resolveUserOrgPath(db, { userEmail: "ME@EXAMPLE.INVALID" }), "总部/研发中心/平台组/云组");
    assert.equal(resolveUserOrgPath(db, { userEmail: "missing@example.invalid" }), "");
    assert.equal(resolveUserOrgPath(db, { userEmail: null }), "");
    assert.equal(resolveUserOrgPath(db, { userEmail: "me@example.invalid", userDept: "东部分部/综合办公室" }), "东部分部/综合办公室");
  } finally {
    db.close();
  }
});

test("selection scoring utilities parse headers, timestamps, decay half-life, and group attenuation", () => {
  assert.deepEqual(
    extractEmailsFromHeader('"Zhang, San" <SAN@Example.COM>, display-only@example.net <parsed-alpha@example.net>, parsed-beta@example.org; SAN@example.com'),
    ["san@example.com", "parsed-alpha@example.net", "parsed-beta@example.org"],
  );
  assert.deepEqual(extractEmailsFromHeader(""), []);

  const utcMs = Date.parse("2026-11-19T02:00:00Z");
  assert.equal(parseTimestampMs("2026-11-19 02:00:00"), utcMs);
  assert.equal(parseTimestampMs("2026-11-19T10:00:00+08:00"), utcMs);
  assert.equal(parseTimestampMs("2026-11-19T02:00:00.000Z"), utcMs);
  assert.equal(parseTimestampMs(""), null);

  const day = 86_400_000;
  assert.equal(computeSelectionDecay(utcMs, utcMs), 1);
  assert.equal(computeSelectionDecay(utcMs - 30 * day, utcMs), 0.5);
  assert.equal(computeSelectionDecay(utcMs - 90 * day, utcMs), 0.125);
  assert.ok(HISTORY_ACTIVE_THRESHOLD === 0.5);

  assert.equal(computeGroupAttenuation(1), 1);
  assert.ok(Math.abs(computeGroupAttenuation(4) - 0.5) < 1e-9);
  assert.ok(computeGroupAttenuation(10) < HISTORY_ACTIVE_THRESHOLD);
});

test("Strategy A elevates active frequent cross-org contacts over same-org while sub-threshold decay/group falls back to org", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const nowMs = Date.parse("2026-11-19T12:00:00Z");
  const nowIso = new Date(nowMs).toISOString();
  const ninetyDaysAgoIso = new Date(nowMs - 90 * 86_400_000).toISOString();

  try {
    const insertOab = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
    insertOab.run("me@example.invalid", "本人", "架构师", "总部/研发中心/平台组");
    insertOab.run("zw_same@example.invalid", "张伟", "工程师", "总部/研发中心/平台组");
    insertOab.run("zw_same_stale@example.invalid", "张伟", "工程师", "总部/研发中心/平台组");
    insertOab.run("zw_freq_other@example.invalid", "张伟", "经理", "东部分部/综合办公室");
    insertOab.run("zw_stale_other@example.invalid", "张伟", "经理", "南部分部/综合办公室");
    insertOab.run("zw_group_other@example.invalid", "张伟", "专员", "南部分部/综合办公室");

    const insertEmail = db.prepare(`
      INSERT INTO emails (message_id, direction, from_addr, to_addr, cc_addr, date, subject)
      VALUES (?, 'outbound', ?, ?, ?, ?, ?)
    `);
    // Recent 1-on-1 send to cross-org -> score = 1.0 >= 0.5 (active frequent).
    insertEmail.run("<m1@x>", "me@example.invalid", "张伟 <zw_freq_other@example.invalid>", "", nowIso, "Recent");
    // 90-day-old 1-on-1 send -> score = 0.125 < 0.5 (sub-threshold).
    insertEmail.run("<m2@x>", "me@example.invalid", "张伟 <zw_stale_other@example.invalid>", "", ninetyDaysAgoIso, "Stale cross-org");
    insertEmail.run("<m3@x>", "me@example.invalid", "张伟 <zw_same_stale@example.invalid>", "", ninetyDaysAgoIso, "Stale same-org");
    // Large group send (N=10 today) -> 1/sqrt(10) ≈ 0.316 < 0.5 (sub-threshold).
    const groupList = [
      "zw_group_other@example.invalid",
      "p1@example.invalid",
      "p2@example.invalid",
      "p3@example.invalid",
      "p4@example.invalid",
      "p5@example.invalid",
      "p6@example.invalid",
      "p7@example.invalid",
      "p8@example.invalid",
      "p9@example.invalid",
    ].join(", ");
    insertEmail.run("<m4@x>", "me@example.invalid", groupList, "", nowIso, "Group announcement");

    const detailed = searchLocalContactsDetailed(db, "张伟", {
      userEmail: "me@example.invalid",
      now: nowMs,
    });
    assert.deepEqual(detailed.frequentEmails, ["zw_freq_other@example.invalid"]);
    assert.deepEqual(detailed.boundEmails, []);
    assert.deepEqual(detailed.candidates.map((c) => c.email), [
      "zw_freq_other@example.invalid", // active frequent overrides org
      "zw_same_stale@example.invalid", // same-org + sub-threshold tie-breaker
      "zw_same@example.invalid",       // same-org + zero history
      "zw_group_other@example.invalid",// non-matching org: group (0.316) > stale (0.125)
      "zw_stale_other@example.invalid",
    ]);
  } finally {
    db.close();
  }
});

test("Strategy A weights To > Cc > Bcc, excludes self email, and dedups compose sessions and drafts", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const nowMs = Date.parse("2026-11-19T12:00:00Z");
  const nowIso = new Date(nowMs).toISOString();

  try {
    const insertOab = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
    insertOab.run("me@example.invalid", "张伟", "本人", "总部/研发中心/平台组");
    insertOab.run("zw_bcc@example.invalid", "张伟", "经办", "东部分部/综合办公室");
    insertOab.run("zw_cc@example.invalid", "张伟", "经办", "东部分部/综合办公室");
    insertOab.run("zw_to@example.invalid", "张伟", "经办", "东部分部/综合办公室");
    insertOab.run("zw_draft_discarded@example.invalid", "张伟", "经办", "总部/财务部");
    insertOab.run("zw_draft_sent@example.invalid", "张伟", "经办", "总部/财务部");

    // 1. Outbound email with To+Cc duplicate for zw_to + self Cc + inbound noise for zw_bcc
    db.prepare(`
      INSERT INTO emails (message_id, api_mid, direction, from_addr, to_addr, cc_addr, date, subject)
      VALUES (?, ?, 'outbound', ?, ?, ?, ?, ?)
    `).run(
      "<dup@example.invalid>",
      "mid_dup",
      "me@example.invalid",
      "张伟 <zw_to@example.invalid>",
      "张伟 <zw_to@example.invalid>, 本人 <me@example.invalid>",
      nowIso,
      "1on1 with self cc",
    );
    db.prepare(`
      INSERT INTO emails (message_id, direction, from_addr, to_addr, cc_addr, date, subject)
      VALUES (?, 'inbound', ?, ?, ?, ?, ?)
    `).run("<in@example.invalid>", "zw_bcc@example.invalid", "me@example.invalid", "", nowIso, "Inbound ignored");

    // 2. Sent compose session: matching mid_dup must be deduped; another session adds Cc & Bcc; discarded ignored
    db.prepare(`
      INSERT INTO human_compose_sessions (
        compose_id, version, status, to_json, cc_json, bcc_json, sent_api_mid, sent_rfc_message_id, created_at, updated_at, sent_at
      ) VALUES (?, 1, 'sent_verified', ?, '[]', '[]', ?, ?, ?, ?, ?)
    `).run("hc_dup", JSON.stringify(["zw_to@example.invalid"]), "mid_dup", "<dup@example.invalid>", nowIso, nowIso, nowIso);

    db.prepare(`
      INSERT INTO human_compose_sessions (
        compose_id, version, status, to_json, cc_json, bcc_json, sent_api_mid, sent_rfc_message_id, created_at, updated_at, sent_at
      ) VALUES (?, 1, 'sent_verified', '[]', ?, ?, ?, ?, ?, ?, ?)
    `).run("hc_roles_1", JSON.stringify(["zw_cc@example.invalid"]), JSON.stringify(["zw_bcc@example.invalid"]), "mid_roles_1", "<roles1@example.invalid>", nowIso, nowIso, nowIso);
    db.prepare(`
      INSERT INTO human_compose_sessions (
        compose_id, version, status, to_json, cc_json, bcc_json, sent_api_mid, sent_rfc_message_id, created_at, updated_at, sent_at
      ) VALUES (?, 1, 'sent_verified', '[]', ?, ?, ?, ?, ?, ?, ?)
    `).run("hc_roles_2", JSON.stringify(["zw_cc@example.invalid"]), JSON.stringify(["zw_bcc@example.invalid"]), "mid_roles_2", "<roles2@example.invalid>", nowIso, nowIso, nowIso);

    db.prepare(`
      INSERT INTO human_compose_sessions (
        compose_id, version, status, to_json, created_at, updated_at
      ) VALUES (?, 1, 'discarded', ?, ?, ?)
    `).run("hc_disc", JSON.stringify(["zw_draft_discarded@example.invalid"]), nowIso, nowIso);

    // 3. Mail draft + revision: sent adds zw_draft_sent; cancelled ignored
    db.prepare(`
      INSERT INTO mail_drafts (draft_id, status, sent_api_mid, sent_rfc_message_id, created_at, updated_at)
      VALUES (?, 'sent', 'mid_draft_1', '<draft1@example.invalid>', ?, ?)
    `).run("dr_sent", nowIso, nowIso);
    db.prepare(`
      INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, subject, html_body, mode, created_by, created_at)
      VALUES (?, 'dr_sent', 1, 'h1', ?, 'Subj', '<p>hi</p>', 'new', 'agent', ?)
    `).run("rev_sent", JSON.stringify(["zw_draft_sent@example.invalid"]), nowIso);
    db.prepare("UPDATE mail_drafts SET current_revision_id = 'rev_sent', approved_revision_id = 'rev_sent', approved_content_hash = 'h1' WHERE draft_id = 'dr_sent'").run();

    db.prepare(`
      INSERT INTO mail_drafts (draft_id, status, created_at, updated_at)
      VALUES (?, 'cancelled', ?, ?)
    `).run("dr_cancel", nowIso, nowIso);
    db.prepare(`
      INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, subject, html_body, mode, created_by, created_at)
      VALUES (?, 'dr_cancel', 1, 'h2', ?, 'Subj', '<p>no</p>', 'new', 'agent', ?)
    `).run("rev_cancel", JSON.stringify(["zw_draft_discarded@example.invalid"]), nowIso);
    db.prepare("UPDATE mail_drafts SET current_revision_id = 'rev_cancel' WHERE draft_id = 'dr_cancel'").run();

    const detailed = searchLocalContactsDetailed(db, "张伟", {
      userEmail: "me@example.invalid",
      now: nowMs,
    });
    // me@example.invalid gets zero history score even though in Cc; zw_draft_sent and zw_to both tie at 1.0 (not 2.0 from deduped session) so orgLcp=1 puts zw_draft_sent ahead of zw_to; zw_cc ≈ 0.636; zw_bcc ≈ 0.424 < 0.5
    assert.deepEqual(detailed.frequentEmails, [
      "zw_draft_sent@example.invalid",
      "zw_to@example.invalid",
      "zw_cc@example.invalid",
    ]);
    assert.equal(detailed.candidates[0].email, "zw_draft_sent@example.invalid");
    assert.equal(detailed.candidates[1].email, "zw_to@example.invalid");
    assert.equal(detailed.candidates[2].email, "zw_cc@example.invalid");
    // Self has same-org LCP=3 while zw_bcc & zw_draft_discarded sit in other depts
    const selfIndex = detailed.candidates.findIndex((c) => c.email === "me@example.invalid");
    const discardedIndex = detailed.candidates.findIndex((c) => c.email === "zw_draft_discarded@example.invalid");
    assert.ok(selfIndex < discardedIndex);
  } finally {
    db.close();
  }
});

test("syncing outbound copies preserves Bcc recommendations and counts each send once", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const now = "2026-11-19T12:00:00Z";
  const self = "sender@example.test";
  const visible = "visible@example.test";
  const hidden = "hidden@example.test";
  const other = "other@example.test";
  const toJson = JSON.stringify([visible]);
  const bccJson = JSON.stringify([hidden]);

  try {
    const insertCompose = db.prepare(`
      INSERT INTO human_compose_sessions (
        compose_id, version, status, to_json, bcc_json, sent_api_mid, created_at, updated_at, sent_at
      ) VALUES (?, 1, 'sent_verified', ?, ?, ?, ?, ?, ?)
    `);
    insertCompose.run("hc_bcc_one", toJson, bccJson, "compose-bcc-one", now, now, now);
    insertCompose.run("hc_bcc_two", toJson, bccJson, "compose-bcc-two", now, now, now);
    db.prepare(`
      INSERT INTO mail_drafts (draft_id, status, sent_rfc_message_id, created_at, updated_at)
      VALUES ('draft-bcc', 'sent', '<draft-bcc@example.test>', ?, ?)
    `).run(now, now);
    db.prepare(`
      INSERT INTO mail_draft_revisions (
        revision_id, draft_id, revision_no, content_hash, to_json, bcc_json, subject, html_body, mode, created_by, created_at
      ) VALUES ('rev-bcc', 'draft-bcc', 1, 'h-bcc', ?, ?, 'Subject', '<p>Body</p>', 'new', 'agent', ?)
    `).run(toJson, bccJson, now);
    db.prepare(`
      UPDATE mail_drafts SET current_revision_id = 'rev-bcc', approved_revision_id = 'rev-bcc',
        approved_content_hash = 'h-bcc' WHERE draft_id = 'draft-bcc'
    `).run();

    const insertOutbound = db.prepare(`
      INSERT INTO emails (message_id, api_mid, direction, from_addr, to_addr, date, subject)
      VALUES (?, ?, 'outbound', ?, ?, ?, 'Subject')
    `);
    // Three older solo sends rank between three genuine group sends and four counted group sends.
    for (let i = 0; i < 3; i += 1) {
      insertOutbound.run(`<other-${i}@example.test>`, null, self, other, "2026-11-12T12:00:00Z");
    }
    const options = { userEmail: self, now };
    const beforeSync = recommendLocalContactsDetailed(db, options);
    assert.deepEqual(beforeSync.frequentEmails, [other, visible, hidden]);

    insertOutbound.run("<compose-bcc-one@example.test>", "compose-bcc-one", self, visible, now);
    insertOutbound.run("<compose-bcc-two@example.test>", "compose-bcc-two", self, visible, now);
    insertOutbound.run("<draft-bcc@example.test>", "draft-bcc-mid", self, visible, now);

    assert.deepEqual(recommendLocalContactsDetailed(db, options), beforeSync);
    assert.deepEqual(recommendLocalContactsDetailed(db, { ...options, contextEmails: [visible] }).cooccurringEmails, []);
  } finally {
    db.close();
  }
});

test("Strategy A boosts explicit bindings on Chinese and pinyin queries while keeping resolveContactQuery ambiguity intact", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const nowMs = Date.parse("2026-11-19T12:00:00Z");
  const nowIso = new Date(nowMs).toISOString();

  try {
    const insertOab = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
    insertOab.run("me@example.invalid", "本人", "架构师", "总部/研发中心/平台组");
    insertOab.run("zw_same@example.invalid", "张伟", "工程师", "总部/研发中心/平台组");
    insertOab.run("zw_bound@example.invalid", "张伟", "主管", "东部分部/综合办公室");

    // Make zw_same heavily frequent: before binding, resolveContactQuery must still report ambiguity!
    for (let i = 0; i < 3; i += 1) {
      db.prepare(`
        INSERT INTO emails (message_id, direction, from_addr, to_addr, date, subject)
        VALUES (?, 'outbound', ?, ?, ?, ?)
      `).run(`<freq${i}@x>`, "me@example.invalid", "张伟 <zw_same@example.invalid>", nowIso, `Freq ${i}`);
    }
    const beforeBind = resolveContactQuery({ db, query: "张伟", userEmail: "me@example.invalid", now: nowMs });
    assert.equal(beforeBind.count, 2);
    assert.equal(beforeBind.ambiguous, true);
    assert.equal(beforeBind.binding_required, true);
    assert.equal(beforeBind.resolution_status, "ambiguous");
    assert.equal(beforeBind.contacts[0].email, "zw_same@example.invalid");

    // Now bind zw_bound -> binding must win on both Chinese & pinyin searches, and resolveContactQuery resolves as bound!
    upsertContactBinding(db, { displayName: "张伟", email: "zw_bound@example.invalid" });

    const zhResult = searchLocalContactsDetailed(db, "张伟", { userEmail: "me@example.invalid", now: nowMs });
    assert.deepEqual(zhResult.candidates.map((c) => c.email), ["zw_bound@example.invalid", "zw_same@example.invalid"]);
    assert.deepEqual(zhResult.boundEmails, ["zw_bound@example.invalid"]);
    assert.deepEqual(zhResult.frequentEmails, ["zw_same@example.invalid"]);

    const pyResult = searchLocalContactsDetailed(db, "zw", { userEmail: "me@example.invalid", now: nowMs });
    assert.deepEqual(pyResult.candidates.map((c) => c.email), ["zw_bound@example.invalid", "zw_same@example.invalid"]);
    assert.deepEqual(pyResult.boundEmails, ["zw_bound@example.invalid"]);

    const resolved = resolveContactQuery({ db, query: "张伟", userEmail: "me@example.invalid", now: nowMs });
    assert.equal(resolved.count, 2);
    assert.equal(resolved.ambiguous, false);
    assert.equal(resolved.binding_required, false);
    assert.equal(resolved.resolution_status, "bound");
    assert.equal(resolved.default_contact.email, "zw_bound@example.invalid");
    assert.equal(resolved.contacts[0].email, "zw_bound@example.invalid");

    // Replacing the binding within the same second (same updated_at) must still invalidate cache on pinyin queries.
    upsertContactBinding(db, { displayName: "张伟", email: "zw_same@example.invalid" });
    const pyRebound = searchLocalContactsDetailed(db, "zw", { userEmail: "me@example.invalid", now: nowMs });
    assert.deepEqual(pyRebound.candidates.map((c) => c.email), ["zw_same@example.invalid", "zw_bound@example.invalid"]);
    assert.deepEqual(pyRebound.boundEmails, ["zw_same@example.invalid"]);
  } finally {
    db.close();
  }
});

test("co-occurrence weighting math enforces M bounds and To/Cc pair decay", () => {
  assert.equal(COOCCURRENCE_ACTIVE_THRESHOLD, 0.5);
  assert.equal(COOCCURRENCE_MAX_GROUP_SIZE, 20);
  assert.equal(computeCooccurrencePairWeight(1.0, 1.0, 1, 1.0), 0);
  assert.equal(computeCooccurrencePairWeight(1.0, 1.0, 21, 1.0), 0);
  assert.equal(computeCooccurrencePairWeight(1.0, 1.0, 2, 1.0), 1.0);
  assert.ok(Math.abs(computeCooccurrencePairWeight(1.0, 0.45, 2, 1.0) - Math.sqrt(0.45)) < 1e-9);
  assert.ok(Math.abs(computeCooccurrencePairWeight(0.45, 0.45, 2, 1.0) - 0.45) < 1e-9);
});

test("co-occurrence elevates group collaborators, honors binding priority, excludes bcc and M>20, and decays below threshold", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const nowMs = Date.parse("2026-11-19T12:00:00Z");
  const nowIso = new Date(nowMs).toISOString();
  const ninetyDaysAgoIso = new Date(nowMs - 90 * 86_400_000).toISOString();

  try {
    const insertOab = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
    insertOab.run("me@example.invalid", "本人", "架构师", "总部/研发中心/平台组");
    insertOab.run("alice@example.invalid", "爱丽丝", "架构师", "总部/研发中心/平台组");
    insertOab.run("bob@example.invalid", "鲍勃", "经理", "总部/研发中心/平台组");
    insertOab.run("zw_same@example.invalid", "张伟", "工程师", "总部/研发中心/平台组");
    insertOab.run("zw_global_freq@example.invalid", "张伟", "工程师", "总部/研发中心/平台组");
    insertOab.run("zw_co@example.invalid", "张伟", "主管", "东部分部/综合办公室");
    insertOab.run("zw_bound@example.invalid", "张伟", "专员", "南部分部/综合办公室");
    insertOab.run("zw_bcc@example.invalid", "张伟", "专员", "西部分部/综合办公室");
    insertOab.run("zw_mass@example.invalid", "张伟", "专员", "北部分部/综合办公室");
    insertOab.run("zw_stale_co@example.invalid", "张伟", "专员", "中部分部/综合办公室");

    const insertEmail = db.prepare(`
      INSERT INTO emails (message_id, direction, from_addr, to_addr, cc_addr, date, subject)
      VALUES (?, 'outbound', ?, ?, ?, ?, ?)
    `);

    // 1. zw_global_freq has 4 recent 1-on-1 sends without Alice -> strong global frequency, zero co-occurrence with Alice
    for (let i = 0; i < 4; i += 1) {
      insertEmail.run(`<gf${i}@x>`, "me@example.invalid", "张伟 <zw_global_freq@example.invalid>", "", nowIso, `Global ${i}`);
    }

    // 2. zw_co collaborated with Alice (To+Cc, M=2) -> active co-occurrence (sqrt(0.45) ≈ 0.67 >= 0.5)
    insertEmail.run("<co1@x>", "me@example.invalid", "爱丽丝 <alice@example.invalid>", "张伟 <zw_co@example.invalid>", nowIso, "Co To+Cc");

    // 3. Stale co-occurrence with Bob (90 days ago, M=2) -> 0.125 < 0.5 sub-threshold
    insertEmail.run("<stale_co@x>", "me@example.invalid", "鲍勃 <bob@example.invalid>, 张伟 <zw_stale_co@example.invalid>", "", ninetyDaysAgoIso, "Stale co");

    // 4. Bcc co-recipient in compose session with Alice -> excluded from co-occurrence
    db.prepare(`
      INSERT INTO human_compose_sessions (
        compose_id, version, status, to_json, cc_json, bcc_json, sent_api_mid, sent_rfc_message_id, created_at, updated_at, sent_at
      ) VALUES (?, 1, 'sent_verified', ?, '[]', ?, 'mid_bcc', '<bcc@x>', ?, ?, ?)
    `).run(
      "hc_bcc_excl",
      JSON.stringify(["alice@example.invalid"]),
      JSON.stringify(["zw_bcc@example.invalid"]),
      nowIso,
      nowIso,
      nowIso,
    );

    // 5. Mass broadcast M=21 in To/Cc including Alice and zw_mass -> M > 20 contributes 0 co-occurrence
    const massPeers = [
      "alice@example.invalid",
      "zw_mass@example.invalid",
      ...Array.from({ length: 19 }, (_, i) => `mass${i}@example.invalid`),
    ].join(", ");
    insertEmail.run("<mass21@x>", "me@example.invalid", massPeers, "", nowIso, "Mass 21");

    const withAlice = searchLocalContactsDetailed(db, "张伟", {
      userEmail: "me@example.invalid",
      contextEmails: ["alice@example.invalid"],
      now: nowMs,
    });
    assert.deepEqual(withAlice.cooccurringEmails, ["zw_co@example.invalid"]);
    // Cross-org zw_co beats globally more frequent same-org zw_global_freq when Alice is selected; zw_bcc and zw_mass never promote
    assert.equal(withAlice.candidates[0].email, "zw_co@example.invalid");
    assert.equal(withAlice.candidates[1].email, "zw_global_freq@example.invalid");
    assert.equal(withAlice.candidates.some((c) => c.email === "zw_bcc@example.invalid"), true);
    assert.equal(withAlice.cooccurringEmails.includes("zw_bcc@example.invalid"), false);
    assert.equal(withAlice.cooccurringEmails.includes("zw_mass@example.invalid"), false);

    // With Bob selected (90-day sub-threshold co-occurrence < 0.5): zw_global_freq (historyActive=1) and same-org zw_same beat zw_stale_co
    const withBob = searchLocalContactsDetailed(db, "张伟", {
      userEmail: "me@example.invalid",
      contextEmails: ["bob@example.invalid"],
      now: nowMs,
    });
    assert.deepEqual(withBob.cooccurringEmails, []);
    assert.equal(withBob.candidates[0].email, "zw_global_freq@example.invalid");
    assert.equal(withBob.candidates[1].email, "zw_same@example.invalid");

    // Explicit binding still beats active co-occurrence on both Chinese and pinyin queries
    upsertContactBinding(db, { displayName: "张伟", email: "zw_bound@example.invalid" });
    const zhBound = searchLocalContactsDetailed(db, "张伟", {
      userEmail: "me@example.invalid",
      contextEmails: ["alice@example.invalid"],
      now: nowMs,
    });
    assert.equal(zhBound.candidates[0].email, "zw_bound@example.invalid");
    assert.equal(zhBound.candidates[1].email, "zw_co@example.invalid");

    const pyBound = searchLocalContactsDetailed(db, "zw", {
      userEmail: "me@example.invalid",
      contextEmails: ["alice@example.invalid"],
      now: nowMs,
    });
    assert.equal(pyBound.candidates[0].email, "zw_bound@example.invalid");
    assert.equal(pyBound.candidates[1].email, "zw_co@example.invalid");
  } finally {
    db.close();
  }
});

test("recommendLocalContactsDetailed builds zero-query recommendations with hydrated names and context co-occurrence", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);
  const nowMs = Date.parse("2026-11-19T12:00:00Z");
  const nowIso = new Date(nowMs).toISOString();

  try {
    // Empty history -> returns no recommendations safely
    const empty = recommendLocalContactsDetailed(db, { userEmail: "me@example.invalid", limit: 8, now: nowMs });
    assert.deepEqual(empty.candidates, []);
    assert.deepEqual(empty.frequentEmails, []);
    assert.deepEqual(empty.cooccurringEmails, []);

    db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
      .run("me@example.invalid", "本人", "架构师", "总部/研发中心/平台组");
    db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
      .run("alice@example.invalid", "爱丽丝", "架构师", "总部/研发中心/平台组");
    db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)")
      .run("bob_global@example.invalid", "鲍勃", "经理", "总部/研发中心/平台组");
    db.prepare("INSERT INTO entities (type, name, email_addr) VALUES ('person', ?, ?)")
      .run("实体外部人", "entity-external@example.net");

    const insertEmail = db.prepare(`
      INSERT INTO emails (message_id, direction, from_addr, to_addr, date, subject)
      VALUES (?, 'outbound', ?, ?, ?, ?)
    `);
    insertEmail.run("<g1@x>", "me@example.invalid", "鲍勃 <bob_global@example.invalid>", nowIso, "G1");
    insertEmail.run("<g2@x>", "me@example.invalid", "鲍勃 <bob_global@example.invalid>", nowIso, "G2");
    insertEmail.run("<c1@x>", "me@example.invalid", "爱丽丝 <alice@example.invalid>, 外部合作 <header-external@example.net>", nowIso, "Co header");
    insertEmail.run("<e1@x>", "me@example.invalid", "alice@example.invalid, entity-external@example.net", nowIso, "Co entity");

    // 1. Without context -> includes alice, bob_global, ext_hdr (hydrated from header), ext_entity (hydrated from entities), excludes self
    const noCtx = recommendLocalContactsDetailed(db, { userEmail: "me@example.invalid", limit: 8, now: nowMs });
    assert.equal(noCtx.selfDept, "总部/研发中心/平台组");
    assert.equal(noCtx.candidates.some((c) => c.email === "me@example.invalid"), false);
    const hdrCandidate = noCtx.candidates.find((c) => c.email === "header-external@example.net");
    const entityCandidate = noCtx.candidates.find((c) => c.email === "entity-external@example.net");
    assert.equal(hdrCandidate?.name, "外部合作");
    assert.equal(entityCandidate?.name, "实体外部人");

    // 2. With context alice -> excludes alice and puts active co-occurring partners ahead of bob_global
    const withCtx = recommendLocalContactsDetailed(db, {
      userEmail: "me@example.invalid",
      contextEmails: ["alice@example.invalid"],
      limit: 8,
      now: nowMs,
    });
    assert.equal(withCtx.candidates.some((c) => c.email === "alice@example.invalid"), false);
    assert.deepEqual(
      withCtx.cooccurringEmails.sort(),
      ["entity-external@example.net", "header-external@example.net"],
    );
    assert.ok(withCtx.candidates.findIndex((c) => c.email === "header-external@example.net") < withCtx.candidates.findIndex((c) => c.email === "bob_global@example.invalid"));
    assert.deepEqual(withCtx.boundEmails, []);
  } finally {
    db.close();
  }
});

test("pinyin-pro matches rare person characters (测试赟) and polyphonic surnames (单雄信, 区楚良, 仇英)", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  createOabSchema(db);

  try {
    const insert = db.prepare("INSERT INTO oab_contacts (email, name, duty, dept) VALUES (?, ?, ?, ?)");
    insert.run("u_yin@example.invalid", "测试赟", "工程师", "总部/研发中心");
    insert.run("u_zhe@example.invalid", "测试喆", "架构师", "总部/研发中心");
    insert.run("u_shan@example.invalid", "单雄信", "经理", "总部/财务部");
    insert.run("u_ou@example.invalid", "区楚良", "专员", "总部/财务部");
    insert.run("u_qiu@example.invalid", "仇英", "专员", "总部/财务部");

    for (const q of ["csy", "ceshiy", "ceshiyun"]) {
      const res = searchLocalContactCandidates(db, q);
      assert.equal(res[0]?.email, "u_yin@example.invalid", `expected 测试赟 for query=${q}`);
    }
    assert.equal(searchLocalContactCandidates(db, "csz")[0]?.email, "u_zhe@example.invalid");
    assert.equal(searchLocalContactCandidates(db, "shanxx")[0]?.email, "u_shan@example.invalid");
    assert.equal(searchLocalContactCandidates(db, "oucl")[0]?.email, "u_ou@example.invalid");
    assert.equal(searchLocalContactCandidates(db, "qiuy")[0]?.email, "u_qiu@example.invalid");
  } finally {
    db.close();
  }
});
