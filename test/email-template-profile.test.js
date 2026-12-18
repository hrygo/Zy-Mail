import assert from "node:assert/strict";
import fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";

const previousZymailHome = process.env.ZYMAIL_HOME;
const previousXdgDataHome = process.env.XDG_DATA_HOME;
const previousLocalAppData = process.env.LOCALAPPDATA;
const previousAppData = process.env.APPDATA;
const isolatedHome = mkdtempSync(join(tmpdir(), "zymail-email-template-test-home-"));
process.env.ZYMAIL_HOME = isolatedHome;
process.env.XDG_DATA_HOME = join(isolatedHome, "xdg-data");
process.env.LOCALAPPDATA = join(isolatedHome, "local-app-data");
process.env.APPDATA = join(isolatedHome, "app-data");

const { paths } = await import("../src/paths.js");
const {
  createEmailTemplateStore,
  EMAIL_SIGNATURE_PATH,
  resolveEmailSignaturePath,
} = await import("../src/services/email-template-profile.js");

after(() => {
  if (previousZymailHome === undefined) delete process.env.ZYMAIL_HOME;
  else process.env.ZYMAIL_HOME = previousZymailHome;
  if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousXdgDataHome;
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = previousLocalAppData;
  if (previousAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = previousAppData;
  rmSync(isolatedHome, { recursive: true, force: true });
});

const REQUIRED_FILES = ["manifest.json", "style.yaml", "voice.md", "layout.html", "signature.html"];
const INIT_FILES = ["manifest.json", "style.yaml", "voice.md", "layout.html"];
const MODES = ["direct", "reply", "threaded-forward"];

function makeManifest(id, overrides = {}) {
  return {
    schemaVersion: 1,
    id,
    name: `${id} template`,
    version: "1.0.0",
    modes: [...MODES],
    ...overrides,
  };
}

function makeStyle(overrides = {}) {
  return {
    fontFamily: "system-ui",
    fontSize: "16px",
    lineHeight: 1.75,
    color: "#1f2937",
    backgroundColor: "#ffffff",
    accentColor: "#1d4ed8",
    maxWidth: "720px",
    ...overrides,
  };
}

function makeLayout() {
  return [
    '<div data-mail-block="greeting">称谓</div>',
    '<div data-mail-block="body">正文</div>',
    '<div data-mail-block="closing">结语</div>',
  ].join("\n");
}

function writeTemplate(root, id, overrides = {}) {
  const packageRoot = join(root, id);
  mkdirSync(packageRoot, { recursive: true });
  const files = {
    "manifest.json": JSON.stringify(makeManifest(id, overrides.manifest), null, 2),
    "style.yaml": JSON.stringify(makeStyle(overrides.style), null, 2),
    "voice.md": overrides.voice ?? "使用事实、简洁、正式的中文商务表达。\n",
    "layout.html": overrides.layout ?? makeLayout(),
    "signature.html": overrides.signature ?? "",
  };
  for (const file of REQUIRED_FILES) {
    if (overrides.missing?.includes(file)) continue;
    writeFileSync(join(packageRoot, file), files[file]);
  }
  return packageRoot;
}

function makeRoots(prefix = "zymail-email-template-profile-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return {
    root,
    builtinRoot: join(root, "builtin"),
    userRoot: join(root, "user"),
  };
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

test("loads a complete built-in profile and records per-file provenance", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha");
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    const profile = store.load("alpha");
    assert.equal(profile.id, "alpha");
    assert.deepEqual(profile.manifest, makeManifest("alpha"));
    assert.deepEqual(profile.style, makeStyle());
    assert.equal(profile.voice.includes("事实"), true);
    assert.equal(profile.layout.includes('data-mail-block="body"'), true);
    assert.equal(profile.signature, "");
    assert.deepEqual(profile.provenance, {
      "manifest.json": "builtin",
      "style.yaml": "builtin",
      "voice.md": "builtin",
      "layout.html": "builtin",
      "signature.html": "builtin",
    });
  } finally {
    cleanup(root);
  }
});

test("applies user overrides per file and falls back to missing built-in counterparts", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha", { signature: "builtin signature" });
    writeTemplate(userRoot, "alpha", {
      voice: "用户话术覆盖\n",
      signature: "用户签名覆盖",
      missing: ["manifest.json", "style.yaml", "layout.html"],
    });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    const profile = store.load("alpha");
    assert.equal(profile.voice, "用户话术覆盖\n");
    assert.equal(profile.signature, "用户签名覆盖");
    assert.deepEqual(profile.provenance, {
      "manifest.json": "builtin",
      "style.yaml": "builtin",
      "voice.md": "user",
      "layout.html": "builtin",
      "signature.html": "user",
    });
  } finally {
    cleanup(root);
  }
});

test("accepts a UTF-8 BOM in user template files", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha");
    const userManifest = join(writeTemplate(userRoot, "alpha", { missing: ["style.yaml", "voice.md", "layout.html"] }), "manifest.json");
    writeFileSync(userManifest, `\uFEFF${readFileSync(userManifest, "utf8")}`, "utf8");
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    const profile = store.load("alpha");
    assert.equal(profile.manifest.id, "alpha");
    assert.equal(profile.provenance["manifest.json"], "user");
  } finally {
    cleanup(root);
  }
});

test("does not create a missing user root during read-only discovery or loading", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha");
    assert.equal(existsSync(userRoot), false);
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    assert.equal(store.list().length, 1);
    store.load("alpha");
    assert.equal(existsSync(userRoot), false);
  } finally {
    cleanup(root);
  }
});

test("sees a user root created after the store was constructed", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha", { voice: "builtin voice\n" });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });
    assert.equal(store.load("alpha").provenance["voice.md"], "builtin");

    writeTemplate(userRoot, "alpha", { voice: "late user voice\n" });
    assert.equal(store.load("alpha").voice, "late user voice\n");
    assert.equal(store.load("alpha").provenance["voice.md"], "user");
  } finally {
    cleanup(root);
  }
});

test("loads an optional installed signature path and defaults to no signature when absent", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  const installRoot = join(root, "install");
  const installedSignature = join(installRoot, "signature.html");
  try {
    writeTemplate(builtinRoot, "alpha");
    fs.unlinkSync(join(builtinRoot, "alpha", "signature.html"));
    mkdirSync(installRoot, { recursive: true });
    const store = createEmailTemplateStore({ builtinRoot, userRoot, signaturePath: installedSignature });

    assert.equal(store.load("alpha").signature, "");
    assert.equal(Object.hasOwn(store.load("alpha").provenance, "signature.html"), false);

    const installed = "<p>安装目录签名</p>\n";
    writeFileSync(installedSignature, installed);
    const profile = store.load("alpha");
    assert.equal(profile.signature, installed);
    assert.equal(profile.provenance["signature.html"], "install");
  } finally {
    cleanup(root);
  }
});

test("prefers the installed shared signature over user and builtin template signatures", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  const installedSignature = join(root, "install-signature.html");
  try {
    writeTemplate(builtinRoot, "alpha", { signature: "<p>模板签名</p>" });
    writeTemplate(userRoot, "alpha", { signature: "<p>用户模板签名</p>" });
    writeFileSync(installedSignature, "<p>安装签名</p>");
    const store = createEmailTemplateStore({ builtinRoot, userRoot, signaturePath: installedSignature });

    const profile = store.load("alpha");
    assert.equal(profile.signature, "<p>安装签名</p>");
    assert.equal(profile.provenance["signature.html"], "install");

    writeFileSync(installedSignature, "");
    assert.equal(store.load("alpha").signature, "");
    assert.equal(store.load("alpha").provenance["signature.html"], "install");

    fs.unlinkSync(installedSignature);
    assert.equal(store.load("alpha").signature, "<p>用户模板签名</p>");
    assert.equal(store.load("alpha").provenance["signature.html"], "user");
  } finally {
    cleanup(root);
  }
});

test("fails closed for a symlinked or invalid installed signature", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  const installedSignature = join(root, "install-signature.html");
  const outsideSignature = join(root, "outside-signature.html");
  try {
    writeTemplate(builtinRoot, "alpha", { signature: "<p>可用的模板签名</p>" });
    writeFileSync(outsideSignature, "<p>外部签名</p>");
    symlinkSync(outsideSignature, installedSignature);
    const store = createEmailTemplateStore({ builtinRoot, userRoot, signaturePath: installedSignature });

    assert.throws(
      () => store.load("alpha"),
      (error) => error?.code === "EMAIL_TEMPLATE_SIGNATURE_SYMLINK",
    );

    fs.unlinkSync(installedSignature);
    writeFileSync(installedSignature, Buffer.from([0xc3, 0x28]));
    assert.throws(
      () => store.load("alpha"),
      (error) => error?.code === "EMAIL_TEMPLATE_ENCODING_INVALID" && error.message.includes("signature.html"),
    );
  } finally {
    cleanup(root);
  }
});

test("resolves the shared email signature from the installation root", () => {
  const expected = process.platform === "win32"
    ? join(process.env.LOCALAPPDATA, "ZyMail", "app", "templates", "email", "signature.html")
    : join(process.env.XDG_DATA_HOME, "zy-mail", "templates", "email", "signature.html");
  assert.equal(EMAIL_SIGNATURE_PATH, expected);

  const installedRoot = join(process.env.XDG_DATA_HOME, "custom-install");
  const versionedPackageRoot = join(installedRoot, "versions", "9.9.9", "node_modules", "zymail");
  assert.equal(
    resolveEmailSignaturePath({ packageRoot: versionedPackageRoot }),
    join(installedRoot, "templates", "email", "signature.html"),
  );
  assert.equal(
    resolveEmailSignaturePath({ packageRoot: join(installedRoot, "current", "node_modules", "zymail") }),
    join(installedRoot, "templates", "email", "signature.html"),
  );
});

test("default store discovers the packaged professional-formal template", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "zymail-email-template-default-home-"));
  try {
    const modulePath = resolve(import.meta.dirname, "../src/services/email-template-profile.js");
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `const { emailTemplateStore } = await import(${JSON.stringify(modulePath)}); console.log(JSON.stringify({ list: emailTemplateStore.list(), profile: emailTemplateStore.load("professional-formal") }));`,
    ], {
      cwd: resolve(import.meta.dirname, ".."),
      env: { ...process.env, ZYMAIL_HOME: tempHome },
      encoding: "utf8",
    });
    assert.equal(child.status, 0, child.stderr);
    const { list, profile } = JSON.parse(child.stdout);
    const result = list.find((entry) => entry.id === "professional-formal");
    assert.ok(result, "professional-formal must be discoverable");
    assert.equal(result.valid, true);
  assert.deepEqual(profile.style, {
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft YaHei', sans-serif",
    fontSize: "16px",
    lineHeight: 1.75,
    color: "#1f2937",
    backgroundColor: "#ffffff",
    accentColor: "#1d4ed8",
    maxWidth: "720px",
  });
  assert.deepEqual(profile.manifest.modes, MODES);
  assert.equal(profile.signature, "");
  assert.equal(Object.hasOwn(profile.provenance, "signature.html"), false);
  assert.equal(paths.mailTemplates, resolve(paths.home, "data", "mail-templates"));
  } finally {
    cleanup(tempHome);
  }
});

test("rejects invalid IDs before any path lookup", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha");
    const terminalControlIds = ["alpha\n", "alpha\r", "alpha\u2028", "alpha\u2029"];
    for (const id of terminalControlIds) mkdirSync(join(builtinRoot, id), { recursive: true });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });
    for (const id of [
      "../alpha",
      "alpha/../outside",
      ".",
      "",
      "UPPER",
      "a_underscore",
      "a".repeat(65),
      "alpha\n",
      "alpha\r",
      "alpha\u2028",
      "alpha\u2029",
    ]) {
      assert.throws(
        () => store.load(id),
        (error) => error?.code === "EMAIL_TEMPLATE_ID_INVALID",
        `expected ${JSON.stringify(id)} to be rejected with ID_INVALID`,
      );
    }
    assert.equal(store.list().some(({ id }) => terminalControlIds.includes(id)), false);
  } finally {
    cleanup(root);
  }
});

test("rejects symlinked roots and files without falling back", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  const outsideRoot = join(root, "outside");
  try {
    writeTemplate(builtinRoot, "alpha", { voice: "builtin voice\n" });
    writeTemplate(outsideRoot, "alpha", { voice: "outside voice\n" });
    mkdirSync(join(userRoot, "alpha"), { recursive: true });
    symlinkSync(join(outsideRoot, "alpha", "voice.md"), join(userRoot, "alpha", "voice.md"));

    const store = createEmailTemplateStore({ builtinRoot, userRoot });
    assert.throws(() => store.load("alpha"), /symlink|symbolic|regular|read/i);

    const linkedRoot = join(root, "linked-root");
    symlinkSync(builtinRoot, linkedRoot, "dir");
    assert.throws(() => createEmailTemplateStore({ builtinRoot: linkedRoot, userRoot }), /root|symlink|symbolic/i);
  } finally {
    cleanup(root);
  }
});

test("does not fall back when a user override exists but is malformed or oversized", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha", { voice: "builtin voice\n" });
    writeTemplate(userRoot, "alpha");
    writeFileSync(join(userRoot, "alpha", "manifest.json"), "{ malformed");
    const store = createEmailTemplateStore({ builtinRoot, userRoot });
    assert.throws(() => store.load("alpha"), /manifest|parse|invalid|read/i);

    writeFileSync(join(userRoot, "alpha", "manifest.json"), `${JSON.stringify(makeManifest("alpha"))}\n`);
    writeFileSync(join(userRoot, "alpha", "voice.md"), "x".repeat(256 * 1024 + 1));
    assert.throws(() => store.load("alpha"), /size|large|bound|voice/i);
  } finally {
    cleanup(root);
  }
});

test("rejects invalid UTF-8 in a user voice override without falling back", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha", { voice: "builtin voice\n" });
    writeTemplate(userRoot, "alpha");
    writeFileSync(join(userRoot, "alpha", "voice.md"), Buffer.from([0x23, 0x20, 0xc3, 0x28, 0x0a]));
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    assert.throws(
      () => store.load("alpha"),
      (error) => error?.code === "EMAIL_TEMPLATE_ENCODING_INVALID" && error.message.includes("voice.md"),
    );
  } finally {
    cleanup(root);
  }
});

test("rejects invalid UTF-8 embedded in a user manifest JSON string", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha");
    writeTemplate(userRoot, "alpha");
    const prefix = Buffer.from('{"schemaVersion":1,"id":"alpha","name":"');
    const invalidName = Buffer.from([0xc3, 0x28]);
    const suffix = Buffer.from('","version":"1.0.0","modes":["direct","reply","threaded-forward"]}');
    writeFileSync(join(userRoot, "alpha", "manifest.json"), Buffer.concat([prefix, invalidName, suffix]));
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    assert.throws(
      () => store.load("alpha"),
      (error) => error?.code === "EMAIL_TEMPLATE_ENCODING_INVALID" && error.message.includes("manifest.json"),
    );
  } finally {
    cleanup(root);
  }
});

test("preserves valid Chinese, emoji, and replacement characters while removing a leading BOM", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    const voice = "\ufeff中文 😀 literal replacement: �\n";
    writeTemplate(builtinRoot, "alpha", { voice });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    assert.equal(store.load("alpha").voice, voice.slice(1));
  } finally {
    cleanup(root);
  }
});

test("reports missing, malformed, and oversized built-in packages independently in list", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "good");
    writeTemplate(builtinRoot, "missing", { missing: ["layout.html"] });
    writeTemplate(builtinRoot, "malformed", { manifest: "not used" });
    writeFileSync(join(builtinRoot, "malformed", "manifest.json"), "{ bad json");
    writeTemplate(builtinRoot, "oversized");
    writeFileSync(join(builtinRoot, "oversized", "voice.md"), "x".repeat(256 * 1024 + 1));
    writeTemplate(builtinRoot, "Bad-id");
    mkdirSync(join(builtinRoot, "not_valid"), { recursive: true });
    writeFileSync(join(builtinRoot, "not_valid", "manifest.json"), "{}");

    const store = createEmailTemplateStore({ builtinRoot, userRoot });
    const entries = store.list();
    assert.deepEqual(entries.map(({ id }) => id), ["good", "malformed", "missing", "oversized"]);
    assert.equal(entries.find(({ id }) => id === "good").valid, true);
    for (const id of ["malformed", "missing", "oversized"]) {
      const entry = entries.find((candidate) => candidate.id === id);
      assert.equal(entry.valid, false);
      assert.equal(typeof entry.error, "string");
      assert.equal(entry.error.includes(builtinRoot), false);
    }
  } finally {
    cleanup(root);
  }
});

test("keeps a broken user-only package isolated from valid built-ins", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "good");
    writeTemplate(userRoot, "broken", { missing: ["manifest.json"] });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    const entries = store.list();
    assert.deepEqual(entries.map(({ id }) => id), ["broken", "good"]);
    assert.equal(entries.find(({ id }) => id === "good").valid, true);
    assert.equal(entries.find(({ id }) => id === "broken").valid, false);
  } finally {
    cleanup(root);
  }
});

test("initializes a complete user override package from a validated built-in", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha", {
      voice: "内置正式话术\n",
      signature: "<p>内置签名占位</p>",
    });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    assert.deepEqual(store.init("alpha"), { id: "alpha", created: true });
    for (const fileName of INIT_FILES) {
      assert.equal(
        readFileSync(join(userRoot, "alpha", fileName), "utf8"),
        readFileSync(join(builtinRoot, "alpha", fileName), "utf8"),
        `${fileName} must be copied byte-for-byte`,
      );
    }
    assert.equal(existsSync(join(userRoot, "alpha", "signature.html")), false);
    assert.deepEqual(store.load("alpha").provenance, {
      ...Object.fromEntries(INIT_FILES.map((fileName) => [fileName, "user"])),
      "signature.html": "builtin",
    });
  } finally {
    cleanup(root);
  }
});

test("rejects a second initialization without overwriting user edits", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha", { voice: "builtin voice\n" });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });
    store.init("alpha");
    const editedVoice = "用户已经编辑的正式话术\n";
    writeFileSync(join(userRoot, "alpha", "voice.md"), editedVoice);

    assert.throws(
      () => store.init("alpha"),
      (error) => error?.code === "EMAIL_TEMPLATE_EXISTS",
    );
    assert.equal(readFileSync(join(userRoot, "alpha", "voice.md"), "utf8"), editedVoice);
  } finally {
    cleanup(root);
  }
});

test("rejects an existing target symlink and a symlinked parent without writing through", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  const outsideRoot = join(root, "outside");
  try {
    writeTemplate(builtinRoot, "alpha");
    writeTemplate(outsideRoot, "alpha", { voice: "outside voice\n" });
    mkdirSync(userRoot, { recursive: true });
    symlinkSync(join(outsideRoot, "alpha"), join(userRoot, "alpha"), "dir");
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    assert.throws(() => store.init("alpha"), /exists|symlink|symbolic/i);
    assert.equal(readFileSync(join(outsideRoot, "alpha", "voice.md"), "utf8"), "outside voice\n");

    const realParent = join(root, "real-parent");
    const linkedParent = join(root, "linked-parent");
    mkdirSync(realParent);
    symlinkSync(realParent, linkedParent, "dir");
    const linkedUserRoot = join(linkedParent, "user");
    const linkedStore = createEmailTemplateStore({ builtinRoot, userRoot: linkedUserRoot });

    assert.throws(
      () => linkedStore.init("alpha"),
      (error) => error?.code === "EMAIL_TEMPLATE_SYMLINK",
    );
    assert.equal(existsSync(join(realParent, "user")), false);
  } finally {
    cleanup(root);
  }
});

test("validates the built-in before creating any user package", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  try {
    writeTemplate(builtinRoot, "alpha", { missing: ["layout.html"] });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    assert.throws(
      () => store.init("alpha"),
      (error) => error?.code === "EMAIL_TEMPLATE_FILE_MISSING",
    );
    assert.equal(existsSync(userRoot), false);
  } finally {
    cleanup(root);
  }
});

test("cleans only files owned by a failed initialization and keeps a concurrent file", () => {
  const { root, builtinRoot, userRoot } = makeRoots();
  const originalOpenSync = fs.openSync;
  try {
    writeTemplate(builtinRoot, "alpha");
    mkdirSync(userRoot, { recursive: true });
    const store = createEmailTemplateStore({ builtinRoot, userRoot });

    fs.openSync = (...args) => {
      const filePath = String(args[0]);
      if (filePath === join(userRoot, "alpha", "layout.html")) {
        writeFileSync(join(userRoot, "alpha", "concurrent.txt"), "keep me");
        throw new Error("injected local write failure");
      }
      return originalOpenSync(...args);
    };
    syncBuiltinESMExports();

    assert.throws(() => store.init("alpha"), /write|init|injected|failed/i);
    assert.equal(existsSync(join(userRoot, "alpha", "manifest.json")), false);
    assert.equal(existsSync(join(userRoot, "alpha", "style.yaml")), false);
    assert.equal(existsSync(join(userRoot, "alpha", "voice.md")), false);
    assert.equal(readFileSync(join(userRoot, "alpha", "concurrent.txt"), "utf8"), "keep me");
    assert.deepEqual(readdirSync(join(userRoot, "alpha")), ["concurrent.txt"]);
  } finally {
    fs.openSync = originalOpenSync;
    syncBuiltinESMExports();
    cleanup(root);
  }
});
