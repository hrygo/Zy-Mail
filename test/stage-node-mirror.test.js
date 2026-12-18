import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// 先把 HOME 与 ZYMAIL_HOME 指向一次性目录，再动态导入被测模块。测试不联网，
// 所有下载都由 fake fetch 提供，输出只落在本测试自己的临时目录。
const sandbox = mkdtempSync(join(tmpdir(), "zymail-stage-node-mirror-"));
const previousHome = process.env.HOME;
const previousZymailHome = process.env.ZYMAIL_HOME;
process.env.HOME = join(sandbox, "home");
process.env.ZYMAIL_HOME = join(sandbox, "zymail-home");
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.ZYMAIL_HOME, { recursive: true });

const { NODE_VERSION } = await import("../scripts/online-launcher-inputs.js");
const {
  STAGE_NODE_MIRROR_ERROR,
  archiveName,
  parseShasums,
  runStageNodeMirror,
  stageNodeMirror,
} = await import("../scripts/stage-node-mirror.js");

after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousZymailHome === undefined) delete process.env.ZYMAIL_HOME;
  else process.env.ZYMAIL_HOME = previousZymailHome;
  rmSync(sandbox, { recursive: true, force: true });
});

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function response(body, status = 200) {
  const bytes = Buffer.from(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    body: null,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    async text() {
      return bytes.toString("utf8");
    },
  };
}

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const route = routes[String(url)];
    return route === undefined ? response("not found", 404) : response(route);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/** 生成一份自洽的固定归档与 SHASUMS，pins 与响应字节都由测试决定。 */
function fixture({ platforms = ["linux-x64"], mirror = "https://mirror.test/node", corrupt = false } = {}) {
  const pins = {};
  const routes = {};
  const lines = [];
  for (const platform of platforms) {
    const name = archiveName(NODE_VERSION, platform);
    const bytes = Buffer.from(`archive-bytes:${platform}`);
    const actual = digest(bytes);
    const pinned = corrupt ? "0".repeat(64) : actual;
    pins[platform] = { archive: pinned, executable: "0".repeat(64) };
    routes[`${mirror}/${NODE_VERSION}/${name}`] = bytes;
    lines.push(`${pinned}  ${name}`);
  }
  const shasums = `${lines.join("\n")}\n`;
  routes[`${mirror}/${NODE_VERSION}/SHASUMS256.txt`] = shasums;
  return { pins, routes, shasums, mirror, platforms };
}

test("stageNodeMirror 生成 <版本>/ 布局并逐项校验固定哈希", async () => {
  const { pins, routes, shasums, mirror } = fixture({ platforms: ["linux-x64", "darwin-arm64"] });
  const fetchImpl = fakeFetch(routes);
  const outputDir = join(sandbox, "success");

  const receipt = await stageNodeMirror({
    outputDir,
    platforms: ["linux-x64", "darwin-arm64"],
    pins,
    mirrors: [mirror],
    fetchImpl,
  });

  assert.equal(receipt.version, NODE_VERSION);
  assert.equal(receipt.mirror, mirror);
  assert.equal(receipt.directory, join(outputDir, NODE_VERSION));
  assert.deepEqual(receipt.files.map((file) => file.name), [
    archiveName(NODE_VERSION, "linux-x64"),
    archiveName(NODE_VERSION, "darwin-arm64"),
  ]);
  assert.deepEqual(readdirSync(receipt.directory).sort(), [
    archiveName(NODE_VERSION, "darwin-arm64"),
    archiveName(NODE_VERSION, "linux-x64"),
    "SHASUMS256.txt",
  ].sort());
  assert.equal(readFileSync(join(receipt.directory, "SHASUMS256.txt"), "utf8"), shasums);
  for (const file of receipt.files) {
    const bytes = readFileSync(join(receipt.directory, file.name));
    assert.equal(bytes.toString("utf8"), `archive-bytes:${file.platform}`);
    assert.equal(file.bytes, bytes.length);
    assert.equal(file.sha256, digest(bytes));
  }
  assert.deepEqual(fetchImpl.calls, [
    `${mirror}/${NODE_VERSION}/SHASUMS256.txt`,
    `${mirror}/${NODE_VERSION}/${archiveName(NODE_VERSION, "linux-x64")}`,
    `${mirror}/${NODE_VERSION}/${archiveName(NODE_VERSION, "darwin-arm64")}`,
  ]);
  assert.deepEqual(readdirSync(receipt.directory).filter((name) => name.includes(".part-")), []);
  assert.deepEqual(readdirSync(process.env.ZYMAIL_HOME), []);
});

test("stageNodeMirror 在归档摘要不符时报 RELEASE_NODE_MIRROR_INTEGRITY 且不留下半套布局", async () => {
  const { pins, routes, mirror } = fixture({ corrupt: true });
  const outputDir = join(sandbox, "integrity");
  const fetchImpl = fakeFetch(routes);

  await assert.rejects(
    stageNodeMirror({ outputDir, platforms: ["linux-x64"], pins, mirrors: [mirror], fetchImpl }),
    (error) => {
      assert.equal(error.code, STAGE_NODE_MIRROR_ERROR.INTEGRITY);
      assert.match(error.message, /SHA-256 不匹配/u);
      assert.equal(error.details.expected, "0".repeat(64));
      assert.equal(error.details.actual, digest(Buffer.from("archive-bytes:linux-x64")));
      return true;
    },
  );

  assert.deepEqual(readdirSync(join(outputDir, NODE_VERSION)), []);
  assert.equal(fetchImpl.calls.length, 2);
});

test("stageNodeMirror 在 SHASUMS 与固定哈希不一致时报 RELEASE_NODE_MIRROR_SHASUMS", async () => {
  const name = archiveName(NODE_VERSION, "linux-x64");
  const bytes = Buffer.from("archive-bytes:linux-x64");
  const mirror = "https://mirror.test/node";
  const pins = { "linux-x64": { archive: "0".repeat(64), executable: "0".repeat(64) } };
  const routes = {
    [`${mirror}/${NODE_VERSION}/SHASUMS256.txt`]: `${digest(bytes)}  ${name}\n`,
    [`${mirror}/${NODE_VERSION}/${name}`]: bytes,
  };

  await assert.rejects(
    stageNodeMirror({
      outputDir: join(sandbox, "shasums"),
      platforms: ["linux-x64"],
      pins,
      mirrors: [mirror],
      fetchImpl: fakeFetch(routes),
    }),
    (error) => {
      assert.equal(error.code, STAGE_NODE_MIRROR_ERROR.SHASUMS);
      assert.equal(error.details.failures[0].kind, "shasums");
      return true;
    },
  );
});

test("stageNodeMirror 按顺序回退到下一个可用镜像", async () => {
  const badMirror = "https://bad-mirror.test/node";
  const goodMirror = "https://good-mirror.test/node";
  const { pins, routes } = fixture({ mirror: goodMirror });
  const fetchImpl = fakeFetch(routes);

  const receipt = await stageNodeMirror({
    outputDir: join(sandbox, "fallback"),
    platforms: ["linux-x64"],
    pins,
    mirrors: [badMirror, goodMirror],
    fetchImpl,
  });

  assert.equal(receipt.mirror, goodMirror);
  assert.deepEqual(fetchImpl.calls, [
    `${badMirror}/${NODE_VERSION}/SHASUMS256.txt`,
    `${goodMirror}/${NODE_VERSION}/SHASUMS256.txt`,
    `${goodMirror}/${NODE_VERSION}/${archiveName(NODE_VERSION, "linux-x64")}`,
  ]);
});

test("stageNodeMirror 不覆盖既有文件，--force 后才重写", async () => {
  const { pins, routes, mirror } = fixture();
  const fetchImpl = fakeFetch(routes);
  const outputDir = join(sandbox, "existing");
  const options = { outputDir, platforms: ["linux-x64"], pins, mirrors: [mirror], fetchImpl };

  await stageNodeMirror(options);
  const target = join(outputDir, NODE_VERSION, archiveName(NODE_VERSION, "linux-x64"));
  writeFileSync(target, "tampered");
  const callsBefore = fetchImpl.calls.length;

  await assert.rejects(stageNodeMirror(options), (error) => {
    assert.equal(error.code, STAGE_NODE_MIRROR_ERROR.OUTPUT);
    assert.match(error.message, /--force/u);
    return true;
  });
  assert.equal(fetchImpl.calls.length, callsBefore);
  assert.equal(readFileSync(target, "utf8"), "tampered");

  await stageNodeMirror({ ...options, force: true });
  assert.equal(readFileSync(target, "utf8"), "archive-bytes:linux-x64");
});

test("runStageNodeMirror 输出上传命令、uint64 字节数与匿名校验命令", async () => {
  const { pins, routes, mirror } = fixture();
  const outputDir = join(sandbox, "cli");
  let stdout = "";
  let stderr = "";
  const code = await runStageNodeMirror([
    "--output", outputDir,
    "--platform", "linux-x64",
    "--mirror", mirror,
  ], {
    fetchImpl: fakeFetch(routes),
    pins,
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
  });

  assert.equal(code, 0, stderr);
  assert.match(stdout, /uint64_bytes=\d+/u);
  assert.match(stdout, /scp -r/u);
  assert.match(stdout, /\$\{NODE_MIRROR_URL%\/\}\//u);
  assert.match(stdout, /--range 0-1023/u);
  assert.match(stdout, new RegExp(archiveName(NODE_VERSION, "linux-x64").replaceAll(".", "\\."), "u"));
  assert.match(stderr, /尝试镜像/u);
  assert.doesNotMatch(stderr, /RELEASE_NODE_MIRROR_/u);
});

test("stageNodeMirror 拒绝重定向降级到 HTTP", async () => {
  const { pins, mirror } = fixture();
  const downgradeFetch = async (url) => ({
    ok: true,
    status: 200,
    url: url.replace(/^https:/u, "http:"),
    text: async () => "",
    arrayBuffer: async () => new ArrayBuffer(0),
  });
  await assert.rejects(
    stageNodeMirror({ outputDir: join(sandbox, "http-downgrade"), platforms: ["linux-x64"], pins, mirrors: [mirror], fetchImpl: downgradeFetch }),
    (error) => {
      assert.equal(error.code, STAGE_NODE_MIRROR_ERROR.UNAVAILABLE);
      assert.match(error.details.failures[0].reason, /拒绝非 HTTPS 重定向/u);
      return true;
    },
  );
});

test("runStageNodeMirror 对未知平台返回非零退出码和用法说明", async () => {
  let stdout = "";
  let stderr = "";
  const code = await runStageNodeMirror([
    "--output", join(sandbox, "bad-platform"),
    "--platform", "plan9-mips",
  ], {
    fetchImpl: () => { throw new Error("不应联网"); },
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
  });

  assert.equal(code, 1);
  assert.equal(stdout, "");
  assert.match(stderr, new RegExp(STAGE_NODE_MIRROR_ERROR.USAGE, "u"));
  assert.match(stderr, /用法：/u);
});

test("parseShasums 接受 CRLF 与二进制的星号前缀", () => {
  const value = `${"a".repeat(64)}  node-v24.22.3-linux-x64.tar.gz\r\n`
    + `${"b".repeat(64)} *node-v24.22.3-win-x64.zip\r\n`
    + "not a checksum line\n";
  assert.deepEqual([...parseShasums(value)], [
    ["node-v24.22.3-linux-x64.tar.gz", "a".repeat(64)],
    ["node-v24.22.3-win-x64.zip", "b".repeat(64)],
  ]);
});
