import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

import {
  getPolicyStatus,
  installPolicyPackage,
  packPolicyPackage,
  rollbackPolicy,
} from "./package.js";
import { discoverPrivatePolicyPackage } from "./discovery.js";
import { getProductProfileStatus } from "../product-profile.js";
import { ArgumentError, parseStrictArgs } from "../operations/args.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_VERSION = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, "package.json"), "utf8")).version;

function parsePolicyArgs(args) {
  const tokens = args.filter((value) => value !== "--json");
  const operation = tokens[0] && !tokens[0].startsWith("-") ? tokens.shift() : "status";
  if (!["status", "pack", "install", "update", "rollback"].includes(operation)) {
    throw new ArgumentError(`unknown policy operation: ${operation}`);
  }
  const options = operation === "pack"
    ? Object.fromEntries(["--input", "--output", "--min-app-version", "--signing-key", "--key-id"].map((flag) => [flag, { type: "string" }]))
    : operation === "install" || operation === "update" ? { "--package": { type: "string" } }
      : operation === "rollback" ? { "--version": { type: "string" } } : {};
  const acceptsTarget = ["install", "update", "rollback"].includes(operation);
  const parsed = parseStrictArgs(tokens, {
    options,
    positionals: acceptsTarget ? [{ name: "target", type: "string" }] : [],
  });
  const flag = operation === "rollback" ? "--version" : "--package";
  if (parsed.positionals.target !== undefined && parsed.provided.has(flag)) {
    throw new ArgumentError(`use a positional target or ${flag}, not both`);
  }
  return { operation, ...parsed };
}

export async function runPolicyCommand(args = []) {
  const { operation, values, positionals } = parsePolicyArgs(args);
  if (operation === "status") return { ...getPolicyStatus(), profile: getProductProfileStatus() };
  if (operation === "pack") {
    return packPolicyPackage({
      inputDir: values["--input"],
      outputPath: values["--output"],
      repositoryRoot: PACKAGE_ROOT,
      minAppVersion: values["--min-app-version"] || PACKAGE_VERSION,
      signingKeyPath: values["--signing-key"] || "",
      signatureKeyId: values["--key-id"] || "",
    });
  }
  if (operation === "install" || operation === "update") {
    const explicitPath = positionals.target || values["--package"];
    const discovered = discoverPrivatePolicyPackage({
      explicitPath,
      packageRoots: [
        resolve(PACKAGE_ROOT, "packages"),
        resolve(PACKAGE_ROOT, "dist"),
        resolve(PACKAGE_ROOT, "dist", "public"),
      ],
    });
    if (discovered.status !== "found") throw Object.assign(new Error("private policy package was not found"), { code: "POLICY_PACKAGE_UNAVAILABLE" });
    return installPolicyPackage({ packagePath: discovered.packagePath, update: operation === "update", appVersion: PACKAGE_VERSION });
  }
  if (operation === "rollback") {
    return rollbackPolicy({ version: positionals.target || values["--version"] });
  }
}
