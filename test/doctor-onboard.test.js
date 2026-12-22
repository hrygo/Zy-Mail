import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { runDoctorChecks, formatDoctorReport } from "../src/doctor/index.js";
import {
  authenticationRecoveryResult,
  collectEnhancementConfig,
  collectIdentityConfig,
  formatEnhancementSummary,
  getOnboardStatus,
} from "../src/onboard/index.js";
import { initConfigFromTemplate, updateConfigKeys } from "../src/setup/config-writer.js";
import { paths } from "../src/paths.js";

describe("Doctor & Onboarding (Subproject C)", () => {
  describe("Doctor JSON Contract & Checks", () => {
    it("returns valid schema matching the doctor contract", () => {
      const report = runDoctorChecks({ browserReadyImpl: () => true });

      assert.ok(["ready", "action_required", "degraded"].includes(report.status));
      assert.ok(Array.isArray(report.checks));
      assert.ok(report.checks.length >= 7);

      const validStatuses = ["healthy", "unknown", "not_started", "stale", "failed", "needs_action", "disabled"];

      for (const check of report.checks) {
        assert.ok(typeof check.id === "string", "id must be string");
        assert.ok(validStatuses.includes(check.status), `invalid status ${check.status} for ${check.id}`);
        assert.ok(typeof check.required === "boolean", "required must be boolean");
        assert.ok(typeof check.message === "string", "message must be string");
        assert.ok(check.action === null || typeof check.action === "string", "action must be string or null");
      }
      const browser = report.checks.find((check) => check.id === "browser.chromium");
      assert.equal(browser?.required, true);
      assert.equal(browser?.status, "healthy");
      assert.equal(report.checks.some((check) => /zy-mail setup|npm run webui:build/.test(check.action || "")), false);
    });

    it("reports agent automation as unknown and externally managed without blocking ready", () => {
      const report = runDoctorChecks({ browserReadyImpl: () => true });
      const agentCheck = report.checks.find((c) => c.id === "automation.agent");
      assert.ok(agentCheck, "must include automation.agent check");
      assert.equal(agentCheck.status, "unknown");
      assert.equal(agentCheck.required, false);
      assert.match(agentCheck.message, /外部/);
    });

    it("does not require Playwright Chromium inside the App-managed runtime", () => {
      let probed = false;
      const report = runDoctorChecks({
        browserReadyImpl: () => { probed = true; return false; },
        desktopManagedRuntimeImpl: () => true,
      });
      const browser = report.checks.find((check) => check.id === "browser.chromium");
      assert.equal(browser?.status, "healthy");
      assert.equal(browser?.required, false);
      assert.equal(browser?.action, null);
      assert.match(browser?.message || "", /系统 WebView/);
      assert.equal(probed, false);
    });

    it("formats human readable terminal report", () => {
      const report = runDoctorChecks({ browserReadyImpl: () => true });
      const formatted = formatDoctorReport(report);
      assert.match(formatted, /=== Zy-Mail 系统就绪检查 \(Doctor\) ===/);
      assert.match(formatted, /系统状态:/);
    });

    it("doctor online JSON returns the additive completion contract", () => {
      const tempHome = mkdtempSync(join(tmpdir(), "zymail-doctor-online-"));
      try {
        const result = spawnSync(process.execPath, ["bin/zy-mail.js", "doctor", "--online", "--json"], {
          cwd: new URL("..", import.meta.url),
          env: {
            ...process.env,
            NODE_ENV: "test",
            ZYMAIL_PROFILE_TEST: "0",
            ZYMAIL_POLICY_TEST: "0",
            ZYMAIL_HOME: tempHome,
          },
          encoding: "utf8",
        });
        assert.notEqual(result.status, 0, "a fresh isolated profile must still need action");
        const parsed = JSON.parse(result.stdout);
        assert.ok(["needs_action", "unknown"].includes(parsed.overall));
        assert.equal(parsed.mailbox.checked_online, false);
        assert.equal(parsed.profile_ready, false);
        assert.equal(parsed.policy_ready, false);
        assert.equal(parsed.send_ready, false);
        assert.ok(Array.isArray(parsed.enhancements));
        assert.ok(Array.isArray(parsed.next_actions));
      } finally {
        rmSync(tempHome, { recursive: true, force: true });
      }
    });
  });

  describe("ISS-026 readiness evidence (database + session)", () => {
    const checkById = (report, id) => report.checks.find((check) => check.id === id);

    function withPaths(overrides, fn) {
      const originals = Object.fromEntries(Object.keys(overrides).map((key) => [key, paths[key]]));
      Object.assign(paths, overrides);
      try {
        return fn();
      } finally {
        Object.assign(paths, originals);
      }
    }

    function tempLayout(prefix) {
      const home = mkdtempSync(join(tmpdir(), prefix));
      const data = join(home, "data");
      mkdirSync(data, { recursive: true });
      return { home, data, db: join(data, "mail.db"), session: join(data, "api-session.json") };
    }

    function writeSessionFile(sessionPath, payload) {
      writeFileSync(sessionPath, JSON.stringify(payload), "utf-8");
    }

    it("probes only setup status and looks up a local heartbeat when the session date is stale", () => {
      const layout = tempLayout("zymail-doctor-setup-");
      try {
        const probe = () => {
          const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
            import childProcess from "node:child_process";
            import { syncBuiltinESMExports } from "node:module";
            import { DatabaseSync } from "node:sqlite";
            const prepare = DatabaseSync.prototype.prepare;
            const queries = [];
            DatabaseSync.prototype.prepare = function(sql) {
              queries.push(sql);
              return prepare.call(this, sql);
            };
            childProcess.spawnSync = () => { throw new Error("Unexpected diagnostic subprocess"); };
            syncBuiltinESMExports();
            const { runSetupChecks } = await import("./src/doctor/index.js");
            console.log(JSON.stringify({ report: runSetupChecks(), queries }));
          `], {
            cwd: new URL("..", import.meta.url),
            env: { ...process.env, NODE_ENV: "test", HOME: layout.home, ZYMAIL_HOME: layout.home },
            encoding: "utf8",
          });
          assert.equal(result.status, 0, result.stderr);
          return JSON.parse(result.stdout);
        };

        assert.deepEqual(probe(), {
          report: { checks: [
            { id: "configuration.file", status: "needs_action" },
            { id: "configuration.identity", status: "needs_action" },
            { id: "session.file", status: "needs_action" },
          ] },
          queries: [],
        });
        assert.equal(existsSync(layout.db), false);

        writeFileSync(join(layout.home, "config.toml"), '[user]\nname = "Test User"\nemail = "test@example.invalid"\n');
        const fresh = new Date().toISOString();
        const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
        writeSessionFile(layout.session, { sid: "fixture-sid", cookieString: "SID=fixture", savedAt: fresh });
        const ready = { checks: [
          { id: "configuration.file", status: "healthy" },
          { id: "configuration.identity", status: "healthy" },
          { id: "session.file", status: "healthy" },
        ] };
        assert.deepEqual(probe(), { report: ready, queries: [] });

        writeSessionFile(layout.session, { sid: "fixture-sid", cookieString: "SID=fixture", savedAt: old });
        assert.deepEqual(probe().report.checks.at(-1), { id: "session.file", status: "stale" });
        const seed = new DatabaseSync(layout.db);
        try {
          seed.exec("PRAGMA journal_mode = WAL");
          seed.exec("CREATE TABLE webui_sync_state (kind TEXT PRIMARY KEY, last_success_at TEXT)");
          seed.prepare("INSERT INTO webui_sync_state VALUES ('session', ?)").run(fresh);
          const before = readFileSync(layout.db);
          const { report, queries } = probe();
          assert.deepEqual(report, ready);
          assert.equal(queries.length, 1);
          assert.match(queries[0], /^SELECT last_success_at FROM webui_sync_state\b/);
          assert.deepEqual(readFileSync(layout.db), before);
        } finally {
          seed.close();
        }
      } finally {
        rmSync(layout.home, { recursive: true, force: true });
      }
    });

    it("data dir exists but mail.db is missing: db check not healthy, overall not ready, doctor creates nothing", () => {
      const layout = tempLayout("zymail-doctor-db-missing-");
      try {
        writeSessionFile(layout.session, { sid: "s".repeat(24), cookieString: "c=1", savedAt: new Date().toISOString() });
        const report = withPaths({ data: layout.data, db: layout.db, session: layout.session },
          () => runDoctorChecks({ browserReadyImpl: () => true }));
        const dbCheck = checkById(report, "database.sqlite");
        assert.equal(dbCheck.required, true);
        assert.notEqual(dbCheck.status, "healthy", "missing mail.db must not be healthy");
        assert.match(dbCheck.message, /不存在/);
        assert.notEqual(report.status, "ready", "missing database must block readiness");
        assert.ok(!existsSync(layout.db), "doctor must not create the database");
      } finally {
        rmSync(layout.home, { recursive: true, force: true });
      }
    });

    it("corrupt mail.db (not a SQLite file): db check failed, overall not ready", () => {
      const layout = tempLayout("zymail-doctor-db-corrupt-");
      try {
        writeFileSync(layout.db, "this is definitely not a sqlite database file\n".repeat(8), "utf-8");
        const report = withPaths({ data: layout.data, db: layout.db },
          () => runDoctorChecks({ browserReadyImpl: () => true }));
        const dbCheck = checkById(report, "database.sqlite");
        assert.notEqual(dbCheck.status, "healthy", "corrupt db must not be healthy");
        assert.equal(dbCheck.status, "failed");
        assert.notEqual(report.status, "ready");
      } finally {
        rmSync(layout.home, { recursive: true, force: true });
      }
    });

    it("incomplete schema mail.db: db check not healthy and names missing tables, overall not ready", () => {
      const layout = tempLayout("zymail-doctor-db-partial-");
      try {
        const seed = new DatabaseSync(layout.db);
        seed.exec("CREATE TABLE emails (id INTEGER PRIMARY KEY, message_id TEXT)");
        seed.close();
        const report = withPaths({ data: layout.data, db: layout.db },
          () => runDoctorChecks({ browserReadyImpl: () => true }));
        const dbCheck = checkById(report, "database.sqlite");
        assert.notEqual(dbCheck.status, "healthy", "schema-incomplete db must not be healthy");
        assert.match(dbCheck.message, /schema 不完整/);
        assert.match(dbCheck.message, /pipeline_cursors/);
        assert.notEqual(report.status, "ready");
      } finally {
        rmSync(layout.home, { recursive: true, force: true });
      }
    });

    it("placeholder session (non-empty fields, no maintenance evidence): session.file unknown, never healthy", () => {
      const layout = tempLayout("zymail-doctor-session-placeholder-");
      try {
        writeSessionFile(layout.session, { sid: "placeholder-sid", cookieString: "SID=placeholder" });
        const report = withPaths({ data: layout.data, db: layout.db, session: layout.session },
          () => runDoctorChecks({ browserReadyImpl: () => true }));
        const sessionCheck = checkById(report, "session.file");
        assert.equal(sessionCheck.required, true);
        assert.notEqual(sessionCheck.status, "healthy", "field-presence alone must not be healthy");
        assert.equal(sessionCheck.status, "unknown");
        assert.equal(sessionCheck.action, "zy-mail login");
        assert.notEqual(report.status, "ready");
      } finally {
        rmSync(layout.home, { recursive: true, force: true });
      }
    });

    it("session with expired maintenance evidence: session.file stale, never healthy", () => {
      const layout = tempLayout("zymail-doctor-session-stale-");
      try {
        writeSessionFile(layout.session, {
          sid: "old-sid-value",
          cookieString: "SID=old",
          savedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
        });
        const report = withPaths({ data: layout.data, db: layout.db, session: layout.session },
          () => runDoctorChecks({ browserReadyImpl: () => true }));
        const sessionCheck = checkById(report, "session.file");
        assert.notEqual(sessionCheck.status, "healthy");
        assert.equal(sessionCheck.status, "stale");
        assert.notEqual(report.status, "ready");
      } finally {
        rmSync(layout.home, { recursive: true, force: true });
      }
    });

    it("session with fresh savedAt: session.file healthy on clear recent evidence", () => {
      const layout = tempLayout("zymail-doctor-session-fresh-");
      try {
        writeSessionFile(layout.session, {
          sid: "fresh-sid-value",
          cookieString: "SID=fresh",
          savedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        });
        const report = withPaths({ data: layout.data, db: layout.db, session: layout.session },
          () => runDoctorChecks({ browserReadyImpl: () => true }));
        const sessionCheck = checkById(report, "session.file");
        assert.equal(sessionCheck.status, "healthy");
        assert.equal(sessionCheck.action, null);
      } finally {
        rmSync(layout.home, { recursive: true, force: true });
      }
    });

    it("doctor --json stdout stays a single parseable JSON document across failure cases", () => {
      const cases = [
        { name: "missing-config", files: {} },
        {
          name: "missing-credential",
          files: {
            "config.toml": "[user]\nname = \"Test User\"\nemail = \"test.user@example.invalid\"\n\n[credentials]\nmethod = \"env\"\n",
          },
        },
        {
          name: "data-dir-without-database",
          files: {
            "config.toml": "[user]\nname = \"Test User\"\nemail = \"test.user@example.invalid\"\n\n[credentials]\nmethod = \"env\"\n",
          },
          makeDataDir: true,
        },
      ];
      for (const spec of cases) {
        const tempHome = mkdtempSync(join(tmpdir(), `zymail-doctor-json-${spec.name}-`));
        try {
          if (spec.makeDataDir) mkdirSync(join(tempHome, "data"), { recursive: true });
          for (const [name, content] of Object.entries(spec.files)) {
            writeFileSync(join(tempHome, name), content, "utf-8");
          }
          const result = spawnSync(process.execPath, ["bin/zy-mail.js", "doctor", "--json"], {
            cwd: new URL("..", import.meta.url),
            env: {
              ...process.env,
              NODE_ENV: "test",
              ZYMAIL_PROFILE_TEST: "0",
              ZYMAIL_POLICY_TEST: "0",
              ZYMAIL_HOME: tempHome,
            },
            encoding: "utf8",
          });
          let parsed;
          assert.doesNotThrow(() => { parsed = JSON.parse(result.stdout); }, `${spec.name}: stdout must be one JSON document:\n${result.stdout.slice(0, 200)}`);
          assert.ok(["action_required", "degraded", "ready"].includes(parsed.status), `${spec.name}: unexpected status ${parsed.status}`);
          assert.ok(Array.isArray(parsed.checks) && parsed.checks.length >= 7, `${spec.name}: checks array missing`);
          const dbCheck = parsed.checks.find((check) => check.id === "database.sqlite");
          assert.ok(dbCheck, `${spec.name}: database.sqlite check missing`);
          if (spec.makeDataDir) {
            assert.notEqual(dbCheck.status, "healthy", `${spec.name}: data dir without mail.db must not be healthy`);
            assert.notEqual(parsed.status, "ready", `${spec.name}: missing mail.db must block readiness`);
            assert.ok(!existsSync(join(tempHome, "data", "mail.db")), `${spec.name}: doctor must not create the database`);
          }
        } finally {
          rmSync(tempHome, { recursive: true, force: true });
        }
      }
    });
  });

  describe("Safe Config Writer", () => {
    it("creates config from template with escaped fields and creates backup", () => {
      const tmpDir = mkdtempSync(join(tmpdir(), "zymail-config-test-"));
      const originalHome = paths.home;
      const originalConfig = paths.config;

      try {
        paths.home = tmpDir;
        paths.config = join(tmpDir, "config.toml");

        const writtenPath = initConfigFromTemplate({
          name: 'Test "User"',
          email: "test.user@example.invalid",
        });

        assert.equal(writtenPath, paths.config);
        assert.ok(existsSync(paths.config));
        const content = readFileSync(paths.config, "utf-8");
        assert.match(content, /name = "Test \\"User\\""/);
        assert.match(content, /email = "test\.user@example\.invalid"/);

        // Update a key
        updateConfigKeys({ name: "Updated Name" });
        const updatedContent = readFileSync(paths.config, "utf-8");
        assert.match(updatedContent, /name = "Updated Name"/);
        // Backup should exist
        assert.ok(existsSync(`${paths.config}.bak`));
      } finally {
        paths.home = originalHome;
        paths.config = originalConfig;
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("Onboard status", () => {
    it("documents the enhancement-only journey in CLI help", () => {
      const result = spawnSync(process.execPath, ["bin/zy-mail.js", "help", "onboard"], {
        cwd: new URL("..", import.meta.url),
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /--enhancements/);
      assert.match(result.stdout, /--if-needed[^\n]*补齐/);
    });

    it("documents every non-secret configuration profile in CLI help", () => {
      const result = spawnSync(process.execPath, ["bin/zy-mail.js", "help", "configure"], {
        cwd: new URL("..", import.meta.url),
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /watched/);
      assert.match(result.stdout, /obsidian/);
      assert.match(result.stdout, /feishu/);
      assert.match(result.stdout, /automation/);
    });

    it("collects normalized optional enhancement choices", async () => {
      const answers = [
        "y", " Alice, Bob, Alice ", " 架构, 预算, 架构 ",
        "y", "/tmp/vault", "3-Resources/邮件", "y",
        "y", "ou_example", "user",
        "n",
      ];
      const questions = [];
      const updates = await collectEnhancementConfig({
        askImpl: async (question) => {
          questions.push(question);
          return answers.shift();
        },
        currentConfig: {
          watched: { senders: [], keywords: [] },
          obsidian: null,
          feishu: null,
          automation: null,
          larkCli: "lark-cli",
        },
      });

      assert.deepEqual(updates.watched_senders, ["Alice", "Bob"]);
      assert.deepEqual(updates.watched_keywords, ["架构", "预算"]);
      assert.equal(updates.obsidian_vault_path, "/tmp/vault");
      assert.equal(updates.obsidian_email_dir, "3-Resources/邮件");
      assert.equal(updates.obsidian_daily_digest, true);
      assert.equal(updates.feishu_open_id, "ou_example");
      assert.equal(updates.feishu_mode, "user");
      assert.equal(updates.feishu_chat_id, "");
      assert.equal(answers.length, 0);
      assert.ok(questions.some((question) => question.includes("邮件输出目录")));
      assert.match(questions[0], /分类增强[\s\S]*P1[\s\S]*P0/);
      assert.match(questions[1], /推荐填写邮箱[\s\S]*(姓名|地址片段)/);
      assert.match(questions[2], /匹配主题和正文/);
      assert.match(questions[3], /Agent 生成的邮件摘要 Markdown[\s\S]*不会发送或修改 Coremail 邮件/);
      assert.match(questions[4], /已存在且可读写/);
      assert.match(questions[5], /Vault 内相对路径/);
      assert.match(questions[6], /日报邮件摘要笔记[\s\S]*默认不产出/);
      assert.match(questions[7], /巡逻卡片[\s\S]*晨间日报[\s\S]*行动项/);
      assert.match(questions[8], /user 模式[\s\S]*bot 模式/);
      assert.match(questions[9], /user=以你个人的名义发[\s\S]*bot=以应用的名义发/);
      assert.match(questions[10], /登记启用意愿[\s\S]*工作日 08:00[\s\S]*晨间日报/);
      assert.doesNotMatch(questions[10], /巡逻/);
      assert.equal(questions.some((question) => /Webmail|调度器名称|计划 ID|验证时间/.test(question)), false);
    });

    it("explains Feishu bot chat routing before collecting its target", async () => {
      const answers = ["n", "n", "y", "ou_receiver", "bot", "oc_chat", "n"];
      const questions = [];
      await collectEnhancementConfig({
        askImpl: async (question) => {
          questions.push(question);
          return answers.shift();
        },
        currentConfig: {
          watched: { senders: [], keywords: [] },
          obsidian: null,
          feishu: null,
          automation: null,
        },
      });

      assert.match(questions.find((question) => question.includes("open_id")), /user 模式[\s\S]*bot 模式/);
      assert.match(questions.find((question) => question.includes("发送身份")), /user=以你个人的名义发[\s\S]*bot=以应用的名义发/);
      assert.match(questions.find((question) => question.includes("chat_id")), /仅 bot 模式[\s\S]*发到群里[\s\S]*留空则发给上面的 open_id/);
    });

    it("summarizes selected enhancements with their actual next state", () => {
      const summary = formatEnhancementSummary({
        watched: { senders: ["sender@example.com"], keywords: ["架构"] },
        obsidian: { vaultPath: "/vault", emailDir: "/vault/3-Resources/邮件", dailyDigest: true },
        dailyDigestEnabled: true,
        feishu: { userId: "ou_receiver", as: "bot", chatId: "oc_chat" },
        automation: { enabled: true },
      });

      assert.match(summary, /分类偏好: 已启用（非 P0 的匹配邮件进入 P1）/);
      assert.match(summary, /Obsidian: 已启用（日报摘要写入 Vault）/);
      assert.match(summary, /飞书: 已启用（等待 lark-cli 与发送目标验证）/);
      assert.match(summary, /晨间日报自动化 已选择，等候宿主 Agent 核验计划/);
    });

    it("reports a verified daily plan without a patrol receipt", () => {
      const summary = formatEnhancementSummary({
        automation: {
          enabled: true,
          provider: "codex",
          dailyScheduleId: "daily-1",
          verifiedAt: new Date().toISOString(),
        },
      });
      assert.match(summary, /✔ 晨间日报自动化 外部计划已验证/);
    });

    it("summarizes a Vault that stays out of the daily digest", () => {
      const summary = formatEnhancementSummary({
        watched: { senders: ["sender@example.com"], keywords: ["架构"] },
        obsidian: { vaultPath: "/vault", emailDir: "/vault/3-Resources/邮件", dailyDigest: false },
        dailyDigestEnabled: false,
        feishu: null,
        automation: null,
      });

      assert.match(summary, /Obsidian: 已启用（Vault 已配置，日报不产出笔记）/);
    });

    it("identity onboarding asks only for user-owned identity", async () => {
      const answers = ["Li Ming", "test.user@example.com"];
      const questions = [];
      const updates = await collectIdentityConfig({
        askImpl: async (question) => {
          questions.push(question);
          return answers.shift();
        },
        currentConfig: { user: { name: "", email: "" } },
      });

      assert.deepEqual(updates, { name: "Li Ming", email: "test.user@example.com" });
      assert.equal(questions.length, 2);
      assert.equal(questions[0], "用户姓名（一般是中文）: ");
      assert.equal(questions.some((question) => /Webmail|地址|URL/.test(question)), false);
    });

    it("automation onboarding records only the user selection and never edits a live receipt", async () => {
      const selectedQuestions = [];
      const selectedAnswers = ["n", "n", "n", "y"];
      const selected = await collectEnhancementConfig({
        askImpl: async (question) => {
          selectedQuestions.push(question);
          return selectedAnswers.shift();
        },
        currentConfig: {
          watched: { senders: [], keywords: [] },
          obsidian: null,
          feishu: null,
          automation: null,
        },
      });
      assert.deepEqual(selected, { automation_enabled: true });
      assert.equal(selectedQuestions.some((question) => /调度器名称|计划 ID|验证时间/.test(question)), false);

      const liveQuestions = [];
      const liveAnswers = ["n", "n", "n"];
      const live = await collectEnhancementConfig({
        askImpl: async (question) => {
          liveQuestions.push(question);
          return liveAnswers.shift();
        },
        currentConfig: {
          watched: { senders: [], keywords: [] },
          obsidian: null,
          feishu: null,
          automation: {
            enabled: true,
            provider: "codex",
            patrolScheduleId: "patrol-1",
            dailyScheduleId: "daily-1",
            verifiedAt: "2026-08-26T12:00:00+08:00",
          },
        },
      });
      assert.deepEqual(live, {});
      assert.equal(liveQuestions.some((question) => /自动化/.test(question)), false);
    });

    it("keeps every optional enhancement disabled when declined", async () => {
      const answers = ["n", "n", "n", "n"];
      const updates = await collectEnhancementConfig({
        askImpl: async () => answers.shift(),
        currentConfig: {
          watched: { senders: [], keywords: [] },
          obsidian: null,
          feishu: null,
          automation: null,
          larkCli: "lark-cli",
        },
      });

      assert.deepEqual(updates, {});
      assert.equal(answers.length, 0);
    });

    it("identifies authentication as a user-action phase", () => {
      const result = getOnboardStatus({
        status: "action_required",
        checks: [
          { id: "configuration.file", status: "healthy" },
          { id: "configuration.identity", status: "healthy" },
          { id: "credentials.backend", status: "healthy" },
          { id: "session.file", status: "needs_action" },
        ],
      });

      assert.equal(result.status, "needs_user_action");
      assert.equal(result.phase, "authentication");
      assert.equal(result.exit_code, 10);
      assert.equal(result.next_actions[0].code, "COMPLETE_2FA");
    });

    it("keeps a failed interactive login in authentication recovery state", () => {
      const result = authenticationRecoveryResult({
        status: "ready",
        checks: [{ id: "session.file", status: "healthy" }],
      });

      assert.equal(result.status, "needs_user_action");
      assert.equal(result.phase, "authentication");
      assert.equal(result.exit_code, 10);
      assert.equal(result.next_actions[0].command, "zy-mail login");
    });

    it("reports ready only when doctor is ready", () => {
      const result = getOnboardStatus({ status: "ready", checks: [] });
      assert.equal(result.status, "ready");
      assert.equal(result.exit_code, 0);
    });

    // A healthy machine with an unreadable installed policy used to fall all the way through to
    // "failed / verification" with no next action, which reported a good install as a bare
    // failure. It is a policy stage and must name the route that repairs the file.
    it("treats an unusable recipient policy as a policy stage instead of a bare failure", () => {
      const result = getOnboardStatus({
        status: "action_required",
        checks: [
          { id: "product.profile", status: "healthy" },
          { id: "policy.package", status: "needs_action", policy_status: "invalid", policy_error: "POLICY_INVALID" },
          { id: "configuration.file", status: "healthy" },
          { id: "configuration.identity", status: "healthy" },
          { id: "credentials.backend", status: "healthy" },
          { id: "session.file", status: "healthy" },
        ],
      });

      assert.equal(result.status, "needs_user_action");
      assert.equal(result.phase, "policy");
      assert.equal(result.exit_code, 10);
      assert.equal(result.next_actions.length, 1);
      assert.equal(result.next_actions[0].code, "REPLACE_INSTALLED_POLICY_PACKAGE");
      assert.equal(result.next_actions[0].command, "zy-mail policy update <zip>");
    });

    it("offers an install route when no recipient policy is installed at all", () => {
      const result = getOnboardStatus({
        status: "action_required",
        checks: [
          { id: "product.profile", status: "healthy" },
          { id: "policy.package", status: "needs_action", policy_status: "unavailable" },
          { id: "configuration.file", status: "healthy" },
          { id: "configuration.identity", status: "healthy" },
          { id: "credentials.backend", status: "healthy" },
          { id: "session.file", status: "healthy" },
        ],
      });

      assert.equal(result.status, "needs_user_action");
      assert.equal(result.phase, "policy");
      assert.equal(result.next_actions[0].code, "INSTALL_PRIVATE_POLICY_PACKAGE");
      assert.match(result.next_actions[0].command, /zy-mail policy install/);
    });

    it("points a missing profile at GitHub Releases rather than at a read-only status command", () => {
      const result = getOnboardStatus({
        status: "action_required",
        checks: [
          { id: "product.profile", status: "needs_action" },
          { id: "policy.package", status: "healthy" },
        ],
      });

      assert.equal(result.phase, "policy");
      assert.equal(result.next_actions.length, 1);
      assert.equal(result.next_actions[0].code, "INSTALL_PRIVATE_POLICY_PACKAGE");
      assert.match(result.next_actions[0].command, /github\.com\/hrygo\/Zy-Mail\/releases\/latest/);
      assert.doesNotMatch(result.next_actions[0].command, /policy status/);
    });

    it("offers one installation action when both the profile and recipient policy are missing", () => {
      const result = getOnboardStatus({
        status: "action_required",
        checks: [
          { id: "product.profile", status: "needs_action" },
          { id: "policy.package", status: "needs_action", policy_status: "unavailable" },
        ],
      });

      assert.equal(result.phase, "policy");
      assert.deepEqual(result.next_actions.map(({ code }) => code), ["INSTALL_PRIVATE_POLICY_PACKAGE"]);
      assert.match(result.next_actions[0].description, /收件人|收件策略/);
    });

    it("CLI status mode writes one JSON document and exits with user-action code", () => {
      const tempHome = mkdtempSync(join(tmpdir(), "zymail-onboard-status-"));
      try {
        const result = spawnSync(process.execPath, ["bin/zy-mail.js", "onboard", "--status", "--json"], {
          cwd: new URL("..", import.meta.url),
          env: {
            ...process.env,
            NODE_ENV: "test",
            ZYMAIL_PROFILE_TEST: "0",
            ZYMAIL_POLICY_TEST: "0",
            ZYMAIL_HOME: tempHome,
          },
          encoding: "utf8",
        });
        assert.equal(result.status, 10, result.stderr);
        const parsed = JSON.parse(result.stdout);
        assert.equal(parsed.status, "needs_user_action");
        assert.equal(parsed.phase, "policy");
      } finally {
        rmSync(tempHome, { recursive: true, force: true });
      }
    });
  });
});
