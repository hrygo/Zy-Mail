import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export const DESKTOP_APP_SOURCE_OF_TRUTH = "DESKTOP_APP_SOURCE_OF_TRUTH";

function samePath(left, right) {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

/**
 * Whether this CLI process is the App bundle's own CLI projection.
 *
 * The desktop wrapper declares the bundle root it executes from. Comparing it
 * with this process's package root keeps a stale environment variable from
 * disabling a genuinely independent CLI install.
 */
export function isDesktopAppManagedRuntime({
  env = process.env,
  packageRoot,
  entryPath = process.argv[1],
} = {}) {
  const declared = env?.ZYMAIL_DESKTOP_BUNDLE_ROOT;
  if (typeof declared !== "string" || declared.trim() === "") return false;
  if (!packageRoot) return true;
  if (!samePath(declared, packageRoot)) return false;
  if (!entryPath) return true;
  return samePath(resolve(entryPath, "..", ".."), packageRoot);
}

export function desktopManagedLifecycleError(operation = "install") {
  const verb = operation === "update" ? "更新" : "单独安装或替换 CLI";
  const error = new Error(
    `zy-mail 由当前 Zy-Mail App 管理，不能从 App 内嵌命令${verb}。替换 Zy-Mail App 即可同步升级 CLI、Skills 与 dsh-mail。`,
  );
  error.code = DESKTOP_APP_SOURCE_OF_TRUTH;
  error.nextAction = {
    code: "UPDATE_NATIVE_APP",
    command: "zy-mail update check",
    description: "从 GitHub Releases 安装新的 Zy-Mail App；CLI、Skills 与 dsh-mail 会随 App 启动自动同步。",
  };
  return error;
}
