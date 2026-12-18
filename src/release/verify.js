import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { rollbackSkillBundle } from "../platform/skills/installer.js";

export function manifestDigest(manifest) {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

export function createInstallReceipt({
  version,
  previousVersion = null,
  manifest = null,
  currentLink = null,
  skillReceipts = [],
  createdAt = new Date().toISOString(),
} = {}) {
  return {
    schema_version: 1,
    version,
    previous_version: previousVersion,
    manifest_digest: manifest ? manifestDigest(manifest) : null,
    current_link: currentLink,
    skill_receipts: skillReceipts,
    created_at: createdAt,
  };
}

/** Execute injected restore operations in a fixed order and fail closed on partial rollback. */
export async function rollbackInstall(receipt, {
  restoreRuntime = async () => ({ ok: true }),
  restoreSkill = async (skillReceipt) => rollbackSkillBundle({ host: { id: skillReceipt.host, path: skillReceipt.target }, receipt: skillReceipt }),
} = {}) {
  if (!receipt || receipt.schema_version !== 1) return { ok: false, code: "INSTALL_RECEIPT_INVALID" };
  const restoredSkills = [];
  try {
    const runtime = await restoreRuntime(receipt);
    if (runtime?.ok === false) return { ok: false, code: "RUNTIME_ROLLBACK_FAILED", runtime };
    for (const skillReceipt of receipt.skill_receipts || []) {
      const restored = await restoreSkill(skillReceipt);
      if (restored?.ok === false) return { ok: false, code: "SKILL_ROLLBACK_FAILED", runtime, restoredSkills, skill: restored };
      restoredSkills.push(restored);
    }
    return { ok: true, runtime, restoredSkills };
  } catch {
    return { ok: false, code: "INSTALL_ROLLBACK_FAILED", restoredSkills };
  }
}

export function readInstallReceipt(path) {
  if (!existsSync(path)) return null;
  try {
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    return receipt?.schema_version === 1 ? receipt : null;
  } catch {
    return null;
  }
}
