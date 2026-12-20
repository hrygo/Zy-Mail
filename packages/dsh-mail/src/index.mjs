/**
 * dsh-mail: the integration layer between DeepSeek Harness and a local Zy-Mail
 * installation.
 *
 * This is deliberately a thin host adapter. It owns three things and nothing
 * else:
 *
 *   1. a `zymail` service that resolves which installation and Node to use
 *      (no process, no credential, no network access);
 *   2. `zymail_status`, which reports each component separately instead of one
 *      synthetic green light;
 *   3. the runtime `zy-mail` Skill, fixed to the CLI profile.
 *
 * There is no slash command. The human surface is the toolbar capsule and its
 * full panel. Panel actions hand fixed navigation and login requests to the
 * installed Zy-Mail native App via desktop-ipc or zy-mail:// deep links. The
 * plugin starts no WebUI and no long-running service.
 *
 * It does not own mail storage, credentials, sessions, synchronization, keepalive,
 * approvals or delivery. Those stay in Zy-Mail and in the user's Zy-Mail App, and
 * a host that starts or stops this plugin does not start or stop them.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeHostConfig, publicConfigView } from "./config.mjs";
import { createEmailRoutes } from "./email-routes.mjs";
import { createForgeProbe, createForgeRoutes } from "./forge.mjs";
import { createGuideRoute, guideHtml, guideUrlFor } from "./guide-route.mjs";
import { nodeContractViolation, resolveProduct } from "./launch.mjs";
import { createNativeAppService } from "./native-app.mjs";
import { offlinePackagePath } from "./offline.mjs";
import { createCliRunner } from "./runner.mjs";
import { agentSkillLookup, ENTRY_PROFILE, loadBundledSkill, registerBundledSkill } from "./skill.mjs";
import { createSetupService } from "./setup.mjs";
import { createStatusService } from "./status.mjs";

/** Cordis plugin name. */
export const name = "dsh-mail";

/**
 * These are the only services this plugin needs. `subprocess` in particular is
 * required rather than optional: without it the CLI calls would have to be
 * reinvented on node:child_process, bypassing the composed execution world.
 */
export const inject = ["tools", "skills", "subprocess"];

const PACKAGE_DIRECTORY = dirname(dirname(fileURLToPath(import.meta.url)));
const MANIFEST = JSON.parse(readFileSync(join(PACKAGE_DIRECTORY, "package.json"), "utf8"));
const OWN_VERSION = MANIFEST.version;
const STANDALONE_BUNDLE = MANIFEST.dependencies?.zymail === undefined;
const SOFTWARE_CENTER_DELIVERY = STANDALONE_BUNDLE && MANIFEST.zy_mail_software_center === true;
/** The Skill this bundle serves: Zy-Mail's own generated CLI profile. */
const SKILL_SUBDIRECTORY = join("skill");

const STATUS_TOOL = "zymail_status";

/**
 * The status tool's description is intentionally one sentence: the model needs
 * to know when to call it and what it answers, not how each probe works.
 */
const STATUS_DESCRIPTION = "报告 Zy-Mail 的原生 App、运行时、会话和 Skill 状态，以及必要的下一步。";

/**
 * Cordis plugin entry.
 *
 * Activation is cheap and never fails on missing configuration: the host has to
 * be able to say "not configured yet", and the disabled row stays disabled
 * until the user enables it.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeHostConfig(rawConfig);
  for (const issue of config.issues) {
    ctx.logger.warn(`dsh-mail: ${issue.code}: ${issue.message}`);
  }

  /** Resolve the installation and Node now; never throws. */
  const productOptions = { config, packageDirectory: PACKAGE_DIRECTORY, expectedVersion: OWN_VERSION };
  const resolve = () => resolveProduct(productOptions);

  const runner = createCliRunner(ctx, { resolve });
  const loginRunner = STANDALONE_BUNDLE ? createCliRunner(ctx, {
    resolve: () => resolveProduct({ ...productOptions, preferBootstrapForLogin: true }),
  }) : runner;
  const resolveMarketProduct = !STANDALONE_BUNDLE
    ? () => resolveProduct({ ...productOptions, updateSource: "dependency" }) : undefined;
  const marketRunner = resolveMarketProduct && createCliRunner(ctx, { resolve: resolveMarketProduct });
  const resolveOfflineProduct = SOFTWARE_CENTER_DELIVERY
    ? () => resolveProduct({ ...productOptions, updateSource: "bootstrap" }) : undefined;
  const offlineRunner = resolveOfflineProduct && createCliRunner(ctx, { resolve: resolveOfflineProduct });
  let shellEntryAvailable = false;
  ctx.inject(["shellEnv"], (shellCtx) => {
    const shellEnv = shellCtx.shellEnv ?? shellCtx.get?.("shellEnv");
    shellEnv.register({
      name,
      variables: {
        DSH_ZYMAIL_NODE: { description: "Node executable selected by the Zy-Mail plugin." },
        DSH_ZYMAIL_CLI: { description: "Zy-Mail CLI script selected by the plugin. Pass it as the first argument to DSH_ZYMAIL_NODE." },
      },
      resolve: () => {
        const selected = resolve();
        if (!selected.ok || nodeContractViolation(selected) !== null) return {};
        return { DSH_ZYMAIL_NODE: selected.executable, DSH_ZYMAIL_CLI: selected.product.cliPath };
      },
    });
    shellEntryAvailable = true;
    shellCtx.effect(() => () => { shellEntryAvailable = false; });
  });

  // The Skill is read from the installation this host actually launches, not
  // from a copy taken when this bundle was built: one source, and instructions
  // that always describe the product the tools will reach.
  const product = resolve();
  const productSkill = product.ok
    ? loadBundledSkill(join(product.product.root, SKILL_SUBDIRECTORY))
    : { ok: false, code: product.code, detail: product.message };
  let skill = null;
  if (productSkill.ok) {
    skill = registerBundledSkill(ctx, productSkill);
  } else {
    ctx.logger.error(`dsh-mail: ${ENTRY_PROFILE} Skill was not registered: ${productSkill.code}: ${productSkill.detail}`);
  }

  // The bundle is DSH-specific, so the host's working-directory service is the
  // one this probe needs; `agentSkillLookup` also tolerates its absence.
  const skillLookup = (agent, signal) => agentSkillLookup(ctx, agent, signal);

  const home = homedir();
  const wrapperPath = process.platform === "win32"
    ? join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "npm", "zy-mail.cmd")
    : join(home, ".local", "bin", "zy-mail");
  let webServer = null;
  const currentGuideUrl = () => (webServer === null ? null : guideUrlFor(webServer));
  const nativeApp = createNativeAppService({
    platform: process.platform,
    home,
    env: process.env,
    guideUrl: currentGuideUrl,
  });

  const status = createStatusService({
    resolve, runner, skill, skillLookup, configIssues: config.issues,
    hasDshShellEntry: () => shellEntryAvailable,
    nativeApp,
  });

  ctx.tools.register({
    name: STATUS_TOOL,
    description: STATUS_DESCRIPTION,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(_args, exec) {
      return status.snapshot({ signal: exec?.signal, agent: exec?.agent });
    },
  });

  // `webServer` is optional and may be declared after this bundle applies. Do
  // not capture it once at apply time: wait for its declaration and register
  // both routes in that service's fiber. A host without it stays headless.

  const setup = createSetupService({
    runner,
    loginRunner,
    marketRunner,
    resolveMarketProduct,
    offlineRunner,
    resolveOfflineProduct,
    status,
    resolveProduct: resolve,
    wrapperPath,
    platform: process.platform,
    guideUrl: currentGuideUrl,
    nativeApp,
    openDeepLink: (url) => runner.openDeepLink(url),
    getOfflinePackage: () => offlinePackagePath({ packageDirectory: PACKAGE_DIRECTORY, version: OWN_VERSION }),
    requireOfflinePackage: STANDALONE_BUNDLE,
    getRegistry: async () => {
      // DSH can register the plugin manager after this bundle has loaded.
      const registries = await ctx.get?.("pluginManager")?.registries?.();
      // DSH uses an explicitly configured registry before its profile's pnpm default.
      const registry = [registries?.registry, registries?.resolved]
        .find((value) => typeof value === "string" && value !== "");
      const url = URL.parse(registry ?? "");
      if (!url || !["http:", "https:"].includes(url.protocol)
          || url.username || url.password || url.search || url.hash) return null;
      return registry;
    },
  });

  const forgeProbe = createForgeProbe({
    nativeApp,
    plugin: { packageName: MANIFEST.name, version: OWN_VERSION },
    guideUrl: currentGuideUrl,
  });

  ctx.provide("zymail", Object.freeze({
    resolveProduct: resolve,
    /** Non-secret, non-path description of how this host is configured. */
    describe: () => {
      const resolved = resolve();
      return {
        ...publicConfigView(config, {
          rootSource: resolved.ok ? resolved.rootSource : null,
          nodeSource: resolved.ok ? resolved.nodeSource : null,
        }),
        issues: config.issues.map((issue) => issue.code),
      };
    },
    setupState: (options) => setup.state(options),
    ensureWebui: (options) => setup.ensureWebui(options),
    performAction: (action, options) => setup.performAction(action, options),
    nativeApp: (options) => nativeApp.probe(options),
    forgeProbe: (options) => forgeProbe(options),
  }));

  ctx.inject(["webServer"], (webCtx) => {
    webServer = webCtx.webServer ?? webCtx.get?.("webServer");
    // `admit()` verifies the credential through `connection.authentication`, and
    // Cordis only lets a fiber read that sub-service when the fiber declares it.
    // Read the service from a scope that declares it, so the guard calls it
    // legally; a host without the sub-service keeps the plain handle for the
    // legacy `requestRejection` fallback.
    let admitted = null;
    webCtx.inject(["connection", "connection.authentication"], (connectionCtx) => {
      admitted = connectionCtx.connection;
    });
    const route = createEmailRoutes({
      setup,
      getConnection: () => admitted ?? webCtx.get?.("connection"),
    });
    webCtx.effect(() => webServer.register({ kind: "prefix", path: "/api/dsh-mail", handler: route }));
    webCtx.effect(() => webServer.register(createGuideRoute({ html: guideHtml })));
    // The Forge integration routes are read-only and deliberately unguarded:
    // they only answer install/health guidance and never expose mail data.
    for (const forgeRoute of createForgeRoutes({ probe: forgeProbe, guideUrl: currentGuideUrl })) {
      webCtx.effect(() => webServer.register(forgeRoute));
    }
  });

  ctx.logger.debug(
    `dsh-mail ready: skill=${skill === null ? "absent" : "registered"} `
    + `entry=${ENTRY_PROFILE} cli=${resolve().ok ? "resolved" : "unresolved"}`,
  );
}

export default { name, inject, apply };
