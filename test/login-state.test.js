import assert from "node:assert/strict";
import test from "node:test";

import { detectLoginState, recoverLoginNavigation, waitForLoginState } from "../src/auth/login-state.js";

function fakePage({ url = "https://mail.example.com/", sms = false, inbox = false } = {}) {
  return {
    url: () => url,
    isClosed: () => false,
    $: async (selector) => {
      if (selector.includes("sms-verify") && sms) return {};
      if ((selector.includes("mailList") || selector.includes("main-content")) && inbox) return {};
      return null;
    },
};
}

test("detectLoginState treats an SID verification page as two-factor", async () => {
  const result = await detectLoginState(fakePage({
    url: "https://mail.example.com/index.jsp?sid=temp#verify",
    sms: true,
  }));
  assert.equal(result.state, "two_factor");
});
test("recoverLoginNavigation accepts aborted navigation after SMS state appears", async () => {
  const result = await recoverLoginNavigation(
    fakePage({ url: "https://mail.example.com/index.jsp?sid=temp#verify", sms: true }),
    new Error("page.waitForURL: net::ERR_ABORTED; maybe frame was detached?"),
  );
  assert.equal(result.state, "two_factor");
});

test("recoverLoginNavigation rethrows unrelated or unresolved errors", async () => {
  const error = new Error("permission denied");
  await assert.rejects(() => recoverLoginNavigation(fakePage(), error), error);
  await assert.rejects(
    () => recoverLoginNavigation(fakePage(), new Error("net::ERR_ABORTED")),
    /AUTH_NAVIGATION_UNCERTAIN/,
  );
});

test("waitForLoginState waits for the authenticated DOM state after 2FA", async () => {
  let probes = 0;
  const page = {
    isClosed: () => false,
    url: () => {
      probes += 1;
      return "https://mail.example.com/index.jsp?sid=temp";
    },
    $: async (selector) => {
      if (selector.includes("sms-verify") && probes < 2) return {};
      if (selector.includes("main-content") && probes >= 2) return {};
      return null;
    },
  };

  const result = await waitForLoginState(page, {
    states: ["authenticated"],
    timeoutMs: 100,
    pollMs: 1,
  });

  assert.equal(result.state, "authenticated");
});

test("waitForLoginState fails clearly when the browser closes", async () => {
  const page = {
    isClosed: () => true,
    url: () => "https://mail.example.com/index.jsp?sid=temp#verify",
    $: async () => null,
  };

  await assert.rejects(
    () => waitForLoginState(page, { timeoutMs: 10, pollMs: 1 }),
    (error) => error.code === "AUTH_BROWSER_CLOSED" && /浏览器/.test(error.message),
  );
});
