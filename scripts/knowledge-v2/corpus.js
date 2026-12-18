#!/usr/bin/env node
/**
 * The standard knowledge corpus T28 measures against.
 *
 * A performance number is only comparable when the data behind it is fixed, so
 * the corpus is generated from a seed rather than sampled from anything on the
 * machine. Two properties matter and both are deliberate:
 *
 *   - entries are ~4KiB of text, because the budget in S77 is stated for that
 *     size and a corpus of one-line notes would flatter the index;
 *   - every entry carries the labels its queries need (`topic`/`subtopic`,
 *     `email`, `alias`, `duplicate_group`, `obsolete_token`) so Recall@10 is
 *     computed against labels that exist in the data rather than against
 *     whatever the search happened to return.
 *
 * The same generator feeds the candidate benchmark and the baseline harness, so
 * "not lower than the old version" compares two runs over one dataset. Query
 * expectations are corpus selectors, not absolute row ids, so the fixture stays
 * valid when the corpus is regenerated at another size.
 */

export const CORPUS_VERSION = 1;
export const DEFAULT_SEED = 20261004;
export const TARGET_BODY_BYTES = 4096;

export const ZH_TERMS = Object.freeze([
  "项目", "评审", "部署", "窗口", "预算", "调整", "合同", "供应商", "版本", "发布",
  "灰度", "回滚", "权限", "收件人", "附件", "纪要", "决策", "约束", "经验", "关系",
  "规则", "流程", "审批", "复核", "归档", "迁移", "备份", "恢复", "演练", "对账",
  "索引", "检索", "召回", "排序", "候选", "证据", "来源", "指纹", "快照", "草稿",
  "投递", "回执", "会话", "线程", "分类", "优先级", "截止", "提醒", "通知", "日报",
  "巡逻", "增量", "队列", "租约", "幂等", "冲突", "版本号", "敏感", "保密", "公开",
  "组织", "部门", "小组", "联系人", "通讯录", "槽位", "别名", "简称", "称谓", "角色",
  "值班", "负责人", "对接人", "跟进", "结论", "待办", "行动项", "复盘", "里程碑", "排期",
  "需求", "设计", "实现", "测试", "验收", "门禁", "发布单", "变更单", "工单", "事故",
  "答疑", "培训", "文档", "手册", "规范", "约定", "口径", "指标", "统计", "报表",
  "看板", "趋势", "同比", "环比", "基线", "标准", "阈值", "成本", "存储", "容量",
  "清理", "回收", "保留", "过期", "失效", "续期", "授权", "范围", "边界", "隔离",
  "审计", "事件", "日志", "诊断", "健康", "状态", "服务", "数据库", "表结构", "字段",
  "主键", "事务", "锁", "并发", "批处理", "后台", "前台", "界面", "页面", "按钮",
  "表单", "校验", "提示", "错误码", "账号", "密钥", "凭据", "登录", "超时", "重试",
  "退避", "限流", "熔断", "降级", "兜底", "开关", "实验", "对照组", "假设", "验证",
  "样本", "数据集", "标注", "准确率", "查全率", "查准率", "延迟", "吞吐", "峰值",
  "均值", "分位", "解析", "转换", "归一化", "分词", "词表", "同义", "别名表", "摘要",
  "正文", "段落", "引用", "脚注", "链接", "文件名", "路径", "根目录", "清单", "哈希",
  "校验和", "记录", "结论项", "依据", "成员", "地址", "群组", "转发", "抄送", "密送",
]);

export const EN_TERMS = Object.freeze([
  "deploy", "window", "budget", "contract", "vendor", "release", "rollback", "permission",
  "recipient", "attachment", "minutes", "decision", "constraint", "lesson", "relationship",
  "rule", "process", "approval", "review", "archive", "migration", "backup", "recovery",
  "drill", "reconcile", "index", "retrieval", "recall", "rank", "candidate", "evidence",
  "source", "fingerprint", "snapshot", "draft", "delivery", "receipt", "session", "thread",
  "classification", "priority", "deadline", "reminder", "notification", "digest", "patrol",
  "incremental", "queue", "lease", "idempotency", "conflict", "version", "sensitive",
  "confidential", "public", "org", "department", "group", "contact", "directory", "slot",
  "alias", "acronym", "title", "role", "oncall", "owner", "liaison", "followup", "finding",
  "action", "retro", "milestone", "schedule", "requirement", "design", "implement", "test",
  "acceptance", "gate", "change", "ticket", "incident", "training", "document", "runbook",
  "convention", "metric", "statistic", "dashboard", "trend", "yoy", "mom", "baseline",
  "standard", "threshold", "cost", "storage", "capacity", "cleanup", "retention", "expiry",
  "renew", "authorization", "scope", "boundary", "isolation", "audit", "event", "log",
  "diagnostic", "health", "status", "service", "database", "schema", "column", "primarykey",
  "transaction", "lock", "concurrency", "batch", "worker", "interface", "page", "form",
  "validation", "hint", "errorcode", "strategy", "credential", "login", "timeout", "retry",
  "backoff", "ratelimit", "circuit", "fallback", "toggle", "experiment", "hypothesis",
  "dataset", "annotation", "precision", "latency", "throughput", "peak", "mean", "percentile",
  "knowledge", "entry", "library", "note", "memo",
]);

export const ALIAS_BASES = Object.freeze([
  "各位组长", "财务对接人", "值班负责人", "项目组", "供应商联系人", "发布负责人",
  "评审委员会", "质量小组", "运维同学", "安全接口人", "法务接口人", "产品同学",
  "测试同学", "架构组", "数据组", "客服组长", "采购接口人", "培训讲师",
  "复盘主持人", "门禁负责人",
]);

export const KINDS = Object.freeze([
  "fact", "decision", "constraint", "rule", "lesson", "relationship", "analysis", "recipient_group",
]);

/** The filler that appears in most bodies, used for the budget_limited case. */
export const COMMON_TERM = "记录";
export const COMMON_TERM_EN = "knowledge";

/** Deterministic 32-bit mixer; period-free for our purposes, unlike `i % n`. */
function mix(value, salt) {
  let x = (value + salt * 0x9e3779b9) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function pick(list, value, salt) {
  return list[mix(value, salt) % list.length];
}

export function emailFor(index) {
  return `user${String(mix(index, 11) % 200).padStart(3, "0")}@example.com`;
}

export function aliasFor(index) {
  return `${pick(ALIAS_BASES, index, 23)}-${index}`;
}

export function obsoleteTokenFor(index) {
  return `obsoleteword${index}`;
}

function bodyFor(index, topic, subtopic, targetBytes = TARGET_BODY_BYTES) {
  const parts = [`【记录】${topic} ${subtopic} 的结论与依据。`];
  let step = 0;
  while (Buffer.byteLength(parts.join(""), "utf8") < targetBytes) {
    const zh = pick(ZH_TERMS, index + step * 7, 31);
    const en = pick(EN_TERMS, index + step * 5, 37);
    parts.push(`${zh}${en}；${COMMON_TERM}${step % 5} ${COMMON_TERM_EN}${step % 3}。`);
    step += 1;
    if (step > 4000) break;
  }
  return parts.join("");
}

/**
 * Build the corpus. Every field a query needs is derived from the index, so a
 * regenerated corpus is identical for the same seed and size.
 */
export function buildCorpus({ entries, seed = DEFAULT_SEED, bodyBytes = TARGET_BODY_BYTES }) {
  if (!Number.isSafeInteger(entries) || entries < 1) throw new TypeError("corpus needs a positive entry count");
  if (!Number.isSafeInteger(bodyBytes) || bodyBytes < 64) throw new TypeError("corpus body must be at least 64 bytes");
  const items = [];
  for (let index = 0; index < entries; index += 1) {
    const category = ["zh", "zh", "zh", "zh", "en", "email", "alias", "duplicate", "duplicate", "history"][index % 10];
    const zhTopic = pick(ZH_TERMS, index, 1);
    const zhSubtopic = pick(ZH_TERMS, index, 2);
    const enTopic = pick(EN_TERMS, index, 3);
    const enSubtopic = pick(EN_TERMS, index, 4);
    const topic = category === "en" ? enTopic : zhTopic;
    const subtopic = category === "en" ? enSubtopic : zhSubtopic;
    const alias = category === "alias" ? aliasFor(index) : null;
    const email = category === "email" ? emailFor(index) : null;
    // The extra `% 20` slots exist so the 200-query fixture always has enough
    // negative labels, including at the 1k diagnostic size. Without them a
    // small corpus would quietly produce fewer than 200 queries.
    const sensitivity = index % 97 === 0 || index % 20 === 9
      ? "restricted"
      : index % 37 === 0 ? "sensitive" : "normal";
    const status = index % 101 === 0 ? "archived" : index % 67 === 0 ? "draft" : "active";
    const expired = index % 89 === 0 || index % 20 === 5;
    const obsoleteToken = category === "history" ? obsoleteTokenFor(index) : null;

    const title = category === "alias"
      ? `[槽位/收件人群] ${alias}`
      : category === "email"
        ? `${topic} ${email} 往来`
        : `${topic} ${subtopic} 记录`;
    const claim = category === "alias"
      ? `${alias} 当前对应一名成员 ${emailFor(index + 1)}。`
      : category === "email"
        ? `${email} 相关的结论与依据。`
        : `${topic} ${subtopic} 的结论。`;
    const body = category === "alias"
      ? `成员：${emailFor(index + 1)}；适用范围：${zhTopic}；依据：历史外发交叉确认。${bodyFor(index, topic, subtopic, bodyBytes)}`
      : category === "email"
        ? `发件人 ${email}；${bodyFor(index, topic, subtopic, bodyBytes)}`
        : bodyFor(index, topic, subtopic, bodyBytes);

    items.push({
      index,
      category,
      kind: KINDS[mix(index, 41) % KINDS.length],
      sensitivity,
      status,
      expired,
      topic,
      subtopic,
      alias,
      email,
      // Duplicate pairs live inside one decade: index 7 carries the first
      // wording and index 8 the second. Deriving the group from `index % 2`
      // put the odd member next to the email entry of the same decade instead
      // of next to its own partner, so every group had one member.
      duplicate_group: category === "duplicate" ? `dup-${Math.floor(index / 10)}` : null,
      obsolete_token: obsoleteToken,
      obsolete_text: obsoleteToken === null
        ? null
        : `旧版结论：${obsoleteToken} 曾被用于 ${topic} ${subtopic}。${bodyFor(index + 5, topic, subtopic, bodyBytes)}`,
      title,
      claim,
      body,
      tags: [`tag${index % 12}`, category],
    });
  }
  // Duplicate pairs must agree on the labels the query resolves against, and
  // must be written in different words so a deduplicate search is a real test.
  for (const item of items) {
    if (item.category !== "duplicate") continue;
    const groupStart = Math.floor(item.index / 10) * 10 + 7;
    const first = items[groupStart];
    if (item.index !== groupStart) {
      item.topic = first.topic;
      item.subtopic = first.subtopic;
      item.title = `${first.topic} ${first.subtopic} 记录`;
      item.claim = `${first.topic} ${first.subtopic} 的结论。`;
      item.body = `对照记录：${bodyFor(first.index + 7, first.topic, first.subtopic, bodyBytes)}`;
    }
  }
  return {
    schema_version: CORPUS_VERSION,
    seed,
    entries: items.length,
    target_body_bytes: bodyBytes,
    items,
  };
}

/** True when the entry may appear in an ordinary (non-include_expired) search. */
export function searchable(item, { includeExpired = false, principalClearance = "restricted" } = {}) {
  // Archived and draft entries are not searchable knowledge. Archiving clears
  // an entry's terms; a draft never had any, because the index admits only
  // active entries. Both are therefore recall negatives -- returning one is a
  // failure, not a lucky extra result.
  if (item.status === "archived" || item.status === "draft") return false;
  if (!includeExpired && item.expired) return false;
  if (principalClearance === "normal" && (item.sensitivity === "restricted" || item.sensitivity === "sensitive")) return false;
  return true;
}

/**
 * 200 annotated queries over the corpus.
 *
 * Each query carries a selector rather than a row id, and the harness resolves
 * it against whatever corpus it generated -- so the same fixture measures the
 * 1k reference and the 10k gate without being regenerated. The 10k gate is the
 * release budget; larger sizes are not part of the acceptance.
 */
export function buildQueries({ corpus }) {
  // Recall is measured as an ordinary reader (clearance normal), so a positive
  // label must be something that reader is allowed to see; an entry that is
  // expired, archived or above the reader's clearance is a negative case, and
  // those are built separately below.
  const visible = (item) => searchable(item, { principalClearance: "normal" });
  const byCategory = (name) => corpus.items.filter((item) => item.category === name && visible(item));
  const take = (list, count) => {
    if (list.length === 0) return [];
    const out = [];
    const stride = Math.max(1, Math.floor(list.length / count));
    for (let i = 0; out.length < count && i < list.length; i += stride) out.push(list[i]);
    if (out.length < count) {
      throw new Error(`corpus is too small for the query fixture: wanted ${count}, found ${out.length}`);
    }
    return out;
  };
  const queries = [];
  let counter = 0;
  const push = (query) => { counter += 1; queries.push({ id: `q${String(counter).padStart(3, "0")}`, ...query }); };

  for (const item of take(byCategory("zh"), 60)) {
    push({ kind: "pair", category: "zh", query: `${item.topic} ${item.subtopic}`, topic: item.topic, subtopic: item.subtopic });
  }
  for (const item of take(byCategory("en"), 30)) {
    push({ kind: "pair", category: "en", query: `${item.topic} ${item.subtopic}`, topic: item.topic, subtopic: item.subtopic });
  }
  for (const item of take(byCategory("email"), 25)) {
    push({ kind: "email", category: "email", query: item.email, email: item.email });
  }
  for (const item of take(byCategory("alias"), 20)) {
    push({ kind: "alias", category: "alias", query: item.alias, alias: item.alias });
  }
  for (const item of take(byCategory("duplicate").filter((entry) => entry.index % 10 === 7), 20)) {
    push({ kind: "duplicate", category: "duplicate", query: `${item.topic} ${item.subtopic}`, duplicate_group: item.duplicate_group });
  }
  // Negative cases: the answer must be absent, and finding it is a failure.
  //
  // Each negative isolates one reason for being absent. An expired entry is
  // otherwise live and indexed, so only the validity window can keep it out; a
  // history entry is live, normal and current, so only the replacement of its
  // terms can keep the old wording out; a restricted entry is live and
  // indexed, so only the reader's clearance can keep it out. Picking a row
  // that is archived, expired *and* restricted would pass for every reason at
  // once and prove none of them.
  const live = (entry) => entry.status === "active";
  for (const item of corpus.items.filter((entry) => entry.expired && live(entry) && entry.sensitivity === "normal").slice(0, 15)) {
    push({ kind: "expired", category: "expired", query: `${item.topic} ${item.subtopic}`, topic: item.topic, subtopic: item.subtopic, must_absent_index: item.index });
  }
  for (const item of corpus.items
    .filter((entry) => entry.category === "history" && live(entry) && !entry.expired && entry.sensitivity === "normal")
    .slice(0, 15)) {
    push({ kind: "history", category: "history", query: item.obsolete_token, obsolete_token: item.obsolete_token, must_absent_index: item.index });
  }
  for (const item of corpus.items.filter((entry) => entry.sensitivity === "restricted" && live(entry) && !entry.expired).slice(0, 15)) {
    push({ kind: "sensitive", category: "sensitive", query: `${item.topic} ${item.subtopic}`, topic: item.topic, subtopic: item.subtopic, must_absent_index: item.index });
  }
  if (queries.length !== 200) {
    throw new Error(`the 200-query fixture came out as ${queries.length} queries`);
  }
  for (const query of queries) {
    const { expect, mustAbsent } = resolveQuery(corpus, query, { principalClearance: "normal" });
    if (expect.length === 0 && mustAbsent.length === 0) {
      throw new Error(`query ${query.id} (${query.kind}) has no label in this corpus`);
    }
  }
  return { schema_version: CORPUS_VERSION, corpus_entries: corpus.entries, queries };
}

/**
 * Resolve a query selector into the entry indices that must be returned, and
 * the ones that must not be. Resolved per corpus, so a fixture written once
 * stays honest at any size.
 */
export function resolveQuery(corpus, query, { includeExpired = false, principalClearance = "restricted" } = {}) {
  const visible = (item) => searchable(item, { includeExpired, principalClearance });
  const items = corpus.items;
  switch (query.kind) {
    case "pair":
      return {
        expect: items.filter((item) => item.topic === query.topic && item.subtopic === query.subtopic && visible(item)).map((item) => item.index),
        mustAbsent: items
          .filter((item) => item.topic === query.topic && item.subtopic === query.subtopic && !visible(item))
          .map((item) => item.index),
      };
    case "duplicate":
      return {
        expect: items.filter((item) => item.duplicate_group === query.duplicate_group && visible(item)).map((item) => item.index),
        mustAbsent: items
          .filter((item) => item.duplicate_group === query.duplicate_group && !visible(item))
          .map((item) => item.index),
      };
    case "email":
      return {
        expect: items.filter((item) => item.email === query.email && visible(item)).map((item) => item.index),
        mustAbsent: [],
      };
    case "alias":
      return {
        expect: items.filter((item) => item.alias === query.alias && visible(item)).map((item) => item.index),
        mustAbsent: [],
      };
    case "expired":
    case "history":
    case "sensitive":
      return { expect: [], mustAbsent: [query.must_absent_index] };
    default:
      throw new TypeError(`unknown query kind: ${String(query.kind)}`);
  }
}

/**
 * Write the committed fixture.
 *
 * The fixture holds the query descriptors only -- no corpus rows and no row
 * ids -- so it stays a description of what must be found rather than a
 * recording of what one build happened to return.
 */
export function goldenFixture({ entries = 10000, seed = DEFAULT_SEED, bodyBytes = TARGET_BODY_BYTES } = {}) {
  const corpus = buildCorpus({ entries, seed, bodyBytes });
  const queries = buildQueries({ corpus });
  return {
    schema_version: CORPUS_VERSION,
    seed,
    corpus_entries: entries,
    target_body_bytes: bodyBytes,
    recall_reader_clearance: "normal",
    labels: {
      expect: "entry indices that must appear in the top 10",
      must_absent: "entry indices that must not appear anywhere in the result",
    },
    queries: queries.queries,
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const writeIndex = process.argv.indexOf("--write-fixture");
  if (writeIndex >= 0) {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { dirname, resolve } = await import("node:path");
    const target = resolve(process.argv[writeIndex + 1]);
    const entriesIndex = process.argv.indexOf("--entries");
    const entries = entriesIndex >= 0 ? Number(process.argv[entriesIndex + 1]) : 10000;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(goldenFixture({ entries }), null, 2)}\n`);
    console.log(`wrote ${target}`);
  }
}
