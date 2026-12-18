import { createHash } from "node:crypto";
import { join } from "node:path";

import { ONLINE_USER_LAUNCHERS } from "../../src/release/bundle-layout.js";
import { measureUpdateArtifact } from "../../src/update/bundle.js";

export const LAUNCHER_NAMES = Object.values(ONLINE_USER_LAUNCHERS);
export const MAX_LAUNCHER_BYTES = 8 * 1024 * 1024;

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;
const MEGACUBE_DEVELOPMENT_CHANNEL = "development";

// The maintainer's development registry is not baked into public source. The
// release environment supplies its origin through ZYMAIL_MEGACUBE_REGISTRY_ORIGIN
// (an Actions secret / protected local environment value).
function megacubeDevelopmentOrigin() {
  const value = String(process.env.ZYMAIL_MEGACUBE_REGISTRY_ORIGIN ?? "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password
      || url.pathname !== "/" || url.search || url.hash) return "";
    return url.origin;
  } catch {
    return "";
  }
}

// This revision was published before launcher directories were named by revision.
const megacubeLauncherPublication = {
  revision: "b59c270cae13ce328084704123708f5c1df5e2c6b2564ccf828a1eb8d8976e26",
  directory: "1.21.1",
};

export function launcherRevision(artifacts) {
  const identity = artifacts.map(({ name, bytes, sha256 }) => [name, bytes, sha256]);
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function readLauncherBuildFacts(build, { channel, indexTag }) {
  const artifacts = LAUNCHER_NAMES.map((name) => ({
    name, bytes: build?.launchers?.[name]?.bytes, sha256: build?.launchers?.[name]?.sha256,
  }));
  if (build?.schema_version !== 1 || build.channel !== channel || build.index_tag !== indexTag
    || Object.keys(build.launchers ?? {}).length !== LAUNCHER_NAMES.length
    || artifacts.some(({ bytes, sha256 }) => !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_LAUNCHER_BYTES
      || !/^[a-f0-9]{64}$/u.test(sha256 ?? ""))
    || launcherRevision(artifacts) !== build.launcher_revision) {
    throw new Error("DELIVERY_LAUNCHER_BUILD_MISMATCH");
  }
  return { revision: build.launcher_revision, artifacts };
}

export async function readLauncherOriginals(directory) {
  return Promise.all(LAUNCHER_NAMES.map(async (name) => {
    const path = join(directory, name);
    try {
      return { name, ...await measureUpdateArtifact(path, { maxBytes: MAX_LAUNCHER_BYTES }) };
    } catch (error) {
      throw new Error(`DELIVERY_LAUNCHER_ORIGINAL_INVALID: 启动器原件缺失或无效 ${path}`, { cause: error });
    }
  }));
}

function launcherChannelLocation({ registryUrl, channel }) {
  const url = URL.parse(registryUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password
    || !/^(?:[a-z0-9._-]+|\[[a-f0-9:]+\])$/iu.test(url.hostname)) {
    throw new Error("REGISTRY_URL_INVALID: registry_url 必须是无凭据的 HTTPS 地址");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(channel ?? "")) {
    throw new Error("CHANNEL_INVALID: 渠道名只能包含字母、数字、点、下划线和连字符");
  }
  return { origin: url.origin, base: `${url.origin}/zymail-install/${channel}` };
}

function isMegacubeDevelopment(origin, channel) {
  const configured = megacubeDevelopmentOrigin();
  return configured !== "" && origin === configured && channel === MEGACUBE_DEVELOPMENT_CHANNEL;
}

export function latestLauncherDownloadBase(options) {
  return `${launcherChannelLocation(options).base}/latest`;
}

export function installLauncherDownloadBase({ registryUrl, channel, version }) {
  const { origin, base } = launcherChannelLocation({ registryUrl, channel });
  const usesLatest = isMegacubeDevelopment(origin, channel);
  if ((!usesLatest || version !== undefined) && !VERSION_PATTERN.test(version)) {
    throw new Error("VERSION_INVALID: 版本号必须是 x.y.z");
  }
  return `${base}/${usesLatest ? "latest" : version}`;
}

export function launcherRevisionDownloadBase({ registryUrl, channel, revision, launcherVersion }) {
  const { origin, base } = launcherChannelLocation({ registryUrl, channel });
  if (launcherVersion !== undefined) {
    if (!VERSION_PATTERN.test(launcherVersion ?? "")) {
      throw new Error("LAUNCHER_VERSION_INVALID: 旧启动器目录必须是 x.y.z");
    }
  } else if (!/^[a-f0-9]{64}$/u.test(revision ?? "")) {
    throw new Error("LAUNCHER_REVISION_REQUIRED: 需要 64 位启动器修订或明确指定旧启动器目录");
  }
  const publication = megacubeLauncherPublication;
  const existingDirectory = isMegacubeDevelopment(origin, channel) && revision === publication.revision
    ? publication.directory : undefined;
  return `${base}/${launcherVersion ?? existingDirectory ?? revision}`;
}
