import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test } from "vitest";
import { RichEmailBody } from "./RichEmailBody";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

async function renderBody(htmlBody?: string, textBody = "纯文本正文") {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<RichEmailBody htmlBody={htmlBody} textBody={textBody} />);
    await Promise.resolve();
  });
}

test("renders sanitized rich markup and opens a same-origin image preview", async () => {
  await renderBody(`
    <script>window.bad = true</script>
    <p><strong>富媒体正文</strong></p>
    <table><tr><th>状态</th></tr><tr><td>已确认</td></tr></table>
    <img src="/api/emails/7/attachments/3/image" alt="方案图">
    <img src="https://tracker.invalid/pixel.gif" alt="外链图">
  `);

  expect(container?.querySelector(".rich-email-body strong")?.textContent).toBe("富媒体正文");
  expect(container?.querySelector(".rich-email-body table")).not.toBeNull();
  expect(container?.querySelector(".rich-email-body script")).toBeNull();
  expect(container?.querySelectorAll(".rich-email-body img[src]")).toHaveLength(1);

  await act(async () => {
    container?.querySelector<HTMLImageElement>(".rich-email-body img")?.click();
  });
  expect(document.querySelector('[role="dialog"][aria-label="邮件正文图片预览"]')).not.toBeNull();
});

test("falls back to plain text when no safe HTML remains", async () => {
  await renderBody("<script>window.bad = true</script>", "仅保留纯文本");

  expect(container?.querySelector(".rich-email-body--plain")?.textContent).toContain("仅保留纯文本");
  expect(container?.textContent).not.toContain("window.bad");
});

test("neutralizes links and blocks image lightbox when isSpam is true", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <RichEmailBody
        htmlBody={`
          <p>请点击 <a href="https://phishing.example/verify">验证链接</a></p>
          <img src="/api/emails/7/attachments/3/image" alt="方案图">
        `}
        isSpam
      />
    );
    await Promise.resolve();
  });

  expect(container?.querySelector(".rich-email-body--spam")).not.toBeNull();
  const link = container?.querySelector("a");
  expect(link?.getAttribute("href")).toBeNull();
  expect(link?.getAttribute("data-disabled-link")).toBe("https://phishing.example/verify");
  expect(link?.getAttribute("aria-disabled")).toBe("true");

  await act(async () => {
    container?.querySelector<HTMLImageElement>(".rich-email-body img")?.click();
  });
  expect(document.querySelector('[role="dialog"][aria-label="邮件正文图片预览"]')).toBeNull();
});

