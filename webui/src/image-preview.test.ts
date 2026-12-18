import { expect, test } from "vitest";
import { IMAGE_PREVIEW_MESSAGE_TYPE, parseImagePreviewMessage } from "./image-preview";

test("normalizes a same-origin iframe image preview request", () => {
  expect(parseImagePreviewMessage({
    type: IMAGE_PREVIEW_MESSAGE_TYPE,
    src: "/api/emails/7/attachments/2/image",
    alt: "架构图",
  }, "http://localhost:5173")).toEqual({
    src: "http://localhost:5173/api/emails/7/attachments/2/image",
    alt: "架构图",
  });
});

test("uses a readable fallback when the image has no alternative text", () => {
  expect(parseImagePreviewMessage({
    type: IMAGE_PREVIEW_MESSAGE_TYPE,
    src: "/api/images/7",
  }, "http://localhost:5173")).toEqual({
    src: "http://localhost:5173/api/images/7",
    alt: "邮件正文图片",
  });
});

test.each([
  { type: "other", src: "/api/image", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "https://evil.example/image.png", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "data:image/png;base64,AA==", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "blob:http://localhost:5173/id", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "javascript:alert(1)", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "/api/image", alt: 7 },
  null,
])("rejects an unsafe iframe image preview payload", (payload) => {
  expect(parseImagePreviewMessage(payload, "http://localhost:5173")).toBeNull();
});
