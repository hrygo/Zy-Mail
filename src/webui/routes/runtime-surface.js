import { getRuntimeHandshake } from "../../auth/runtime-handshake.js";
import { isPlaywrightDisabled } from "../../auth/desktop-browser-guard.js";

const STANDALONE_CAPABILITIES = Object.freeze({
  tray: true,
  autostart: true,
  nativeNotifications: true,
  diagnosticExport: true,
});

const NO_DESKTOP_CAPABILITIES = Object.freeze({
  tray: false,
  autostart: false,
  nativeNotifications: false,
  diagnosticExport: false,
});

export function resolveRuntimeSurface({
  handshake = getRuntimeHandshake(),
  proxyPrefix,
  embedQuery,
  env = process.env,
} = {}) {
  const shellId = handshake?.shellId ?? null;
  if (shellId === "coremail-standalone") {
    return {
      surface: "standalone-desktop",
      holder: "coremail-standalone",
      desktopCapabilities: { ...STANDALONE_CAPABILITIES },
      playwrightDisabled: isPlaywrightDisabled(env),
    };
  }
  if (shellId === "dsh-work" || Boolean(proxyPrefix) || embedQuery === "dsh") {
    return {
      surface: "embed-dsh",
      holder: shellId || "dsh-work",
      desktopCapabilities: { ...NO_DESKTOP_CAPABILITIES },
      playwrightDisabled: isPlaywrightDisabled(env),
    };
  }
  return {
    surface: "browser-cli",
    holder: null,
    desktopCapabilities: { ...NO_DESKTOP_CAPABILITIES },
    playwrightDisabled: isPlaywrightDisabled(env),
  };
}

export async function runtimeSurfaceRoutes(app, { getHandshake = getRuntimeHandshake } = {}) {
  app.get("/api/runtime/surface", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const proxyPrefix = typeof request.headers["x-coremail-proxy-prefix"] === "string"
      ? request.headers["x-coremail-proxy-prefix"].trim()
      : "";
    const embedQuery = typeof request.query?.embed === "string"
      ? request.query.embed.trim()
      : "";
    return resolveRuntimeSurface({
      handshake: getHandshake(),
      proxyPrefix,
      embedQuery,
    });
  });
}
