/**
 * Forge lightweight cooperation boundary.
 *
 * Forge promotes the Zy-Mail native app and the dsh-mail plugin; it never hosts
 * a mail runtime, reads the database, touches credentials or grants approval.
 * The boundary object follows contracts/forge-integration-v1.schema.json and the
 * probe route is a public, read-only health/installation view.
 */

export const FORGE_INTEGRATION = Object.freeze({
  schema_version: 1,
  mode: "external-native-and-plugin",
  capabilities: Object.freeze({
    installGuide: true,
    dshMailPluginGuide: true,
    deepLinkNavigation: true,
    readonlyStatusProbe: true,
  }),
  restrictions: Object.freeze({
    embeddedRuntimeAllowed: false,
    directDatabaseAccessAllowed: false,
    credentialAccessAllowed: false,
    approvalGrantAllowed: false,
  }),
});

export const FORGE_PROBE_PATH = "/dsh-mail/forge-probe";
export const FORGE_INTEGRATION_PATH = "/dsh-mail/forge-integration";

const FORGE_DEEP_LINKS = Object.freeze({
  open: "zy-mail://open",
  login: "zy-mail://auth/login",
  mail_template: "zy-mail://mail/{messageId}",
  draft_review_template: "zy-mail://draft/{draftId}/approve",
});

const FORGE_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
});

const PLUGIN_ENABLE_HINT = "plugin_manager action=set_plugin target=include:dsh-mail enabled=true";

function guideLink(guideUrl) {
  try {
    const value = typeof guideUrl === "function" ? guideUrl() : guideUrl;
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Build the read-only probe. `nativeApp` is a native-app service (probe()) and
 * `plugin` carries { packageName, version }. The payload is safe to expose
 * without a DSH connection: no path, token, mail address or mail content.
 */
export function createForgeProbe({ nativeApp, plugin, guideUrl = null, now = () => new Date() } = {}) {
  return async function probe() {
    let app = { state: "unknown", installed: false, running: false, holder: null, download_url: null, install_guide_url: null };
    try {
      const value = await nativeApp.probe();
      app = {
        state: value.state,
        installed: value.installed === true,
        running: value.running === true,
        holder: value.holder ?? null,
        download_url: value.download_url ?? null,
        install_guide_url: value.install_guide_url ?? guideLink(guideUrl),
      };
    } catch {
      // An unavailable probe is a normal read-only answer, not a failure.
    }
    let observedAt;
    try {
      observedAt = new Date(now()).toISOString();
    } catch {
      observedAt = new Date().toISOString();
    }
    return {
      schema_version: 1,
      observed_at: observedAt,
      readonly: true,
      integration: FORGE_INTEGRATION,
      plugin: {
        id: "dsh-mail",
        package: typeof plugin?.packageName === "string" ? plugin.packageName : "dsh-coremail",
        version: typeof plugin?.version === "string" ? plugin.version : null,
        installed: true,
      },
      native_app: app,
      deep_links: FORGE_DEEP_LINKS,
      guides: {
        install: app.install_guide_url,
        plugin_enable: PLUGIN_ENABLE_HINT,
        host_surface: "docs/specs/dsh-mail-host-surface.md",
      },
    };
  };
}

/** The static boundary document Forge can fetch without any state. */
export function forgeIntegrationDocument({ guideUrl = null } = {}) {
  return {
    schema_version: 1,
    integration: FORGE_INTEGRATION,
    deep_links: FORGE_DEEP_LINKS,
    guides: {
      install: guideLink(guideUrl),
      plugin_enable: PLUGIN_ENABLE_HINT,
    },
    probe_path: FORGE_PROBE_PATH,
  };
}

function jsonResponse(value, method) {
  if (method !== "GET" && method !== "HEAD") {
    return new Response(JSON.stringify({ error: { code: "METHOD_NOT_ALLOWED" } }), {
      status: 405,
      headers: { ...FORGE_HEADERS, allow: "GET, HEAD" },
    });
  }
  const body = JSON.stringify(value);
  return new Response(method === "HEAD" ? null : body, { status: 200, headers: FORGE_HEADERS });
}

/**
 * Two public exact routes, registered outside the connection-guarded API prefix
 * because Forge promotion starts before any DSH RPC credential exists. They
 * answer only this bounded read-only document.
 */
export function createForgeRoutes({ probe, guideUrl = null, integration = FORGE_INTEGRATION } = {}) {
  return [
    {
      kind: "exact",
      path: FORGE_PROBE_PATH,
      async resource(req) {
        const method = String(req?.method ?? "GET").toUpperCase();
        let value = null;
        try {
          value = typeof probe === "function" ? await probe() : null;
        } catch {
          value = null;
        }
        if (value === null) {
          if (method !== "GET" && method !== "HEAD") return jsonResponse(null, method);
          return new Response(JSON.stringify({ error: { code: "FORGE_PROBE_UNAVAILABLE" } }), { status: 503, headers: FORGE_HEADERS });
        }
        return jsonResponse({ ...value, integration }, method);
      },
    },
    {
      kind: "exact",
      path: FORGE_INTEGRATION_PATH,
      async resource(req) {
        const method = String(req?.method ?? "GET").toUpperCase();
        return jsonResponse(forgeIntegrationDocument({ guideUrl }), method);
      },
    },
  ];
}
