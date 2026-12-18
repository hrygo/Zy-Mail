#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { scanSensitiveContent } from "../src/release/sensitive-scan.js";
import { safeSpawnSync } from "../src/install/process.js";
import { loadDeniedNames } from "./sensitive-name-list.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(process.argv[2] || ROOT);
const repositoryMode = root === ROOT;
let trackedFiles = null;
if (repositoryMode) {
  const result = safeSpawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) throw new Error("SENSITIVE_SCAN_FAILED: unable to enumerate Git-tracked files");
  trackedFiles = String(result.stdout || "").split("\0").filter(Boolean);
}
const findings = scanSensitiveContent(root, {
  ...(repositoryMode ? {
    filePaths: trackedFiles,
    ignoredPrefixes: [".git/", "dist/", "node_modules/", "webui/dist/"],
    binaryAllowlist: {
      "desktop/src-tauri/icons/128x128.png": "98f8713e93f1d429bc4094ebb754fba922dd7d6539b7991739e0c381d65bc3aa",
      "desktop/src-tauri/icons/128x128@2x.png": "567c4199ce3a835c7330d25a94e7e0cd555de7588ab388c8d1f3f4095c0f70b7",
      "desktop/src-tauri/icons/32x32.png": "4c013d3497ecc8ec607b4f90fc3d02942621c0ab1b9bf36987d0be5a7e27413a",
      "desktop/src-tauri/icons/icon.icns": "7ac736a9c9320099faebd29ec99f0756d05cba7fcf656ed783dbad3150357415",
      "desktop/src-tauri/icons/icon.ico": "ff347c30802ef41f2736cab787f58de0d340f108c712d3f3374dac9508741784",
      "desktop/src-tauri/icons/icon.png": "2946cb0a12a102508a993d7695c8bc8d6148d0937cb47f7494b5c7e8126b451a",
      "webui/public/favicon.png": "8c00ecb7e4a910768804f6afa2fe07ee5f545a817b25035c9ba88aeff05c53d6",
      "webui/public/zymail-mail-icon.png": "958a935ed22ec1f685d8102e3c7acd484b2a5282af62406aee7d67c58eced447",
      "docs/quick-start-4k.png": "b6c5fa3bc130cec170ee588c332e9518b9222e5f717877fcff03c433218edb5e",
      "docs/reports/evidence/2026-09-28-search-ui/filter-bottom-sheet-390.png": "261144dea3740b1d10c50cf7ecb9d195b97da27ec47e4dbdb1938cbdb2f6bc1d",
      "docs/reports/evidence/2026-09-28-search-ui/filter-desktop-1440.png": "cb467a1998263d361f9c58c6e46e7a76daf7e86f91319a07b75fbd980859c122",
      "docs/reports/evidence/2026-09-28-search-ui/search-1024.png": "18231bea00f4334c8c113172c772f5811487bff4ab830168d38e5d753e2e77a3",
      "docs/reports/evidence/2026-09-28-search-ui/search-1280-at-200pct.png": "3bc8e15bbc3e99f4a3fc011a765b193a5e05b8eb970ee2800c32802a1f4b1679",
      "docs/reports/evidence/2026-09-28-search-ui/search-1280.png": "01a6c17569324a28e95a6ba57705625eeb3c3d2bc1d6c4ecd86f238ddacaff99",
      "docs/reports/evidence/2026-09-28-search-ui/search-1440.png": "4683cf2f14515502b641aa0e5f04107ce0f2c969fcc054b618f1e7add25e0eae",
      "docs/reports/evidence/2026-09-28-search-ui/search-320.png": "ce9a04f41189345dcc5ac32ab009c536903d1cd671420d13a934c15d01361937",
      "docs/reports/evidence/2026-09-28-search-ui/search-390-returned.png": "316ea5bda434939dce1d04aeb5302aee39c9207ad04666b21dbd268a5265cf2a",
      "docs/reports/evidence/2026-09-28-search-ui/search-390.png": "090c7ba52d1d83fc0e70c8e435fd5e36ea7618ea08e61c1baa957f8472d88520",
      "docs/reports/evidence/2026-09-28-search-ui/search-768.png": "ff977127a33d090004fbcc6d4fd035b3095c1e2193bbe5396a56446b181fc113",
      "docs/reports/evidence/2026-09-28-search-ui/search-more-menu-1440.png": "e5b6959432c26cc987e8f2954ba44535a5e06c11b37831f197ea2973b47038c4",
      "docs/reports/evidence/2026-09-28-search-ui/search-no-result-1440.png": "2aba93b70bc9ede672453831c1ff4f6b5563d35f378373d55ec6c8352921b19f",
      "docs/reports/evidence/2026-09-28-search-ui/ux-filter-chip-focus-1440.png": "654a4d8107b1f80f0331d325e332e52eec5db76522af35513e63e974eb4584d2",
      "docs/reports/evidence/2026-09-28-search-ui/ux-more-menu-320.png": "0e1f5c1984d3a1db102b8926ed19ce4d413bdec3ea9685db2cfcce29dd20d2b6",
      "docs/reports/evidence/2026-09-28-search-ui/ux-more-menu-focus-1440.png": "de9a04c6853466d07893d11cde75740530a8d7b86f194c1bbec554880a5ff4c1",
    },
    rejectUnreviewedBinaries: true,
  } : {}),
  deniedNames: loadDeniedNames(ROOT),
});

console.log(JSON.stringify({
  schema_version: 1,
  root,
  ok: findings.length === 0,
  findings,
}, null, 2));

if (findings.length > 0) process.exitCode = 1;
