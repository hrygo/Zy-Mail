import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const read = (rel) => readFileSync(resolve(ROOT, rel), "utf8");

const DESIGN = "docs/specs/design/2026-12-18-native-desktop-first-install-design.md";
const PRIVILEGED_COMMANDS = [
  "allow-get-desktop-runtime-status",
  "allow-enter-desktop-webui",
  "allow-confirm-legacy-cli-takeover",
  "allow-open-coremail-login-webview",
  "allow-complete-native-login",
  "allow-harvest-native-login-from-auth-window",
  "allow-get-desktop-preferences",
  "allow-set-tray-enabled",
  "allow-set-autostart-enabled",
  "allow-set-notifications-enabled",
  "allow-export-sanitized-diagnostics",
  "allow-get-cli-wrapper-status",
  "allow-install-cli-wrapper",
  "allow-renew-cli-wrapper",
  "allow-uninstall-cli-wrapper",
];

describe("desktop shell ACL and reference-doc contracts", () => {
  it("grants the 15 privileged commands only to the local capability, with no remote wildcard", () => {
    const raw = read("desktop/src-tauri/capabilities/default.json");
    const capability = JSON.parse(raw);
    assert.equal(Object.hasOwn(capability, "remote"), false, "static default capability must stay local-only");
    assert.notEqual(capability.local, false);
    assert.deepEqual(capability.windows, ["main"]);
    assert.equal(raw.includes("127.0.0.1:*"), false);
    assert.equal(raw.includes("localhost:*"), false);
    for (const permission of PRIVILEGED_COMMANDS) {
      assert.ok(capability.permissions.includes(permission), `missing ${permission}`);
    }
    const allowList = capability.permissions.filter((p) => p.startsWith("allow-"));
    assert.deepEqual([...allowList].sort(), [...PRIVILEGED_COMMANDS].sort());
  });

  it("registers a runtime capability for only the exact loopback origin and gates navigation on it", () => {
    const navigation = read("desktop/src-tauri/src/webui_navigation.rs");
    const commands = read("desktop/src-tauri/src/commands.rs");
    assert.equal(/\.remote\([^\n]*127\.0\.0\.1:\*/.test(navigation), false);
    assert.ok(navigation.includes(".local(false)"));
    assert.ok(navigation.includes(".remote(format!(\"{origin}/*\"))"));
    assert.ok(navigation.includes("url.host_str() != Some(\"127.0.0.1\")"));
    assert.ok(
      navigation.includes("if !ensure_webui_remote_capability(app, &parsed)"),
      "navigate_main_to_webui must refuse navigation when the scoped capability cannot be granted",
    );
    assert.ok(
      commands.includes("webui_navigation::navigate_main_to_webui"),
      "the enter_desktop_webui command must delegate to the gated navigation helper",
    );
  });

  it("aligns the design reference with the auth object union and memory-only session fallback", () => {
    const doc = read(DESIGN);
    assert.ok(doc.includes('"auth": object | null'));
    assert.equal(doc.includes('"auth": string | null'), false);
    assert.ok(doc.includes("memoryOnly: true"));
    assert.ok(doc.includes("绝不把明文 sid/cookie 写入磁盘"));
    assert.equal(doc.includes("降级为设备本地权限保护文件"), false);
  });
});
