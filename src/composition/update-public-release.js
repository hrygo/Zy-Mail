/**
 * Composition seam for the v2.x public GitHub Release update check.
 *
 * Adapters must not import infrastructure directly, so the sidecar server
 * takes the cached checker factory from this composition root instead.
 */
import { checkGithubLatestUpdate, createCachedLatestUpdateChecker } from "../infrastructure/update/github-latest-client.js";

export function createPublicReleaseChecker(options) {
  return createCachedLatestUpdateChecker(options);
}

/** Single-shot check used by the CLI `update check` fallback. */
export function checkPublicReleaseUpdate({ currentVersion }) {
  return checkGithubLatestUpdate({ currentVersion });
}
