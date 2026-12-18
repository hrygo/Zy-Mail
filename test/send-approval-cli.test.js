import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

function fixture(request) {
  const home = mkdtempSync(join(tmpdir(), "zymail-send-approval-"));
  const input = join(home, "request.json");
  writeFileSync(input, JSON.stringify(request));
  return { home, input };
}

function run(home, args) {
  return spawnSync(process.execPath, [CLI, "send", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, ZYMAIL_POLICY_TEST: "1", NO_COLOR: "1" },
  });
}

function baseRequest() {
  return {
    to: ["recipient@example.test"],
    subject: "Approval preview",
    html: "<p>safe body</p>",
    mode: "new",
  };
}

test("send preview through the public CLI returns one agent envelope and never opens Coremail", () => {
  const fixture = fixtureFor(baseRequest());
  const result = run(fixture.home, ["--preview", "--input", fixture.input, "--agent-json"]);
  assert.equal(result.status, 10, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.command, "send");
  assert.equal(payload.status, "needs_user_action");
  assert.equal(payload.code, "APPROVAL_PENDING");
  assert.match(payload.data.approval_request_id, /^req_/);
  assert.equal(payload.data.approval_token, undefined);
  assert.equal(payload.side_effects.remote_write, false);
  assert.doesNotMatch(result.stdout + result.stderr, /ApiSession|Coremail|password|cookie/i);
});

test("legacy token cannot send changed input", () => {
  const fixture = fixtureFor(baseRequest());
  const preview = run(fixture.home, ["--preview", "--input", fixture.input, "--agent-json"]);
  const token = "zat_v1_" + "x".repeat(40);
  writeFileSync(fixture.input, JSON.stringify({ ...baseRequest(), html: "<p>changed body</p>" }));
  const result = run(fixture.home, ["--approval-token", token, "--input", fixture.input, "--agent-json"]);
  assert.equal(result.status, 10, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.status, "needs_user_action");
  assert.equal(payload.code, "UI_APPROVAL_REQUIRED");
  assert.equal(payload.side_effects.remote_write, false);
});

test("protected-recipient override must be approved in the UI", () => {
  const fixture = fixtureFor({ ...baseRequest(), to: ["protected-recipient@example.invalid"] });
  const preview = run(fixture.home, ["--preview", "--input", fixture.input, "--agent-json"]);
  const previewPayload = JSON.parse(preview.stdout);
  assert.equal(previewPayload.data.force_required, true);
  const result = run(fixture.home, ["--approval-token", "zat_v1_" + "x".repeat(40), "--input", fixture.input, "--agent-json"]);
  assert.equal(result.status, 10, result.stderr);
  assert.equal(JSON.parse(result.stdout).code, "UI_APPROVAL_REQUIRED");
});

test("agent approval path rejects the legacy boolean confirmation", () => {
  const fixture = fixtureFor(baseRequest());
  const result = run(fixture.home, ["--input", fixture.input, "--approved", "--agent-json"]);
  assert.equal(result.status, 10, result.stderr);
  assert.equal(JSON.parse(result.stdout).code, "UI_APPROVAL_REQUIRED");
});

test("changed attachments cannot restore the removed token send path", () => {
  const fixture = fixtureFor(baseRequest());
  writeFileSync(join(fixture.home, "config.toml"), `[attachments]\nimport_roots = [${JSON.stringify(fixture.home)}]\n`);
  const attached = join(fixture.home, "plan.docx");
  writeFileSync(attached, "DOCX");

  const preview = run(fixture.home, [
    "--input", fixture.input,
    "--attach", attached,
    "--preview",
    "--agent-json",
  ]);
  assert.equal(preview.status, 10, preview.stderr);
  const token = "zat_v1_" + "x".repeat(40);

  // Dropping --attach changes the request digest: the approval must be
  // rejected instead of silently sending without the attachment.
  const missingAttach = run(fixture.home, [
    "--input", fixture.input,
    "--approval-token", token,
    "--agent-json",
  ]);
  assert.equal(missingAttach.status, 10, missingAttach.stderr);
  const missingPayload = JSON.parse(missingAttach.stdout);
  assert.equal(missingPayload.code, "UI_APPROVAL_REQUIRED");
  assert.equal(missingPayload.side_effects.remote_write, false);
  assert.doesNotMatch(missingAttach.stdout + missingAttach.stderr, /ApiSession|Coremail/i);

  // A different attachment list must be rejected the same way.
  const otherAttach = run(fixture.home, [
    "--input", fixture.input,
    "--attach", join(fixture.home, "other.docx"),
    "--approval-token", token,
    "--agent-json",
  ]);
  assert.equal(otherAttach.status, 10, otherAttach.stderr);
  assert.equal(JSON.parse(otherAttach.stdout).code, "UI_APPROVAL_REQUIRED");
  assert.equal(JSON.parse(otherAttach.stdout).side_effects.remote_write, false);
});

function fixtureFor(request) {
  return fixture(request);
}
