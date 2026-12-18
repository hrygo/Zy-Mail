import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const sandbox = await mkdtemp(join(tmpdir(), "coremail-forge-test-"));
process.env.HOME = sandbox;
process.env.ZYMAIL_HOME = join(sandbox, ".fixture");
test.after(() => rm(sandbox, { recursive: true, force: true }));

const { createGitHubReleaseSource, lockLatestRelease, stageLockedRelease } =
  await import("../scripts/lib/coremail-forge-lock.js");
const hash = (data) => createHash("sha256").update(data).digest("hex");
const revision = "ab".repeat(20);

function githubFixture() {
  const repository = "/repos/example/coremail";
  const release = { id: 42, tag_name: "v1.22.3", draft: false, prerelease: false };
  const bundle = "test release asset";
  const contents = new Map([[100, bundle], [101, `${hash(bundle)}  platform.zip\n`]]);
  const rows = ["platform.zip", "SHA256SUMS"].map((name, index) => ({
    id: 100 + index, name, size: contents.get(100 + index).length,
    digest: `sha256:${hash(contents.get(100 + index))}`, state: "uploaded",
  }));
  const fixture = { latest: release, release, rows, contents, calls: [], afterDownload: null };
  async function fetch(url, { headers }) {
    const { hostname, pathname } = new URL(url);
    fixture.calls.push({ pathname, headers });
    if (pathname === repository) return Response.json({ id: 12 });
    if (pathname === `${repository}/releases/latest`) return Response.json(fixture.latest);
    if (pathname === `${repository}/releases/42`) return Response.json(fixture.release);
    if (pathname === `${repository}/git/ref/tags/v1.22.3`) {
      return Response.json({ object: { type: "commit", sha: revision } });
    }
    if (pathname === `${repository}/releases/42/assets`) return Response.json(fixture.rows);
    if (pathname === `${repository}/releases/assets/100`) {
      return new Response(null, { status: 302, headers: {
        location: "https://release-assets.githubusercontent.com/asset-100",
      } });
    }
    if (hostname === "release-assets.githubusercontent.com" && pathname === "/asset-100") {
      return new Response(fixture.contents.get(100));
    }
    if (pathname === `${repository}/releases/assets/101`) {
      fixture.afterDownload?.();
      return new Response(fixture.contents.get(101));
    }
    return new Response(null, { status: 404 });
  }
  fixture.source = createGitHubReleaseSource({ repositoryUrl: "https://github.com/example/coremail", token: "fixture", fetch });
  return fixture;
}

test("a batch stays on its GitHub release and asset IDs when Latest changes", async () => {
  const fixture = githubFixture();
  const lock = await lockLatestRelease(fixture.source);
  assert.equal(lock.repository_id, 12);
  assert.equal(lock.release_id, 42);
  assert.equal(lock.source_revision, revision);
  assert.deepEqual(lock.assets.map(({ id }) => id), [100, 101]);
  assert.doesNotMatch(JSON.stringify(lock), /https:|example/);
  fixture.latest = { ...fixture.release, id: 43, tag_name: "v1.23.0" };
  const destination = join(sandbox, "locked");
  const receipt = await stageLockedRelease({ lock, source: fixture.source, destination });
  assert.equal(receipt.status, "verified");
  assert.equal(await readFile(join(destination, "platform.zip"), "utf8"), "test release asset");
  assert.equal(fixture.calls.filter(({ pathname }) => pathname.endsWith("/latest")).length, 1);
  assert.equal(fixture.calls.find(({ pathname }) => pathname === "/asset-100").headers?.Authorization, undefined);
  assert.equal(fixture.calls.filter(({ pathname }) => pathname.endsWith("/42/assets")).length, 3);
});

test("a changed locked asset ID after download discards the stage", async () => {
  const fixture = githubFixture();
  const lock = await lockLatestRelease(fixture.source);
  fixture.afterDownload = () => { fixture.rows = fixture.rows.map((row) => ({ ...row, id: row.id + 1 })); };
  const destination = join(sandbox, "asset-changed");
  await assert.rejects(stageLockedRelease({ lock, source: fixture.source, destination }), { code: "LOCKED_RELEASE_CHANGED" });
  await assert.rejects(lstat(destination), { code: "ENOENT" });
});

test("an asset with a semantically false publisher checksum fails staging", async () => {
  const fixture = githubFixture();
  const tampered = `${"f".repeat(64)}  platform.zip\n`;
  fixture.contents.set(101, tampered);
  fixture.rows[1].digest = `sha256:${hash(tampered)}`;
  const lock = await lockLatestRelease(fixture.source);
  const destination = join(sandbox, "checksum-mismatch");
  await assert.rejects(stageLockedRelease({ lock, source: fixture.source, destination }), { code: "PUBLISHER_CHECKSUM_MISMATCH" });
  await assert.rejects(lstat(destination), { code: "ENOENT" });
});

test("partial or altered asset bytes fail staging and preserve an existing destination", async () => {
  const fixture = githubFixture();
  const lock = await lockLatestRelease(fixture.source);
  fixture.contents.set(100, "bad");
  const destination = join(sandbox, "bytes-mismatch");
  await assert.rejects(stageLockedRelease({ lock, source: fixture.source, destination }), { code: "ASSET_INTEGRITY_MISMATCH" });
  await assert.rejects(lstat(destination), { code: "ENOENT" });
  await assert.rejects(stageLockedRelease({ lock, source: fixture.source, destination: sandbox }), { code: "STAGE_DESTINATION_UNAVAILABLE" });
  assert.equal((await lstat(sandbox)).isDirectory(), true);
});

test("the latest resolver refuses a draft, unpinned digest, and an unsafe file name", async () => {
  const fixture = githubFixture();
  fixture.latest = { ...fixture.release, draft: true };
  await assert.rejects(lockLatestRelease(fixture.source), { code: "RELEASE_METADATA_INVALID" });
  fixture.latest = fixture.release;
  fixture.rows[0].digest = null;
  await assert.rejects(lockLatestRelease(fixture.source), { code: "RELEASE_METADATA_INVALID" });
  fixture.rows[0].digest = `sha256:${hash(fixture.contents.get(100))}`;
  fixture.rows[0].name = "../offline.zip";
  await assert.rejects(lockLatestRelease(fixture.source), { code: "RELEASE_METADATA_INVALID" });
});
