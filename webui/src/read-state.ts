export type LocalReadStateResult = {
  ids: number[];
  is_read: 0 | 1;
  count: number;
};

function errorMessage(result: unknown, fallback: string): string {
  if (result && typeof result === "object" && typeof (result as { message?: unknown }).message === "string") {
    return (result as { message: string }).message;
  }
  return fallback;
}

/** Persist WebUI read intent in the local database only. */
export async function persistLocalReadState(
  ids: number | number[],
  isRead: boolean,
  signal?: AbortSignal,
): Promise<LocalReadStateResult> {
  const normalizedIds = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number))];
  if (normalizedIds.length === 0 || normalizedIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new Error("无效的邮件编号");
  }

  const readVal: 0 | 1 = isRead ? 1 : 0;
  const isBatch = normalizedIds.length > 1;
  const response = await fetch(
    isBatch ? "/api/emails/read" : `/api/emails/${normalizedIds[0]}/read`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-zymail-ui": "1" },
      body: JSON.stringify(isBatch
        ? { email_ids: normalizedIds, is_read: readVal }
        : { is_read: readVal }),
      signal,
    },
  );

  let result: unknown = null;
  try {
    result = await response.json();
  } catch {
    throw new Error("本地已读状态保存失败，请重试");
  }
  if (!response.ok || !result || typeof result !== "object" || (result as { success?: unknown }).success !== true) {
    throw new Error(errorMessage(result, "本地已读状态保存失败，请重试"));
  }

  return { ids: normalizedIds, is_read: readVal, count: normalizedIds.length };
}
