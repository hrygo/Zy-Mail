import { spawn } from "node:child_process";
import { join } from "node:path";
import { realpathSync } from "node:fs";

import { reloadConfig } from "../config.js";
import { loadSession } from "../auth/session-store.js";
import { getDb, getWebuiSyncState, upgradeWriteBlockReason } from "../db/index.js";
import { paths } from "../paths.js";
import { configureFromObject } from "../setup/config-writer.js";
import { inspectInstallation } from "../install/shared-installation.js";
import { getCoremailSessionStatus } from "../webui/services/status-service.js";
import { hash, managedError } from "./lease.js";
import { searchCachedMail } from "./product-worker.js";
import { trustedPath } from "./local-store.js";
import { readSharedRelease } from "./shared-release.js";

function accountName(value) {
  return typeof value === "string" && value.includes("@") ? value.trim().toLowerCase() : "";
}

export async function sharedMailboxOptions(installation, { signal } = {}) {
  const inspection = inspectInstallation();
  if (inspection.active_install?.install_id !== installation.runtimeId || inspection.location?.store_id !== installation.storeId) {
    throw managedError("MANAGED_INSTALL_CHANGED", "The Coremail installation changed before startup");
  }
  const release = await readSharedRelease(inspection, { signal });
  const workspaceAccount = () => accountName(reloadConfig().user.email);
  const setupPolicy = () => {
    if (upgradeWriteBlockReason()) throw managedError("MANAGED_MAINTENANCE", "The Coremail data directory is under maintenance");
    return release.checkPolicy();
  };
  function hasVerifiedSession() {
    const account = workspaceAccount();
    const stat = trustedPath(paths.session, { missing: true, privateDirectory: true });
    if (!stat || stat.size > 64 * 1024 || realpathSync(paths.session) !== paths.session) return false;
    const session = loadSession();
    const savedAccount = accountName(session?.verified_account ?? session?.auth?.email);
    return Boolean(account && account === savedAccount && session?.sid && session?.cookieString);
  }
  function identityReady() {
    return Boolean(workspaceAccount() && reloadConfig().user.name);
  }
  function configureIdentity({ name, email }) {
    const account = workspaceAccount();
    if (account && account !== accountName(email)) {
      throw managedError("MANAGED_PROFILE_CONFLICT", "Coremail already has a different configured account");
    }
    const current = reloadConfig();
    configureFromObject({ name: current.user.name || name, email: current.user.email || email });
  }
  return {
    currentSetupPolicy: setupPolicy,
    currentPolicy() {
      return hash(JSON.stringify([setupPolicy(), workspaceAccount()]));
    },
    hasVerifiedSession,
    mailboxStatus() {
      if (!hasVerifiedSession()) return "login_required";
      const health = getCoremailSessionStatus(getWebuiSyncState(getDb()));
      return health.state === "healthy" ? "authenticated" : "login_required";
    },
    identityReady,
    configureIdentity,
    async startLogin(activeSignal, { accountHint, identityHint } = {}) {
      const entry = join(release.verified.appRoot, "bin", "zy-mail.js");
      const code = await new Promise(resolve => {
        const child = spawn(release.mount.nodePath, [entry, "login", "--browser-only", "--agent-json"], {
          windowsHide: true,
          stdio: "ignore",
          signal: activeSignal,
          ...(accountHint ? { env: { ...process.env, COREMAIL_ACCOUNT_HINT: accountHint } } : {}),
        });
        child.once("error", () => {});
        child.once("close", resolve);
      });
      if (code !== 0) throw managedError("MANAGED_LOGIN_REQUIRED", "Complete the Coremail login in its browser");
      if (!identityReady()) {
        const session = loadSession();
        const verifiedEmail = accountName(session?.verified_account ?? session?.auth?.email)
          || accountName(identityHint?.email)
          || accountName(accountHint);
        const resolvedName = reloadConfig().user.name
          || identityHint?.name?.trim()
          || (verifiedEmail ? verifiedEmail.split("@")[0] : "");
        if (verifiedEmail && resolvedName) {
          configureIdentity({ name: resolvedName, email: verifiedEmail });
        }
      }
    },
    search(query) {
      return searchCachedMail(getDb(), query);
    },
  };
}
