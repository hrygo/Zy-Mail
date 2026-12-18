# Email Image Lightbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a page-level, keyboard-accessible lightbox for successfully loaded HTML email body images without changing the original email layout or scroll position.

**Architecture:** Keep the untrusted email inside the existing sandboxed `srcDoc` iframe. A single layout-neutral iframe button sends a fixed `postMessage` payload; `MailDetail` verifies the current iframe source and same-origin HTTP(S) URL before opening a focused `ImageLightbox` React portal that owns fit, zoom, pan, close, and focus behavior.

**Tech Stack:** React 19, TypeScript, DOM `postMessage`, Pointer Events, React portal, Vitest/jsdom.

## Global Constraints

- Implement directly on `main` as requested.
- Preserve every pre-existing uncommitted file and edit, especially `webui/src/email-html.ts` and `webui/src/email-html.test.ts`; do not stage them in feature commits.
- Do not add `allow-same-origin` to the email iframe sandbox.
- Do not modify original email image dimensions, wrappers, layout, or scroll position.
- Only successfully loaded, non-tracking-pixel HTML body images get the preview entry.
- Keep manual zoom at 25-point steps within 50%–300%; fit-to-window may be below 50% for oversized images.
- Reject messages from any window other than the active body iframe and reject non-HTTP(S) or cross-origin image URLs.
- Do not add wheel zoom, pinch zoom, rotate, download, or editing.

---

### Task 1: Validate iframe preview messages

**Files:**
- Create: `webui/src/image-preview.ts`
- Create: `webui/src/image-preview.test.ts`

**Interfaces:**
- Produces: `IMAGE_PREVIEW_MESSAGE_TYPE = "zymail:image-preview"`.
- Produces: `ImagePreviewRequest { src: string; alt: string }`.
- Produces: `parseImagePreviewMessage(data: unknown, pageOrigin: string): ImagePreviewRequest | null`.
- The parser validates payload shape and URL only; `MailDetail` remains responsible for `event.source === iframe.contentWindow`.

- [x] **Step 1: Write failing parser tests**

```ts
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

test.each([
  { type: "other", src: "/api/image", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "https://evil.example/image.png", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "data:image/png;base64,AA==", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "javascript:alert(1)", alt: "x" },
  { type: IMAGE_PREVIEW_MESSAGE_TYPE, src: "", alt: "x" },
])("rejects an unsafe preview payload", (payload) => {
  expect(parseImagePreviewMessage(payload, "http://localhost:5173")).toBeNull();
});
```

- [x] **Step 2: Run the focused test and verify RED**

Run: `rtk npx vitest run --config webui/vitest.config.ts webui/src/image-preview.test.ts`

Expected: FAIL because `./image-preview` does not exist.

- [x] **Step 3: Implement the minimal validator**

```ts
export const IMAGE_PREVIEW_MESSAGE_TYPE = "zymail:image-preview";

export interface ImagePreviewRequest {
  src: string;
  alt: string;
}

export function parseImagePreviewMessage(data: unknown, pageOrigin: string): ImagePreviewRequest | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Record<string, unknown>;
  if (value.type !== IMAGE_PREVIEW_MESSAGE_TYPE || typeof value.src !== "string" || !value.src.trim()) return null;
  if (value.alt !== undefined && typeof value.alt !== "string") return null;
  try {
    const origin = new URL(pageOrigin).origin;
    const url = new URL(value.src, origin);
    if (url.origin !== origin || !/^https?:$/.test(url.protocol)) return null;
    return { src: url.href, alt: (value.alt || "邮件正文图片") as string };
  } catch {
    return null;
  }
}
```

- [x] **Step 4: Run the focused test and verify GREEN**

Run: `rtk npx vitest run --config webui/vitest.config.ts webui/src/image-preview.test.ts`

Expected: all parser tests PASS.

- [x] **Step 5: Commit only Task 1 files**

```bash
git add webui/src/image-preview.ts webui/src/image-preview.test.ts
git commit -m "feat(webui): validate email image preview messages"
```

---

### Task 2: Build the lightbox zoom and close behavior

**Files:**
- Create: `webui/src/components/ImageLightbox.tsx`
- Create: `webui/src/components/ImageLightbox.test.tsx`

**Interfaces:**
- Consumes: a parent-validated same-origin `src` string.
- Produces: `ImageLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void })`.
- State constants: `ZOOM_STEP = 0.25`, `MIN_MANUAL_SCALE = 0.5`, `MAX_SCALE = 3`.

- [x] **Step 1: Write failing open, zoom, fit, and close tests**

```tsx
test("renders a modal portal and keeps manual zoom within 50 to 300 percent", async () => {
  renderLightbox();
  fireImageLoad({ naturalWidth: 800, naturalHeight: 600 });
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(output("当前比例").textContent).toBe("100%");

  for (let index = 0; index < 12; index += 1) click(button("放大图片"));
  expect(output("当前比例").textContent).toBe("300%");
  expect(button("放大图片")).toBeDisabled();

  for (let index = 0; index < 12; index += 1) click(button("缩小图片"));
  expect(output("当前比例").textContent).toBe("50%");
  expect(button("缩小图片")).toBeDisabled();
});

test("closes from Escape, the close button, or the backdrop only", () => {
  const onClose = vi.fn();
  renderLightbox({ onClose });
  keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});
```

Define `renderLightbox`, `fireImageLoad`, `button`, and `output` in the test file using the existing `createRoot`/`act` pattern from `MailDetail.test.tsx`. Also assert that clicking the image or toolbar does not close, fit recomputes `min(1, availableWidth/naturalWidth, availableHeight/naturalHeight)`, a `resize` event recomputes fit mode while preserving manual zoom mode, opening focuses the close button, and closing restores the previously focused element.

- [x] **Step 2: Run the component test and verify RED**

Run: `rtk npx vitest run --config webui/vitest.config.ts webui/src/components/ImageLightbox.test.tsx`

Expected: FAIL because `ImageLightbox` does not exist.

- [x] **Step 3: Implement the portal, fit scale, toolbar, and focus lifecycle**

```tsx
export function ImageLightbox({ src, alt, onClose }: ImageLightboxProps) {
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [scale, setScale] = useState(1);
  const [manualZoom, setManualZoom] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  const fit = useCallback(() => {
    const availableWidth = Math.max(1, window.innerWidth - 64);
    const availableHeight = Math.max(1, window.innerHeight - 128);
    const next = naturalSize.width && naturalSize.height
      ? Math.min(1, availableWidth / naturalSize.width, availableHeight / naturalSize.height)
      : 1;
    setManualZoom(false);
    setScale(next);
  }, [naturalSize]);

  const zoom = (direction: -1 | 1) => {
    setManualZoom(true);
    setScale((current) => Math.min(MAX_SCALE, Math.max(MIN_MANUAL_SCALE, current + direction * ZOOM_STEP)));
  };

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="邮件正文图片预览" onMouseDown={backdropClose}>
      <img src={src} alt={alt || "邮件正文图片"} onLoad={handleLoad} />
      <div role="toolbar" aria-label="图片缩放工具栏">
        <button aria-label="缩小图片" onClick={() => zoom(-1)}>−</button>
        <output aria-label="当前比例">{Math.round(scale * 100)}%</output>
        <button aria-label="放大图片" onClick={() => zoom(1)}>＋</button>
        <button onClick={fit}>适应窗口</button>
        <button ref={closeRef} aria-label="关闭图片预览" onClick={onClose}>关闭</button>
      </div>
    </div>,
    document.body,
  );
}
```

Use inline styles consistent with the existing WebUI: fixed high-z-index backdrop, centered viewport, white translucent toolbar, visible focus ring, and disabled button styling. Give every icon button a Chinese `aria-label` and matching `title`. Add image error copy `图片无法加载` and disable zoom controls after `onError`.

- [x] **Step 4: Run the component test and verify GREEN**

Run: `rtk npx vitest run --config webui/vitest.config.ts webui/src/components/ImageLightbox.test.tsx`

Expected: open, zoom, fit, close, error, and focus tests PASS.

- [x] **Step 5: Commit only Task 2 files**

```bash
git add webui/src/components/ImageLightbox.tsx webui/src/components/ImageLightbox.test.tsx
git commit -m "feat(webui): add email image lightbox"
```

---

### Task 3: Add bounded pointer dragging

**Files:**
- Modify: `webui/src/components/ImageLightbox.tsx`
- Modify: `webui/src/components/ImageLightbox.test.tsx`

**Interfaces:**
- Extends `ImageLightbox` without changing its props.
- Internal `offset { x: number; y: number }` is clamped to the scaled image overflow relative to the image viewport.

- [x] **Step 1: Write failing drag tests**

```tsx
test("drags only when the scaled image exceeds the preview viewport", () => {
  renderLoadedLightbox({ naturalWidth: 1600, naturalHeight: 1200 });
  click(button("放大图片"));
  pointerDown(image(), { pointerId: 1, clientX: 300, clientY: 200 });
  pointerMove(image(), { pointerId: 1, clientX: 240, clientY: 150 });
  expect(image().style.transform).toContain("translate(-60px, -50px)");

  click(button("适应窗口"));
  expect(image().style.transform).toContain("translate(0px, 0px)");
});
```

Define `renderLoadedLightbox`, `pointerDown`, and `pointerMove` in the same test file by building on Task 2's real DOM helpers. Also assert pointer capture is released on pointer up, offsets cannot exceed overflow bounds, and the cursor changes between `grab` and `grabbing` only when panning is available.

- [x] **Step 2: Run the component test and verify RED**

Run: `rtk npx vitest run --config webui/vitest.config.ts webui/src/components/ImageLightbox.test.tsx`

Expected: the new test FAILS because pointer movement does not change offset.

- [x] **Step 3: Implement bounded Pointer Events pan**

Add `offset`, a pointer start ref, scaled overflow calculation, `setPointerCapture`, `releasePointerCapture`, and a `clampOffset()` helper. Reset offset in `fit()`, when `src` changes, and when the scaled dimensions no longer overflow. Render transform as `translate(${x}px, ${y}px) scale(${scale})` with `transformOrigin: "center"`.

- [x] **Step 4: Run the component test and verify GREEN**

Run: `rtk npx vitest run --config webui/vitest.config.ts webui/src/components/ImageLightbox.test.tsx`

Expected: all lightbox tests PASS.

- [x] **Step 5: Commit Task 3 changes**

```bash
git add webui/src/components/ImageLightbox.tsx webui/src/components/ImageLightbox.test.tsx
git commit -m "feat(webui): pan zoomed email images"
```

---

### Task 4: Connect sandboxed body images to the lightbox

**Files:**
- Modify: `webui/src/components/MailDetail.tsx`
- Modify: `webui/src/components/MailDetail.test.tsx`

**Interfaces:**
- Consumes: `IMAGE_PREVIEW_MESSAGE_TYPE`, `parseImagePreviewMessage`, and `ImageLightbox`.
- `MailDetail` owns `bodyIframeRef` and `previewImage: ImagePreviewRequest | null`.
- iframe payload is `{ type: "zymail:image-preview", src: img.currentSrc || img.src, alt: img.alt || "邮件正文图片" }`.

- [x] **Step 1: Write failing iframe and parent bridge tests**

```tsx
test("adds one layout-neutral preview launcher to the generated srcdoc", async () => {
  const srcdoc = await renderHtmlMailAndReadSrcDoc('<img src="/api/images/7" alt="架构图">');
  expect(srcdoc).toContain('id="zymail-image-preview-trigger"');
  expect(srcdoc).toContain('type: "zymail:image-preview"');
  expect(srcdoc).toContain("window.parent.postMessage");
  expect(srcdoc).not.toContain("wrapChild");
});

test("opens only for a same-origin message from the active body iframe", async () => {
  const iframe = await renderHtmlMail();
  dispatchMessage({
    source: iframe.contentWindow,
    data: { type: "zymail:image-preview", src: "/api/images/7", alt: "架构图" },
  });
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  closeLightbox();
  dispatchMessage({ source: window, data: { type: "zymail:image-preview", src: "/api/images/7", alt: "伪造" } });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
```

Define `renderHtmlMailAndReadSrcDoc`, `renderHtmlMail`, `dispatchMessage`, and `closeLightbox` in `MailDetail.test.tsx` using its existing fetch fixture, `createRoot`, `act`, and DOM queries. Also assert an external URL is rejected, tracking pixels and failed images never activate the entry, and changing `id` or leaving the body tab closes the portal.

- [x] **Step 2: Run the MailDetail test and verify RED**

Run: `rtk npx vitest run --config webui/vitest.config.ts webui/src/components/MailDetail.test.tsx`

Expected: the entry/bridge tests FAIL because no preview trigger, message listener, or lightbox exists.

- [x] **Step 3: Implement the iframe shared entry**

Inside the existing `srcDoc` script, create one `button#zymail-image-preview-trigger`, append it to `document.body`, and position it from the active image `getBoundingClientRect()` plus iframe scroll offsets. Bind each eligible image once using `data.previewBound`, `mouseenter`, `focus`, `click`, and `keydown`. Hide/reposition the shared button on image leave, scroll, resize, error replacement, and focus change. Use `type="button"`, visible text `放大查看`, and `aria-label="放大查看邮件正文图片"`.

- [x] **Step 4: Implement the verified parent bridge**

Add an iframe ref and `message` effect:

```tsx
useEffect(() => {
  const handlePreviewMessage = (event: MessageEvent) => {
    if (!bodyIframeRef.current || event.source !== bodyIframeRef.current.contentWindow) return;
    const request = parseImagePreviewMessage(event.data, window.location.origin);
    if (request) setPreviewImage(request);
  };
  window.addEventListener("message", handlePreviewMessage);
  return () => window.removeEventListener("message", handlePreviewMessage);
}, []);
```

Clear `previewImage` when `id` or `activeTab` changes. Render `<ImageLightbox {...previewImage} onClose={() => setPreviewImage(null)} />` outside the iframe content branch.

- [x] **Step 5: Run focused tests and verify GREEN**

Run: `rtk npx vitest run --config webui/vitest.config.ts webui/src/image-preview.test.ts webui/src/components/ImageLightbox.test.tsx webui/src/components/MailDetail.test.tsx`

Expected: all focused tests PASS, including the pre-existing safe-link regex and stale response tests.

- [x] **Step 6: Commit only feature files**

```bash
git add webui/src/components/MailDetail.tsx webui/src/components/MailDetail.test.tsx
git commit -m "feat(webui): open body images in lightbox"
```

---

### Task 5: Full verification and delivered-state check

**Files:**
- Modify production/test files only if verification exposes a regression; do not alter unrelated user changes.

**Interfaces:**
- No new interface. This task verifies the complete design contract.

- [x] **Step 1: Run all WebUI tests**

Run: `rtk npm run webui:test`

Expected: all Vitest suites PASS with no unhandled errors.

- [x] **Step 2: Build the production WebUI**

Run: `rtk npm run webui:build`

Expected: TypeScript and Vite build complete successfully.

- [x] **Step 3: Run repository integrity checks**

Run: `rtk git diff --check`

Expected: no whitespace errors.

- [x] **Step 4: Inspect scoped diff and preservation boundary**

Run: `rtk git status --short` and `rtk git diff -- webui/src/email-html.ts webui/src/email-html.test.ts`.

Expected: the pre-existing user edits remain present and unstaged; feature changes are limited to the design/plan, parser, lightbox, and `MailDetail` files.

- [x] **Step 5: Manually verify the rendered interaction if the local WebUI is available**

Open one HTML email with a real inline image. Confirm the entry appears on hover/focus, the portal covers the page, zoom buttons and drag work, Esc closes, and the original iframe image position and scroll offset do not change. If the service is unavailable, report this manual check as not run rather than claiming it passed.
