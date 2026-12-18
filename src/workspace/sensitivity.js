import { WorkspaceError } from "./errors.js";

const STORAGE_VALUES = new Set(["normal", "sensitive", "restricted"]);
const PUBLIC_VALUES = new Set(["normal", "confidential", "restricted"]);
const ORDER = Object.freeze({ normal: 0, confidential: 1, restricted: 2 });

export function toPublicSensitivity(value) {
  if (value === "sensitive") return "confidential";
  if (PUBLIC_VALUES.has(value)) return value;
  throw new WorkspaceError("INVALID_SENSITIVITY", "Sensitivity is invalid", { status: 400 });
}

export function toStorageSensitivity(value, { required = true } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new WorkspaceError("SENSITIVITY_REQUIRED", "Sensitivity is required", { status: 400 });
    return null;
  }
  if (value === "confidential" || value === "sensitive") return "sensitive";
  if (STORAGE_VALUES.has(value)) return value;
  throw new WorkspaceError("INVALID_SENSITIVITY", "Sensitivity is invalid", { status: 400 });
}

export function sensitivityRank(value) {
  return ORDER[toPublicSensitivity(value)];
}

export { ORDER as SENSITIVITY_ORDER };
