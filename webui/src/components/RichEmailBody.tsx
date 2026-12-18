import React, { useEffect, useRef, useState } from "react";
import { sanitizeEmailHtml } from "../email-html";
import { ImageLightbox } from "./ImageLightbox";

type ImagePreview = {
  src: string;
  alt: string;
};

function sameOriginImageUrl(value: string): string | null {
  if (!value.trim() || typeof window === "undefined") return null;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin || !/^https?:$/.test(url.protocol)) return null;
    return url.href;
  } catch {
    return null;
  }
}

export type RichEmailBodyProps = {
  htmlBody?: string;
  textBody?: string;
  isSpam?: boolean;
};

export function RichEmailBody({ htmlBody, textBody, isSpam }: RichEmailBodyProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [previewImage, setPreviewImage] = useState<ImagePreview | null>(null);
  const safeHtmlBody = htmlBody ? sanitizeEmailHtml(htmlBody, { isSpam }) : "";

  useEffect(() => {
    if (isSpam) {
      bodyRef.current?.querySelectorAll<HTMLAnchorElement>("a").forEach((link) => {
        link.removeAttribute("href");
        link.setAttribute("tabindex", "-1");
        link.setAttribute("role", "link");
        link.setAttribute("aria-disabled", "true");
        link.setAttribute("title", "垃圾邮件已禁用正文链接");
      });
      return;
    }
    bodyRef.current?.querySelectorAll<HTMLImageElement>("img").forEach((image) => {
      image.tabIndex = 0;
      image.setAttribute("role", "button");
      image.setAttribute("aria-label", image.alt.trim() || "放大查看邮件正文图片");
    });
  }, [safeHtmlBody, isSpam]);

  const openImage = (target: EventTarget | null) => {
    if (isSpam) return;
    if (!(target instanceof HTMLImageElement)) return;
    const src = sameOriginImageUrl(target.currentSrc || target.getAttribute("src") || "");
    if (!src) return;
    setPreviewImage({ src, alt: target.alt.trim() || "邮件正文图片" });
  };

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (isSpam) {
      const target = event.target as HTMLElement | null;
      const interactive = target?.closest?.("a, button, input, select, textarea, img, [role='button'], [role='link']");
      if (interactive) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (!(event.target instanceof HTMLImageElement)) return;
    event.preventDefault();
    event.stopPropagation();
    openImage(event.target);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isSpam) {
      const target = event.target as HTMLElement | null;
      const interactive = target?.closest?.("a, button, input, select, textarea, img, [role='button'], [role='link']");
      if (interactive && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (!(event.target instanceof HTMLImageElement) || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    openImage(event.target);
  };

  return (
    <>
      {safeHtmlBody ? (
        <div
          ref={bodyRef}
          className={`rich-email-body ${isSpam ? "rich-email-body--spam" : ""}`}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          dangerouslySetInnerHTML={{ __html: safeHtmlBody }}
        />
      ) : (
        <div className={`rich-email-body rich-email-body--plain ${isSpam ? "rich-email-body--spam" : ""}`}>
          {textBody || "(无正文内容)"}
        </div>
      )}
      {!isSpam && previewImage && (
        <ImageLightbox
          key={previewImage.src}
          src={previewImage.src}
          alt={previewImage.alt}
          onClose={() => setPreviewImage(null)}
        />
      )}
    </>
  );
}
