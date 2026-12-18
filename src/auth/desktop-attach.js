import { readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_TIMEOUT_MS = 1500;
const INSTANCE_METADATA_FILENAME = "instance-lock.json";
const VALID_HOLDERS = new Set(["coremail-standalone", "dsh-work"]);

export function resolveDesktopLocalDir({ env = process.env, home = homedir() } = {}) {
  const override = env.COREMAIL_LOCAL_DIR?.trim();
  return override ? resolve(override) : join(home, ".coremail-local");
}

function requestAttachInfo(controlSocketPath, controlToken, { timeoutMs = DEFAULT_TIMEOUT_MS, requestImpl = http.request } = {}) {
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
 * Discover a running desktop shell's `AuthBroker` and backend attach info via
 * `instance-lock.json` + `POST /control/attach-info`, allowing `zy-mail` CLI
 * commands and Agent skills to reuse the live desktop session without Playwright.
 */
export async function discoverDesktopAttach({
  env = process.env,
  dataDir = resolveDesktopLocalDir({ env }),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  readFile = readFileSync,
  requestImpl = http.request,
} = {}) {
  if (env.ZYMAIL_DISABLE_DESKTOP_ATTACH === "1") return null;
  let meta;
  try {
    meta = JSON.parse(readFile(join(dataDir, INSTANCE_METADATA_FILENAME), "utf8"));
  } catch {
    return null;
  }
  if (!meta || meta.schema_version !== 2 || !VALID_HOLDERS.has(meta.holder)) {
    return null;
  }
  if (!meta.controlSocketPath || typeof meta.controlToken !== "string" || !meta.controlToken) {
    return null;
  }

  const info = await requestAttachInfo(meta.controlSocketPath, meta.controlToken, { timeoutMs, requestImpl });
  if (!info || info.ok !== true) return null;

  return {
    holder: info.holder || meta.holder,
    port: info.port ?? null,
    origin: info.origin ?? null,
    localApiToken: info.localApiToken ?? null,
    authBroker: info.authBroker ?? null,
  };
}
