/**
 * Desktop instance-lock v2 discovery: `ZYMAIL_HOME/run/instance-lock.json` (plus
 * read-only legacy roots) -> `POST /control/attach-info` on the control channel.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_TIMEOUT_MS = 1500;
const INSTANCE_METADATA_FILENAME = "instance-lock.json";
const VALID_HOLDERS = new Set(["coremail-standalone"]);

/** Coordination root for the single desktop holder: `ZYMAIL_HOME/run/` (ADR-03). */
export function resolveDesktopLocalDir({ env = process.env, home = homedir() } = {}) {
  const zymailHome = env.ZYMAIL_HOME?.trim();
  return join(zymailHome ? resolve(zymailHome) : join(home, ".zymail"), "run");
}

/** Legacy coordination roots. Only ever read: the one-time takeover owns migration. */
export function resolveLegacyDesktopLocalDirs({ env = process.env, home = homedir() } = {}) {
  const dirs = [];
  const add = (value) => {
    if (!value) return;
    const resolved = resolve(value);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  add(env.COREMAIL_LOCAL_DIR?.trim());
  add(join(home, ".coremail-local"));
  return dirs.filter((dir) => dir !== resolveDesktopLocalDir({ env, home }));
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

export function readInstanceLock(dir, readFile = readFileSync) {
  try {
    return JSON.parse(readFile(join(dir, INSTANCE_METADATA_FILENAME), "utf8"));
  } catch {
    return null;
  }
}

export function validInstanceLock(meta) {
  return Boolean(meta) && meta.schema_version === 2 && VALID_HOLDERS.has(meta.holder)
    && Boolean(meta.controlSocketPath) && typeof meta.controlToken === "string" && Boolean(meta.controlToken);
}

/**
 * Discover a running desktop shell's `AuthBroker` and backend attach info via
 * `instance-lock.json` + `POST /control/attach-info`, allowing `zy-mail` CLI
 * commands and Agent skills to reuse the live desktop session without Playwright.
 *
 * The canonical coordination root is `ZYMAIL_HOME/run/`. When no live holder is
 * found there, legacy `COREMAIL_LOCAL_DIR` / `~/.coremail-local` locations are
 * probed read-only for an older standalone holder.
 */
export async function discoverDesktopAttach({
  env = process.env,
  dataDir,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  readFile = readFileSync,
  requestImpl = http.request,
  includeControl = false,
} = {}) {
  if (env.ZYMAIL_DISABLE_DESKTOP_ATTACH === "1") return null;
  const candidates = dataDir === undefined
    ? [resolveDesktopLocalDir({ env }), ...resolveLegacyDesktopLocalDirs({ env })]
    : [dataDir];
  for (const dir of candidates) {
    const meta = readInstanceLock(dir, readFile);
    if (!validInstanceLock(meta)) continue;
    const info = await requestAttachInfo(meta.controlSocketPath, meta.controlToken, { timeoutMs, requestImpl });
    if (!info || info.ok !== true) continue;
    const attached = {
      holder: info.holder || meta.holder,
      port: info.port ?? null,
      origin: info.origin ?? null,
      localApiToken: info.localApiToken ?? null,
      authBroker: info.authBroker ?? null,
    };
    if (includeControl) {
      attached.controlSocketPath = meta.controlSocketPath;
      attached.controlToken = meta.controlToken;
    }
    return attached;
  }
  return null;
}

/**
 * Same discovery as discoverDesktopAttach, plus the control-socket channel
 * needed for desktop-ipc-v1 actions. Only returned after attach-info proved
 * the recorded holder is live.
 */
export async function discoverDesktopControl(options = {}) {
  return discoverDesktopAttach({ ...options, includeControl: true });
}
