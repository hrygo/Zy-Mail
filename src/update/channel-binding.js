import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { atomicWriteJson } from "../migration-v2/journal.js";
import { REGISTRY_TRANSPORT_MANAGED_HTTP } from "../release/channel-manifest.js";
import { hashSourceValue } from "../upgrade/hash.js";

function publicSourceIdentity(config) {
  if (config?.channel !== "development" || !config.registryUrl?.startsWith("https://")
      || config.credential || config.registryTransport === REGISTRY_TRANSPORT_MANAGED_HTTP || !config.trustedKeys) return null;
  return hashSourceValue({
    registry_url: config.registryUrl,
    trusted_keys: config.trustedKeys,
    profile_id: config.profileId ?? null,
  });
}

export function allowsLatestEnrollment(active, requested) {
  if (active?.indexTag !== "dev" || requested?.indexTag !== "latest") return false;
  const identity = publicSourceIdentity(active);
  return Boolean(identity && identity === publicSourceIdentity(requested));
}

function bindingFile(installPaths) {
  return join(installPaths.data, "online-update", "latest-binding.json");
}

export function readPublicUpdateBinding({ installPaths, source }) {
  if (!["dev", "latest"].includes(source?.indexTag) || !installPaths?.data) return null;
  const identity = publicSourceIdentity(source);
  if (!identity) return null;
  const file = bindingFile(installPaths);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024
      || process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o022))) return null;
    const stored = JSON.parse(readFileSync(file, "utf8"));
    if (stored.source !== identity) return null;
    if (stored.schema_version === 1) return "latest";
    if (stored.schema_version === 2 && stored.index_tag === "dev") return "dev";
  } catch { /* The active signed profile already defines the default tag. */ }
  return null;
}

// Keep the latest record readable by runtimes using the original binding format.
export function writePublicUpdateBinding(installPaths, config) {
  const source = publicSourceIdentity(config);
  if (!source || !["dev", "latest"].includes(config.indexTag)) return;
  const record = config.indexTag === "dev"
    ? { schema_version: 2, source, index_tag: "dev" }
    : { schema_version: 1, source };
  atomicWriteJson(bindingFile(installPaths), record);
}

export function sameUpdateChannel(left, right) {
  return left?.channel === right?.channel && left?.indexTag === right?.indexTag
    && left?.registryUrl === right?.registryUrl && left?.profileId === right?.profileId;
}

export function matchesLauncherChannel(active, declared, devicePolicy) {
  if (sameUpdateChannel(active, declared)) return true;
  return devicePolicy === true
    && active?.registryTransport !== REGISTRY_TRANSPORT_MANAGED_HTTP
    && declared?.registryTransport !== REGISTRY_TRANSPORT_MANAGED_HTTP
    && active?.registryUrl?.startsWith("https://") && declared?.registryUrl?.startsWith("https://")
    && sameUpdateChannel({ ...active, registryUrl: declared.registryUrl }, declared)
    && Boolean(active.trustedKeys && isDeepStrictEqual(active.trustedKeys, declared.trustedKeys));
}
