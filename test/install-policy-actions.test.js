import assert from "node:assert/strict";
import test from "node:test";

import { policyFailureAction, reconcilePolicyActions } from "../src/install/policy-actions.js";

const preservedPolicy = {
  status: "reused",
  policy_ready: true,
  policy_version: "1.0.0",
  policy_package_available: { version: "1.1.0", source: "side-by-side" },
};

test("a valid existing policy only needs the missing profile", () => {
  const [action] = reconcilePolicyActions([{
    code: "INSTALL_PRIVATE_POLICY_PACKAGE",
    command: "zy-mail policy status",
    interactive: false,
    secret: false,
    description: "将人工分发的私有策略包与公共安装包并列放置，再重新运行安装器",
  }], preservedPolicy, { platform: "darwin" });

  assert.equal(action.code, "INSTALL_PRIVATE_POLICY_PACKAGE");
  assert.equal(action.command, "https://github.com/hrygo/Zy-Mail/releases/latest");
  assert.equal(action.interactive, false);
  assert.match(action.description, /收件人策略已保留.*组织邮箱配置/);
});

test("an unusable installed policy requires a separately supplied ZIP on Windows", () => {
  const [action] = reconcilePolicyActions([{
    code: "INSTALL_INTERNAL_PROFILE_POLICY",
    command: "zy-mail policy status",
    interactive: false,
    secret: false,
  }], { ...preservedPolicy, policy_ready: false, policy_error: "POLICY_INVALID" }, { platform: "win32" });

  assert.equal(action.code, "REPLACE_INSTALLED_POLICY_PACKAGE");
  assert.match(action.description, /zy-mail policy update <zip>/);
  assert.doesNotMatch(action.description, /--replace-policy|setup\.ps1/);
});

test("guidance the machine can act on is left untouched", () => {
  const actions = [
    { code: "COMPLETE_2FA", command: "zy-mail login", interactive: true, secret: true },
    { code: "INSTALL_PRIVATE_POLICY_PACKAGE", command: "zy-mail policy status" },
  ];
  assert.deepEqual(reconcilePolicyActions(actions, { policy_ready: false }), actions);
  assert.deepEqual(reconcilePolicyActions(actions, { policy_package_available: {} }), actions);
  assert.deepEqual(reconcilePolicyActions(undefined, preservedPolicy), []);
});

test("recoverable policy failures name the real problem and a working route", () => {
  const invalid = policyFailureAction("POLICY_INVALID", { platform: "darwin" });
  assert.equal(invalid.code, "REPLACE_INSTALLED_POLICY_PACKAGE");
  assert.equal(invalid.command, "zy-mail policy update <zip>");
  assert.equal(invalid.interactive, true);
  assert.match(invalid.description, /无法解析/);
  assert.match(invalid.description, /zy-mail policy update <zip>/);

  const expired = policyFailureAction("POLICY_EXPIRED", { platform: "win32" });
  assert.equal(expired.code, "REPLACE_INSTALLED_POLICY_PACKAGE");
  assert.match(expired.description, /过期/);
  assert.match(expired.description, /zy-mail policy update <zip>/);

  // A missing package is not something the operator can replace: point at obtaining one.
  const missing = policyFailureAction("POLICY_PACKAGE_UNAVAILABLE");
  assert.equal(missing.code, "INSTALL_PRIVATE_POLICY_PACKAGE");
  assert.match(missing.description, /POLICY_PACKAGE_UNAVAILABLE/);
});
