import { compareVersions } from "../upgrade/policy.js";

export const RELEASE_NOTES_FILE = "docs/RELEASE_NOTES.md";
export const RELEASE_NOTES_HEADING = /^# (?:小原 Mail|Coremail|Zy-Mail) 版本(?:更新|升级)说明（V(\d+\.\d+\.\d+) → V(\d+\.\d+\.\d+)）$/u;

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

export const UNIX_RELEASE_EXECUTABLE_FILES = Object.freeze([]);

export const PLATFORM_USER_BUNDLE_FILES = Object.freeze({
  "macos-linux": Object.freeze([]),
  windows: Object.freeze([]),
});

export const DSH_PLUGIN_PACKAGE_NAME = "dsh-coremail";
export const MAX_DSH_PLUGIN_PACKAGE_BYTES = 4 * 1024 * 1024;
