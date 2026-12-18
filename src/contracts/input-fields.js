/**
 * 单一口径的输入字段清单。
 *
 * CLI 校验与 `zy-mail schema <command> <subcommand>` 发布的契约共用这些常量，
 * 让 Agent 拿到的 schema 与实测接受的字段不会漂移。契约不一致会让 Agent 只能用
 * 试错方式发现字段，这正是要消除的成本。
 */

/** `zy-mail topic <subcommand>` 的请求文件字段（CLI 层）。 */
export const TOPIC_INPUT_CONTRACTS = Object.freeze({
  create: Object.freeze({
    // ctx_id 由 CLI 自己生成，请求文件里不接受。
    allowed: Object.freeze(["request_id", "actor", "kind", "title", "summary", "reason"]),
  }),
  revise: Object.freeze({
    // context_id 只能来自位置参数；写进请求文件会被 CLI 视为未知字段。
    allowed: Object.freeze(["request_id", "actor", "expected_version", "title", "summary", "status", "reason"]),
  }),
  link: Object.freeze({
    allowed: Object.freeze(["request_id", "actor", "expected_version", "target", "reason"]),
  }),
  unlink: Object.freeze({
    allowed: Object.freeze(["request_id", "actor", "expected_version", "target", "reason"]),
  }),
});

/** `zy-mail knowledge create` 接受的正文字段。 */
export const DIRECT_KNOWLEDGE_FIELDS = Object.freeze([
  "request_id",
  "actor",
  "kind",
  "title",
  "claim",
  "body_markdown",
  "sensitivity",
  "paragraphs",
  "source_refs",
]);

/** `zy-mail knowledge revise` 额外要求的字段。 */
export const DIRECT_KNOWLEDGE_REVISE_FIELDS = Object.freeze(["expected_revision_id", "expected_revision"]);

/** `zy-mail knowledge find` 的候选输入字段：至少一个非空即可。 */
// `limit` is here because the published schema publishes it and the service
// consumes it as `candidate_limit`; a declaration that omits a field the
// implementation honours is a contract that has drifted from the product.
export const KNOWLEDGE_FIND_FIELDS = Object.freeze(["title", "claim", "body_markdown", "query", "limit"]);

/** `topic` 请求目标只支持 Situation 与 Knowledge 两类。 */
export const TOPIC_TARGET_TYPES = Object.freeze(["situation", "knowledge"]);

/** `daily-workflow` 的新窗口上限、历史提交上限与分页预算。 */
export const DAILY_WORKFLOW_INPUT_LIMITS = Object.freeze({
  windowMails: 40,
  maxMails: 1200,
  maxReadChars: 8000,
  maxResponseBytes: 65536,
});
