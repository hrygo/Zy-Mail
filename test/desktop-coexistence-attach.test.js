import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { discoverStandaloneAttach } from "../packages/dsh-mail/src/coexistence-attach.mjs";
import { createSetupService } from "../packages/dsh-mail/src/setup.mjs";
import { refreshSession } from "../src/auth/browser-session.js";
import { configuredWebUrl } from "../src/auth/credentials.js";
import { discoverDesktopAttach, resolveDesktopLocalDir } from "../src/auth/desktop-attach.js";
import { login } from "../src/auth/login.js";

const TEST_ORIGIN = "http" + "://127.0.0.1:18999";

describe("DSH Standalone Coexistence Attach", () => {
  it("discovers coremail-standalone and ignores other holders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-attach-"));
    const sockPath = join(dir, "coremail-control.sock");
    const brokerSock = join(dir, "broker.sock");

    const validMeta = JSON.stringify({
      schema_version: 2,
      holder: "coremail-standalone",
      controlSocketPath: sockPath,
      controlToken: "ctrl-tok",
    });

    const attached = await discoverStandaloneAttach({
      dataDir: dir,
      readFile: () => validMeta,
      requestImpl: (_opts, onRes) => {
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.destroy = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          onRes(res);
          res.emit("data", Buffer.from(JSON.stringify({
            ok: true,
            holder: "coremail-standalone",
            port: 18999,
            origin: TEST_ORIGIN,
            localApiToken: "local-tok",
            authBroker: { transport: "uds", socketPath: brokerSock, brokerToken: "btok" },
          })));
          res.emit("end");
        };
        return req;
      },
    });
    assert.equal(attached.attached, true);
    assert.equal(attached.port, 18999);
    assert.equal(attached.origin, `${TEST_ORIGIN}/`);
    assert.equal(attached.localApiToken, "local-tok");
    assert.equal(attached.authBroker.brokerToken, "btok");

    const otherHolder = await discoverStandaloneAttach({
      dataDir: dir,
      readFile: () => JSON.stringify({
        schema_version: 2,
        holder: "other-holder",
        controlSocketPath: sockPath,
        controlToken: "ctrl-tok",
      }),
    });
    assert.equal(otherHolder, null);
  });

  it("createSetupService reports a running native app and only reads its attached loopback API", async () => {
    const fetchCalls = [];
    const opened = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      fetchCalls.push({ url: String(url), headers: init.headers ?? {} });
      const href = String(url);
      if (href.includes("/api/dashboard")) return { ok: true, json: async () => ({ unreadTotal: 1, priorityMail: 0, awaitingDraftsCount: 0, approvedDraftsCount: 0 }) };
      if (href.includes("/api/today/work-summary")) return { ok: true, json: async () => ({ pending_actions_total: 0 }) };
      if (href.includes("/api/emails")) return { ok: true, json: async () => ({ results: [] }) };
      return { ok: false, json: async () => ({}) };
    };
    try {
      const calls = [];
      const setup = createSetupService({
        runner: {
          async runAgentJson(args) {
            calls.push(args);
            return {
              exitCode: 0,
              envelope: {
                schema_version: 1,
                status: "ready",
                code: "SETUP_STATUS_READY",
                data: {
                  checks: [
                    { id: "configuration.file", status: "healthy" },
                    { id: "configuration.identity", status: "healthy" },
                    { id: "session.file", status: "healthy" },
                  ],
                },
              },
            };
          },
        },
        status: {
          snapshot: async () => ({
            schema_version: 3,
            runtime: { state: "ready", product_version: "1.18.6", expected_version: "1.18.6" },
            remote_session: { state: "ready", evidence: "native_app_api_status" },
            native_app: {
              state: "running", installed: true, running: true, holder: "coremail-standalone",
              platform_supported: true, download_url: "https://github.com/hrygo/Zy-Mail/releases/latest", install_guide_url: null,
            },
          }),
          invalidate: () => {},
        },
        resolveProduct: () => ({ ok: true }),
        nativeApp: {
          probe: async () => ({
            state: "running", installed: true, running: true, holder: "coremail-standalone",
            platform_supported: true, download_url: "https://github.com/hrygo/Zy-Mail/releases/latest", install_guide_url: null,
          }),
        },
        platform: "darwin",
        home: "/tmp/dsh-mail-coexistence-home",
        env: {},
        discoverStandalone: async () => ({ attached: true, origin: TEST_ORIGIN + "/", localApiToken: "local-tok" }),
        readChannel: () => null,
        openDeepLink: async (link) => { opened.push(link); return true; },
      });

      const st = await setup.state({ fresh: true });
      assert.equal(st.native_app.state, "running");
      assert.equal(st.session.state, "ready");
      assert.equal(st.next_action.code, "OPEN");
      assert.equal(st.workspace, undefined);

      const result = await setup.performAction("open");
      assert.equal(result.state, "ready");
      assert.equal(result.via, "deep-link");
      assert.deepEqual(opened, ["zy-mail://open"]);
      assert.ok(fetchCalls.length > 0, "the full panel reads its summary from the attached loopback API");
      assert.ok(fetchCalls.every((call) => call.url.startsWith(TEST_ORIGIN)), "reads stay on the attached loopback origin");
      assert.ok(fetchCalls.every((call) => call.headers["x-coremail-local-token"] === "local-tok"), "reads carry the attach token");
      assert.equal(calls.some((args) => args[0] === "webui"), false, "no WebUI probe or start exists anymore");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("Desktop Attach Discovery & CLI Session Reuse", () => {
  it("discovers AuthBroker from coremail-standalone and honors opt-out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-cli-attach-"));
    const sockPath = join(dir, "ctrl.sock");
    const brokerSock = join(dir, "broker.sock");

    for (const holder of ["coremail-standalone"]) {
      const attached = await discoverDesktopAttach({
        env: {},
        dataDir: dir,
        readFile: () => JSON.stringify({
          schema_version: 2,
          holder,
          controlSocketPath: sockPath,
          controlToken: "ctok",
        }),
        requestImpl: (_opts, onRes) => {
          const req = new EventEmitter();
          req.setTimeout = () => {};
          req.destroy = () => {};
          req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 200;
            onRes(res);
            res.emit("data", Buffer.from(JSON.stringify({
              ok: true,
              holder,
              port: 18999,
              origin: TEST_ORIGIN,
              localApiToken: "ltok",
              authBroker: { transport: "uds", socketPath: brokerSock, brokerToken: "btok" },
            })));
            res.emit("end");
          };
          return req;
        },
      });
      assert.equal(attached.holder, holder);
      assert.equal(attached.authBroker.brokerToken, "btok");
    }

    const disabled = await discoverDesktopAttach({
      env: { ZYMAIL_DISABLE_DESKTOP_ATTACH: "1" },
      readFile: () => { throw new Error("should not read"); },
    });
    assert.equal(disabled, null);
  });

  it("resolves the coordination root at ZYMAIL_HOME/run and probes legacy roots read-only", async () => {
    assert.equal(resolveDesktopLocalDir({ env: { ZYMAIL_HOME: "/tmp/zymail-home" }, home: "/home/u" }), "/tmp/zymail-home/run");
    assert.equal(resolveDesktopLocalDir({ env: {}, home: "/home/u" }), "/home/u/.zymail/run");

    const seen = [];
    const attached = await discoverDesktopAttach({
      env: { ZYMAIL_HOME: "/tmp/current-home", COREMAIL_LOCAL_DIR: "/tmp/legacy-home" },
      readFile: (path) => {
        seen.push(path);
        if (path === join("/tmp/current-home", "run", "instance-lock.json")) throw new Error("ENOENT");
        if (path === join("/tmp/legacy-home", "instance-lock.json")) {
          return JSON.stringify({ schema_version: 2, holder: "coremail-standalone", controlSocketPath: "/tmp/legacy.sock", controlToken: "ctok" });
        }
        throw new Error("unexpected path " + path);
      },
      requestImpl: (_opts, onRes) => {
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.destroy = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          onRes(res);
          res.emit("data", Buffer.from(JSON.stringify({ ok: true, holder: "coremail-standalone", port: 18999, origin: TEST_ORIGIN, authBroker: { transport: "uds", socketPath: "/tmp/legacy-broker.sock", brokerToken: "btok" } })));
          res.emit("end");
        };
        return req;
      },
    });
    assert.equal(attached.holder, "coremail-standalone");
    assert.deepEqual(seen.slice(0, 2), [join("/tmp/current-home", "run", "instance-lock.json"), join("/tmp/legacy-home", "instance-lock.json")]);
  });

  it("reuses attached desktop AuthBroker in login() and refreshSession() without Playwright", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-cli-reuse-"));
    const brokerSock = join(dir, "broker.sock");
    const attachStub = async () => ({
      holder: "coremail-standalone",
      port: 18999,
      origin: TEST_ORIGIN,
      localApiToken: "ltok",
      authBroker: { transport: "uds", socketPath: brokerSock, brokerToken: "btok-reuse" },
    });

    let loginBrokerToken = null;
    const loginOut = await login({
      logger: { log: () => {}, warn: () => {} },
      discoverDesktopAttachImpl: attachStub,
      requestBrokerAuthImpl: async ({ broker }) => {
        loginBrokerToken = broker.brokerToken;
        return {
          ok: true,
          sid: "sid-cli-login",
          cookieString: "Coremail=cli-login",
          auth: null,
          finalUrl: configuredWebUrl(),
          extractedAccount: "alice@example.com",
        };
      },
      persistAndVerifySessionImpl: async (payload) => payload,
    });
    assert.equal(loginBrokerToken, "btok-reuse");
    assert.equal(loginOut.session.sid, "sid-cli-login");

    let refreshBrokerToken = null;
    const refreshOut = await refreshSession({
      interactive: false,
      discoverDesktopAttachImpl: attachStub,
      requestBrokerAuthImpl: async ({ broker }) => {
        refreshBrokerToken = broker.brokerToken;
        return {
          ok: true,
          sid: "sid-cli-refresh",
          cookieString: "Coremail=cli-refresh",
          auth: null,
          finalUrl: configuredWebUrl(),
          extractedAccount: "alice@example.com",
        };
      },
      persistAndVerifySessionImpl: async (payload) => payload,
    });
    assert.equal(refreshBrokerToken, "btok-reuse");
    assert.equal(refreshOut.sid, "sid-cli-refresh");
  });
});
