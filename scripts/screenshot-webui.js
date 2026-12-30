#!/usr/bin/env node
/**
 * scripts/screenshot-webui.js
 * 截取 WebUI 主要功能界面，供产品说明书（docs/product_guide.html / PDF）引用。
 *
 * 只做只读浏览与截图：不点发送、不改本地已读状态。唯一副作用是「写邮件」页会创建
 * 一个空的本地 compose session（草稿会话），可用 CLI 清理。
 *
 * 用法：
 *   node scripts/screenshot-webui.js [--base http://127.0.0.1:12345] [--out docs/images]
 *                                    [--width 1440] [--height 900] [--scale 2] [--only a,b]
 */
import { chromium } from "playwright-core";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    base: "http://127.0.0.1:12345",
    out: resolve(PROJECT_ROOT, "docs/images"),
    width: 1440,
    height: 900,
    scale: 2,
    only: null,
    // 会话截图默认取第 4 封：前几封常是表格型 HTML，正文会渲染成窄条，不适合入册。
    threadRow: 4,
    sheet: null,
    sheetWidth: 1600,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--base") opts.base = next();
    else if (arg === "--out") opts.out = resolve(process.cwd(), next());
    else if (arg === "--width") opts.width = Number(next());
    else if (arg === "--height") opts.height = Number(next());
    else if (arg === "--scale") opts.scale = Number(next());
    else if (arg === "--only") opts.only = new Set(next().split(",").map((s) => s.trim()).filter(Boolean));
    else if (arg === "--thread-row") opts.threadRow = Number(next());
    else if (arg === "--sheet") opts.sheet = resolve(process.cwd(), next());
    else if (arg === "--sheet-width") opts.sheetWidth = Number(next());
    else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
mkdirSync(opts.out, { recursive: true });

const captured = [];

async function shot(page, name) {
  if (opts.only && !opts.only.has(name)) return;
  const file = resolve(opts.out, `webui-${name}.png`);
  await page.screenshot({ path: file });
  captured.push(file);
  console.log(`  ✓ webui-${name}.png`);
}

async function shotElement(locator, name) {
  if (opts.only && !opts.only.has(name)) return;
  const file = resolve(opts.out, `webui-${name}.png`);
  await locator.screenshot({ path: file });
  captured.push(file);
  console.log(`  ✓ webui-${name}.png`);
}

async function settle(page, ms = 900) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(ms);
}

async function navTo(page, label) {
  await page.getByRole("button", { name: label, exact: true }).first().click();
  await settle(page);
}

async function clickIfPresent(page, locator) {
  if (await locator.count()) {
    await locator.first().click();
    return true;
  }
  return false;
}

/** 列表模式是 sr-only 单选按钮（radiogroup），普通 click 会被可见性检查拦住，用 check。 */
async function setListMode(page, mode) {
  await page.locator(`input[name="mailbox-list-mode"][value="${mode}"]`).check({ force: true });
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    deviceScaleFactor: opts.scale,
    locale: "zh-CN",
  });
  const page = await context.newPage();

  // 打开「写邮件」会创建一个本地 compose session；记下它，截图后放弃，避免留下空草稿
  const createdCompose = [];
  page.on("response", (response) => {
    if (response.request().method() !== "POST") return;
    let pathname = "";
    try {
      pathname = new URL(response.url()).pathname;
    } catch {
      return;
    }
    if (!pathname.endsWith("/api/compose-sessions")) return;
    response.json().then((body) => {
      const session = body?.data ?? body;
      if (session?.compose_id) createdCompose.push(session.compose_id);
    }).catch(() => {});
  });

  const discardCreatedComposeSessions = async () => {
    if (createdCompose.length === 0) return;
    // 走界面上的「放弃」，请求头与幂等 ID 由应用自己补齐
    const discarded = await clickIfPresent(page, page.getByRole("button", { name: "放弃", exact: true }));
    await settle(page, 1200);
    console.log(`  · 截图期间创建了 ${createdCompose.length} 个临时草稿会话，放弃按钮：${discarded ? "已点击" : "未找到"}`);
    createdCompose.length = 0;
  };

  console.log(`打开 ${opts.base}`);
  await page.goto(opts.base, { waitUntil: "networkidle", timeout: 30000 });
  await settle(page, 1500);

  // 1. 上手指南 5 步：只截弹窗卡片本身（局部裁剪），不带底下的工作台
  const guideCard = page.locator(".onboarding-card");
  await guideCard.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
  if (await guideCard.count()) {
    // 必须限定在弹窗内查找：主界面也有 role=tab，force 点击会点到遮罩而关掉弹窗
    const stepTabs = guideCard.first().getByRole("tab");
    for (let i = 0; i < 5; i++) {
      if (await stepTabs.count() > i) {
        await stepTabs.nth(i).click();
        await settle(page, 600);
      }
      await shotElement(guideCard.first(), `guide-${i + 1}`);
    }
    await clickIfPresent(page, page.locator(".onboarding-close-btn"));
    await guideCard.waitFor({ state: "detached", timeout: 5000 }).catch(async () => {
      await page.keyboard.press("Escape");
    });
    await settle(page, 800);
  } else {
    console.log("  · 未出现上手指南；可点右上角「指南」重看后再截图");
  }

  // 2. 今日聚焦
  await navTo(page, "今日");
  await shot(page, "today");

  // 3. 收件箱（会话列表）
  await navTo(page, "收件箱");
  await setListMode(page, "thread");
  await settle(page, 1000);
  await shot(page, "inbox");

  // 3a. P0 筛选（优先级规则生效后的视角）；筛选控件是隐藏 select，用 selectOption 驱动最稳
  const levelFilter = page.locator(".mailbox-level-filter select");
  await levelFilter.selectOption("P0", { force: true });
  await settle(page, 1200);
  await shot(page, "inbox-p0");
  await levelFilter.selectOption("all", { force: true });
  await settle(page, 1000);

  // 3b. 逐封模式（同一列表的单封视角）
  await setListMode(page, "mail");
  await settle(page, 900);
  await shot(page, "inbox-single");
  await setListMode(page, "thread");
  await settle(page, 900);

  // 4. 会话工作区（只读打开，不改本地已读状态）
  // 会话模式是 .thread-row，逐封模式是 .mail-row，两种都兜住
  await page.locator(".thread-row, .mail-row").nth(Math.max(0, opts.threadRow - 1)).click();
  await settle(page, 1400);
  await shot(page, "thread");

  // 5. 写邮件
  await clickIfPresent(page, page.getByRole("button", { name: "写邮件", exact: true }));
  await settle(page, 1600);
  await shot(page, "compose");
  await discardCreatedComposeSessions();

  // 6. 发件箱 / 草稿箱
  await navTo(page, "发件箱");
  await setListMode(page, "thread");
  await settle(page, 900);
  await shot(page, "sent");
  await navTo(page, "草稿箱");
  await clickIfPresent(page, page.getByRole("button", { name: "全部", exact: true }));
  await settle(page, 900);
  await shot(page, "drafts");

  // 7. 知识 / 行动项 / 偏好设置（账户与同步 / 规则与保护）
  await navTo(page, "知识");
  await shot(page, "knowledge");
  await navTo(page, "行动项");
  await shot(page, "actions");
  await page.locator('[data-testid="sidebar-settings-trigger"]').first().click();
  await page.locator('[data-testid="settings-page"]').waitFor({ state: "visible", timeout: 10000 });
  await page.locator('[data-testid="settings-tab-account"]').click();
  await settle(page, 900);
  await shot(page, "jobs");
  await page.locator('[data-testid="settings-tab-rules"]').click();
  await settle(page, 900);
  await shot(page, "priority-rules");

  // 8. 全局搜索（放最后，避免输入的关键词残留在顶栏里带进其他截图）
  await navTo(page, "收件箱");
  const searchInput = page.getByPlaceholder("搜索主题、发件人、正文或附件…").first();
  if (await searchInput.count()) {
    await searchInput.click();
    await searchInput.fill("通知");
    await searchInput.press("Enter");
    await settle(page, 1800);
    await shot(page, "search");
    await searchInput.fill("");
    await page.keyboard.press("Escape");
  } else {
    console.log("  · 未找到搜索输入框，跳过 search 截图");
  }

  await browser.close();
  console.log(`\n完成 ${captured.length} 张截图 → ${relative(process.cwd(), opts.out)}`);
}

// ── 拼图模式：把已截好的 PNG 纵向拼成一张长图说明书 ──
// 只保留一张全局图；重点是「上手指南」子页与相对 1.6.0 的新增能力。
const SHEET_GROUPS = [
  {
    title: "全局概览",
    note: "顶部状态栏（总览计数 / 同步状态 / 日志 / 指南）+ 左侧一级导航 + 会话列表 + 右侧阅读区。服务只监听 127.0.0.1，数据落本机 SQLite。",
    width: "full",
    items: [
      { file: "webui-inbox.png", title: "工作台全貌", desc: "收件箱会话视图：一行一个会话，按线程聚合收信与发信。" },
    ],
  },
  {
    title: "上手指南 · 5 步",
    note: "首次启动自动弹出，之后点右上角「指南」可随时重看。下面按 5 个子页逐屏截取。",
    width: "full",
    items: [
      { file: "webui-guide-1.png", title: "01 早晨开工", desc: "告别信息轰炸，只看今日必办：三区准入（今天要做 / 新进展 / 持续跟踪）。" },
      { file: "webui-guide-2.png", title: "02 长线跟进", desc: "在等对方答复的项目由雷达替你盯着，有动态才提醒。" },
      { file: "webui-guide-3.png", title: "03 长信速读", desc: "盖楼几十层的讨论交给 AI 提炼，像聊天一样读。" },
      { file: "webui-guide-4.png", title: "04 从容回复", desc: "带齐背景上文，先看预览再发出。" },
      { file: "webui-guide-5.png", title: "05 安心保障", desc: "商业秘密不出本机，不搞乱手机邮箱。" },
    ],
  },
  {
    title: "相对 1.6.0 的新增能力",
    note: "收件箱、发件箱、会话阅读等常规界面从略；这里只列 1.7.0 之后新出现或重做的界面。",
    width: 1200,
    items: [
      { file: "webui-today.png", title: "今日聚焦工作台", desc: "Today-first 首页：只纳入今天必须决策或处理的事项，工作卡与待办分开计数。" },
      { file: "webui-search.png", title: "全局搜索", desc: "顶部常驻入口，跨收件箱与发件箱检索主题、发件人、正文和附件，支持筛选、分页与结果详情。" },
      { file: "webui-compose.png", title: "写邮件", desc: "独立的人类撰写通道：实时自动保存、版本冲突保护、附件本地暂存，发送后回读核验。" },
      { file: "webui-drafts.png", title: "草稿箱", desc: "待确认 / 草稿 / 已发送三态分开，Agent 代笔的草稿在这里审核放行。" },
      { file: "webui-priority-rules.png", title: "规则与保护 · 优先级规则", desc: "位于「偏好设置 → 规则与保护」：发件人与关键词规则按序命中、第一条生效，revision 乐观锁避免并发覆盖。" },
      { file: "webui-knowledge.png", title: "知识", desc: "日报在本地沉淀的可复用结论，每条都能回到原邮件核对出处。" },
      { file: "webui-actions.png", title: "行动项", desc: "从邮件里提取的待办，只能从 pending 确认完成，不做整卡模糊完成。" },
      { file: "webui-jobs.png", title: "账户与同步", desc: "位于「偏好设置 → 账户与同步」：后台同步任务的进度、耗时、执行状态与最近同步日志。" },
    ],
  },
];

function esc(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function buildSheet() {
  const groups = SHEET_GROUPS.map((group) => ({
    ...group,
    items: group.items
      .map((item) => ({ ...item, path: resolve(opts.out, item.file) }))
      .filter((item) => {
        if (!existsSync(item.path)) {
          console.warn(`  · 缺少 ${item.file}，已跳过`);
          return false;
        }
        return true;
      }),
  })).filter((group) => group.items.length > 0);
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  if (total === 0) throw new Error(`${opts.out} 下没有可拼接的 webui-*.png`);

  const pad = 40;
  const contentWidth = opts.sheetWidth - pad * 2;
  const today = new Date().toLocaleDateString("zh-CN");
  let index = 0;
  const sections = groups.map((group) => {
    const body = group.items.map((item) => {
      index += 1;
      const width = group.width === "full" ? contentWidth : Number(group.width) || contentWidth;
      return `
  <section class="item">
    <div class="cap">
      <span class="idx">${String(index).padStart(2, "0")} / ${String(total).padStart(2, "0")}</span>
      <span class="name">${esc(item.title)}</span>
    </div>
    <div class="desc">${esc(item.desc)}</div>
    <img src="file://${item.path}" alt="${esc(item.title)}" style="width: ${width}px" />
  </section>`;
    }).join("\n");
    return `
  <div class="group">
    <h2>${esc(group.title)}</h2>
    ${group.note ? `<p class="group-note">${esc(group.note)}</p>` : ""}
  </div>
${body}`;
  }).join("\n");

  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><style>
  * { box-sizing: border-box; }
  body { margin: 0; width: ${opts.sheetWidth}px; background: #ffffff; color: #0f172a;
         font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; }
  .head { padding: ${pad}px ${pad}px 28px; }
  .brand { display: inline-block; font-size: 13px; font-weight: 700; color: #2563eb; letter-spacing: .5px;
           background: #eff6ff; border-radius: 999px; padding: 5px 12px; }
  h1 { font-size: 36px; margin: 18px 0 6px; letter-spacing: -0.5px; }
  .sub { font-size: 16px; color: #64748b; }
  .meta { margin-top: 18px; font-size: 13px; color: #94a3b8; line-height: 1.7;
          border-left: 3px solid #e2e8f0; padding-left: 12px; }
  .group { padding: 30px ${pad}px 0; }
  .group h2 { font-size: 24px; margin: 0 0 8px; padding-bottom: 10px; border-bottom: 2px solid #2563eb; }
  .group-note { margin: 0; font-size: 13px; color: #64748b; line-height: 1.7; }
  .item { padding: 24px ${pad}px; }
  .cap { display: flex; align-items: baseline; gap: 10px; }
  .idx { font-size: 12px; font-weight: 700; color: #2563eb; background: #eff6ff; border-radius: 6px; padding: 3px 8px; }
  .name { font-size: 20px; font-weight: 600; }
  .desc { margin: 10px 0 16px; font-size: 14px; color: #64748b; line-height: 1.6; }
  img { display: block; border: 1px solid #e2e8f0; border-radius: 10px; }
  .foot { padding: 24px ${pad}px ${pad}px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; }
</style></head>
<body>
  <header class="head">
    <span class="brand">ZyMail · 本地邮件中心</span>
    <h1>功能界面说明书</h1>
    <div class="sub">v1.15.4 · 相对 1.6.0 的新增能力</div>
    <div class="meta">
      1 张全局概览 + 上手指南 5 个子页 + ${total - 6} 项新增能力，共 ${total} 张。截图取自本机 WebUI（http://127.0.0.1）。<br />
      服务只监听回路地址；邮件数据保存在本机 SQLite，不经过任何第三方服务。
    </div>
  </header>
${sections}
  <div class="foot">Zy-Mail v1.15.4 · 生成日期 ${esc(today)} · 由 scripts/screenshot-webui.js 生成</div>
</body></html>`;

  // 必须落成同目录下的 file:// 页面，否则 about:blank 源加载不了本机图片
  const htmlPath = resolve(opts.out, ".sheet.tmp.html");
  writeFileSync(htmlPath, html, "utf-8");

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: opts.sheetWidth, height: 1200 } });
  await page.goto(`file://${htmlPath}`, { waitUntil: "load" });
  await page.waitForFunction(() => Array.from(document.images).every((img) => img.complete), null, { timeout: 60000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: opts.sheet, fullPage: true });
  const { width, height } = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }));
  await browser.close();
  rmSync(htmlPath, { force: true });
  console.log(`拼图完成：${relative(process.cwd(), opts.sheet)}（${width}×${height}，${total} 张）`);
}

(async () => {
  if (opts.sheet) await buildSheet();
  else await run();
})().catch((err) => {
  console.error("执行失败：", err);
  process.exit(1);
});
