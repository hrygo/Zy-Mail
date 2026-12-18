import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSyntheticPolicySidecar, POLICY_FIXTURE_RECIPIENT } from "../scripts/release-policy-fixture.js";
import { preparePolicyForInstall } from "../src/policy/provision.js";
import { loadRecipientPolicy } from "../src/policy/recipient-policy.js";
import { assertInstalledReleasePolicy } from "../scripts/verify-release.js";

test("a bundled sidecar passed with --policy-package reports explicit and still validates its profile", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-release-policy-source-"));
  const previousPolicyTest = process.env.ZYMAIL_POLICY_TEST;
  const previousProfileTest = process.env.ZYMAIL_PROFILE_TEST;
  process.env.ZYMAIL_POLICY_TEST = "0";
  process.env.ZYMAIL_PROFILE_TEST = "0";
  try {
    const releaseRoot = join(root, "release");
    const packages = join(releaseRoot, "packages");
    const packagePath = createSyntheticPolicySidecar({
      workspace: join(root, "workspace"), outputDirectory: packages,
      appVersion: "1.18.3", policyVersion: "1.18.3",
    });
    const policyRoot = join(root, "installed-policy");
    const policyPath = join(policyRoot, "recipient-policy.json");
    const result = await preparePolicyForInstall({
      packagePath, packageRoots: [packages], releaseRoot,
      policyRoot, policyPath,
      profilePath: join(policyRoot, "product-profile.json"), appVersion: "1.18.3",
    });
    assert.equal(result.source, "explicit");
    assert.equal(result.policy_ready, true);
    assert.equal(result.profile_ready, true);
    assert.equal(loadRecipientPolicy({ policyPath, required: true }).recipients.has(POLICY_FIXTURE_RECIPIENT), true);
    const verification = { source: "side-by-side", expectedPolicyVersion: "1.18.3" };
    assert.doesNotThrow(() => assertInstalledReleasePolicy(result, verification));
    for (const changed of [{ source: "side-by-side" }, { policy_ready: false },
      { profile_ready: false }, { policy_version: "1.18.2" }]) {
      assert.throws(() => assertInstalledReleasePolicy({ ...result, ...changed }, verification),
        /RELEASE_VERIFY_FAILED/);
    }
  } finally {
    if (previousPolicyTest === undefined) delete process.env.ZYMAIL_POLICY_TEST;
    else process.env.ZYMAIL_POLICY_TEST = previousPolicyTest;
    if (previousProfileTest === undefined) delete process.env.ZYMAIL_PROFILE_TEST;
    else process.env.ZYMAIL_PROFILE_TEST = previousProfileTest;
    rmSync(root, { recursive: true, force: true });
  }
});
