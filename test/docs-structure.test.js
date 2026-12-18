import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");
const docsDir = resolve(root, "docs");
const specsDir = resolve(docsDir, "specs");

// 与 docs/README.md「发布集：路径冻结」一节一致。这些路径被 package.json files、
// build-release.js 用户包清单、build-docs.js、门禁测试与仓库外 release SOP skill 硬编码引用。
const PUBLISHED_DOCS = [
  "INSTALL.md",
  "QUICK_START.md",
  "UPGRADE.md",
  "RELEASE_NOTES.md",
  "USER_GUIDE.md",
  "PRODUCT_GUIDE.md",
  "ARCHITECTURE.md",
  "DEVELOPMENT.md",
  "MAIL_ACTION_LIFECYCLE.md",
  "product_guide.html",
  "quick-start.svg",
  "quick-start-4k.png",
];

// 本机生成、不入库的根级文件
const GENERATED_ROOT_FILES = [/\.pdf$/];

const STATUS_VALUES = new Set([
  "draft",
  "approved",
  "implemented",
  "implemented-pending-observation",
  "superseded",
  "reference",
  "tracking",
]);

const specFiles = [
  ...readdirSync(specsDir).filter((name) => name.endsWith(".md") && name !== "INDEX.md").map((n) => `specs/${n}`),
  ...readdirSync(resolve(specsDir, "design")).filter((n) => n.endsWith(".md")).map((n) => `specs/design/${n}`),
];

function frontmatterOf(name) {
  const text = readFileSync(resolve(root, "docs", name), "utf8");
  assert.ok(text.startsWith("---\n"), `docs/specs/${name} 缺少 frontmatter（须以 --- 开头）`);
  const end = text.indexOf("\n---", 3);
  assert.ok(end > 0, `docs/specs/${name} 的 frontmatter 未闭合`);
  const fields = new Map();
  for (const line of text.slice(4, end).split("\n")) {
    const match = line.match(/^([a-z_]+):\s*(.*)$/);
    if (match) fields.set(match[1], match[2].trim().replace(/^"(.*)"$/, "$1"));
  }
  return fields;
}

test("发布集文档留在 docs/ 根（路径冻结）", () => {
  for (const name of PUBLISHED_DOCS) {
    assert.ok(existsSync(resolve(docsDir, name)), `发布集文档缺失：docs/${name}`);
  }
  // 发布集之外，docs/ 根只允许规范入口与本机生成物。
  const rootFiles = readdirSync(docsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => !PUBLISHED_DOCS.includes(name))
    .filter((name) => name !== "README.md" && !GENERATED_ROOT_FILES.some((re) => re.test(name)));
  assert.deepEqual(
    rootFiles,
    [],
    `docs/ 根出现未登记的文件，请先按 docs/README.md 确认归属：${rootFiles.join(", ")}`,
  );
});

test("docs/README.md 记录归属规范与冻结原因", () => {
  const readme = read("docs/README.md");
  assert.match(readme, /docs\/README\.md|文档目录规范/);
  // 归属表必须覆盖实际存在的归属类别
  for (const entry of ["docs/specs/", "docs/plans/", "docs/dist/", "docs/images/"]) {
    assert.ok(readme.includes(entry), `docs/README.md 归属表缺少 ${entry}`);
  }
  // 冻结清单里点名的每个发布集文档都要在规范中有对应说明
  for (const name of PUBLISHED_DOCS.filter((n) => n.endsWith(".md"))) {
    assert.ok(readme.includes(name), `docs/README.md 未说明 ${name} 的归属`);
  }
});

test("docs/specs 每份规格都有完整 frontmatter", () => {
  for (const name of specFiles) {
    const fields = frontmatterOf(name);
    assert.ok(fields.get("title"), `docs/specs/${name} frontmatter 缺 title`);
    assert.match(fields.get("date") ?? "", /^\d{4}-\d{2}-\d{2}$/, `docs/specs/${name} 的 date 须为 YYYY-MM-DD`);
    const status = fields.get("status");
    assert.ok(STATUS_VALUES.has(status), `docs/specs/${name} 的 status 非法：${status}`);
  }
});

test("生成物由 .gitignore 排除，不入库", () => {
  const gitignore = read(".gitignore");
  assert.match(gitignore, /^dist\/$/m);
  assert.match(gitignore, /^\*\.pdf$/m);
  assert.match(gitignore, /^docs\/images\/$/m);
});

test("文档全部归入规范目录，无 superpowers 残留", () => {
  assert.equal(existsSync(resolve(root, "docs/superpowers")), false, "docs/superpowers/ 应已按规范解散并归入 plans/specs/reports");
  for (const dir of ["specs", "plans", "reports"]) {
    assert.ok(existsSync(resolve(docsDir, dir)), `docs/${dir}/ 应存在`);
    assert.ok(readdirSync(resolve(docsDir, dir)).length > 0, `docs/${dir}/ 不应为空`);
  }
  assert.ok(existsSync(resolve(docsDir, "reports/evidence")), "docs/reports/evidence/ 应存在");

  // 任何入库文档都不得再把 docs/superpowers/ 当作现行路径引用。
  // 豁免 docs/README.md——它记录该目录的迁移历史；`.superpowers/`（评测运行数据）是另一回事，不在此检查范围。
  const offenders = [];
  for (const path of readdirSync(docsDir, { recursive: true })) {
    if (!String(path).endsWith(".md")) continue;
    const rel = String(path);
    if (rel === "README.md") continue;
    if (readFileSync(resolve(docsDir, rel), "utf8").includes("docs/superpowers/")) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `以下文档仍把 docs/superpowers/ 当作现行路径：${offenders.join(", ")}`);
});

test("docs/ 文档的相对链接全部可解析", () => {
  // 剥离围栏代码块与行内代码后再判定：规范正文里的示例链接不算真实引用。
  const broken = [];
  for (const path of readdirSync(docsDir, { recursive: true })) {
    if (!String(path).endsWith(".md")) continue;
    const full = resolve(docsDir, String(path));
    const text = readFileSync(full, "utf8")
      .replace(/^```[\s\S]*?^```/gm, "")
      .replace(/`[^`\n]*`/g, "");
    for (const [, href] of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#|\/)/.test(href)) continue;
      const target = href.split("#")[0];
      if (target && !existsSync(resolve(full, "..", target))) broken.push(`${path} → ${href}`);
    }
  }
  assert.deepEqual(broken, [], `docs/ 下存在死链：${broken.join(", ")}`);
});

test("三个 INDEX.md 各自覆盖本目录全部文档", () => {
  // specs/ 的索引同时覆盖 design/ 子目录（历史设计记录单列一节，不另设索引）
  const coverage = [
    {
      dir: resolve(docsDir, "specs"),
      index: "INDEX.md",
      documents: [
        ...readdirSync(resolve(docsDir, "specs"), { withFileTypes: true })
          .filter((e) => e.isFile() && e.name !== "INDEX.md").map((e) => e.name),
        ...readdirSync(resolve(docsDir, "specs/design")).map((n) => `design/${n}`),
      ],
    },
    {
      dir: resolve(docsDir, "plans"),
      index: "INDEX.md",
      documents: readdirSync(resolve(docsDir, "plans"), { withFileTypes: true })
        .filter((e) => e.isFile() && e.name !== "INDEX.md").map((e) => e.name),
    },
    {
      dir: resolve(docsDir, "reports"),
      index: "INDEX.md",
      documents: readdirSync(resolve(docsDir, "reports"), { withFileTypes: true })
        .filter((e) => e.isFile() && e.name !== "INDEX.md").map((e) => e.name),
    },
  ];

  for (const { dir, index, documents } of coverage) {
    const indexPath = resolve(dir, index);
    assert.ok(existsSync(indexPath), `${dir}/${index} 应存在`);
    const text = readFileSync(indexPath, "utf8");
    const missing = documents.filter((name) => !text.includes(`(${name})`));
    assert.deepEqual(missing, [], `${dir}/${index} 未覆盖：${missing.join(", ")}`);
  }

  // 主题包与证据目录也必须在 plans/reports 索引里出现
  const plansIndex = readFileSync(resolve(docsDir, "plans/INDEX.md"), "utf8");
  assert.ok(plansIndex.includes("(2026-10-03-knowledge-v2/)"), "plans/INDEX.md 应登记主题包");
  const reportsIndex = readFileSync(resolve(docsDir, "reports/INDEX.md"), "utf8");
  for (const name of readdirSync(resolve(docsDir, "reports/evidence"))) {
    assert.ok(reportsIndex.includes(`evidence/${name}/`), `reports/INDEX.md 未登记证据目录 ${name}`);
  }
});

test("INDEX 要点列不得是代码块或纯元信息", () => {
  // 要点列由人工维护，最常见的退化是「取正文首个块」把围栏代码块或
  // 「核验日期：…／冻结源码：…」这类头部元信息抄进表格——读起来比没有更糟。
  // 逐格检查标题列之后的所有单元格，而不是假定恰好三列：早先写成
  // `cells.length !== 3` 时，多出一列的行会被 continue 静默跳过，门禁形同虚设。
  const metaOnly = /^(日期|核验日期|核验时间|冻结源码|范围|分支|基线|执行环境|版本)\s*[：:]/;
  const offenders = [];
  for (const index of ["specs/INDEX.md", "plans/INDEX.md", "reports/INDEX.md"]) {
    const text = readFileSync(resolve(docsDir, index), "utf8");
    for (const line of text.split("\n")) {
      if (!line.startsWith("| [")) continue;
      const cells = line.split("|").slice(1, -1).slice(2).map((c) => c.trim());
      for (const cell of cells.filter(Boolean)) {
        if (/```|=>|\bfunction\b|\bconst\b/.test(cell) || metaOnly.test(cell)) {
          offenders.push(`${index}: ${cell.slice(0, 60)}`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [], `INDEX 要点列混入代码或纯元信息：\n${offenders.join("\n")}`);
});

test("源码包排除验收报告，但保留规格与方案", () => {
  const buildRelease = read("scripts/build-release.js");
  assert.match(buildRelease, /"docs\/reports\//, "源码包应排除 docs/reports/");
  assert.doesNotMatch(buildRelease, /^\s*"docs\/",$/m, "不得用裸 docs/ 前缀排除整个文档树");
  assert.match(read("test/release-package.test.js"), /startsWith\("docs\/reports\/"\)/);
});
