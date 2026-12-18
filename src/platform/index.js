export { resolvePlatformPaths, platformPaths } from "./paths.js";
export { processOptions, runPlatformCommand, spawnPlatformCommand, childProcessOptions } from "./process.js";
export { providerFor as credentialProvider } from "./credentials/index.js";
export { providerFor as serviceProvider } from "./services/index.js";
export { detectSkillHosts, SUPPORTED_SKILL_HOSTS } from "./skills/hosts.js";
export {
  detectDshProfiles,
  finalizeDshPlugin,
  inspectDshPlugin,
  installDshPlugin,
  resolveDshHome,
  rollbackDshPlugin,
} from "./skills/dsh-plugin.js";
export {
  stageSkillBundle,
  activateSkillBundle,
  verifySkillBundle,
  rollbackSkillBundle,
  installSkillBundle,
} from "./skills/installer.js";

import { providerFor as credentialsFor } from "./credentials/index.js";
import { providerFor as servicesFor } from "./services/index.js";

export function getPassword(options = {}) {
  const provider = credentialsFor(options.platform || process.platform);
  if (!provider) throw new Error(`CREDENTIAL_PLATFORM_UNSUPPORTED: ${options.platform || process.platform}`);
  return provider.getPassword(options);
}

export function setPassword(options = {}) {
  const provider = credentialsFor(options.platform || process.platform);
  if (!provider) throw new Error(`CREDENTIAL_PLATFORM_UNSUPPORTED: ${options.platform || process.platform}`);
  return provider.setPassword(options);
}

export function deletePassword(options = {}) {
  const provider = credentialsFor(options.platform || process.platform);
  return provider ? provider.deletePassword(options) : { ok: false, code: "CREDENTIAL_PLATFORM_UNSUPPORTED" };
}

export function probeCredentials(options = {}) {
  const provider = credentialsFor(options.platform || process.platform);
  return provider ? provider.probeCredentials(options) : { ok: false, code: "CREDENTIAL_PLATFORM_UNSUPPORTED", manager: "none" };
}

export async function installUserService(definition = {}) {
  const platform = definition.platform || process.platform;
  const provider = servicesFor(platform);
  if (!provider) return { ok: false, code: "SERVICE_UNSUPPORTED", manager: "none", registered: false, enabled: false, active: false, healthy: false };
  if (!definition.paths || platform !== process.platform) return provider.installUserService(definition);
  const { withSharedNativeStart } = await import("../install/shared-service-handoff.js");
  return withSharedNativeStart(definition.paths, () => provider.installUserService(definition), {
    async stopUntrackedNative() {
      const current = await provider.readUserServiceStatus(definition);
      if (!current.registered || !current.active) return;
      const stopped = await provider.stopUserService(definition);
      if (!stopped.ok || stopped.active !== false) {
        throw Object.assign(new Error("The existing Zy-Mail workbench could not be stopped"), {
          code: "SERVICE_STOP_FAILED",
        });
      }
    },
  });
}

export function uninstallUserService(definition = {}) {
  const provider = servicesFor(definition.platform || process.platform);
  return provider ? provider.uninstallUserService(definition) : Promise.resolve({ ok: false, code: "SERVICE_UNSUPPORTED", manager: "none", registered: false, enabled: false, active: false, healthy: false });
}

export function stopUserService(definition = {}) {
  const provider = servicesFor(definition.platform || process.platform);
  return provider?.stopUserService
    ? provider.stopUserService(definition)
    : Promise.resolve({ ok: false, code: "SERVICE_UNSUPPORTED", manager: "none", registered: false, enabled: false, active: false, healthy: false });
}

export function readUserServiceStatus(definition = {}) {
  const provider = servicesFor(definition.platform || process.platform);
  return provider
    ? provider.readUserServiceStatus(definition)
    : { ok: false, code: "SERVICE_UNSUPPORTED", manager: "none", registered: false, enabled: false, active: false, healthy: false };
}

export function probeServiceManager(options = {}) {
  const provider = servicesFor(options.platform || process.platform);
  return provider ? provider.probeServiceManager(options) : { ok: false, code: "SERVICE_UNSUPPORTED", manager: "none" };
}
