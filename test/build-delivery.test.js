process.env.ZYMAIL_MEGACUBE_REGISTRY_ORIGIN = "https://registry.example.test:18443";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildDelivery, DELIVERY_FILES, primaryDeliveryCheckout, verifyDeliveryFiles, verifyRemoteLaunchers,
} from "../scripts/build-delivery.js";
import { readLauncherOriginals } from "../scripts/lib/release-launcher-location.js";

const PROFILE = {
  profile: { registry_url: "https://registry.example.test:18443/zymail-registry/", channel: "development" },
  ca: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
};
const scripts = {
  "Zy-Mail-install.sh": Buffer.from("#!/bin/sh\necho fixture\n"),
  "Zy-Mail-install.ps1": Buffer.from("\ufeffWrite-Output 'fixture'\r\n"),
};

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "zy-delivery-"));
  const pdfPath = join(root, "manual.pdf");
  const pngPath = join(root, "quick.png");
  const launcherOriginalsDir = join(root, "originals");
  await writeFile(pdfPath, Buffer.from("%PDF-fake"));
  await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await mkdir(launcherOriginalsDir);
  for (const [name, contents] of Object.entries(scripts)) await writeFile(join(launcherOriginalsDir, name), contents);
  return { root, pdfPath, pngPath, launcherOriginalsDir, output: join(root, "out") };
}

async function deliverySnapshot(output) {
  const files = await Promise.all((await readdir(output)).sort().map(async (name) => {
    const path = join(output, name);
    return { name, ino: (await lstat(path)).ino, contents: await readFile(path) };
  }));
  return { ino: (await lstat(output)).ino, files };
}

test("the delivery folder carries the four documents and a checksum manifest", async () => {
  const paths = await fixture();
  try {
    const manifest = await buildDelivery({ ...paths, version: "1.20.4", profile: PROFILE });
    assert.deepEqual(manifest.files.map(({ name }) => name).sort(), [
      DELIVERY_FILES.certificate, DELIVERY_FILES.manual, DELIVERY_FILES.quickStart, DELIVERY_FILES.steps,
    ].sort());
    assert.equal(manifest.channel, "development");
    const checksums = await readFile(join(paths.output, DELIVERY_FILES.checksums), "utf8");
    for (const file of manifest.files) {
      assert.ok(checksums.includes(`${file.sha256}  ${file.name}`), `${file.name} 未写入校验清单`);
    }
    assert.ok(checksums.trim().split("\n").length === manifest.files.length);
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test("the instruction sheet states the three steps and the auto-update handover", async () => {
  const paths = await fixture();
  try {
    await buildDelivery({ ...paths, version: "1.20.4", profile: PROFILE });
    const sheet = await readFile(join(paths.output, DELIVERY_FILES.steps), "utf8");
    assert.ok(sheet.includes("## 第一步：保存证书"));
    assert.ok(sheet.includes("## 第二步：执行安装命令"));
    assert.ok(sheet.includes("## 第三步：完成邮箱配置"));
    assert.ok(sheet.includes("首次安装之后"));
    assert.ok(sheet.includes("自动更新"));
    assert.ok(sheet.includes(`--cacert "${DELIVERY_FILES.certificate}"`));
    assert.ok(sheet.includes("--ssl-no-revoke"));
    assert.ok(sheet.includes("/zymail-install/development/latest/Zy-Mail-install.sh"));
    assert.ok(sheet.includes("zy-mail onboard"));
    assert.ok(sheet.includes("zy-mail update check"));
    assert.ok(sheet.includes("zy-mail webui status"));
    assert.ok(sheet.includes("export HTTPS_PROXY="));
    assert.ok(sheet.includes('$env:HTTPS_PROXY='));
    assert.ok(!sheet.includes("制品"));
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test("a channel without a certificate omits the pem and the cacert flag", async () => {
  const paths = await fixture();
  try {
    const manifest = await buildDelivery({
      ...paths, version: "1.20.4",
      profile: { profile: { registry_url: "https://registry.example.com", channel: "production" }, ca: null },
      verifyRemote: true,
      fetchImpl: async (url) => scripts[url.split("/").at(-1)],
    });
    assert.ok(!manifest.files.some(({ name }) => name === DELIVERY_FILES.certificate));
    await verifyDeliveryFiles(manifest.output, manifest.files, { hasCertificate: false });
    const sheet = await readFile(join(paths.output, DELIVERY_FILES.steps), "utf8");
    assert.ok(!sheet.includes("--cacert"));
    assert.ok(!sheet.includes("--ssl-no-revoke"));
    for (const { url, name } of manifest.remote_launchers) {
      assert.equal(url, `https://registry.example.com/zymail-install/production/1.20.4/${name}`);
      assert.ok(sheet.includes(url));
    }
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test("missing media and a malformed version fail loudly", async () => {
  const paths = await fixture();
  try {
    await assert.rejects(
      buildDelivery({ ...paths, pdfPath: join(paths.root, "absent.pdf"), version: "1.20.4", profile: PROFILE }),
      /DELIVERY_INPUT_MISSING/u,
    );
    await assert.rejects(
      buildDelivery({ ...paths, version: "1.20", profile: PROFILE }),
      /VERSION_INVALID/u,
    );
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test("an identical retry preserves the directory and every file", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  const options = { ...paths, version: "1.20.4", profile: PROFILE };
  const first = await buildDelivery(options);
  const originals = await deliverySnapshot(paths.output);
  assert.deepEqual(await buildDelivery(options), first);
  assert.deepEqual(await deliverySnapshot(paths.output), originals);
});

test("concurrent identical builds converge on a complete delivery", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  const options = { ...paths, version: "1.20.4", profile: PROFILE };
  const [first, second] = await Promise.all([buildDelivery(options), buildDelivery(options)]);
  assert.deepEqual(second, first);
  assert.deepEqual((await readdir(paths.output)).sort(), [...first.files.map(({ name }) => name), DELIVERY_FILES.checksums].sort());
  assert.ok(!(await readdir(paths.root)).some((name) => name.startsWith(".zymail-delivery-")));
});

test("an empty output directory accepts a complete delivery only when it can be replaced atomically", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  await mkdir(paths.output);
  const options = { ...paths, version: "1.20.4", profile: PROFILE };
  if (process.platform === "win32") {
    const original = await deliverySnapshot(paths.output);
    await assert.rejects(buildDelivery(options), /DELIVERY_OUTPUT_UNSAFE.*已保留空输出目录/u);
    assert.deepEqual(await deliverySnapshot(paths.output), original);
    return;
  }
  const manifest = await buildDelivery(options);
  assert.deepEqual((await readdir(paths.output)).sort(), [...manifest.files.map(({ name }) => name), DELIVERY_FILES.checksums].sort());
});

test("a changed source cannot overwrite a completed delivery", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  const options = { ...paths, version: "1.20.4", profile: PROFILE };
  await buildDelivery(options);
  const originals = await deliverySnapshot(paths.output);
  await writeFile(paths.pdfPath, "%PDF-Fake");
  await assert.rejects(buildDelivery(options), /DELIVERY_OUTPUT_UNSAFE/u);
  assert.deepEqual(await deliverySnapshot(paths.output), originals);
});

test("an incomplete or corrupted delivery is preserved", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  const options = { ...paths, version: "1.20.4", profile: PROFILE };
  const incomplete = join(paths.root, "incomplete");
  await mkdir(incomplete);
  await writeFile(join(incomplete, DELIVERY_FILES.manual), "%PDF-fake");
  const partial = await deliverySnapshot(incomplete);
  await assert.rejects(buildDelivery({ ...options, output: incomplete }), /DELIVERY_OUTPUT_UNSAFE/u);
  assert.deepEqual(await deliverySnapshot(incomplete), partial);

  await buildDelivery(options);
  await writeFile(join(paths.output, DELIVERY_FILES.manual), "%PDF-Fake");
  const corrupted = await deliverySnapshot(paths.output);
  await assert.rejects(buildDelivery(options), /DELIVERY_OUTPUT_UNSAFE/u);
  assert.deepEqual(await deliverySnapshot(paths.output), corrupted);
});

test("foreign files and symlinks in the requested output are preserved", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  const options = { ...paths, version: "1.20.4", profile: PROFILE };
  await mkdir(paths.output);
  await writeFile(join(paths.output, "thesis.tex"), "do not delete");
  const originals = await deliverySnapshot(paths.output);
  await assert.rejects(buildDelivery(options), /DELIVERY_OUTPUT_UNSAFE/u);
  assert.deepEqual(await deliverySnapshot(paths.output), originals);

  const symlinkOutput = join(paths.root, "out-link");
  await symlink(paths.output, symlinkOutput, "junction");
  await assert.rejects(buildDelivery({ ...options, output: symlinkOutput }), /DELIVERY_OUTPUT_UNSAFE/u);
  assert.ok((await lstat(symlinkOutput)).isSymbolicLink());
  assert.deepEqual(await deliverySnapshot(paths.output), originals);
});

test("receipt verification requires an absolute directory and exact file metadata", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  const { output, files } = await buildDelivery({ ...paths, version: "1.20.4", profile: PROFILE });
  const options = { hasCertificate: true };
  await verifyDeliveryFiles(output, [...files].reverse(), options);
  await assert.rejects(verifyDeliveryFiles("out", files, options), /DELIVERY_OUTPUT_UNSAFE/u);
  await assert.rejects(verifyDeliveryFiles(paths.pdfPath, files, options), /DELIVERY_OUTPUT_UNSAFE/u);
  await assert.rejects(verifyDeliveryFiles(output, files, { hasCertificate: false }), /DELIVERY_OUTPUT_UNSAFE/u);
  const [file, ...others] = files;
  for (const invalid of [
    { ...file, name: paths.pdfPath },
    others[0],
    { ...file, bytes: String(file.bytes) },
    { ...file, bytes: file.bytes + 1 },
    { ...file, sha256: "0".repeat(64) },
  ]) {
    await assert.rejects(verifyDeliveryFiles(output, [invalid, ...others], options), /DELIVERY_OUTPUT_UNSAFE/u);
  }
});

test("receipt verification rejects an altered, missing, or non-regular checksum manifest", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  const { output, files } = await buildDelivery({ ...paths, version: "1.20.4", profile: PROFILE });
  const options = { hasCertificate: true };
  const checksumPath = join(output, DELIVERY_FILES.checksums);
  const original = await readFile(checksumPath);
  const altered = Buffer.from(original);
  altered[0] = altered[0] === 0x30 ? 0x31 : 0x30;
  await writeFile(checksumPath, altered);
  await assert.rejects(verifyDeliveryFiles(output, files, options), /DELIVERY_OUTPUT_UNSAFE.*SHA256SUMS/u);
  await unlink(checksumPath);
  await assert.rejects(verifyDeliveryFiles(output, files, options), /DELIVERY_OUTPUT_UNSAFE/u);
  await mkdir(checksumPath);
  await assert.rejects(verifyDeliveryFiles(output, files, options), /DELIVERY_OUTPUT_UNSAFE/u);
});

test("a missing, malformed or changed launcher blocks the delivery build", async () => {
  const paths = await fixture();
  const shBytes = scripts["Zy-Mail-install.sh"];
  const psBytes = scripts["Zy-Mail-install.ps1"];

  try {
    const manifest = await buildDelivery({
      ...paths,
      version: "1.21.1",
      profile: PROFILE,
      verifyRemote: true,
      fetchImpl: async (url) => (url.endsWith(".sh") ? shBytes : psBytes),
    });
    assert.equal(manifest.remote_launchers.length, 2);
    assert.equal(manifest.remote_launchers[0].name, "Zy-Mail-install.sh");
    assert.equal(manifest.remote_launchers[1].name, "Zy-Mail-install.ps1");

    const blockedOut = join(paths.root, "blocked-out");
    await assert.rejects(
      buildDelivery({
        ...paths,
        output: blockedOut,
        version: "1.21.1",
        profile: PROFILE,
        verifyRemote: true,
        fetchImpl: async (url) => {
          assert.match(url, /\/development\/latest\//u);
          throw new Error(`DELIVERY_LAUNCHER_UNREACHABLE: ${url} 返回 HTTP 404`);
        },
      }),
      /DELIVERY_LAUNCHER_UNREACHABLE/u,
    );
    assert.equal(existsSync(blockedOut), false, "failed remote check must not write a delivery folder");

    const expectedLaunchers = await readLauncherOriginals(paths.launcherOriginalsDir);
    await assert.rejects(
      verifyRemoteLaunchers({
        base: "https://example.invalid/zymail-install/development/latest",
        expectedLaunchers,
        fetchImpl: async (url) => (url.endsWith(".sh") ? shBytes : Buffer.from("Write-Output 'no-bom'\r\n", "utf8")),
      }),
      /DELIVERY_LAUNCHER_INVALID/u,
    );

    const alteredShell = Buffer.from("#!/bin/sh\necho Fixture\n", "utf8");
    assert.equal(alteredShell.length, shBytes.length);
    await assert.rejects(
      verifyRemoteLaunchers({
        base: "https://example.invalid/zymail-install/development/latest",
        expectedLaunchers,
        fetchImpl: async (url) => (url.endsWith(".sh") ? alteredShell : psBytes),
      }),
      /DELIVERY_LAUNCHER_DIGEST_MISMATCH/u,
    );
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test("two app releases verify the same latest launcher URLs and generate the same installation instructions", async () => {
  const paths = await fixture();
  try {
    const options = {
      ...paths, profile: PROFILE, verifyRemote: true,
      fetchImpl: async (url) => scripts[url.split("/").at(-1)],
    };
    const previous = await buildDelivery({ ...options, version: "1.21.1", output: join(paths.root, "1.21.1") });
    const current = await buildDelivery({ ...options, version: "1.21.2", output: join(paths.root, "1.21.2") });
    assert.deepEqual(current.remote_launchers, previous.remote_launchers);
    assert.match(current.launcher_revision, /^[a-f0-9]{64}$/u);
    for (const { url } of current.remote_launchers) {
      assert.ok(url.includes("/development/latest/"));
    }
    const readSteps = (manifest) => readFile(join(manifest.output, DELIVERY_FILES.steps), "utf8");
    assert.equal(await readSteps(current), await readSteps(previous));
    assert.match(await readSteps(current), /下载并校验当前渠道的 Zy-Mail/u);
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test("delivery requires latest to serve the same bytes as the accepted launcher revision", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  const options = {
    ...paths, profile: PROFILE, version: "1.21.2", verifyRemote: true,
    fetchImpl: async (url) => {
      assert.match(url, /\/development\/latest\//u);
      return scripts[url.split("/").at(-1)];
    },
  };
  const manifest = await buildDelivery(options);
  assert.equal(manifest.files.length, 4);
  assert.match(await readFile(join(paths.output, DELIVERY_FILES.steps), "utf8"), /\/development\/latest\//u);

  const nextOutput = join(paths.root, "1.21.3");
  await assert.rejects(buildDelivery({
    ...options, output: nextOutput, version: "1.21.3", expectedLauncherRevision: manifest.launcher_revision,
    fetchImpl: async (url) => url.endsWith(".sh") ? Buffer.from("#!/bin/sh\necho newer\n") : scripts["Zy-Mail-install.ps1"],
  }), /DELIVERY_LAUNCHER_DIGEST_MISMATCH/u);
  assert.equal(existsSync(nextOutput), false);

  const newShell = Buffer.from("#!/bin/sh\necho newer\n");
  await writeFile(join(paths.launcherOriginalsDir, "Zy-Mail-install.sh"), newShell);
  await assert.rejects(buildDelivery({
    ...options, expectedLauncherRevision: manifest.launcher_revision, fetchImpl: assert.fail,
  }), /DELIVERY_LAUNCHER_REVISION_MISMATCH/u);
  assert.ok(existsSync(join(paths.output, DELIVERY_FILES.checksums)));

  const updated = await buildDelivery({
    ...options, output: nextOutput, version: "1.21.3",
    fetchImpl: async (url) => url.endsWith(".sh") ? newShell : scripts["Zy-Mail-install.ps1"],
  });
  assert.notEqual(updated.launcher_revision, manifest.launcher_revision);
  assert.deepEqual(updated.remote_launchers.map(({ url }) => url), manifest.remote_launchers.map(({ url }) => url));
});

test("a linked release checkout resolves delivery to the primary checkout, even with spaces", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-delivery-checkout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primary = join(root, "primary checkout");
  const linked = join(root, "release worktree");
  await mkdir(primary);
  const git = (...args) => execFileSync("git", args, { cwd: primary, stdio: "pipe" });
  git("init");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Initial");
  git("worktree", "add", "--detach", linked, "HEAD");
  assert.equal(await realpath(primaryDeliveryCheckout(linked)), await realpath(primary));
});

test("delivery documents advertise the market only on HTTPS stable and latest", async (t) => {
  const paths = await fixture();
  t.after(() => rm(paths.root, { recursive: true, force: true }));
  for (const [index_tag, registry_transport, marketplace] of [
    ["latest", "https-only", true],
    ["stable", "https-only", true],
    ["pilot", "https-only", false],
    ["stable", "managed-http-readonly", false],
  ]) {
    const http = registry_transport === "managed-http-readonly";
    const output = join(paths.root, index_tag + "-" + registry_transport);
    await buildDelivery({ ...paths, version: "1.20.4", output, launcherBase: "https://launcher.example.test/install/",
      profile: { ca: null, profile: {
        registry_url: (http ? "http" : "https") + "://registry.example.test/npm/",
        index_tag, registry_transport, channel: index_tag === "latest" ? "development" : "production",
      } } });
    const sheet = await readFile(join(output, DELIVERY_FILES.steps), "utf8");
    assert.equal(sheet.includes("从本渠道的软件源安装或更新"), marketplace);
    if (http) assert.match(sheet, /设备策略/);
  }
});
