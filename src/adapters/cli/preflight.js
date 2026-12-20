/**
 * Node version preflight for the CLI entry. Kept out of bin/zy-mail.js so
 * the entry stays a thin composition root + router.
 */
import { classify, nodeVersion } from "../../../scripts/check-node.js";

export function assertSupportedNode() {
  const nodeTier = classify(nodeVersion());
  if (nodeTier.tier === "required") {
    console.error("\x1b[31mError: \x1b[1mzy-mail 需要 Node.js >= 22.16.0（当前 "
      + process.versions.node + "）。\x1b[22m " + nodeTier.note + "\x1b[39m");
    console.error("\x1b[33m运行 `node scripts/check-node.js` 获取升级引导。\x1b[39m");
    process.exit(1);
  }
  return nodeTier;
}
