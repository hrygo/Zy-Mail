import { execFileSync } from "node:child_process";

/**
 * macOS Keychain backend via `/usr/bin/security`.
 *
 * Security guarantees:
 * - Passwords are NEVER passed via argv or shell command strings.
 * - Password saving uses `add-generic-password -U` (in-place update) with stdin.
 * - Timed out or failed calls fail closed with redacted error messages.
 */

export function readKeychain(service, account, exec = execFileSync) {
  try {
    return exec(
      "security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      // `security` prints `SecKeychainSearchCopyNext: The specified item could
      // not be found in the keychain.` on stderr whenever the item is absent —
      // the ordinary state before the first save. Left inherited, that line
      // lands in the middle of the onboarding prompt. The absence is reported
      // through the thrown error below instead.
      { encoding: "utf-8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  } catch (e) {
    if (e.code === "ENOENT") {
      throw new Error(
        `macOS 'security' CLI not found in PATH (current PATH: ${process.env.PATH}). ` +
        `Ensure /usr/bin is included.`
      );
    }
    throw new Error(
      `Credential not found in macOS Keychain for service="${service}" account="${account}".`
    );
  }
}

export function writeKeychain(service, account, password, exec = execFileSync) {
  if (typeof password !== "string" || !password) {
    throw new Error("Password must be a non-empty string");
  }

  try {
    // With no controlling TTY, `security add-generic-password -U -s <service>
    // -a <account> -w` consumes two lines from stdin:
    // "password data for new item: " and "retype password for new item: ".
    // -U ensures in-place atomic update if the entry already exists.
    exec(
      "security",
      ["add-generic-password", "-U", "-s", service, "-a", account, "-w"],
      {
        input: password + "\n" + password + "\n",
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        // macOS `security -w` prompts through the controlling TTY when the
        // option has no argv value. Detach the child so it consumes the
        // password from the private stdin pipe instead of waiting on `/dev/tty`.
        detached: true,
        timeout: 10000,
      },
    );
  } catch (e) {
    if (e.code === "ENOENT") {
      throw new Error("macOS 'security' CLI not found in PATH.");
    }
    throw new Error(`Failed to save credential to macOS Keychain: ${e.message || "unknown error"}`);
  }
}
