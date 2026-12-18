#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  COLLECTOR_REL, FIXTURE_SERVER_REL, PREPARE_USER_REL, REPO_ROOT, SEED_SOURCE_REL, createRepoSourceArchive,
  generateEphemeralTlsCert, preflightAcceptancePlan, readMegacubeDevTrust,
} from "./shared.mjs";

const { values } = parseArgs({
  options: {
    "staged-release": { type: "string" },
    launcher: { type: "string" }, "launcher-build": { type: "string" }, "trust-env-file": { type: "string" },
    "new-dir": { type: "string" },
    "old-dir": { type: "string" },
    "old-version": { type: "string" },
    "old-launcher": { type: "string" }, "old-launcher-sha256": { type: "string" }, "old-launcher-tag": { type: "string" },
    "output-dir": { type: "string" },
    scenario: { type: "string" },
    "lima-home": { type: "string", default: process.env.LIMA_HOME || join(homedir(), ".lima") },
    "base-instance": { type: "string" },
    preflight: { type: "boolean", default: false },
  },
});

const required = values.preflight ? ["base-instance"] : ["base-instance", "staged-release", "launcher", "new-dir", "output-dir"];
for (const req of required) {
  if (!values[req]) throw new Error(`Missing required flag --${req}`);
}

const limaHome = resolve(values["lima-home"]);
const limaEnv = { ...process.env, LIMA_HOME: limaHome };
const baseInstance = values["base-instance"];
const status = limactl(["list", "--format", "{{.Status}}", baseInstance], { encoding: "utf8", stdio: "pipe" }).trim();
if (status !== "Stopped") {
  console.error(`Linux baseline "${baseInstance}" is ${status || "missing"}. Select a stopped test instance with --base-instance.`);
  process.exit(1);
}
if (values.preflight) {
  console.log(JSON.stringify({ status: "ready", platform: "linux", baseline: baseInstance }));
  process.exit(0);
}

const { newVersion, runFresh, runUpgrade, launcherBuild, indexTag, sourceLauncher, upgradeSkipReason } = await preflightAcceptancePlan(values).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
const latestUpgrade = runUpgrade && indexTag === "latest";
const legacyDevTag = runUpgrade && sourceLauncher.indexTag !== indexTag;
if (upgradeSkipReason && values.scenario !== "fresh") console.log(`Latest direct upgrade skipped (${upgradeSkipReason})`);
const outputDir = resolve(values["output-dir"]);
mkdirSync(outputDir, { recursive: true });
const cloneName = `zymail-qa-${Date.now().toString(36)}-${process.pid}`;
const work = mkdtempSync(join(tmpdir(), "zymail-lima-harness-"));
let readyToCollect = false;
let cloning = false;
let guestHome;

function limactl(args, opts = {}) {
  return execFileSync("limactl", ["--tty=false", ...args], { env: limaEnv, stdio: "inherit", ...opts });
}

function sshConfigFor(instance) {
  return join(limaHome, instance, "ssh.config");
}

function ssh(sshCfg, cmd, opts = {}) {
  return execFileSync("ssh", ["-F", sshCfg, `lima-${cloneName}`, cmd], {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 35 * 60_000,
    ...opts,
  });
}

function scpTo(sshCfg, localPath, remotePath) {
  execFileSync("scp", ["-F", sshCfg, localPath, `lima-${cloneName}:${remotePath}`], { stdio: "inherit" });
}

function scpFrom(sshCfg, remotePath, localPath) {
  execFileSync("scp", ["-F", sshCfg, `lima-${cloneName}:${remotePath}`, localPath], { stdio: "inherit" });
}

try {
  const { certPath, keyPath } = generateEphemeralTlsCert({ commonName: "127.0.0.1", sanIp: "127.0.0.1", outDir: work });
  const sourceTar = join(work, "source.tgz");
  createRepoSourceArchive(sourceTar, REPO_ROOT);
  const { keyId, publicKey } = readMegacubeDevTrust(REPO_ROOT, values["trust-env-file"]);
  console.log(`Cloning clean baseline Lima VM '${baseInstance}' -> '${cloneName}'...`);
  cloning = true;
  limactl(["clone", "--mount-none", baseInstance, cloneName]);
  limactl(["start", cloneName]);

  const sshCfg = sshConfigFor(cloneName);
  guestHome = ssh(sshCfg, 'printf "%s\\n" "$HOME"').trim();
  if (!/^\/home\/[a-z0-9_.-]+$/iu.test(guestHome)) throw new Error("Expected an isolated Lima guest home under /home");
  ssh(sshCfg, `mkdir -p ${guestHome}/wire/new ${guestHome}/wire/old ${guestHome}/evidence`);
  readyToCollect = true;

  scpTo(sshCfg, sourceTar, `${guestHome}/wire/source.tgz`);
  scpTo(sshCfg, certPath, `${guestHome}/wire/fixture-ca.pem`);
  scpTo(sshCfg, keyPath, `${guestHome}/wire/fixture-key.pem`);
  scpTo(sshCfg, resolve(values["staged-release"]), `${guestHome}/wire/staged.json`);
  scpTo(sshCfg, resolve(values.launcher), `${guestHome}/wire/Zy-Mail-install.sh`);
  if (launcherBuild) scpTo(sshCfg, launcherBuild, `${guestHome}/wire/launcher-build.json`);

  for (const tgz of [
    `zymail-${newVersion}.tgz`,
    `zymail-release-index-${newVersion}.tgz`,
    `zymail-release-install-unix-${newVersion}.tgz`,
    `zymail-release-install-windows-${newVersion}.tgz`,
    `dsh-coremail-${newVersion}.tgz`,
  ]) {
    scpTo(sshCfg, join(resolve(values["new-dir"]), tgz), `${guestHome}/wire/new/${tgz}`);
  }
  if (runUpgrade) {
    const oldVer = values["old-version"];
    scpTo(sshCfg, sourceLauncher.path, `${guestHome}/wire/Zy-Mail-install-source.sh`);
    for (const tgz of [
      `zymail-${oldVer}.tgz`,
      `zymail-release-index-${oldVer}.tgz`,
      `zymail-release-install-unix-${oldVer}.tgz`,
      `zymail-release-install-windows-${oldVer}.tgz`,
    ]) {
      scpTo(sshCfg, join(resolve(values["old-dir"]), tgz), `${guestHome}/wire/old/${tgz}`);
    }
  }

  const updatesJson = JSON.stringify({
    enabled: true,
    channel: "development",
    index_tag: indexTag,
    registry_url: "https://127.0.0.1:18443/npm/",
    trusted_keys: { [keyId]: publicKey },
    ca_file: "/etc/zy-mail/registry-and-system-ca.pem",
    node_path: "/usr/bin/node",
    npm_path: "/usr/bin/npm",
    chromium_mirror_url: "https://127.0.0.1:18443/browser/",
  }, null, 2);

  const versionArgs = [`--version-dir ${newVersion}=${guestHome}/wire/new`,
    ...(runUpgrade ? [`--version-dir ${values["old-version"]}=${guestHome}/wire/old`] : [])].join(" ");

  const remoteScript = `set -euo pipefail
umask 077
wire="$HOME/wire"
evidence="$HOME/evidence"
export ZYMAIL_HOME="$HOME/.zymail"
export XDG_DATA_HOME="$HOME/.local/share"
chmod 755 "$wire/Zy-Mail-install.sh"
tar -xzf "$wire/source.tgz" -C "$HOME"
sudo install -d -m 0755 /etc/zy-mail
sudo install -m 0644 "$wire/fixture-ca.pem" /usr/local/share/ca-certificates/zymail-fixture.crt
sudo update-ca-certificates >/dev/null
sudo install -m 0644 /etc/ssl/certs/ca-certificates.crt /etc/zy-mail/registry-and-system-ca.pem
cat <<'UPDATES' > "$wire/updates.json"
${updatesJson}
UPDATES
sudo install -m 0644 "$wire/updates.json" /etc/zy-mail/updates.json
printf '%s\\n' '${newVersion}' > "$wire/dev"
nohup node "$HOME/source/${FIXTURE_SERVER_REL}" \\
  --host 127.0.0.1 --port 18443 --cert "$wire/fixture-ca.pem" --key "$wire/fixture-key.pem" \\
  --dev-file "$wire/dev" --index-tag ${indexTag}${legacyDevTag ? " --legacy-dev-tag" : ""} --browser-dir "$wire/browser" ${versionArgs} > "$evidence/fixture.log" 2>&1 < /dev/null &
curl -fsS --retry 4 --retry-connrefused --retry-delay 1 --cacert "$wire/fixture-ca.pem" https://127.0.0.1:18443/health
printf '\\n'

collect_proof() {
  local scenario="$1"
  shift
  node --no-warnings "$HOME/source/${COLLECTOR_REL}" --staged-release "$wire/staged.json" --launcher "$wire/Zy-Mail-install.sh" --scenario "$scenario" ${launcherBuild ? '--launcher-build "$wire/launcher-build.json"' : ""} "$@" \\
    > "$evidence/macos-linux-$scenario.pending" 2> "$evidence/macos-linux-$scenario.stderr" || { cat "$evidence/macos-linux-$scenario.stderr" >&2; return 1; }
}

save_proof() {
  mv "$evidence/macos-linux-$1.pending" "$evidence/macos-linux-$1.json"
}

check_health() {
  curl -fsS -m 5 "http://127.0.0.1:$1/api/health" | node -e 'const a = JSON.parse(require("node:fs").readFileSync(0, "utf8")); if (a.status !== "ok" || a.version !== "${newVersion}") process.exit(1);'
}

mkdir -p "$HOME/.agents"
remove_wrapper() {
  if [ -f "$HOME/.local/bin/zy-mail" ] || [ -L "$HOME/.local/bin/zy-mail" ]; then
    unlink "$HOME/.local/bin/zy-mail"
  fi
}
remove_wrapper

${runFresh ? `
collect_proof first-run
if node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1])).receipt.status === "needs_user_action" ? 0 : 1)' "$evidence/macos-linux-first-run.pending"; then
  save_proof first-run
  setup_port=$(node -e 'const data = JSON.parse(require("node:fs").readFileSync(process.argv[1])).receipt.data; if (data.setup_url) process.stdout.write(new URL(data.setup_url).port);' "$evidence/macos-linux-first-run.json")
  if [ -z "$setup_port" ] && [ -f "$ZYMAIL_HOME/config.toml" ]; then
    setup_port=$(node "$HOME/source/${PREPARE_USER_REL}" --read-deployed-port)
  fi
  set --
  if [ -n "$setup_port" ]; then
    check_health "$setup_port"
    set -- --deployed
  else
    setup_port=28643
  fi
  node "$HOME/source/${PREPARE_USER_REL}" --origin https://127.0.0.1:18443 --port "$setup_port" "$@"
  collect_proof fresh
  check_health "$setup_port"
  save_proof fresh
else
  check_health 12345
  save_proof first-run
fi
` : ""}
${runUpgrade ? `
if [ -e "$ZYMAIL_HOME" ]; then
  systemctl --user disable --now "com.zymail.*.service" 2>/dev/null || true
  rm -rf "$ZYMAIL_HOME" "$XDG_DATA_HOME/zy-mail"
fi
remove_wrapper
printf '%s\\n' '${values["old-version"]}' > "$wire/dev"
${legacyDevTag ? `node -e 'const fs = require("node:fs"); const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); cfg.index_tag = "dev"; fs.writeFileSync(process.argv[2], JSON.stringify(cfg, null, 2) + "\\n");' -- "$wire/updates.json" "$wire/updates-dev.json"
sudo install -m 0644 "$wire/updates-dev.json" /etc/zy-mail/updates.json` : ""}
node "$HOME/source/${PREPARE_USER_REL}" --origin https://127.0.0.1:18443 --port 28644 --seed-policy
node --no-warnings "$HOME/source/${SEED_SOURCE_REL}" --launcher "$wire/Zy-Mail-install-source.sh" \\
  --sha256 ${sourceLauncher.sha256} --version ${values["old-version"]} --port 28644${latestUpgrade ? " --seed-migration" : ""} \\
  > "$evidence/macos-linux-source-ready.pending" 2> "$evidence/macos-linux-source-ready.stderr" \\
  || { cat "$evidence/macos-linux-source-ready.stderr" >&2; exit 1; }
save_proof source-ready
${legacyDevTag ? 'sudo install -m 0644 "$wire/updates.json" /etc/zy-mail/updates.json' : ""}
printf '%s\\n' '${newVersion}' > "$wire/dev"
collect_proof upgrade${latestUpgrade ? ` --old-launcher "$wire/Zy-Mail-install-source.sh" --old-launcher-sha256 ${sourceLauncher.sha256} --source-ready "$evidence/macos-linux-source-ready.json"` : ""}
check_health 28644
save_proof upgrade
` : ""}
`;

  ssh(sshCfg, "bash -s", { input: remoteScript, stdio: ["pipe", "inherit", "inherit"] });
  console.log(`Linux acceptance completed. Saving evidence to ${outputDir}`);
} finally {
  try {
    if (readyToCollect) {
      const sshCfg = sshConfigFor(cloneName);
      const files = ssh(sshCfg, `ls -1 ${guestHome}/evidence`).trim().split(/\r?\n/u);
      for (const file of files.filter((name) => /^(?:macos-linux-(?:first-run|fresh|upgrade|source-ready)\.(?:json|stderr)|fixture\.log)$/u.test(name))) {
        const pending = join(outputDir, `.${file}.${cloneName}.pending`);
        try {
          scpFrom(sshCfg, `${guestHome}/evidence/${file}`, pending);
          renameSync(pending, join(outputDir, file));
        } finally { rmSync(pending, { force: true }); }
      }
    }
  } finally {
    try {
      if (cloning) {
        const clones = limactl(["list", "--format", "{{.Name}}"], { encoding: "utf8", stdio: "pipe" }).split(/\s+/u);
        if (clones.includes(cloneName)) {
          try { limactl(["stop", cloneName]); }
          finally { limactl(["delete", "-f", cloneName]); }
        }
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}
