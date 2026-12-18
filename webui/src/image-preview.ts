export const IMAGE_PREVIEW_MESSAGE_TYPE = "zymail:image-preview";
export const IMAGE_PREVIEW_RESTORE_FOCUS_MESSAGE_TYPE = "zymail:image-preview-restore-focus";

export interface ImagePreviewRequest {
  src: string;
  alt: string;
}

export function parseImagePreviewMessage(data: unknown, pageOrigin: string): ImagePreviewRequest | null {
  if (!data || typeof data !== "object") return null;

  const value = data as Record<string, unknown>;
  if (
    value.type !== IMAGE_PREVIEW_MESSAGE_TYPE
    || typeof value.src !== "string"
    || !value.src.trim()
    || (value.alt !== undefined && typeof value.alt !== "string")
  ) {
    return null;
  }

  try {
    const origin = new URL(pageOrigin).origin;
    const imageUrl = new URL(value.src, origin);
    if (imageUrl.origin !== origin || !/^https?:$/.test(imageUrl.protocol)) return null;

    return {
      src: imageUrl.href,
      alt: typeof value.alt === "string" && value.alt.trim() ? value.alt : "邮件正文图片",
    };
  } catch {
    return null;
  }
}
