/** doctor / onboard / configure / policy — diagnostics and one-time setup flows. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";

import { paths } from "../../../paths.js";
import { CONTRACT_VERSIONS } from "../../../contracts/index.js";
import { ArgumentError, parseStrictArgs } from "../../../operations/args.js";
import { agentJson, cmd, args, PKG_ROOT, PKG_VERSION, readStdin } from "../context.js";
import { invocationSideEffects } from "../side-effects.js";
import { createAgentResult, errorAgentResult, safeErrorMessage, writeAgentResult } from "../presenter.js";
import { showHelp } from "../help.js";

async function compactDoctorData(report, baseReport = report, migrationState = { status: "unknown", applied_ids: [], pending_ids: [], checksum_mismatch_ids: [], unknown_ids: [], legacy_checksum_ids: [] }) {
  const [
    { detectSkillHosts },
    { inspectDshPlugin },
    { verifySkillBundle },
    { validateSkillBundle },
    { validatePublishedArtifact },
  ] = await Promise.all([
    import("../../../platform/skills/hosts.js"),
    import("../../../platform/skills/dsh-plugin.js"),
    import("../../../platform/skills/installer.js"),
    import("../../../skill/validator.js"),
    import("../../../../scripts/validate-skill.js").catch(() => ({ validatePublishedArtifact: null })),
  ]);
  const checkMap = new Map((baseReport.checks || []).map((item) => [item.id, item]));
  for (const item of report.checks || []) checkMap.set(item.id, item);
  for (const item of report.baseline?.checks || []) checkMap.set(item.id, item);
  const statusFor = (id) => checkMap.get(id)?.status || "unknown";
  // There is one distributed Skill, so every host is compared against the same
  // bundle. A host whose copy predates this run's contract shows up as a
  // mismatch, which is what the next install resolves.
  let sourceSkillHashes = null;
  const skillHashesFor = () => {
    if (sourceSkillHashes === null) {
      try { sourceSkillHashes = validateSkillBundle(resolve(PKG_ROOT, "skill"), null, { profile: "cli" }).sha256; } catch { sourceSkillHashes = null; }
    }
    return sourceSkillHashes;
  };
  const sameHashes = (left, right) => {
    const leftKeys = Object.keys(left || {}).sort();
    const rightKeys = Object.keys(right || {}).sort();
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
  };
  const skillHosts = detectSkillHosts({ home: homedir() })
    .map((host) => {
      if (host.deployable === false) {
        // Reported, not verified: there is no copy to compare, and the host's
        // own bundle is what serves the Skill.
        const dshStatus = host.id === "dsh" ? inspectDshPlugin({ home: homedir() }) : null;
        return {
          id: host.id,
          entry_profile: host.profile,
          status: "served_by_bundle",
          hash: null,
          hash_matches: null,
          ...(dshStatus ? {
            dsh_plugin: {
              status: dshStatus.status,
              ready: dshStatus.ready,
              // The CLI can inspect profile files, not the modules held by a
              // live DSH process. A valid link is not proof of activation.
              host_activation: "unverified",
              profiles: (dshStatus.profiles || []).map((item) => ({
                profile: item.profile,
                ready: item.ready,
                manifest_ok: item.manifest_ok,
                link_ok: item.link_ok,
                enabled: item.enabled,
                runtime_ok: item.runtime_ok,
                root_ok: item.root_ok,
                node_ok: item.node_ok,
              })),
            },
          } : {}),
        };
      }
      const expected = skillHashesFor();
      const manifest = expected
        ? { files: Object.entries(expected).map(([path, sha256]) => ({ path, sha256 })) }
        : null;
      const verified = verifySkillBundle({ host, manifest, profile: host.profile });
      const hashes = verified.sha256 ? Object.values(verified.sha256).sort().join("") : "";
      return {
        id: host.id,
        entry_profile: host.profile,
        status: verified.ok ? "ready" : "needs_action",
        hash: hashes ? shortHash(hashes) : null,
        hash_matches: Boolean(expected && verified.ok && sameHashes(expected, verified.sha256)),
      };
    });
  return {
    status: report.status || report.overall,
    ...paths.publicDataRoots(),
    checks: (baseReport.checks || []).map(({ id, status, required }) => ({ id, status, required })),
    phase: report.phase ?? null,
    ...(report.baseline ? {
      baseline: {
        status: report.baseline.status,
        checks: (report.baseline.checks || []).map(({ id, status, message }) => ({
          id, status, message: safeErrorMessage(message),
        })),
      },
    } : {}),
    overall: report.overall || null,
    core_ready: report.core_ready ?? null,
    profile_ready: report.profile_ready ?? null,
    policy_ready: report.policy_ready ?? null,
    send_ready: report.send_ready ?? null,
    enhancements_ready: report.enhancements_ready ?? null,
    next_actions: report.next_actions ?? [],
    components: {
      cli: { status: "ready", version: PKG_VERSION },
      node: { status: statusFor("node.version"), version: process.versions.node },
      chromium: { status: statusFor("browser.chromium") },
      sqlite: { status: statusFor("database.sqlite") },
      service: { status: statusFor("webui.service") },
      session: { status: report.mailbox?.status || statusFor("session.file") },
      profile: report.profile || { status: statusFor("product.profile") },
      policy: report.policy || { status: statusFor("policy.package") },
      config: { status: statusFor("configuration.file"), migration_state: migrationState },
      skill: { version: PKG_VERSION, hosts: skillHosts },
      contracts: { versions: CONTRACT_VERSIONS },
      enhancements: report.enhancements || [],
      workspace: {
        migration_control: checkMap.get("workspace.migration")?.details || null,
      },
    },
    compatibility: {
      // No Skill host means "not applicable", not "mismatched": a machine that
      // only installed the CLI has nothing to compare against, and reporting
      // false there made a healthy Linux install look broken.
      skill_hash_matches: skillHosts.length === 0
        ? null
        : skillHosts.some((host) => host.status !== "served_by_bundle" && host.hash_matches !== true)
          ? false
          : skillHosts.some((host) => host.status === "served_by_bundle") ? null : true,
      contracts_hash_matches: (() => {
        if (typeof validatePublishedArtifact !== "function") return null;
        try {
          const published = validatePublishedArtifact({ releaseRoot: PKG_ROOT });
          return published.contracts?.ok === true && published.release?.ok !== false;
        } catch {
          return false;
        }
      })(),
    },
  };
}

function shortHash(value) {
  let hash = 2166136261;
  for (const character of String(value)) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export async function runDoctorCommand() {
  if (cmd === "doctor") {
    if (args.includes("--help") || args.includes("-h")) return showHelp("doctor");
    let flags;
    try {
      ({ values: flags } = parseStrictArgs(args, {
        options: {
          "--online": { type: "boolean" },
          "--setup-status": { type: "boolean" },
          "--json": { type: "boolean" },
        },
      }));
      if (flags["--setup-status"] && flags["--online"]) {
        throw new ArgumentError("--setup-status cannot be combined with --online", { path: "--online" });
      }
    } catch (error) {
      if (agentJson) {
        return writeAgentResult(createAgentResult({
          command: cmd, status: "failed", code: "INPUT_INVALID",
          message: safeErrorMessage(error.message), data: { path: error.path },
        }), { exitCode: 1 });
      }
      console.error(error.message);
      process.exitCode = 1;
      return null;
    }
    if (flags["--setup-status"]) {
      const { runSetupChecks } = await import("../../../doctor/index.js");
      const { automationHandoffAction, checkAutomation } = await import("../../../doctor/completion.js");
      const automation = checkAutomation((await import("../../../config.js")).config.automation);
      const nextAction = automationHandoffAction(automation);
      const data = { ...runSetupChecks(), automation, next_actions: nextAction ? [nextAction] : [] };
      if (agentJson) {
        const result = createAgentResult({
          command: cmd, code: "SETUP_STATUS_READY", message: "Setup status read", data,
          sideEffects: { localRead: true }, nextAction,
        });
        writeAgentResult(result, { exitCode: 0 });
        return result;
      }
      console.log(JSON.stringify(data, null, 2));
      return data;
    }
    const { runDoctorChecks, formatDoctorReport } = await import("../../../doctor/index.js");
    const localReport = runDoctorChecks();
    const online = flags["--online"];
    let migrationState = { status: "unknown", applied_ids: [], pending_ids: [], checksum_mismatch_ids: [], legacy_checksum_ids: [] };
    try {
      const { readMigrationState } = await import("../../../db/migrations/runner.js");
      migrationState = readMigrationState({ dbPath: paths.db });
    } catch {
      migrationState.status = "unavailable";
    }
    let report = localReport;
    let formatter = formatDoctorReport;
    if (online) {
      const completion = await import("../../../doctor/completion.js");
      report = await completion.runCompletionChecks({ localReport, migrationState });
      formatter = completion.formatCompletionReport;
    }
    const migrationsReady = migrationState.status === "current";
    if (agentJson) {
      const ready = online
        ? report.overall === "ready" && migrationsReady
        : report.status === "ready" && migrationsReady;
      const result = createAgentResult({
        command: "doctor",
        status: ready ? "ready" : "needs_user_action",
        code: ready ? "DOCTOR_READY" : "DOCTOR_NEEDS_ACTION",
        message: ready ? "Zy-Mail diagnostics are ready" : "Zy-Mail diagnostics require user action",
        data: await compactDoctorData(report, localReport, migrationState),
        sideEffects: { localRead: true, remoteRead: online },
        retryable: false,
      });
      result.capabilities = {
        agent_json: true,
        approval_token: true,
        briefing_schema: 2,
        analysis_schema: 1,
        feishu_envelope_schema: 2,
      };
      result.compatibility = {
        cli_version: PKG_VERSION,
        skill_version: PKG_VERSION,
        skill_hash_matches: result.data.compatibility.skill_hash_matches,
        contracts_hash_matches: result.data.compatibility.contracts_hash_matches,
      };
      writeAgentResult(result, { exitCode: ready ? 0 : 1 });
      return result;
    }
    if (flags["--json"]) console.log(JSON.stringify(report, null, 2));
    else console.log(formatter(report));
    process.exitCode = online
      ? (report.overall === "ready" && migrationsReady ? 0 : 1)
      : (report.status === "ready" && migrationsReady ? 0 : 1);
    return report;
  }

  if (cmd === "onboard") {
    const { runOnboard } = await import("../../../onboard/index.js");
    const report = await runOnboard({
      ifNeeded: args.includes("--if-needed"),
      statusOnly: args.includes("--status"),
      enhancementsOnly: args.includes("--enhancements"),
    });
    if (agentJson) {
      const ready = report.status === "ready";
      const result = createAgentResult({
        command: "onboard",
        status: ready ? "ready" : "needs_user_action",
        code: ready ? "ONBOARD_READY" : "ONBOARD_NEEDS_ACTION",
        message: ready ? "Onboarding is ready" : "Onboarding requires user action",
        data: { status: report.status, phase: report.phase || null, next_actions: report.next_actions || [] },
        sideEffects: { localRead: true, localWrite: !args.includes("--status"), remoteRead: false, remoteWrite: false },
        nextAction: report.next_actions?.[0] || null,
      });
      writeAgentResult(result, { exitCode: ready ? 0 : 10 });
      return result;
    }
    if (args.includes("--status") || args.includes("--json")) console.log(JSON.stringify(report, null, 2));
    process.exitCode = args.includes("--status") ? report.exit_code : (report.status === "ready" ? 0 : 1);
    return report;
  }

  if (cmd === "configure") {
    if (!args.includes("--stdin-json")) {
      const error = new Error("configure requires --stdin-json");
      if (agentJson) {
        const result = errorAgentResult({ command: cmd, error });
        writeAgentResult(result, { exitCode: 1 });
        return result;
      }
      console.error(error.message);
      process.exitCode = 1;
      return null;
    }
    try {
      const input = JSON.parse(await readStdin());
      const { configureFromObject } = await import("../../../setup/config-writer.js");
      const { reloadConfig } = await import("../../../config.js");
      configureFromObject(input);
      reloadConfig();
      if (agentJson) {
        const result = createAgentResult({ command: cmd, code: "CONFIGURED", message: "Configuration updated", data: { status: "configured" }, sideEffects: { localRead: true, localWrite: true } });
        writeAgentResult(result, { exitCode: 0 });
        return result;
      }
      console.log(JSON.stringify({ status: "configured" }));
      return { status: "configured" };
    } catch (error) {
      if (agentJson) {
        const result = errorAgentResult({ command: cmd, error, sideEffects: { localRead: true, localWrite: true } });
        writeAgentResult(result, { exitCode: 1 });
        return result;
      }
      console.error(error?.message || String(error));
      process.exitCode = 1;
      return null;
    }
  }

  if (cmd === "policy") {
    if (args.includes("--help") || args.includes("-h")) {
      await showHelp("policy");
      return null;
    }
    try {
      const { runPolicyCommand } = await import("../../../policy/cli.js");
      const data = await runPolicyCommand(args);
      const ready = new Set(["ready", "packed", "installed", "updated", "rolled_back", "reused"]).has(data.status);
      const needsAction = ["unavailable", "expired", "invalid"].includes(data.status);
      const result = createAgentResult({
        command: "policy",
        status: ready ? "ready" : needsAction ? "needs_user_action" : "failed",
        code: ready ? "POLICY_READY" : data.status === "expired" ? "POLICY_EXPIRED" : data.status === "invalid" ? "POLICY_INVALID" : "POLICY_UNAVAILABLE",
        message: ready ? "Private policy operation completed" : "Private recipient policy requires attention",
        data,
        sideEffects: invocationSideEffects("policy", args),
        retryable: false,
        nextAction: ready ? null : { code: "INSTALL_PRIVATE_POLICY_PACKAGE", command: "zy-mail policy install <私有包路径>" },
      });
      if (agentJson) {
        writeAgentResult(result, { exitCode: ready ? 0 : 10 });
        return result;
      }
      if (args.includes("--json") || args.includes("status") || !ready) console.log(JSON.stringify(data, null, 2));
      else console.log(`${data.status}: ${data.version || "private policy"}`);
      process.exitCode = ready ? 0 : needsAction ? 10 : 1;
      return result;
    } catch (error) {
      const needsAction = new Set([
        "POLICY_UNAVAILABLE", "POLICY_PACKAGE_UNAVAILABLE", "POLICY_PACKAGE_INVALID",
        "POLICY_INVALID", "POLICY_EXPIRED", "POLICY_INCOMPATIBLE", "POLICY_SIGNATURE_INVALID",
        "POLICY_UPDATE_NOT_NEWER",
      ]).has(error?.code);
      if (agentJson) {
        const result = errorAgentResult({
          command: "policy",
          error,
          status: needsAction ? "needs_user_action" : "failed",
          sideEffects: error?.code === "INVALID_ARGUMENT" ? {} : invocationSideEffects("policy", args),
          nextAction: needsAction ? { code: "INSTALL_PRIVATE_POLICY_PACKAGE", command: "zy-mail policy install <私有包路径>" } : null,
        });
        writeAgentResult(result, { exitCode: needsAction ? 10 : 1 });
        return result;
      }
      console.error(error?.message || String(error));
      process.exitCode = needsAction ? 10 : 1;
      return null;
    }
  }

  return null;
}
