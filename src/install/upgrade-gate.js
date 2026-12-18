import { lstatSync } from "node:fs";
import { join } from "node:path";

export function hasUpgradeGate(dataDirectory) {
  const root = join(dataDirectory, "upgrade");
  try {
    if (!lstatSync(root).isDirectory()) return true;
    lstatSync(join(root, "maintenance.json"));
    return true;
  } catch (error) {
    return error.code !== "ENOENT";
  }
}
