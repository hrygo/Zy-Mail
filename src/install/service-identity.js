import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { replacePath } from "./atomic.js";

const SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,127}$/i;

export function serviceIdentityPath(paths) {
  if (!paths?.zymailHome) throw new TypeError("service identity requires zymailHome");
  return join(paths.zymailHome, "data", "webui-service-identity.json");
}

export function readServiceIdentity(paths) {
  try {
    const document = JSON.parse(readFileSync(serviceIdentityPath(paths), "utf8"));
    if (document?.schema_version !== 1 || !SERVICE_NAME_PATTERN.test(String(document.service_name || ""))) return null;
    return { schema_version: 1, service_name: document.service_name };
  } catch {
    return null;
  }
}

export function writeServiceIdentity(paths, serviceName, { platform = process.platform } = {}) {
  if (!SERVICE_NAME_PATTERN.test(String(serviceName || ""))) throw new TypeError("service identity name is invalid");
  const path = serviceIdentityPath(paths);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, service_name: serviceName }, null, 2)}\n`, { mode: 0o600 });
  replacePath(temporary, path, { platform });
  return path;
}

export function removeServiceIdentity(paths) {
  if (!paths?.zymailHome) return;
  rmSync(serviceIdentityPath(paths), { force: true });
}
