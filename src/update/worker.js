import { readManagedUpdateConfig } from "./config.js";
import { resolveUpdateInstallPaths } from "./installation.js";
import { recordWorkerFailure, runWebuiUpdateApply } from "./webui-apply.js";

function parseCandidateArg(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--candidate") return argv[index + 1] ?? null;
    if (argv[index].startsWith("--candidate=")) return argv[index].slice("--candidate=".length);
  }
  return null;
}

const candidateId = parseCandidateArg(process.argv.slice(2));
if (!candidateId || !/^[a-f0-9]{64}$/u.test(candidateId)) {
  process.exitCode = 2;
} else {
  let paths = null;
  try {
    paths = resolveUpdateInstallPaths();
    const reloadConfig = () => readManagedUpdateConfig({ installPaths: paths });
    let config;
    try { config = reloadConfig(); } catch { /* An interrupted cutover can recover from its own proof. */ }
    const result = await runWebuiUpdateApply({ candidateId, paths, config, reloadConfig });
    process.exitCode = result?.exitCode ?? (result?.status === "ready" ? 0 : 1);
  } catch (error) {
    if (paths) {
      recordWorkerFailure({
        paths,
        candidateId,
        code: typeof error?.code === "string" ? error.code : "UPDATE_INSTALL_FAILED",
        message: "后台更新未能启动，请重新检查更新后再试。",
      });
    }
    process.exitCode = 1;
  }
}
