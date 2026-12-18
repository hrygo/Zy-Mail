import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = resolve(import.meta.dirname, "..");

function createWriterFixture(options = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-obsidian-test-"));
  const data = join(home, "data");
  const output = join(data, "obsidian-output");
  const vault = join(home, "vault");
  mkdirSync(output, { recursive: true });
  mkdirSync(join(vault, "3-Resources", "邮件"), { recursive: true });
  const lines = [
    "[obsidian]",
    `vault_path = ${JSON.stringify(vault)}`,
    'email_dir = "3-Resources/邮件"',
  ];
  if (options.dailyNotesDir) lines.push(`daily_notes_dir = ${JSON.stringify(options.dailyNotesDir)}`);
  if (options.personDir) lines.push(`person_dir = ${JSON.stringify(options.personDir)}`);
  if (options.systemDir) lines.push(`system_dir = ${JSON.stringify(options.systemDir)}`);
  writeFileSync(join(home, "config.toml"), lines.join("\n") + "\n");
  return { home, data, output, vault };
}

function writeDigest(outputDir, { filename, content }) {
  writeFileSync(join(outputDir, filename), content);
}

function writeEntityUpdates(fixture, rows) {
  writeFileSync(join(fixture.data, "entity-updates.json"), JSON.stringify(rows, null, 2));
}

function runWriter(fixture) {
  return spawnSync(process.execPath, [
    "scripts/pipeline/obsidian-writer.js",
    "--from-dir",
    fixture.output,
  ], {
    cwd: projectRoot,
    env: { ...process.env, ZYMAIL_HOME: fixture.home },
    encoding: "utf8",
  });
}

function loadConfigInChildProcess(home) {
  const result = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    'import { config } from "./src/config.js"; console.log(JSON.stringify(config.obsidian));',
  ], {
    cwd: projectRoot,
    env: { ...process.env, ZYMAIL_HOME: home },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}

function cleanup(fixture) {
  rmSync(fixture.home, { recursive: true, force: true });
}

test("configured daily notes directory is resolved under the vault", () => {
  const fixture = createWriterFixture({ dailyNotesDir: "1-Daily" });
  const configured = loadConfigInChildProcess(fixture.home);
  assert.equal(configured.dailyNotesDir, join(fixture.vault, "1-Daily"));
  cleanup(fixture);
});

test("writer updates protected markers idempotently and preserves user content", () => {
  const fixture = createWriterFixture();
  writeDigest(fixture.output, {
    filename: "20260827-项目进展.md",
    content: `---\ntype: email-digest\nsource: local-db\nrun_id: daily-run-1\nindex_start: 10\nindex_end: 12\nemail_ids: [11, 12]\n---\n# 摘要\n`,
  });
  const mocPath = join(fixture.vault, "3-Resources", "邮件", "MOC-邮件索引.md");
  writeFileSync(mocPath, "# 我的标题\n\n用户内容\n");
  const first = runWriter(fixture);
  assert.equal(first.status, 0, first.stderr);
  const second = runWriter(fixture);
  assert.equal(second.status, 0, second.stderr);
  const moc = readFileSync(mocPath, "utf8");
  assert.equal((moc.match(/daily-run-1/g) || []).length, 1);
  assert.match(moc, /用户内容/);
  cleanup(fixture);
});

test("entity update outside configured person/system directories fails closed", () => {
  const fixture = createWriterFixture({ personDir: "2-Areas/People" });
  writeDigest(fixture.output, {
    filename: "20260827-项目进展.md",
    content: "---\ntype: email-digest\nsource: local-db\nrun_id: run-1\nindex_start: 1\nindex_end: 1\nemail_ids: [1]\n---\n",
  });
  writeEntityUpdates(fixture, [{
    target: "../../private.md",
    type: "person",
    run_id: "run-1",
    summary: "bad",
  }]);
  const result = runWriter(fixture);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(fixture.vault, "private.md")), false);
  assert.equal(existsSync(join(fixture.vault, "3-Resources", "邮件", "20260827-项目进展.md")), false);
  cleanup(fixture);
});

test("entity update without a matching staged digest fails closed", () => {
  const fixture = createWriterFixture({ personDir: "2-Areas/People" });
  writeEntityUpdates(fixture, [{
    target: "person.md",
    type: "person",
    run_id: "orphan-run",
    summary: "must be tied to a digest",
    create: true,
  }]);

  const result = runWriter(fixture);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(fixture.vault, "2-Areas", "People", "person.md")), false);
  cleanup(fixture);
});

test("entity update rejects missing descendants below an escaping symlink", () => {
  const fixture = createWriterFixture({ personDir: "2-Areas/People" });
  const outside = mkdtempSync(join(tmpdir(), "zymail-entity-outside-"));
  mkdirSync(join(fixture.vault, "2-Areas", "People"), { recursive: true });
  symlinkSync(outside, join(fixture.vault, "2-Areas", "People", "linked"));
  writeDigest(fixture.output, {
    filename: "20260827-项目进展.md",
    content: "---\ntype: email-digest\nsource: local-db\nrun_id: run-2\nindex_start: 1\nindex_end: 1\nemail_ids: [1]\n---\n",
  });
  writeEntityUpdates(fixture, [{
    target: "linked/missing/note.md",
    type: "person",
    run_id: "run-2",
    summary: "must stay inside vault",
    create: true,
  }]);

  const result = runWriter(fixture);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(outside, "missing", "note.md")), false);
  cleanup(fixture);
  rmSync(outside, { recursive: true, force: true });
});

test("writer updates a configured Daily Note marker and keeps the run idempotent", () => {
  const fixture = createWriterFixture({ dailyNotesDir: "1-Daily" });
  writeDigest(fixture.output, {
    filename: "20260827-项目进展.md",
    content: `---\ntype: email-digest\nsource: local-db\nrun_id: daily-run-2\ndate: 2026-08-27\nindex_start: 20\nindex_end: 22\nemail_ids: [21, 22]\n---\n`,
  });
  const first = runWriter(fixture);
  assert.equal(first.status, 0, first.stderr);
  const second = runWriter(fixture);
  assert.equal(second.status, 0, second.stderr);
  const note = readFileSync(join(fixture.vault, "1-Daily", "2026-08-27.md"), "utf8");
  assert.equal((note.match(/daily-run-2/g) || []).length, 1);
  assert.match(note, /20260827-项目进展/);
  cleanup(fixture);
});

test("writer ingests v2 digest with incremental frontmatter, single-line Tasks, and escaped P2 table", async () => {
  const fixture = createWriterFixture({ dailyNotesDir: "1-Daily" });
  const savedHome = process.env.ZYMAIL_HOME;
  process.env.ZYMAIL_HOME = fixture.home;
  let artifact;
  try {
    const { buildMarkdownArtifact } = await import("../src/artifacts/builders.js");
    const briefing = JSON.parse(readFileSync(new URL("./fixtures/contracts/briefing-v2.json", import.meta.url), "utf8"));
    briefing.emails.push({
      mail_index: 13,
      message_id: "msg-p2-pipe",
      level: "P2",
      subject: "配置名录|季度变更",
      from: "运维|值班",
      date: "2026-08-27T10:00:00+08:00",
      text: "名录变更",
    });
    briefing.new_count = briefing.emails.length;
    briefing.cursor.end_inclusive = 13;
    const [p0, p1] = briefing.emails;
    const context = { run_id: briefing.run_id, fingerprint: "ctx-obs-v2", tasks: [] };
    const evidence = {
      run_id: briefing.run_id,
      refs: [{ ref_id: "mail:11", message_id: p0.message_id, read_ranges: [{ start: 0, end: 1 }] }],
    };
    const analysis = {
      schema_version: 2,
      pipeline: "daily",
      run_id: briefing.run_id,
      context_fingerprint: context.fingerprint,
      counts: { total: 3, p0: 1, p1: 1, p2: 1 },
      summary: "v2 Obsidian 集成验收摘要",
      messages: [
        {
          message_id: p0.message_id,
          mail_index: p0.mail_index,
          level: "P0",
          subject: p0.subject,
          facts: ["关键事实"],
          interpretation: "重点解读",
          risk: "存在合规风险",
          evidence_gaps: ["附件未解析"],
          action_state: "required",
          knowledge_assessment: { decision: "not_reusable", reason: "集成夹具" },
        },
        {
          message_id: p1.message_id,
          mail_index: p1.mail_index,
          level: "P1",
          subject: p1.subject,
          facts: ["一般事实"],
          interpretation: "参考解读",
          action_state: "none",
          knowledge_assessment: { decision: "not_reusable", reason: "集成夹具" },
        },
        {
          message_id: "msg-p2-pipe",
          mail_index: 13,
          level: "P2",
          subject: "配置名录|季度变更",
          facts: ["台账调整"],
          interpretation: "请核对|台账",
          risk: "口径|差异风险",
          action_state: "none",
          knowledge_assessment: { decision: "not_reusable", reason: "集成夹具" },
        },
      ],
      connections: [{ topic: "联动", description: "跨信关联说明", mail_indexes: [11, 13] }],
      knowledge_proposals: [],
      actions: [
        {
          message_id: p0.message_id,
          description: "提交修订意见\n含多行说明",
          disposition: "create",
          priority: "high",
          outcome: "完成提交\n并归档",
          responsibility: { kind: "perform", evidence_refs: ["mail:11"] },
          evidence_refs: ["mail:11"],
          existing_action: null,
          deadline: "2026-08-29",
          deadline_sources: [{ date: "2026-08-29", role: "department_submit", ref_id: "mail:11", applies_to: "修订意见" }],
        },
      ],
    };
    artifact = buildMarkdownArtifact({ briefing, analysis, context, evidence, presentationVersion: 2, batchSeq: 2 });
  } finally {
    if (savedHome === undefined) delete process.env.ZYMAIL_HOME;
    else process.env.ZYMAIL_HOME = savedHome;
  }

  writeDigest(fixture.output, { filename: artifact.filename, content: artifact.markdown });
  const result = runWriter(fixture);
  assert.equal(result.status, 0, result.stderr);

  const writtenDigest = readFileSync(join(fixture.vault, "3-Resources", "邮件", artifact.filename), "utf8");
  assert.match(writtenDigest, /^template_version: 2$/m);
  assert.match(writtenDigest, /^batch_seq: 2$/m);
  assert.match(writtenDigest, /^email_ids: \[11, 12, 13\]$/m);
  // Tasks line must stay single-line (no raw newline inside - [ ] item)
  const taskLines = writtenDigest.split("\n").filter((line) => line.startsWith("- [ ] "));
  assert.equal(taskLines.length, 1);
  assert.match(taskLines[0], /提交修订意见 含多行说明 📅 2026-08-29/);
  assert.match(taskLines[0], /成果：完成提交 并归档/);
  // P2 Markdown table must escape pipe characters
  const p2Row = writtenDigest.split("\n").find((line) => line.startsWith("| 1 | #13 |"));
  assert.ok(p2Row, writtenDigest);
  assert.match(p2Row, /配置名录\\\|季度变更/);
  assert.match(p2Row, /运维\\\|值班/);
  assert.match(p2Row, /口径\\\|差异风险/);

  const moc = readFileSync(join(fixture.vault, "3-Resources", "邮件", "MOC-邮件索引.md"), "utf8");
  assert.match(moc, /run_id: compat-daily-2026-08-27 · index: 10-13/);
  const note = readFileSync(join(fixture.vault, "1-Daily", "2026-08-27.md"), "utf8");
  assert.match(note, /邮件速览：3 封（P0 1 \/ P1 1 \/ P2 1）/);
  assert.match(note, /run_id: compat-daily-2026-08-27 · index: 10-13/);
  cleanup(fixture);
});
