import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runInstall } from "../src/install/engine.js";
import { runDoctorChecks } from "../src/doctor/index.js";

const readyService = {
  ok: true,
  code: "OK",
  registered: true,
  enabled: true,
  active: true,
  healthy: true,
};

test("doctor checks the supplied installed package root", () => {
  const missingRoot = mkdtempSync(join(tmpdir(), "zymail-doctor-missing-"));
  const readyRoot = mkdtempSync(join(tmpdir(), "zymail-doctor-ready-"));

  try {
    mkdirSync(join(readyRoot, "webui", "dist"), { recursive: true });
    writeFileSync(join(readyRoot, "webui", "dist", "index.html"), "<!doctype html>");

    const missingReport = runDoctorChecks({
      packageRoot: missingRoot,
      browserReadyImpl: () => true,
    });
    const readyReport = runDoctorChecks({
      packageRoot: readyRoot,
      browserReadyImpl: () => true,
    });

    const webuiStatus = (report) => report.checks.find((check) => check.id === "webui.assets")?.status;
    assert.equal(webuiStatus(missingReport), "needs_action");
    assert.equal(webuiStatus(readyReport), "healthy");
  } finally {
    rmSync(missingRoot, { recursive: true, force: true });
    rmSync(readyRoot, { recursive: true, force: true });
  }
});

test("Windows doctor recovery points to the PowerShell installer", () => {
  const report = runDoctorChecks({
    platform: "win32",
    packageRoot: "/missing/zymail",
    browserReadyImpl: () => false,
  });
  const browser = report.checks.find((check) => check.id === "browser.chromium");
  assert.equal(browser.action, "重新运行 Zy-Mail 发行包中的 .\\setup.ps1");
});

test("installer onboarding defers only the database requirement until the verified cutover", () => {
  const options = { packageRoot: "/missing/zymail", browserReadyImpl: () => false };
  const diagnostic = runDoctorChecks(options);
  const preflight = runDoctorChecks({ ...options, pendingDatabaseCutover: true });
  const database = (report) => report.checks.find(({ id }) => id === "database.sqlite");
  assert.equal(database(diagnostic).required, true);
  assert.deepEqual(database(preflight), { ...database(diagnostic), required: false });
  const otherRequired = (report) => report.checks.filter(({ id, required }) => required && id !== "database.sqlite")
    .map(({ id }) => id);
  assert.deepEqual(otherRequired(preflight), otherRequired(diagnostic));
});

test("install engine passes the candidate runtime directory to verification callbacks", async () => {
  const versionDir = "/app/1.5.4";
  const completion = {
    overall: "ready",
    phase: "verification",
    baseline: { status: "ready" },
    mailbox: { status: "ready" },
    enhancements: [],
    next_actions: [],
  };
  let onboardArgs;
  let completionArgs;

  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => ({ versionDir }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async (args) => {
      onboardArgs = args;
      return { status: "ready" };
    },
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService() }),
    installServiceImpl: async () => readyService,
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    completionStatusImpl: async (args) => {
      completionArgs = args;
      return completion;
    },
  });

  assert.equal(result.status, "ready");
  assert.equal(onboardArgs.versionDir, versionDir);
  assert.equal(completionArgs.versionDir, versionDir);
});
