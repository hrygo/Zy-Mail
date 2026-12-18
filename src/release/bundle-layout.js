import { compareVersions } from "../upgrade/policy.js";

export const RELEASE_NOTES_FILE = "docs/RELEASE_NOTES.md";
export const RELEASE_NOTES_HEADING = /^# (?:Coremail|Zy-Mail) 版本升级说明（V(\d+\.\d+\.\d+) → V(\d+\.\d+\.\d+)）$/u;

export function resolveReleaseNotesRangeStart({
  targetVersion,
  formalState,
  catalogReleases = [],
}) {
  if (formalState && typeof formalState === "object") {
    const stateStart = targetVersion === formalState.version
      ? (formalState.previous_version ?? formalState.version)
      : formalState.version;
    if (typeof stateStart === "string" && compareVersions(stateStart, targetVersion) < 0) {
      return stateStart;
    }
  }
  const candidates = [];
  for (const entry of catalogReleases) {
    const v = typeof entry === "string" ? entry : entry?.version;
    if (typeof v === "string" && compareVersions(v, targetVersion) < 0) {
      candidates.push(v);
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort(compareVersions);
  return candidates.at(-1) ?? null;
}

export const ONLINE_USER_LAUNCHERS = Object.freeze({
  "macos-linux": "Zy-Mail-install.sh",
  windows: "Zy-Mail-install.ps1",
});
export const UNIX_RELEASE_EXECUTABLE_FILES = Object.freeze(["install.sh"]);

export const PLATFORM_USER_BUNDLE_FILES = Object.freeze({
  "macos-linux": Object.freeze([
    ...UNIX_RELEASE_EXECUTABLE_FILES,
    "config/com.zymail.webui.plist",
  ]),
  windows: Object.freeze([
    "setup.ps1",
    "scripts/setup.ps1",
    "scripts/windows-runtime-smoke.js",
  ]),
});

export const DSH_PLUGIN_PACKAGE_NAME = "dsh-coremail";
export const MAX_DSH_PLUGIN_PACKAGE_BYTES = 4 * 1024 * 1024;
