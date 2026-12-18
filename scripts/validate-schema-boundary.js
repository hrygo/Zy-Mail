/** The shipped execution policy must equal the policy derived from its source. */
import { SUPPORTED_UPGRADE_SOURCES, generateSupportedUpgradeSources } from "../src/db/migrations/supported-upgrade-sources.js";

const matrix = SUPPORTED_UPGRADE_SOURCES;
const errors = [];
try {
  const expected = generateSupportedUpgradeSources();
  if (matrix.contract !== "executable") errors.push("the application upgrade policy is not executable");
  if (JSON.stringify(matrix) !== JSON.stringify(expected)) {
    errors.push("shipped upgrade policy differs from target version, catalog or migration identity; regenerate it");
  }
  if (!Array.isArray(matrix.supported_artifacts) || !Array.isArray(matrix.one_time_importers)) {
    errors.push("historical artifact import contracts must remain separate from the application window");
  }
  if (/(?:password|cookie|\bsid\b|\/Users\/|[A-Za-z]:\\\\)/iu.test(JSON.stringify(matrix))) {
    errors.push("the upgrade policy must not carry credentials or absolute paths");
  }
} catch (error) {
  errors.push(`${error.code ?? "SCHEMA_BOUNDARY_INVALID"}: ${error.message}`);
}
if (errors.length > 0) {
  for (const error of errors) process.stderr.write(`schema boundary: ${error}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`schema boundary: ${matrix.direct_upgrades.length} supported prior releases, `
    + `target ${matrix.target_version}, epoch ${matrix.target_schema.epoch}, head ${matrix.current_schema}\n`);
}
