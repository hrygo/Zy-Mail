/**
 * Counts always carry a unit and a scope. "12" alone is ambiguous in a product
 * where one work card can hold several action items, so the contract is
 * `scope + value + unit`, and an unknown value is `null`, never 0.
 */
export type CountUnit = "work" | "action_item" | "email" | "knowledge_entry" | "update_job" | "draft";

export type CountScope = "loaded" | "matching-query" | "all-local";

const UNIT_LABEL: Record<CountUnit, string> = {
  work: "项工作",
  action_item: "条待办",
  email: "封邮件",
  knowledge_entry: "条知识",
  update_job: "次更新",
  draft: "封草稿",
};

const SCOPE_PREFIX: Record<CountScope, string> = {
  loaded: "已加载",
  "matching-query": "当前查询",
  "all-local": "全部",
};

type CountTextProps = {
  /** `null` means the value is unknown; render it as unknown instead of 0. */
  value: number | null | undefined;
  unit: CountUnit;
  scope?: CountScope;
  className?: string;
};

export function formatCount(value: number | null | undefined, unit: CountUnit): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "数量未知";
  return `${value} ${UNIT_LABEL[unit]}`;
}

export function CountText({ value, unit, scope, className }: CountTextProps) {
  const count = formatCount(value, unit);
  return (
    <span className={`zy-count${className ? ` ${className}` : ""}`} data-scope={scope}>
      {scope ? `${SCOPE_PREFIX[scope]} ` : ""}
      {count}
    </span>
  );
}
