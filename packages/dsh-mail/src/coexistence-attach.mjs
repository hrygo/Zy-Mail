import { readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { validateLoopbackUrl } from "./url.mjs";

const DEFAULT_TIMEOUT_MS = 1500;
const INSTANCE_METADATA_FILENAME = "instance-lock.json";

export function resolveCoremailLocalDir({ env = process.env, home = homedir() } = {}) {
  const zymailHome = env.ZYMAIL_HOME?.trim();
  return join(zymailHome ? resolve(zymailHome) : join(home, ".zymail"), "run");
}

/** Legacy coordination roots, probed read-only when the canonical root has no live holder. */
export function resolveLegacyCoremailLocalDirs({ env = process.env, home = homedir() } = {}) {
  const dirs = [];
  const add = (value) => {
    if (!value) return;
    const resolved = resolve(value);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  add(env.COREMAIL_LOCAL_DIR?.trim());
  add(join(home, ".coremail-local"));
  return dirs.filter((dir) => dir !== resolveCoremailLocalDir({ env, home }));
}

function sendAttachRequest(controlSocketPath, controlToken, { timeoutMs = DEFAULT_TIMEOUT_MS, requestImpl = http.request } = {}) {
  return new Promise((resolveReq) => {
    const payload = "{}";
    const headers = {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
      "x-coremail-control-token": controlToken,
    };

    let options;
    if (typeof controlSocketPath === "string" && controlSocketPath.trim() !== "") {
      options = {
        socketPath: controlSocketPath,
        path: "/control/attach-info",
        method: "POST",
        headers,
      };
    } else if (controlSocketPath && typeof controlSocketPath === "object" && Number.isInteger(controlSocketPath.port)) {
      options = {
        hostname: "127.0.0.1",
        port: controlSocketPath.port,
        path: "/control/attach-info",
        method: "POST",
        headers: {
          ...headers,
          host: `127.0.0.1:${controlSocketPath.port}`,
        },
      };
    } else {
      resolveReq(null);
      return;
    }

    const req = requestImpl(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          resolveReq(null);
          return;
        }
        try {
          resolveReq(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          resolveReq(null);
        }
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolveReq(null);
    });
    req.on("error", () => resolveReq(null));
    req.end(payload);
  });
}

/**
 * Discover a running standalone Coremail Desktop instance via `instance-lock.json`
 * and `POST /control/attach-info` so native DSH (`dsh-mail`) can proxy/mount it
 * directly without spawning a second backend.
 */
export async function discoverStandaloneAttach({
  env = process.env,
  dataDir,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  readFile = readFileSync,
  requestImpl = http.request,
} = {}) {
  const candidates = dataDir === undefined
    ? [resolveCoremailLocalDir({ env }), ...resolveLegacyCoremailLocalDirs({ env })]
    : [dataDir];
  for (const dir of candidates) {
    let meta;
    try {
      meta = JSON.parse(readFile(join(dir, INSTANCE_METADATA_FILENAME), "utf8"));
    } catch {
      continue;
    }
    if (!meta || meta.schema_version !== 2 || meta.holder !== "coremail-standalone") continue;
    if (!meta.controlSocketPath || typeof meta.controlToken !== "string" || !meta.controlToken) continue;

    const info = await sendAttachRequest(meta.controlSocketPath, meta.controlToken, { timeoutMs, requestImpl });
    if (!info || info.ok !== true) continue;

    const checked = validateLoopbackUrl(info.origin);
    if (!checked.ok) continue;

    return {
      attached: true,
      holder: info.holder || "coremail-standalone",
      port: info.port,
      origin: checked.href,
      entryUrl: typeof info.entryUrl === "string" ? info.entryUrl : checked.href,
      ...(typeof info.localApiToken === "string" && info.localApiToken ? { localApiToken: info.localApiToken } : {}),
      ...(info.authBroker && typeof info.authBroker === "object" ? { authBroker: info.authBroker } : {}),
    };
  }
  return null;
}

/**
 * Read the v2 control channel coordinates without contacting the holder.
 *
 * desktop-ipc reuses the existing control socket and token; callers use this
 * record to send a desktop-ipc-v1 request and fall back to a deep link when the
 * endpoint is unavailable.
 */
export function readStandaloneControlChannel({
  env = process.env,
  dataDir,
  readFile = readFileSync,
} = {}) {
  const candidates = dataDir === undefined
    ? [resolveCoremailLocalDir({ env }), ...resolveLegacyCoremailLocalDirs({ env })]
    : [dataDir];
  for (const dir of candidates) {
    let meta;
    try {
      meta = JSON.parse(readFile(join(dir, INSTANCE_METADATA_FILENAME), "utf8"));
    } catch {
      continue;
    }
    if (!meta || meta.schema_version !== 2 || meta.holder !== "coremail-standalone") continue;
    if (!meta.controlSocketPath || typeof meta.controlToken !== "string" || !meta.controlToken) continue;
    return {
      holder: meta.holder,
      socketPath: meta.controlSocketPath,
      controlToken: meta.controlToken,
    };
  }
  return null;
}
