#!/usr/bin/env node
import { fileURLToPath } from "node:url";

const STABLE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function stableReleaseVersion(release) {
  if (!release || release.draft || release.prerelease) return null;
  const match = STABLE_TAG.exec(release.tag_name);
  return match ? match.slice(1).map(part => BigInt(part)) : null;
}

function isNewerVersion(candidate, current) {
  for (let i = 0; i < candidate.length; i++) {
    if (candidate[i] !== current[i]) return candidate[i] > current[i];
  }
  return false;
}

function isRelease(value) {
  return Number.isSafeInteger(value?.id) && value.id > 0 && typeof value.tag_name === "string"
    && typeof value.draft === "boolean" && typeof value.prerelease === "boolean";
}

function isSameRelease(left, right) {
  return left?.id === right.id && left.tag_name === right.tag_name;
}

async function readJson(response, description) {
  try {
    return await response.json();
  } catch {
    throw new Error(`GitHub returned invalid JSON for ${description}`);
  }
}

export async function reconcileGitHubReleaseLatest({ apiUrl, repository, token, fetchImpl = fetch }) {
  if (!apiUrl || !/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !token) {
    throw new Error("GITHUB_API_URL, GITHUB_REPOSITORY, and GITHUB_TOKEN are required");
  }
  const releasesUrl = new URL(`${apiUrl.replace(/\/$/, "")}/repos/${repository}/releases`);
  const latestUrl = new URL(`${releasesUrl}/latest`);

  async function request(url, { method = "GET", body } = {}) {
    const response = await fetchImpl(url, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok && !(url === latestUrl && response.status === 404)) {
      throw new Error(`GitHub ${method} ${url.pathname} returned HTTP ${response.status}`);
    }
    return response;
  }

  async function readLatest() {
    const response = await request(latestUrl);
    if (response.status === 404) return null;
    const release = await readJson(response, "Latest");
    if (!isRelease(release)) throw new Error("GitHub returned an unexpected Latest release");
    return release;
  }

  let newest = null;
  let newestVersion = null;
  const listUrl = new URL(releasesUrl);
  listUrl.searchParams.set("per_page", "100");
  for (let page = 1; ; page++) {
    listUrl.searchParams.set("page", String(page));
    const response = await request(listUrl);
    const releases = await readJson(response, "the release list");
    if (!Array.isArray(releases) || !releases.every(isRelease)) {
      throw new Error("GitHub returned an unexpected release list");
    }
    for (const release of releases) {
      const version = stableReleaseVersion(release);
      if (!version || (newestVersion && !isNewerVersion(version, newestVersion))) continue;
      newest = release;
      newestVersion = version;
    }
    if (!response.headers.get("link")?.includes('rel="next"')) break;
  }
  if (!newest) return { status: "no-eligible-release" };

  const current = await readLatest();
  if (isSameRelease(current, newest)) return { status: "unchanged", latest: newest.tag_name };
  const currentVersion = stableReleaseVersion(current);
  if (currentVersion && isNewerVersion(currentVersion, newestVersion)) {
    throw new Error("GitHub Latest advanced beyond the release list during reconciliation. Rerun with a fresh list.");
  }

  await request(new URL(`${releasesUrl}/${newest.id}`), {
    method: "PATCH",
    body: JSON.stringify({ make_latest: "true" }),
  });
  const verified = await readLatest();
  if (!isSameRelease(verified, newest)) {
    throw new Error(`GitHub Latest readback expected ${newest.tag_name}, got ${JSON.stringify(verified?.tag_name ?? null)}`);
  }
  return { status: "corrected", latest: newest.tag_name, previous: current?.tag_name ?? null };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await reconcileGitHubReleaseLatest({
      apiUrl: process.env.GITHUB_API_URL,
      repository: process.env.GITHUB_REPOSITORY,
      token: process.env.GITHUB_TOKEN,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
