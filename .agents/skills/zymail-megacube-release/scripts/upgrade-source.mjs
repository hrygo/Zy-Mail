import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

async function readArchiveJson(archive, path) {
  const { stdout } = await run("tar", ["-xOzf", archive, path], {
    encoding: "utf8", maxBuffer: 512 * 1024, timeout: 30_000, env: { PATH: process.env.PATH },
  });
  return JSON.parse(stdout);
}

export async function inspectPackagedUpgradeSource(archive, sourceVersion) {
  const invalid = { status: "invalid", code: "MEGACUBE_UPGRADE_SOURCE_METADATA_INVALID", source_version: sourceVersion };
  let catalog;
  let policy;
  try {
    [catalog, policy] = await Promise.all([
      readArchiveJson(archive, "package/src/upgrade/source-catalog.json"),
      readArchiveJson(archive, "package/src/db/migrations/supported-upgrade-sources.json"),
    ]);
  } catch {
    return invalid;
  }
  if (!Array.isArray(catalog?.releases) || !Array.isArray(policy?.direct_upgrades)) return invalid;
  const releases = catalog.releases.filter((release) => release?.version === sourceVersion);
  const sources = policy.direct_upgrades.filter((source) => source?.version === sourceVersion);
  if (!releases.length || !sources.length) {
    return { status: "missing", code: "MEGACUBE_UPGRADE_SOURCE_MISSING", source_version: sourceVersion };
  }
  const [release] = releases;
  const [source] = sources;
  if (releases.length !== 1 || sources.length !== 1 || !/^[a-f0-9]{40}$/u.test(release.revision)
      || typeof release.profile_id !== "string" || !release.profile_id
      || release.revision !== source.revision || release.profile_id !== source.profile_id) return invalid;
  return { status: "available", source_version: sourceVersion };
}

export async function requirePackagedUpgradeSource(archive, sourceVersion) {
  const { code } = await inspectPackagedUpgradeSource(archive, sourceVersion);
  if (code) throw Object.assign(new Error(`${code} source_version=${sourceVersion}`), { code, sourceVersion });
}
