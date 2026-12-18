import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

function createHome() {
  return mkdtempSync(join(tmpdir(), "zymail-email-templates-cli-"));
}

function isolatedCliEnv(home) {
  return {
    ...process.env,
    NODE_ENV: "test",
    ZYMAIL_HOME: home,
    HOME: home,
    USERPROFILE: home,
    XDG_DATA_HOME: home,
    LOCALAPPDATA: home,
    APPDATA: home,
    NO_COLOR: "1",
  };
}

function runCli(home, args, { input } = {}) {
  return spawnSync(process.execPath, [CLI, "template", ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: isolatedCliEnv(home),
    ...(input === undefined ? {} : { input }),
  });
}

function runEnvCli(home, args) {
  return spawnSync(process.execPath, [CLI, "template", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...isolatedCliEnv(home),
      ZYMAIL_AGENT_JSON: "1",
    },
  });
}

function parseResult(result) {
  assert.equal(withoutSqliteExperimentalWarning(result.stderr), "", `unexpected stderr: ${result.stderr}`);
  assert.ok(result.stdout.trim(), "CLI must emit a JSON result");
  return JSON.parse(result.stdout);
}

function assertNoSensitiveEcho(result, ...values) {
  for (const value of values) {
    assert.equal(result.stdout.includes(value), false, `sensitive input was echoed: ${value}`);
  }
}

function assertReadOnlyEffects(payload) {
  assert.equal(payload.side_effects.local_read, true);
  assert.equal(payload.side_effects.local_write, false);
  assert.equal(payload.side_effects.remote_read, false);
  assert.equal(payload.side_effects.remote_write, false);
  assert.equal(payload.side_effects.external_notification, false);
  assert.equal(payload.side_effects.destructive_remote, false);
}

function cleanup(home) {
  rmSync(home, { recursive: true, force: true });
}

test("template list is a read-only Agent command and discovers the built-in profile", () => {
  const home = createHome();
  try {
    const result = runCli(home, ["list"]);
    const payload = parseResult(result);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.schema_version, 1);
    assert.equal(payload.command, "template");
    assert.equal(payload.status, "ready");
    assert.ok(payload.data.templates.some((entry) => entry.id === "professional-formal" && entry.valid === true));
    assertReadOnlyEffects(payload);
    assert.equal(existsSync(join(home, "config.toml")), false);
    assert.equal(existsSync(join(home, "data")), false);
  } finally {
    cleanup(home);
  }
});

test("template command honors ZYMAIL_AGENT_JSON without the flag", () => {
  const home = createHome();
  try {
    const result = runEnvCli(home, ["list"]);
    const payload = parseResult(result);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.command, "template");
    assert.equal(payload.status, "ready");
    assertReadOnlyEffects(payload);
  } finally {
    cleanup(home);
  }
});

test("template show returns profile metadata without creating runtime state", () => {
  const home = createHome();
  try {
    const result = runCli(home, ["show", "professional-formal"]);
    const payload = parseResult(result);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.profile.id, "professional-formal");
    assert.equal(payload.data.profile.manifest.schemaVersion, 1);
    assert.deepEqual(payload.data.profile.manifest.modes, ["direct", "reply", "threaded-forward"]);
    assertReadOnlyEffects(payload);
    assert.equal(existsSync(join(home, "config.toml")), false);
    assert.equal(existsSync(join(home, "data")), false);
  } finally {
    cleanup(home);
  }
});

test("template argument and ID validation failures report no local read", () => {
  const home = createHome();
  try {
    for (const args of [
      ["list", "--unexpected"],
      ["show", "../outside"],
      ["init", "UpperCase"],
      ["signature-create", "--input", "-", "--output", "elsewhere.html"],
    ]) {
      const result = runCli(home, args);
      const payload = parseResult(result);

      assert.notEqual(result.status, 0);
      assert.equal(payload.status, "failed");
      assert.equal(payload.side_effects.local_read, false);
      assert.equal(payload.side_effects.local_write, false);
      assert.equal(payload.side_effects.remote_read, false);
      assert.equal(payload.side_effects.remote_write, false);
    }
    assert.equal(existsSync(join(home, "config.toml")), false);
    assert.equal(existsSync(join(home, "data")), false);
  } finally {
    cleanup(home);
  }
});

test("template validate accepts a normalized direct draft and does not echo send fields", () => {
  const home = createHome();
  const requestPath = join(home, "request.json");
  const recipient = "agent-recipient@example.invalid";
  const body = [
    '<div data-mail-block="greeting">您好：</div>',
    '<div data-mail-block="body"><p>请审阅这份草稿。</p></div>',
    '<div data-mail-block="closing">谢谢。</div>',
  ].join("");
  try {
    writeFileSync(requestPath, JSON.stringify({
      to: [recipient],
      cc: ["copy@example.invalid"],
      bcc: ["blind-copy@example.invalid"],
      subject: "仅供模板校验的主题",
      body,
      mode: "new",
    }));

    const result = runCli(home, ["validate", "professional-formal", "--input", requestPath]);
    const payload = parseResult(result);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.valid, true);
    assert.equal(payload.data.mode, "direct");
    assert.deepEqual(payload.data.errors, []);
    assertReadOnlyEffects(payload);
    assertNoSensitiveEcho(result, recipient, "copy@example.invalid", "blind-copy@example.invalid", "仅供模板校验的主题", "请审阅这份草稿");
    assert.equal(existsSync(join(home, "config.toml")), false);
    assert.equal(existsSync(join(home, "data")), false);
  } finally {
    cleanup(home);
  }
});

test("template validate accepts the draft create envelope and its html_body alias", () => {
  const home = createHome();
  const requestPath = join(home, "draft-request.json");
  const recipient = "draft-shape-recipient@example.invalid";
  try {
    writeFileSync(requestPath, JSON.stringify({
      request_id: "req_0123456789abcdef",
      actor: "sender@example.invalid",
      to: [recipient],
      subject: "草稿形状校验",
      html_body: [
        '<div data-mail-block="greeting">您好：</div>',
        '<div data-mail-block="body"><p>请确认。</p></div>',
        '<div data-mail-block="closing">谢谢。</div>',
      ].join(""),
      attachments: ["rs_managedtemplateattachment"],
      reply_target_rfc_message_id: "<audit-only@example.invalid>",
      mode: "new",
    }));

    const result = runCli(home, ["validate", "professional-formal", "--input", requestPath]);
    const payload = parseResult(result);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.valid, true);
    assert.equal(payload.data.mode, "direct");
    assertNoSensitiveEcho(result, recipient, "sender@example.invalid", "草稿形状校验", "请确认");
  } finally {
    cleanup(home);
  }
});

test("template validate rejects conflicting body aliases and unknown draft fields", () => {
  const home = createHome();
  try {
    const cases = [
      {
        name: "body-alias-conflict",
        request: {
          request_id: "req_0123456789abcdef",
          actor: "sender@example.invalid",
          to: ["recipient@example.invalid"],
          subject: "冲突",
          html_body: "<p>one</p>",
          html: "<p>two</p>",
        },
      },
      {
        name: "unknown-field",
        request: {
          request_id: "req_0123456789abcdef",
          actor: "sender@example.invalid",
          to: ["recipient@example.invalid"],
          subject: "未知字段",
          html_body: "<p>body</p>",
          unexpected: true,
        },
      },
    ];
    for (const testCase of cases) {
      const requestPath = join(home, `${testCase.name}.json`);
      writeFileSync(requestPath, JSON.stringify(testCase.request));
      const result = runCli(home, ["validate", "professional-formal", "--input", requestPath]);
      const payload = parseResult(result);
      assert.notEqual(result.status, 0, testCase.name);
      assert.equal(payload.status, "failed", testCase.name);
      assert.equal(payload.code, "INPUT_INVALID", testCase.name);
      assert.equal(payload.side_effects.local_write, false, testCase.name);
    }
  } finally {
    cleanup(home);
  }
});

test("template validate supports reply aliases while keeping the request private", () => {
  const home = createHome();
  const requestPath = join(home, "reply.json");
  const replyTarget = "coremail-api-mid-private";
  const recipient = "reply-recipient@example.invalid";
  try {
    writeFileSync(requestPath, JSON.stringify({
      to: recipient,
      subject: "回复主题",
      html: '<div data-mail-block="body"><p>已收到，周五反馈。</p></div>',
      reply_to: replyTarget,
      mode: "reply",
    }));

    const result = runCli(home, ["validate", "professional-formal", "--input", requestPath]);
    const payload = parseResult(result);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.valid, true);
    assert.equal(payload.data.mode, "reply");
    assertReadOnlyEffects(payload);
    assertNoSensitiveEcho(result, recipient, replyTarget, "回复主题", "已收到，周五反馈");
  } finally {
    cleanup(home);
  }
});

test("template validate allows subject inheritance only for a thread with a target", () => {
  const home = createHome();
  try {
    const file = join(home, "thread.json");
    const base = {
      to: "recipient@example.invalid",
      html_body: '<div data-mail-block="body"><p>已收到。</p></div>',
    };
    const invoke = (draft) => {
      writeFileSync(file, JSON.stringify({ ...base, ...draft }));
      return runCli(home, ["validate", "professional-formal", "--input", file]);
    };

    for (const mode of ["reply", "threaded-forward"]) {
      const result = invoke({ mode, reply_to_api_mid: "thread-fixture" });
      assert.equal(result.status, 0, result.stdout);
      const payload = parseResult(result);
      assert.equal(payload.data.valid, true);
      assert.equal(payload.data.mode, mode);
      assertReadOnlyEffects(payload);
    }
    for (const draft of [{ mode: "new" }, { mode: "reply" }, { mode: "threaded-forward", reply_to_api_mid: " " }]) {
      const result = invoke(draft);
      assert.equal(result.status, 1, result.stdout);
      assert.equal(parseResult(result).code, "INPUT_INVALID");
    }
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    cleanup(home);
  }
});

test("template validate rejects malformed, oversized, and symlinked input files safely", { skip: process.platform === "win32" }, () => {
  const home = createHome();
  const malformedPath = join(home, "malformed.json");
  const oversizedPath = join(home, "oversized.json");
  const targetPath = join(home, "target.json");
  const symlinkPath = join(home, "symlink.json");
  try {
    writeFileSync(malformedPath, "{not json");
    writeFileSync(oversizedPath, "x".repeat(1024 * 1024 + 1));
    writeFileSync(targetPath, JSON.stringify({ to: "recipient@example.invalid", subject: "subject", body: "body" }));
    symlinkSync(targetPath, symlinkPath);

    for (const inputPath of [malformedPath, oversizedPath, symlinkPath]) {
      const result = runCli(home, ["validate", "professional-formal", "--input", inputPath]);
      const payload = parseResult(result);
      assert.notEqual(result.status, 0);
      assert.equal(payload.status, "failed");
      assert.equal(payload.side_effects.local_read, true);
      assert.equal(payload.side_effects.local_write, false);
      assert.equal(payload.side_effects.remote_read, false);
      assert.equal(payload.side_effects.remote_write, false);
      assertNoSensitiveEcho(result, inputPath);
    }
    assert.equal(lstatSync(symlinkPath).isSymbolicLink(), true);
  } finally {
    cleanup(home);
  }
});

test("template validate rejects unknown arguments with one safe failure result", () => {
  const home = createHome();
  try {
    const result = runCli(home, ["list", "--unexpected"]);
    const payload = parseResult(result);

    assert.notEqual(result.status, 0);
    assert.equal(payload.status, "failed");
    assert.equal(payload.code, "TEMPLATE_ARGUMENT_INVALID");
    assert.equal(payload.side_effects.local_read, false);
    assert.equal(payload.side_effects.local_write, false);
    assert.equal(payload.side_effects.remote_read, false);
    assert.equal(payload.side_effects.remote_write, false);
    assert.equal(result.stdout.includes("Error"), false);
  } finally {
    cleanup(home);
  }
});

test("template init reports a local write for its new override", () => {
  const home = createHome();
  try {
    const result = runCli(home, ["init", "professional-formal"]);
    const payload = parseResult(result);
    const packageRoot = join(home, "data", "mail-templates", "professional-formal");

    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.id, "professional-formal");
    assert.equal(payload.data.created, true);
    assert.equal(payload.side_effects.local_read, true);
    assert.equal(payload.side_effects.local_write, true);
    assert.equal(payload.side_effects.remote_read, false);
    assert.equal(payload.side_effects.remote_write, false);
    assert.equal(payload.side_effects.external_notification, false);
    assert.equal(payload.side_effects.destructive_remote, false);
    assert.deepEqual(readdirSync(packageRoot).sort(), ["layout.html", "manifest.json", "style.yaml", "voice.md"]);
    assert.equal(existsSync(join(home, "config.toml")), false);
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
    assert.equal(readFileSync(join(packageRoot, "manifest.json"), "utf8").includes("professional-formal"), true);
  } finally {
    cleanup(home);
  }
});

test("template render converts a Markdown file into a themed HTML body", () => {
  const home = createHome();
  const inputPath = join(home, "brief.md");
  const outputPath = join(home, "brief.html");
  const source = [
    "# 项目周报",
    "",
    "本周完成需求确认。",
    "",
    "| 事项 | 状态 |",
    "| --- | --- |",
    "| 方案评审 | 进行中 |",
  ].join("\n");
  try {
    writeFileSync(inputPath, source, "utf8");
    const result = runCli(home, ["render", "bank-office", "--input", inputPath, "--output", outputPath]);
    const payload = parseResult(result);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.format, "markdown");
    assert.equal(payload.data.output, outputPath);
    assert.equal(payload.side_effects.local_read, true);
    assert.equal(payload.side_effects.local_write, true);
    assert.equal(payload.side_effects.remote_read, false);
    assert.equal(payload.side_effects.remote_write, false);

    const html = readFileSync(outputPath, "utf8");
    assert.match(html, /项目周报/);
    assert.match(html, /#003584/i);
    assert.match(html, /方案评审/);
    assertNoSensitiveEcho(result, source, "本周完成需求确认");
  } finally {
    cleanup(home);
  }
});

test("template render returns HTML without writing unless --output is explicit", () => {
  const home = createHome();
  const inputPath = join(home, "notice.txt");
  try {
    writeFileSync(inputPath, "请于本周五前反馈意见。", "utf8");
    const result = runCli(home, ["render", "bank-notice", "--input", inputPath, "--format", "text"]);
    const payload = parseResult(result);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.data.format, "text");
    assert.match(payload.data.html, /请于本周五前反馈意见/);
    assert.equal(payload.side_effects.local_write, false);
  } finally {
    cleanup(home);
  }
});

test("template render bounds stdin and accepts a UTF-8 BOM", () => {
  const home = createHome();
  const args = ["render", "bank-office", "--input", "-", "--format", "markdown"];
  try {
    const accepted = runCli(home, args, {
      input: Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("# 标准输入标题\n\n正文。", "utf8"),
      ]),
    });
    const acceptedPayload = parseResult(accepted);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(acceptedPayload.code, "TEMPLATE_RENDER_READY");
    assert.match(acceptedPayload.data.html, /<h1[^>]*>标准输入标题<\/h1>/);

    const oversized = runCli(home, args, { input: Buffer.alloc(512 * 1024 + 1, 0x61) });
    const oversizedPayload = parseResult(oversized);
    assert.equal(oversized.status, 1);
    assert.equal(oversizedPayload.code, "TEMPLATE_INPUT_TOO_LARGE");
    assert.equal(oversizedPayload.side_effects.local_write, false);
  } finally {
    cleanup(home);
  }
});

test("template render rejects an existing output path and symlinked input", { skip: process.platform === "win32" }, () => {
  const home = createHome();
  const inputPath = join(home, "brief.md");
  const outputPath = join(home, "brief.html");
  const symlinkPath = join(home, "brief-link.md");
  try {
    writeFileSync(inputPath, "# 标题", "utf8");
    writeFileSync(outputPath, "do not overwrite", "utf8");
    symlinkSync(inputPath, symlinkPath);

    const existing = runCli(home, [
      "render",
      "bank-office",
      "--input",
      inputPath,
      "--output",
      outputPath,
    ]);
    const existingPayload = parseResult(existing);
    assert.notEqual(existing.status, 0);
    assert.equal(existingPayload.code, "TEMPLATE_OUTPUT_EXISTS");
    assert.equal(readFileSync(outputPath, "utf8"), "do not overwrite");

    const symlinked = runCli(home, ["render", "bank-office", "--input", symlinkPath]);
    const symlinkPayload = parseResult(symlinked);
    assert.notEqual(symlinked.status, 0);
    assert.equal(symlinkPayload.code, "TEMPLATE_INPUT_SYMLINK");
  } finally {
    cleanup(home);
  }
});

function installedSignature(home) {
  const appRoot = process.platform === "win32" ? join(home, "ZyMail", "app") : join(home, "zy-mail");
  return join(appRoot, "templates", "email", "signature.html");
}

test("template signature-create saves the confirmed HTML at the install root and preserves existing files", () => {
  const home = createHome();
  try {
    const path = installedSignature(home);
    const args = ["signature-create", "--input", "-"];
    const signature = '<div style="color: #003584"><strong>示例署名</strong></div>\n';
    const created = runCli(home, args, { input: signature });
    const payload = parseResult(created);

    assert.equal(created.status, 0, created.stdout);
    assert.equal(payload.code, "TEMPLATE_SIGNATURE_CREATED");
    assert.deepEqual(payload.data, { path, created: true });
    assert.equal(payload.side_effects.local_write, true);
    assert.equal(payload.side_effects.remote_read, false);
    assert.equal(payload.side_effects.remote_write, false);
    assert.equal(readFileSync(path, "utf8"), signature);
    assert.deepEqual(readdirSync(dirname(path)), ["signature.html"]);
    assert.equal(existsSync(join(home, "data")), false);
    assertNoSensitiveEcho(created, "示例署名");

    const profile = parseResult(runCli(home, ["show", "bank-office"])).data.profile;
    assert.equal(profile.signature, signature);

    for (const existing of [signature, ""]) {
      writeFileSync(path, existing, "utf8");
      const refused = runCli(home, args, { input: "<p>其他签名</p>" });
      const failure = parseResult(refused);
      assert.equal(refused.status, 1);
      assert.equal(failure.code, "EMAIL_TEMPLATE_SIGNATURE_EXISTS");
      assertReadOnlyEffects(failure);
      assert.equal(readFileSync(path, "utf8"), existing);
    }
  } finally {
    cleanup(home);
  }
});

test("template signature-create rejects unsafe HTML, bad encoding, and oversized input without writing", () => {
  const home = createHome();
  try {
    const path = installedSignature(home);
    for (const [input, code] of [
      ["<script>sample()</script>", "EMAIL_TEMPLATE_SIGNATURE_INVALID"],
      ["  \n", "EMAIL_TEMPLATE_SIGNATURE_INVALID"],
      [Buffer.from([0xff]), "TEMPLATE_INPUT_ENCODING_INVALID"],
      [Buffer.alloc(256 * 1024 + 1, 0x61), "TEMPLATE_INPUT_TOO_LARGE"],
    ]) {
      const result = runCli(home, ["signature-create", "--input", "-"], { input });
      const payload = parseResult(result);
      assert.equal(result.status, 1);
      assert.equal(payload.code, code);
      assertReadOnlyEffects(payload);
      assert.equal(existsSync(dirname(path)), false);
    }
  } finally {
    cleanup(home);
  }
});

test("template signature-create preserves a dangling link at the target", { skip: process.platform === "win32" }, () => {
  const home = createHome();
  try {
    const path = installedSignature(home);
    const missingTarget = join(home, "missing.html");
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(missingTarget, path);

    const refused = runCli(home, ["signature-create", "--input", "-"], { input: "<p>新签名</p>" });
    assert.equal(refused.status, 1);
    assert.equal(parseResult(refused).code, "EMAIL_TEMPLATE_SYMLINK");
    assert.equal(readlinkSync(path), missingTarget);
    assert.equal(existsSync(missingTarget), false);
  } finally {
    cleanup(home);
  }
});
