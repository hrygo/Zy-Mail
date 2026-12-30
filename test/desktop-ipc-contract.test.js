import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const isolatedRoot = mkdtempSync(join(tmpdir(), "zymail-desktop-ipc-test-"));
Object.assign(process.env, {
  HOME: isolatedRoot,
  USERPROFILE: isolatedRoot,
  XDG_DATA_HOME: join(isolatedRoot, "share"),
  ZYMAIL_HOME: join(isolatedRoot, "coremail"),
});
after(() => rmSync(isolatedRoot, { recursive: true, force: true }));

const {
  CONTRACT_FILES,
  CONTRACT_VERSIONS,
  validateContract,
} = await import("../src/contracts/index.js");
const { sanitizeDesktopBootstrapNext, withDesktopEmbedMode } = await import("../src/webui/desktop-bootstrap-next.js");

const contract = (name) => JSON.parse(readFileSync(join(root, "contracts", CONTRACT_FILES[name]), "utf8"));
const src = (path) => readFileSync(join(root, path), "utf8");

const ALL_CAPABILITIES = ["status_query", "unread_overview", "sync_request", "login_request", "draft_open_review", "focus_window", "cancel"];
const IDEMPOTENCY_KEY = "idem-2026-0001";

const request = (overrides = {}) => ({
  schema_version: 1,
  protocol: "desktop-ipc-v1",
  protocol_version: "1.0",
  kind: "request",
  request_id: "req_2026_0001",
  principal: { kind: "cli" },
  action: "status_query",
  timeout_ms: 2000,
  ...overrides,
});

const statusResult = () => ({
  phase: "ready",
  ready: true,
  authenticated: true,
  holder: "coremail-standalone",
  app_version: "1.29.0",
  capabilities: ALL_CAPABILITIES,
});

const response = (action, result, overrides = {}) => ({
  schema_version: 1,
  protocol: "desktop-ipc-v1",
  protocol_version: "1.0",
  kind: "response",
  request_id: "req_2026_0001",
  action,
  ok: true,
  result,
  error: null,
  ...overrides,
});

const expectValid = (value) => {
  const result = validateContract("desktop-ipc-v1", value);
  assert.equal(result.valid, true, JSON.stringify(result.errors || []));
};

const expectInvalid = (value) => {
  const result = validateContract("desktop-ipc-v1", value);
  assert.equal(result.valid, false, "expected contract validation to reject the sample");
};

describe("desktop-ipc-v1 contract", () => {
  it("is registered as a Draft 2020-12 contract with the required action and error vocabulary", () => {
    assert.equal(CONTRACT_FILES["desktop-ipc-v1"], "desktop-ipc-v1.schema.json");
    assert.equal(CONTRACT_VERSIONS["desktop-ipc-v1"], "1.0");
    assert.equal(CONTRACT_FILES["deep-link-v1"], "deep-link-v1.schema.json");
    assert.equal(CONTRACT_FILES["forge-integration-v1"], "forge-integration-v1.schema.json");

    const schema = contract("desktop-ipc-v1");
    assert.match(schema.$schema, /draft\/2020-12\/schema/);
    assert.equal(schema.$id, "https://zymail.local/contracts/desktop-ipc-v1.schema.json");
    assert.deepEqual(schema.$defs.action.enum, [
      "negotiate",
      "status_query",
      "unread_overview",
      "sync_request",
      "login_request",
      "draft_open_review",
      "focus_window",
      "cancel",
    ]);
    assert.deepEqual(schema.$defs.capability.enum, ALL_CAPABILITIES);
    for (const code of [
      "INVALID_REQUEST",
      "UNSUPPORTED_PROTOCOL_VERSION",
      "UNSUPPORTED_CAPABILITY",
      "ACTION_NOT_ALLOWED",
      "IDEMPOTENCY_KEY_REQUIRED",
      "IDEMPOTENCY_CONFLICT",
      "REQUEST_TIMEOUT",
      "REQUEST_CANCELLED",
      "DESKTOP_IPC_UNAVAILABLE",
      "DESKTOP_NOT_READY",
      "AUTH_REQUIRED",
      "INTERNAL_ERROR",
    ]) {
      assert.ok(schema.$defs.error_code.enum.includes(code), code);
    }
    assert.equal(schema.$defs.timeout_ms.minimum, 100);
    assert.equal(schema.$defs.timeout_ms.maximum, 30000);
    assert.equal(schema.$defs.negotiate_result.properties.idempotency_window_ms.const, 600000);
    assert.deepEqual(schema.$defs.principal.properties.kind.enum, ["cli", "dsh-mail", "forge", "desktop-ui"]);
  });

  it("accepts every whitelisted action request and its matching success response", () => {
    const pairs = [
      [
        request({ action: "negotiate", capabilities: ["status_query", "unread_overview"] }),
        response("negotiate", { protocol_version: "1.0", capabilities: ["status_query", "unread_overview"], idempotency_window_ms: 600000 }),
      ],
      [request(), response("status_query", statusResult())],
      [
        request({ action: "unread_overview" }),
        response("unread_overview", {
          read_only: true,
          unread_total: 12,
          inbox_unread: 9,
          stale: false,
          captured_at: "2026-12-20T10:00:00Z",
          folders: [{ folder: "INBOX", unread: 9 }],
        }),
      ],
      [
        request({ action: "sync_request", idempotency_key: IDEMPOTENCY_KEY }),
        response("sync_request", { accepted: true, deduplicated: false, job_id: "job_1" }),
      ],
      [
        request({ action: "login_request", idempotency_key: IDEMPOTENCY_KEY }),
        response("login_request", { accepted: true, opened: true, needs_user_action: true }),
      ],
      [
        request({ action: "draft_open_review", idempotency_key: IDEMPOTENCY_KEY, params: { draft_id: "dr_abc123" } }),
        response("draft_open_review", { opened: true, draft_id: "dr_abc123", read_only: true, auto_approve: false, auto_send: false }),
      ],
      [
        request({ action: "focus_window", idempotency_key: IDEMPOTENCY_KEY }),
        response("focus_window", { focused: true }),
      ],
      [
        request({ action: "cancel", idempotency_key: IDEMPOTENCY_KEY, params: { target_request_id: "req_2026_0000" } }),
        response("cancel", { cancelled: true, target_request_id: "req_2026_0000" }),
      ],
    ];
    for (const [req, res] of pairs) {
      expectValid(req);
      expectValid(res);
    }
  });

  it("limits Forge to read-only status/unread overview and window focus", () => {
    const forge = (action, extra = {}) => request({ principal: { kind: "forge" }, action, ...extra });
    expectValid(forge("negotiate", { capabilities: ALL_CAPABILITIES }));
    expectValid(forge("status_query"));
    expectValid(forge("unread_overview"));
    expectValid(forge("focus_window", { idempotency_key: IDEMPOTENCY_KEY }));

    expectInvalid(forge("sync_request", { idempotency_key: IDEMPOTENCY_KEY }));
    expectInvalid(forge("login_request", { idempotency_key: IDEMPOTENCY_KEY }));
    expectInvalid(forge("draft_open_review", { idempotency_key: IDEMPOTENCY_KEY, params: { draft_id: "dr_abc123" } }));
    expectInvalid(forge("cancel", { idempotency_key: IDEMPOTENCY_KEY, params: { target_request_id: "req_2" } }));

    // The same actions remain available to the interactive principals.
    for (const kind of ["cli", "dsh-mail", "desktop-ui"]) {
      expectValid(request({ principal: { kind }, action: "sync_request", idempotency_key: IDEMPOTENCY_KEY }));
    }
  });

  it("requires idempotency keys, bounded timeouts and exact params for side-effecting actions", () => {
    expectInvalid(request({ action: "sync_request" }));
    expectInvalid(request({ action: "login_request", idempotency_key: "short" }));
    expectInvalid(request({ action: "focus_window", idempotency_key: "has space here" }));
    expectInvalid(request({ action: "draft_open_review", idempotency_key: IDEMPOTENCY_KEY }));
    expectInvalid(request({ action: "draft_open_review", idempotency_key: IDEMPOTENCY_KEY, params: { draft_id: "not_a_draft" } }));
    expectInvalid(request({ action: "draft_open_review", idempotency_key: IDEMPOTENCY_KEY, params: { draft_id: "dr_abc123", extra: 1 } }));
    expectInvalid(request({ action: "cancel", idempotency_key: IDEMPOTENCY_KEY }));
    expectInvalid(request({ action: "cancel", idempotency_key: IDEMPOTENCY_KEY, params: { target_request_id: "req 2" } }));
    expectInvalid(request({ action: "status_query", params: { draft_id: "dr_abc123" } }));
    expectInvalid(request({ timeout_ms: 99 }));
    expectInvalid(request({ timeout_ms: 30001 }));
    expectInvalid(request({ timeout_ms: "2000" }));
    expectInvalid(request({ action: "unknown_action" }));
    expectInvalid(request({ protocol_version: "2.0" }));
    expectInvalid(request({ extra: "not allowed" }));
    expectInvalid(request({ action: "negotiate" }));
    expectInvalid(request({ action: "negotiate", capabilities: ["not_a_capability"] }));
    expectInvalid(request({ action: "negotiate", capabilities: ["status_query", "status_query"] }));
  });

  it("uses stable error codes and keeps result/error mutually exclusive", () => {
    const failed = response("status_query", null, {
      ok: false,
      error: { code: "REQUEST_TIMEOUT", message: "The request timed out", retryable: true },
    });
    expectValid(failed);
    expectValid(response("status_query", null, {
      ok: false,
      error: { code: "DESKTOP_NOT_READY", message: "The desktop runtime is not ready yet", retryable: true, details: { phase: "starting_sidecar" } },
    }));

    expectInvalid(response("status_query", null, { ok: false, error: { code: "NOT_A_STABLE_CODE", message: "x", retryable: true } }));
    expectInvalid(response("status_query", null, { ok: false, error: { code: "REQUEST_TIMEOUT", message: "x", retryable: "yes" } }));
    expectInvalid(response("status_query", null, { ok: false, error: { code: "REQUEST_TIMEOUT", message: "x" } }));
    expectInvalid(response("status_query", statusResult(), { error: { code: "REQUEST_TIMEOUT", message: "x", retryable: true } }));
    expectInvalid(response("status_query", null, { ok: true }));
    expectInvalid(response("status_query", statusResult(), { ok: false }));
    expectInvalid(response("focus_window", { focused: true }, { action: "status_query" }));
    expectInvalid(response("draft_open_review", { opened: true, draft_id: "dr_abc123", auto_approve: true, auto_send: false }));
    expectInvalid(response("draft_open_review", { opened: true, draft_id: "dr_abc123", auto_approve: false, auto_send: false, read_only: false }));
  });

  it("keeps the deep-link actions aligned with deep-link-v1", () => {
    for (const [action, targetId] of [
      ["open", undefined],
      ["mail", "42"],
      ["draft-approve", "dr_abc123"],
      ["auth-login", undefined],
      ["view", "today"],
    ]) {
      const route = { schema_version: 1, scheme: "zy-mail", action, ...(targetId ? { targetId } : {}) };
      assert.equal(validateContract("deep-link-v1", route).valid, true, action);
    }
    const rustSource = src("desktop/src-tauri/src/deep_link.rs");
    for (const action of ["open", "mail", "draft-approve", "auth-login", "view"]) {
      assert.ok(rustSource.includes(`"${action}"`), action);
    }
  });
});

describe("zy-mail:// desktop registration", () => {
  it("declares the scheme for the Tauri deep-link plugin and macOS CFBundleURLTypes", () => {
    const config = JSON.parse(src("desktop/src-tauri/tauri.conf.json"));
    assert.deepEqual(config.plugins["deep-link"].desktop.schemes, ["zy-mail"]);
    assert.equal(config.plugins["deep-link"].desktop.name, "com.zymail.desktop.zy-mail");
    assert.equal(config.plugins["deep-link"].desktop.role, "Viewer");
    assert.equal(config.bundle.macOS.infoPlist, "Info.plist");

    const plist = src("desktop/src-tauri/Info.plist");
    assert.match(plist, /<key>CFBundleURLTypes<\/key>/);
    assert.match(plist, /<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>zy-mail<\/string>/);
    assert.match(plist, /<key>CFBundleURLName<\/key>\s*<string>com\.zymail\.desktop\.zy-mail<\/string>/);
    assert.match(plist, /<key>CFBundleTypeRole<\/key>\s*<string>Viewer<\/string>/);

    const cargo = src("desktop/src-tauri/Cargo.toml");
    assert.match(cargo, /tauri-plugin-deep-link = "2"/);
    assert.match(cargo, /tauri-plugin-single-instance = \{ version = "2", features = \["deep-link"\] \}/);
  });

  it("wires single-instance before deep-link handling and installs the listener in setup", () => {
    const lib = src("desktop/src-tauri/src/lib.rs");
    const singleInstance = lib.indexOf("tauri_plugin_single_instance::init(");
    const deepLinkPlugin = lib.indexOf("tauri_plugin_deep_link::init()");
    assert.ok(singleInstance > 0 && deepLinkPlugin > 0);
    assert.ok(singleInstance < deepLinkPlugin, "single-instance must be registered before the other plugins");
    assert.match(lib, /deep_link::install\(app\.handle\(\)\)/);
    assert.match(lib, /deep_link::DeepLinkState::default\(\)/);
    assert.match(lib, /deep_link::flush_ready_routes_for_app\(&app_handle\)/);
    assert.match(lib, /deep_link::enable_dispatch\(&app_handle\)/);
    assert.match(lib, /deep_link::start_ready_watcher\(app_handle\.clone\(\)\)/);

    const deepLink = src("desktop/src-tauri/src/deep_link.rs");
    assert.match(deepLink, /on_open_url\(/);
    assert.match(deepLink, /get_current\(\)/);
    assert.match(deepLink, /#\[cfg\(target_os = "windows"\)\]/);
    assert.match(deepLink, /register_all\(\)/);
    assert.match(deepLink, /is_allowed_webui_route/);
  });

  it("only lets the desktop bootstrap redirect to canonical deep-link navigation targets", () => {
    assert.equal(sanitizeDesktopBootstrapNext("/?view=mail&mail_id=42"), "/?view=mail&mail_id=42");
    assert.equal(sanitizeDesktopBootstrapNext("/?mail_draft_id=dr_abc123"), "/?mail_draft_id=dr_abc123");
    assert.equal(sanitizeDesktopBootstrapNext("/"), "/");
    for (const next of [
      undefined,
      null,
      42,
      "",
      "https://evil.example/",
      "//evil.example/",
      "/\\evil.example/",
      "/?view=mail&mail_id=0",
      "/?view=mail&mail_id=42&folder=outbound",
      "/?mail_draft_id=dr_abc&mail_approval_request_id=req_1",
      "/?view=mail&mail_id=42#fragment",
      "/?view=mail&mail_id=9007199254740992",
      "/?view=mail&mail_id=999999999999999999",
      "/api/health",
      "/?view=mail&mail_id=42\nSet-Cookie: x=1",
    ]) {
      assert.equal(sanitizeDesktopBootstrapNext(next), "/", String(next));
    }
    const server = src("src/adapters/sidecar/server.js");
    assert.match(server, /sanitizeDesktopBootstrapNext\(request\.query\?\.next\)/);
    assert.match(server, /withDesktopEmbedMode\(nextLocation\)/);
    assert.match(server, /\.header\("Location", desktopLocation\)/);
  });

  it("adds embed=desktop to every desktop bootstrap redirect", () => {
    assert.equal(withDesktopEmbedMode("/"), "/?embed=desktop");
    assert.equal(withDesktopEmbedMode("/?view=mail&mail_id=42"), "/?view=mail&mail_id=42&embed=desktop");
    assert.equal(withDesktopEmbedMode("/?mail_draft_id=dr_abc123"), "/?mail_draft_id=dr_abc123&embed=desktop");
  });
});

describe("desktop main-window webview capability presets", () => {
  it("enables native drag-drop attachment bridge while keeping the HTML5 drop fallback", () => {
    const config = JSON.parse(src("desktop/src-tauri/tauri.conf.json"));
    const main = config.app.windows.find((window) => window.label === "main");
    assert.ok(main);
    assert.equal(main.create, false);
    assert.equal(main.dragDropEnabled, true, "Tauri native file-drop enables OS drag/drop attachment reading and Quick Look");

    const commands = src("desktop/src-tauri/src/commands.rs");
    assert.match(commands, /pub struct DroppedFilesState/);
    assert.match(commands, /pub fn read_dropped_attachment\(/);
    assert.match(commands, /pub fn quick_look_file\(/);

    const compose = src("webui/src/components/ComposeMailView.tsx");
    assert.match(compose, /subscribeDesktopFileDrag/);
    assert.match(compose, /readDroppedAttachment/);
    assert.match(compose, /onDrop=\{handleDrop\}/);
    assert.match(compose, /event\.dataTransfer\.files/);
  });

  it("keeps shell navigations local and sends external/new-window links to the system handler", () => {
    const lib = src("desktop/src-tauri/src/lib.rs");
    const navigation = src("desktop/src-tauri/src/webui_navigation.rs");
    const cargo = src("desktop/src-tauri/Cargo.toml");

    assert.match(lib, /\.on_navigation\(webui_navigation::allow_main_window_navigation\)/);
    assert.match(lib, /\.on_new_window\(\|url, _features\|/);
    assert.match(lib, /tauri::webview::NewWindowResponse::Deny/);
    assert.match(navigation, /pub fn classify_main_window_navigation/);
    assert.match(navigation, /tauri_plugin_opener::open_url/);
    assert.match(navigation, /MainWindowNavigation::Block/);
    assert.match(navigation, /about:srcdoc/);
    assert.match(cargo, /tauri-plugin-opener = "~2\.5\.5"/, "pin the 2.5 line to keep the declared Rust 1.80 MSRV");
  });
});

describe("desktop main-window download handling", () => {
  it("builds the main window in setup from config so it can install a download handler", () => {
    const config = JSON.parse(src("desktop/src-tauri/tauri.conf.json"));
    const main = config.app.windows.find((window) => window.label === "main");
    assert.ok(main, "main window config must remain present for branding and sizing");
    assert.equal(main.create, false, "config must not auto-create the main window before the handler is attached");
    assert.equal(main.width, 1280);
    assert.equal(main.height, 840);
    assert.equal(main.minWidth, 960);
    assert.equal(main.minHeight, 640);

    const lib = src("desktop/src-tauri/src/lib.rs");
    assert.match(lib, /pub mod downloads;/);
    assert.match(lib, /WebviewWindowBuilder::from_config\(app\.handle\(\), &main_window_config\)\?/);
    assert.match(lib, /\.on_download\(downloads::handle_main_window_download\)/);
    const downloads = src("desktop/src-tauri/src/downloads.rs");
    assert.match(downloads, /DownloadEvent::Requested \{ url, destination \}/);
    assert.match(downloads, /available_download_destination\(destination\)/);
    assert.match(downloads, /DownloadEvent::Finished \{ url, path, success \}/);
  });
});
