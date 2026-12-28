import { KnowledgeKind, KnowledgeStatus, Sensitivity } from "./types";
import type { UiIconName } from "../components/ui/SvgIcon";

export function formatWorkspaceDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Shanghai",
    hour12: false,
  }).format(date);
}

export function sensitivityLabel(value: Sensitivity | null | undefined): string {
  // `sensitive`, not `confidential`: V2 renamed the middle level, and a label
  // that disagrees with the value the service stores is a label that lies
  // about what the user just chose.
  return value === "restricted" ? "受限" : value === "sensitive" ? "机密" : "常规";
}

export function knowledgeKindTone(value: KnowledgeKind | string | null | undefined): "info" | "success" | "warning" | "danger" | undefined {
  switch (value) {
    case "decision":
      return "info";
    case "fact":
      return "success";
    case "constraint":
    case "rule":
      return "warning";
    case "lesson":
    case "analysis":
    case "relationship":
      return "info";
    default:
      return undefined;
  }
}

export function knowledgeKindIcon(value: KnowledgeKind | string | null | undefined): UiIconName {
  switch (value) {
    case "decision":
      return "scale";
    case "fact":
      return "gem";
    case "constraint":
      return "construction";
    case "rule":
      return "ruler";
    case "lesson":
      return "lightbulb";
    case "relationship":
      return "link";
    case "analysis":
      return "bar-chart";
    case "recipient_group":
      return "users";
    default:
      return "pin";
  }
}

export function knowledgeKindLabel(value: KnowledgeKind | string | null | undefined): string {
  const labels: Record<string, string> = {
    analysis: "分析",
    fact: "事实",
    decision: "决策",
    constraint: "约束",
    rule: "规则",
    lesson: "经验",
    relationship: "关系",
    recipient_group: "收件人群",
  };
  return (value && labels[value]) || value || "未分类";
}

export function knowledgeStatusLabel(value: KnowledgeStatus | string | null | undefined): string {
  const labels: Record<string, string> = {
    draft: "草稿",
    active: "有效",
    archived: "已归档",
    merged: "已合并",
    quarantined: "已隔离",
  };
  return (value && labels[value]) || value || "未知";
}

/**
 * What it means when a citation's source cannot be vouched for.
 *
 * The four answers are not interchangeable. `missing` is not a failure of the
 * conclusion -- it still names what it cited and still carries the excerpt --
 * so it must not be rendered as an error. `unverifiable` means the bytes are
 * there but nothing can prove they are the bytes that were cited, which is a
 * weaker promise and reads differently on screen.
 */
export function sourceVerificationLabel(value: string | null | undefined): string {
  const labels: Record<string, string> = {
    captured: "已固定快照",
    reference_verified: "已核验",
    unverifiable: "无法核验",
    missing: "来源缺失",
  };
  return (value && labels[value]) || value || "未知";
}

export function statusLabel(value: string): string {
  const labels: Record<string, string> = {
    active: "有效",
    available: "可用",
    unavailable: "不可用",
    pending: "等待处理",
    conflict: "存在冲突",
    completed: "已完成",
    failed: "失败",
    accepted: "已接受",
    rejected: "已拒绝",
    deferred: "已暂缓",
    archived: "已归档",
  };
  return labels[value] || value;
}
