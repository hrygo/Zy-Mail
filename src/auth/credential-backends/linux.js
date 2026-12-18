import { execFileSync } from "node:child_process";

/**
 * Linux Secret Service backend via `secret-tool` (libsecret).
 *
 * Security guarantees:
 * - Passwords are piped via stdin (`secret-tool store`), never in argv.
 * - Missing D-Bus / Secret Service environments are handled with clear fallback guidance.
 */

export function readSecretService(service, account, exec = execFileSync) {
  try {
    return exec(
      "secret-tool",
      ["lookup", "service", service, "account", account],
      { encoding: "utf-8", timeout: 10000 },
    ).trim();
  } catch (e) {
    if (e.code === "ENOENT") {
      throw new Error(
        `'secret-tool' not found in PATH. Install: apt install libsecret-tools ` +
        `(current PATH: ${process.env.PATH}).`
      );
    }
    const stderr = e.stderr?.toString() || "";
    if (
      stderr.includes("Cannot autostart") ||
      stderr.includes("Service not known") ||
      stderr.includes("dbus") ||
      stderr.includes("communicate")
    ) {
      throw new Error(
        `Secret Service (D-Bus) not available in this environment. ` +
        `Cron/launchd/systemd needs DBUS_SESSION_BUS_ADDRESS and DISPLAY defined. ` +
        `Alternative: set [credentials] method = "env" and define EMAIL_PASSWORD.`
      );
    }
    throw new Error(
      `Credential not found in Secret Service for service="${service}" account="${account}".`
    );
  }
}

export function writeSecretService(service, account, password, exec = execFileSync) {
  if (typeof password !== "string" || !password) {
    throw new Error("Password must be a non-empty string");
  }

  try {
    exec(
      "secret-tool",
      ["store", "--label", service, "service", service, "account", account],
      {
        input: password + "\n",
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 10000,
      },
    );
  } catch (e) {
    if (e.code === "ENOENT") {
      throw new Error("'secret-tool' not found in PATH.");
    }
    throw new Error(`Failed to save credential to Secret Service: ${e.message || "unknown error"}`);
  }
}
