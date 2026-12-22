import assert from "node:assert/strict";
import test from "node:test";

import {
  DEEP_LINK_SCHEME,
  NATIVE_APP_BUNDLE_ID,
  NATIVE_APP_DOWNLOAD_URL,
  NATIVE_APP_HOLDER,
  createNativeAppService,
  deepLinkDraftApprove,
  deepLinkFor,
  deepLinkLogin,
  deepLinkMail,
  deepLinkOpen,
  detectNativeAppInstalled,
  nativeAppCandidatePaths,
} from "../src/native-app.mjs";
import { validateContract } from "../../../src/contracts/index.js";

const valid = (value) => {
  const result = validateContract("deep-link-v1", value);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
};

test("the four fixed deep links are navigation-only and schema-valid", () => {
  assert.equal(deepLinkOpen(), "zy-mail://open");
  assert.equal(deepLinkLogin(), "zy-mail://auth/login");
  assert.equal(deepLinkMail("42"), "zy-mail://mail/42");
  assert.equal(deepLinkDraftApprove("dr_abc-123"), "zy-mail://draft/dr_abc-123/approve");
  assert.equal(DEEP_LINK_SCHEME, "zy-mail");
  assert.equal(NATIVE_APP_BUNDLE_ID, "com.zymail.desktop");

  valid(deepLinkFor("open"));
  valid(deepLinkFor("login"));
  valid(deepLinkFor("mail", "42"));
  valid(deepLinkFor("review_draft", "dr_abc"));
  assert.equal(deepLinkFor("review_draft", "dr_abc").action, "draft-approve");
  assert.equal(deepLinkFor("login").action, "auth-login");
  assert.equal(deepLinkFor("open").targetId, undefined);
});

test("deep link builders reject malformed ids instead of interpolating them", () => {
  for (const id of ["", "0", "042", "abc", "42?x=1", "42#frag", "4".repeat(19), null, undefined]) {
    assert.equal(deepLinkMail(id), null, JSON.stringify(id));
  }
  assert.equal(deepLinkMail(42), "zy-mail://mail/42");
  for (const id of ["", "dr_", "not-a-draft", "dr_bad space", "dr_a/b", "dr_" + "x".repeat(121), null]) {
    assert.equal(deepLinkDraftApprove(id), null, JSON.stringify(id));
  }
  assert.equal(deepLinkFor("mail"), null);
  assert.equal(deepLinkFor("review_draft"), null);
  assert.equal(deepLinkFor("unknown"), null);
  assert.equal(deepLinkFor("mail", "42", "bad request id"), null);
  assert.equal(deepLinkFor("mail", "42", "req-1").requestId, "req-1");
});

test("deep links never carry query, fragment, credentials or mail content", () => {
  for (const link of [deepLinkOpen(), deepLinkLogin(), deepLinkMail("42"), deepLinkDraftApprove("dr_abc")]) {
    const url = new URL(link);
    assert.equal(url.protocol, "zy-mail:");
    assert.equal(url.search, "");
    assert.equal(url.hash, "");
    assert.equal(url.username, "");
    assert.equal(url.password, "");
  }
});

test("native app candidate paths cover macOS and Windows and nothing on Linux", () => {
  const darwin = nativeAppCandidatePaths({ platform: "darwin", home: "/Users/someone" });
  assert.deepEqual(darwin, [
    "/Applications/小原 Mail.app",
    "/Users/someone/Applications/小原 Mail.app",
    "/Applications/Zy-Mail.app",
    "/Users/someone/Applications/Zy-Mail.app",
  ]);

  const windows = nativeAppCandidatePaths({ platform: "win32", home: "C:\\Users\\someone", env: { LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local" } });
  assert.equal(windows.length, 5);
  assert.ok(windows.every((entry) => /(?:小原 Mail|Zy-Mail)\.exe$/u.test(entry)));
  assert.ok(windows[0].includes("Local") && windows[0].includes("小原 Mail"));

  const windowsFallback = nativeAppCandidatePaths({ platform: "win32", home: "C:\\Users\\someone", env: {} });
  assert.ok(windowsFallback[0].includes("AppData") && windowsFallback[0].includes("Local") && windowsFallback[0].includes("小原 Mail"));

  assert.deepEqual(nativeAppCandidatePaths({ platform: "linux", home: "/home/someone" }), []);
});

test("detectNativeAppInstalled probes only the bounded candidate list", () => {
  const seen = [];
  assert.equal(detectNativeAppInstalled({ platform: "darwin", home: "/Users/someone", exists: (path) => { seen.push(path); return path === "/Users/someone/Applications/Zy-Mail.app"; } }), true);
  assert.deepEqual(seen, [
    "/Applications/小原 Mail.app",
    "/Users/someone/Applications/小原 Mail.app",
    "/Applications/Zy-Mail.app",
    "/Users/someone/Applications/Zy-Mail.app",
  ]);

  assert.equal(detectNativeAppInstalled({ platform: "darwin", home: "/Users/someone", exists: () => false }), false);
  assert.equal(detectNativeAppInstalled({ platform: "linux", home: "/home/someone", exists: () => { throw new Error("must not probe"); } }), false);
  assert.equal(detectNativeAppInstalled({ platform: "darwin", candidates: ["/x.app"], exists: () => { throw new Error("unreadable"); } }), false);
  assert.equal(detectNativeAppInstalled({ platform: "darwin", candidates: [], exists: () => true }), false);
});

test("detectNativeAppInstalled finds a branded macOS bundle by CFBundleIdentifier", () => {
  const brandedPlist = "/Applications/Branded Mail.app/Contents/Info.plist";
  const otherPlist = "/Applications/Other.app/Contents/Info.plist";
  const found = detectNativeAppInstalled({
    platform: "darwin",
    home: "/Users/someone",
    env: {},
    exists: (path) => path === brandedPlist || path === otherPlist,
    readdir: (dir) => (dir === "/Applications" ? ["Other.app", "Branded Mail.app", "readme.txt"] : []),
    readFile: (path) => {
      if (path === otherPlist) {
        return "<plist><dict><key>CFBundleIdentifier</key><string>com.other.app</string></dict></plist>";
      }
      if (path === brandedPlist) {
        return "<plist><dict><key>CFBundleIdentifier</key><string>com.zymail.desktop</string></dict></plist>";
      }
      throw new Error("unexpected read");
    },
  });
  assert.equal(found, true);

  const absent = detectNativeAppInstalled({
    platform: "darwin",
    home: "/Users/someone",
    env: {},
    exists: (path) => path === otherPlist,
    readdir: (dir) => (dir === "/Applications" ? ["Other.app"] : []),
    readFile: () => "<plist><dict><key>CFBundleIdentifier</key><string>com.other.app</string></dict></plist>",
  });
  assert.equal(absent, false);
});

test("detectNativeAppInstalled finds a branded desktop app via cli-wrapper.json metadata", () => {
  const metadataPath = "/Users/someone/.zymail/run/cli-wrapper.json";
  const appExec = "/Applications/Branded Mail.app/Contents/MacOS/zy-mail-desktop";
  const found = detectNativeAppInstalled({
    platform: "darwin",
    home: "/Users/someone",
    env: {},
    exists: (path) => path === metadataPath || path === appExec,
    readdir: () => [],
    readFile: (path) => {
      assert.equal(path, metadataPath);
      return JSON.stringify({ schemaVersion: 1, appExecutablePath: appExec });
    },
  });
  assert.equal(found, true);

  const missingExecutable = detectNativeAppInstalled({
    platform: "win32",
    home: "C:\\Users\\someone",
    env: { ZYMAIL_HOME: "/tmp/custom-zymail" },
    exists: (path) => path.endsWith("cli-wrapper.json"),
    readFile: () => JSON.stringify({ schemaVersion: 1, appExecutablePath: "C:\\Users\\someone\\AppData\\Local\\BrandedMail\\BrandedMail.exe" }),
  });
  assert.equal(missingExecutable, false);
});

test("a running native app is discovered through its attach channel", async () => {
  const service = createNativeAppService({
    platform: "darwin", home: "/Users/someone", guideUrl: () => "http://127.0.0.1:1234/dsh-mail/install-guide",
    discover: async () => ({ attached: true, origin: "http://127.0.0.1:5555", port: 5555, holder: "coremail-standalone" }),
    exists: () => false,
  });
  const view = await service.probe();
  assert.equal(view.state, "running");
  assert.equal(view.installed, true);
  assert.equal(view.running, true);
  assert.equal(view.holder, NATIVE_APP_HOLDER);
  assert.equal(view.platform_supported, true);
  assert.equal(view.download_url, NATIVE_APP_DOWNLOAD_URL);
  assert.equal(view.install_guide_url, "http://127.0.0.1:1234/dsh-mail/install-guide");
  assert.deepEqual(view.deep_links, { open: "zy-mail://open", login: "zy-mail://auth/login" });
  assert.equal(view.attach, undefined, "the public probe never leaks the attach origin");

  const withAttach = await service.probe({ withAttach: true });
  assert.deepEqual(withAttach.attach, { origin: "http://127.0.0.1:5555", port: 5555, holder: NATIVE_APP_HOLDER });
  assert.equal(JSON.stringify(view).includes("5555"), false, "the attach origin port is not public");
  assert.equal(JSON.stringify(view).includes("/Users"), false);
});

test("an installed-but-stopped app is installed; an absent one is missing", async () => {
  const installed = createNativeAppService({
    platform: "darwin", home: "/Users/someone", discover: async () => null,
    exists: (path) => path === "/Applications/小原 Mail.app",
  });
  const stopped = await installed.probe();
  assert.equal(stopped.state, "installed");
  assert.equal(stopped.installed, true);
  assert.equal(stopped.running, false);
  assert.equal(stopped.holder, null);
  assert.equal(stopped.attach, undefined);

  const absent = createNativeAppService({ platform: "darwin", home: "/Users/someone", discover: async () => null, exists: () => false });
  const missing = await absent.probe();
  assert.equal(missing.state, "missing");
  assert.equal(missing.installed, false);
  assert.equal(missing.running, false);
});

test("linux reports platform_supported false without probing installation", async () => {
  let existsCalls = 0;
  const service = createNativeAppService({ platform: "linux", home: "/home/someone", discover: async () => null, exists: () => { existsCalls += 1; return true; } });
  const view = await service.probe();
  assert.equal(service.supported, false);
  assert.equal(view.platform_supported, false);
  assert.equal(view.state, "missing");
  assert.equal(existsCalls, 0);
});

test("a throwing discovery or guide getter degrades instead of failing the probe", async () => {
  const service = createNativeAppService({
    platform: "darwin", home: "/Users/someone",
    discover: async () => { throw new Error("lock unreadable"); },
    exists: () => true,
    guideUrl: () => { throw new Error("no origin"); },
  });
  const view = await service.probe();
  assert.equal(view.state, "installed");
  assert.equal(view.install_guide_url, null);

  const attached = createNativeAppService({ platform: "darwin", home: "/Users/someone", guideUrl: "http://127.0.0.1:1/x", discover: async () => ({ attached: false, origin: "http://127.0.0.1:9" }), exists: () => false });
  const notAttached = await attached.probe({ withAttach: true });
  assert.equal(notAttached.state, "missing");
  assert.equal(notAttached.attach, undefined);
});

test("the service exposes its public download URL and guide getter", () => {
  const service = createNativeAppService({ platform: "darwin", home: "/Users/someone", guideUrl: "http://127.0.0.1:9/guide" });
  assert.equal(service.downloadUrl, NATIVE_APP_DOWNLOAD_URL);
  assert.equal(service.guideUrl(), "http://127.0.0.1:9/guide");
  assert.equal(service.supported, true);
});
