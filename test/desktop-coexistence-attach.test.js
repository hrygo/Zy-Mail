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

  it("mounts running standalone Coremail Desktop in createSetupService without spawning second WebUI", async () => {
    const seenHeaders = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      seenHeaders.push({ url: String(url), token: init.headers?.["x-coremail-local-token"] });
      return new Response(JSON.stringify({
        unreadTotal: 3,
        priorityMail: 1,
        awaitingDraftsCount: 2,
        approvedDraftsCount: 0,
        pending_actions_total: 1,
        results: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      let runnerCalled = false;
      const setup = createSetupService({
        runner: {
          runAgentJson: async () => {
            runnerCalled = true;
            return { exitCode: 0, envelope: { status: "ready", code: "SETUP_STATUS_READY", data: { checks: [] } } };
          },
        },
        status: {
          snapshot: async () => ({
            runtime: { state: "setup_required", product_version: null },
            webui: { state: "stopped", url: null },
          }),
          invalidate: () => {},
        },
        resolveProduct: () => ({ ok: false }),
        discoverStandalone: async () => ({
          attached: true,
          holder: "coremail-standalone",
          port: 18999,
          origin: `${TEST_ORIGIN}/`,
          localApiToken: "standalone-tok-1",
        }),
      });

      const st = await setup.state({ fresh: true });
      assert.equal(st.webui.state, "running");
      assert.equal(st.webui.url, `${TEST_ORIGIN}/`);
      assert.equal(st.webui.attached_standalone, true);
      assert.equal(st.next_action.code, "OPEN");
      assert.equal(st.next_action.action, "open");
      assert.equal(st.notifications.mail, 3);
      assert.ok(seenHeaders.length > 0);
      assert.ok(seenHeaders.every((h) => h.token === "standalone-tok-1"));

      const ensured = await setup.ensureWebui({ confirmed: true });
      assert.equal(ensured.state, "ready");
      assert.equal(ensured.code, "EMAIL_READY");
      assert.equal(ensured.attached_standalone, true);
      assert.equal(ensured.url, `${TEST_ORIGIN}/`);
      assert.equal(runnerCalled, false);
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
