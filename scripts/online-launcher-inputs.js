import { MIN_NODE_VERSION } from "./check-node.js";

// Upstream SHASUMS256.txt pins the manually selected Node.js Krypton release.
// Unix executable and npm checksums come from the corresponding verified archive.
export const NODE_VERSION = "v24.22.3";
export const NODE_ORIGIN = "https://nodejs.org/dist";

/**
 * Public mirrors that carry the official distribution layout, listed in the
 * tie-break order the launcher falls back to. Each of them serves
 * `v<version>/node-v<version>-<platform>-<arch>.<ext>` and the matching
 * `SHASUMS256.txt`, so NODE_PINS still decides which bytes are accepted: a
 * mirror can only help with reachability, never change the artifact.
 *
 * The launcher ranks these by measured time-to-first-byte before downloading
 * and appends the channel's own toolchain origin (when one is configured) as
 * the last resort.
 */
export const NODE_PUBLIC_MIRRORS = Object.freeze([
  "https://npmmirror.com/mirrors/node",
  "https://mirrors.aliyun.com/nodejs-release",
  "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release",
  "https://mirrors.ustc.edu.cn/node",
  NODE_ORIGIN,
]);
export const NODE_PINS = {
  "darwin-arm64": {
    archive: "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
    executable: "ba7073582822078d8c90bca3facacc46690bc5366fab4b815aeef9148cd6e854",
  },
  "darwin-x64": {
    archive: "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7",
    executable: "796184b9a19ed300b1ba7cd0f7e49558fee9fc0f05080bb036025490a5a2edf3",
  },
  "linux-arm64": {
    archive: "261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8",
    executable: "8f9c2a55879e9705cb285b6cdd649d95df642c6720f052cb30f300d2677da99f",
  },
  "linux-x64": {
    archive: "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2",
    executable: "a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01",
  },
  "win-arm64": {
    archive: "b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14",
    executable: "172e320db179ce416fc012b96b9917dacfb442beb081de57c4deaed7b5a24644",
  },
  "win-x64": {
    archive: "e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f",
    executable: "86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6",
  },
};
export const NPM_CLI_UNIX_SHA = "8e5f6f3429f8cdbe693cdc29904e9d5a7b127a494bd15c804bd54c7403bfcbe7";
export const NPM_CLI_WIN_SHA = "3ce7cba6f5128dd5f54c98b6a5036b0f850496878cc2e21044b675fe3c594e3e";
export const NPM_SHIM_WIN_SHA = "21b46c69ad6e2f231f02a9e120f4ba6c8e75fef5a45637103002eab99f888ab8";

export const SQLITE_PROBE = [
  "const expected = process.argv[1]",
  "const [major, minor] = process.versions.node.split('.').map(Number)",
  `if (expected ? process.version !== expected : major < ${MIN_NODE_VERSION[0]} || (major === ${MIN_NODE_VERSION[0]} && minor < ${MIN_NODE_VERSION[1]})) process.exit(1)`,
  "const db = new (require('node:sqlite').DatabaseSync)(':memory:', { timeout: 100 })",
  "db.exec('CREATE TABLE probe (value INTEGER); INSERT INTO probe VALUES (1)')",
  "if (db.prepare('SELECT value FROM probe').get().value !== 1) process.exitCode = 1",
  "db.close()",
].join("; ");
