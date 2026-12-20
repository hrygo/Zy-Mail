import { config } from "../../config.js";
import { paths } from "../../paths.js";

const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+$/u;

/**
 * Return the locally configured sender identity without touching credentials or
 * the mailbox. Agents use this before composing so an actor value does not have
 * to be guessed or rediscovered through a read command.
 */
export function readConfiguredIdentity({ appConfig = config, configPath = paths.config } = {}) {
  const name = typeof appConfig?.user?.name === "string" ? appConfig.user.name.trim() : "";
  const email = typeof appConfig?.user?.email === "string" ? appConfig.user.email.trim() : "";
  const emailUser = typeof appConfig?.user?.emailUser === "string"
    ? appConfig.user.emailUser.trim()
    : email.split("@")[0] || "";
  const missing = [];
  if (!name) missing.push("name");
  if (!EMAIL_PATTERN.test(email)) missing.push("email");
  return {
    configured: missing.length === 0,
    name: name || null,
    email: email || null,
    email_user: emailUser || null,
    source: missing.length === 0 ? "config" : "unconfigured",
    config_path: configPath,
    missing_fields: missing,
  };
}
