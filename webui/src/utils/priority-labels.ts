export type PriorityCode = "P0" | "P1" | "P2";

const PRIORITY_LABELS: Record<PriorityCode, string> = {
  P0: "紧急",
  P1: "重要",
  P2: "常规",
};

export function normalizePriorityCode(level?: string | null): PriorityCode {
  const upper = level?.trim().toUpperCase();
  if (upper === "P0") return "P0";
  if (upper === "P1") return "P1";
  return "P2";
}

export function formatPriorityLabel(level?: string | null): string {
  return PRIORITY_LABELS[normalizePriorityCode(level)];
}
