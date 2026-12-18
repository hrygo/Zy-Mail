import { act } from "react";
import { createRoot } from "react-dom/client";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { ComposeMailView, type ComposeMailApi } from "./ComposeMailView";
import type { EmailTemplateRenderInput, HumanComposeSession } from "../workspace/types";

// Real packaged profiles + renderer + both HTML sanitizers. Persistence is an
// explicit in-memory fixture; send is never exercised by this UI integration.
let runtime: string;
let store: any;
let renderTemplate: (input: any) => any;
let sanitizeServerHtml: (html: string) => string;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let persisted: HumanComposeSession;
let api: ComposeMailApi;
let guard: (() => Promise<boolean>) | null;
const originalStorage = Object.getOwnPropertyDescriptor(window, "localStorage");

beforeAll(async () => {
  runtime = mkdtempSync(join(tmpdir(), "zymail-template-ui-"));
  // Runtime imports are deliberately dynamic: paths must see the isolated home.
  vi.stubEnv("ZYMAIL_HOME", join(runtime, "app"));
  vi.stubEnv("XDG_DATA_HOME", join(runtime, "data"));
  const profile = await import("../../../src/services/email-template-profile.js");
  const renderer = await import("../../../src/services/email-template-render.js");
  const sanitizer = await import("../../../src/services/human-compose-html.js");
  const signature = join(runtime, "signature.html");
  writeFileSync(signature, "<p>Template QA Signature</p>");
  store = profile.createEmailTemplateStore({
    builtinRoot: resolve(process.cwd(), "templates/email"),
    userRoot: join(runtime, "user-templates"),
    signaturePath: signature,
  });
  renderTemplate = renderer.renderEmailTemplate;
  sanitizeServerHtml = sanitizer.sanitizeHumanComposeHtml;
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(runtime, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", { configurable: true, value: {
    get length() { return values.size; },
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
    key: (index: number) => [...values.keys()][index] ?? null,
  } });
  persisted = {
    schema_version: 1, compose_id: "hc_template_fixture", version: 1, status: "editing",
    from: { name: "Test Author", email: "author@example.test" },
    to: ["reader@example.test"], cc: ["copy@example.test"], bcc: [], subject: "保持原主题",
    html_body: "<p>保留原始正文</p>", text_body: "保留原始正文", content_hash: "fixture-v1",
    intent: { mode: "new", reply_scope: "sender", source: null }, attachments: [],
    active_send_id: null, last_send_id: null, sent_api_mid: null, sent_rfc_message_id: null,
    last_error_code: null, last_error_at: null, created_at: "2026-11-21T00:00:00Z",
    updated_at: "2026-11-21T00:00:00Z", sent_at: null, discarded_at: null,
  };
  api = {
    humanComposeSession: vi.fn(async () => persisted),
    humanComposeSessions: vi.fn(async () => ({ schema_version: 1, items: [persisted], total: 1, next: null })),
    createHumanCompose: vi.fn(async () => persisted),
    updateHumanCompose: vi.fn(async (_id, input) => {
      expect(input.expected_version).toBe(persisted.version);
      const html = sanitizeServerHtml(input.html_body ?? persisted.html_body);
      const fragment = document.createElement("div");
      fragment.innerHTML = html;
      persisted = { ...persisted, ...input, html_body: html, text_body: fragment.textContent || "", version: persisted.version + 1 };
      return persisted;
    }),
    contacts: vi.fn(async () => ({ schema_version: 1, query: "", candidates: [], total: 0, request_id: "fixture" })),
    uploadHumanComposeAttachment: vi.fn(), removeHumanComposeAttachment: vi.fn(),
    sendHumanCompose: vi.fn(), humanComposeSend: vi.fn(), verifyHumanComposeSend: vi.fn(), discardHumanCompose: vi.fn(),
    emailTemplates: vi.fn(async () => ({ schema_version: 1, templates: store.list(), capabilities: {
      dynamic_html: false, interactive_controls: false, clickable_links: true, reason: "static",
    } })),
    renderEmailTemplate: vi.fn(async (input: EmailTemplateRenderInput) => {
      const rendered = renderTemplate({ profile: store.load(input.template_id), source: input.source, format: input.source_format });
      return { schema_version: 1, template_id: input.template_id, ...rendered, warnings: [] };
    }),
  } as ComposeMailApi;
  guard = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (originalStorage) Object.defineProperty(window, "localStorage", originalStorage);
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => root.render(<ComposeMailView api={api} composeId={persisted.compose_id} undoBufferMs={0}
    onNavigationGuardChange={(next) => { guard = next; }} />));
}

async function click(label: string) {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
    .find((item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

test.each(["", '<div data-mail-block="signature"><p>Old signature</p></div>'])(
  "the saved signature reaches the focused editor without replacing its typed body (%s)",
  async (oldSignature) => {
    vi.mocked(api.updateHumanCompose).mockImplementation(async (_id, input) => {
      const body = input.html_body ?? "";
      return {
        ...persisted,
        html_body: body.slice(0, body.length - oldSignature.length)
          + '<div data-mail-block="signature"><p>Saved device signature</p></div>',
        text_body: "Edited body\nSaved device signature",
        version: persisted.version + 1,
      };
    });
    await mount();
    const editor = container.querySelector<HTMLDivElement>(".compose-editor")!;
    await act(() => {
      editor.focus();
      editor.innerHTML = "<p>Edited body</p>" + oldSignature;
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const editedParagraph = editor.firstElementChild;
    await act(async () => { expect(await guard!()).toBe(true); });
    expect(document.activeElement).toBe(editor);
    expect(editor.firstElementChild).toBe(editedParagraph);
    expect(editor.querySelector('[data-mail-block="signature"]')?.textContent).toBe("Saved device signature");
  },
);

const formats = [
  { format: "markdown", filename: "minutes.md", source: "## 核验标题\n\n- 核验事项\n\n| 项目 | 状态 |\n| --- | --- |\n| 导入链路 | 已验证 |" },
  { format: "html", filename: "minutes.html", source: '<!doctype html><html><body><h2>核验标题</h2><ul><li>核验事项</li></ul><table><tr><td>导入链路</td><td>已验证</td></tr></table><script>alert(1)</script></body></html>' },
  { format: "text", filename: "minutes.txt", source: "核验标题\n核验事项\n导入链路已验证" },
] as const;
const cases = ["bank-office", "bank-notice", "bank-minutes", "professional-formal"]
  .flatMap((templateId) => formats.map((source) => ({ templateId, ...source })));

test.each(cases)("$templateId / $format previews real template output, explicitly applies, saves and reopens", async ({ templateId, format, filename, source }) => {
  await mount();
  await click("办公邮件模板");
  await act(() => container.querySelector<HTMLButtonElement>(`[data-template-id="${templateId}"]`)!.click());
  const input = container.querySelector<HTMLInputElement>('input[type="file"][accept*=".md"]')!;
  expect(input.accept).toContain(".html");
  const file = new File([source], filename, { type: format === "html" ? "text/html" : "text/plain" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await file.arrayBuffer(); });
  await act(async () => { await Promise.resolve(); });
  const frame = container.querySelector<HTMLIFrameElement>('iframe[title="邮件版式预览"]');
  expect(frame).not.toBeNull();
  expect(frame?.getAttribute("sandbox")).toBe("");
  expect(frame?.srcdoc).toContain("核验标题");
  expect(frame?.srcdoc).toContain("核验事项");
  expect(frame?.srcdoc).not.toMatch(/<script|javascript:|onerror=/i);
  expect(container.querySelector(".compose-editor")?.textContent).toBe("保留原始正文");
  expect(api.updateHumanCompose).not.toHaveBeenCalled();

  await click("应用到正文");
  const editor = container.querySelector<HTMLDivElement>(".compose-editor")!;
  expect(editor.textContent).toContain("核验标题");
  expect(editor.textContent).toContain("Template QA Signature");
  if (format !== "text") {
    expect(editor.querySelector("h2")).not.toBeNull();
    expect(editor.querySelector("li")?.textContent).toContain("核验事项");
    expect(Array.from(editor.querySelectorAll("td")).some((cell) => cell.textContent === "导入链路")).toBe(true);
  }
  expect(editor.innerHTML).not.toMatch(/var\(|<script|<form|onerror=|javascript:/i);
  expect(editor.querySelectorAll('[data-mail-block="signature"]')).toHaveLength(1);
  await act(async () => { expect(await guard!()).toBe(true); });
  expect(api.updateHumanCompose).toHaveBeenCalled();
  expect(persisted.to).toEqual(["reader@example.test"]);
  expect(persisted.cc).toEqual(["copy@example.test"]);
  expect(persisted.subject).toBe("保持原主题");
  expect(persisted.attachments).toEqual([]);
  expect(persisted.html_body).toContain("核验事项");
  expect(api.sendHumanCompose).not.toHaveBeenCalled();

  await act(() => root.unmount());
  root = createRoot(container);
  await mount();
  expect(container.querySelector(".compose-editor")?.textContent).toContain("核验事项");
  expect(container.querySelectorAll('.compose-editor [data-mail-block="signature"]')).toHaveLength(1);
});

test("current rich-text HTML has a separate real preview and cancelling leaves the original body intact", async () => {
  await mount();
  await click("办公邮件模板");
  await click("预览当前正文");
  expect(container.querySelector<HTMLIFrameElement>('iframe[title="邮件版式预览"]')?.srcdoc).toContain("保留原始正文");
  expect(api.renderEmailTemplate).toHaveBeenCalledWith(expect.objectContaining({ source_format: "html", source: "<p>保留原始正文</p>" }), expect.any(AbortSignal));
  await click("取消预览");
  expect(container.querySelector(".compose-editor")?.innerHTML).toBe("<p>保留原始正文</p>");
  expect(api.updateHumanCompose).not.toHaveBeenCalled();
});
