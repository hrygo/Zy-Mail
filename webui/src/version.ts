import packageJson from "../../package.json";

export const APP_VERSION = `v${packageJson.version}`;

/** Strips any leading `v` prefix so frontend `APP_VERSION` and backend `current_version` compare consistently. */
export function normalizeAppVersion(version: string | null | undefined): string | null {
  if (typeof version !== "string") return null;
  const trimmed = version.trim().replace(/^v/i, "");
  return trimmed.length > 0 ? trimmed : null;
}

/** Formats a version string consistently with a single `v` prefix for display. */
export function formatDisplayVersion(version: string | null | undefined): string {
  const normalized = normalizeAppVersion(version);
  return normalized ? `v${normalized}` : "";
}
