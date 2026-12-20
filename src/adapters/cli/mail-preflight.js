import { lstatSync } from "node:fs";

import { config } from "../../config.js";
import { emailTemplateStore, readSharedEmailSignature } from "../../services/email-template-profile.js";
import { validateEmailSignature } from "../../services/email-template-validation.js";
import { getPolicyStatus } from "../../policy/package.js";
import { readConfiguredIdentity } from "./identity.js";
import { inspectRuntimeContext } from "./runtime-context.js";
import { webuiOrigin } from "./approval-links.js";
import { loginDeepLink, openAppDeepLink, probeNativeApp } from "./native-app.js";

function missingSignature(path = null) {
  return {
    path, exists: false, regular_file: false, bytes: null, valid: true,
    provenance: "none", mode: "default_no_signature",
  };
}

function signatureStatus(signaturePath) {
  if (!signaturePath) return missingSignature();

  let stat;
  try {
    stat = lstatSync(signaturePath);
  } catch (error) {
    if (error?.code === "ENOENT") return missingSignature(signaturePath);
    return {
      path: signaturePath, exists: null, regular_file: false, bytes: null, valid: false,
      provenance: "unknown", mode: "unreadable",
    };
  }

  const regularFile = stat.isFile() && !stat.isSymbolicLink();
  const installed = {
    path: signaturePath, exists: true, regular_file: regularFile,
    bytes: regularFile ? stat.size : null, provenance: "install",
  };
  if (!regularFile) return { ...installed, valid: false, mode: "invalid" };

  try {
    const html = readSharedEmailSignature(signaturePath);
    if (html === null) return missingSignature(signaturePath);
    return { ...installed, mode: "installed", valid: validateEmailSignature(html).valid };
  } catch {
    return { ...installed, valid: false, mode: "unreadable" };
  }
}

function warning(code, message) {
  return { code, message };
}

function normalizeApproval(result, port) {
  const app = result?.native_app ?? result ?? {};
  const state = app?.state || "unknown";
  const running = app?.running === true || state === "running";
  return {
    state,
    running,
    healthy: running,
    installed: app?.installed === true || running,
    enabled: running ? true : null,
    url: null,
    review_origin: webuiOrigin(port),
    deep_links: { login: loginDeepLink(), open: openAppDeepLink() },
  };
}

/**
 * One local snapshot of the facts an Agent needs before composing: who it is,
 * which runtime it is using, which templates and signature the runtime sees,
 * whether sending policy is available, and where the approval UI lives.
 */
export async function inspectMailPreflight({
  identityReader = () => readConfiguredIdentity(),
  runtimeInspector = () => inspectRuntimeContext(),
  templateEnvironment = () => emailTemplateStore.describe(),
  policyReader = () => getPolicyStatus(),
  nativeAppInspector = () => probeNativeApp(),
  port = config.webui?.port ?? 12345,
} = {}) {
  const identity = identityReader();
  const runtime = runtimeInspector();
  const templateData = templateEnvironment();
  const signature = signatureStatus(templateData.signature_path);
  let policy;
  try {
    const value = policyReader();
    policy = {
      status: value?.status || "unknown",
      available: value?.available === true,
      version: value?.policy_version || null,
      expires_at: value?.expires_at || null,
    };
  } catch {
    policy = { status: "unavailable", available: false, version: null, expires_at: null };
  }
  let webui;
  try {
    webui = normalizeApproval(await nativeAppInspector(), port);
  } catch {
    webui = {
      state: "unknown",
      running: false,
      healthy: false,
      installed: false,
      enabled: null,
      url: null,
      review_origin: webuiOrigin(port),
      deep_links: { login: loginDeepLink(), open: openAppDeepLink() },
    };
  }

  const templates = templateData.templates || [];
  const invalid = templates.filter((entry) => entry.valid !== true);
  const warnings = [];
  if (!identity.configured) {
    warnings.push(warning("IDENTITY_UNCONFIGURED", "Complete the local sender name and email before composing mail."));
  }
  if (runtime.installed && runtime.matches_current === false) {
    warnings.push(warning("RUNTIME_SOURCE_MISMATCH", "This CLI is running from source while another runtime is installed as current."));
  } else if (!runtime.installed) {
    warnings.push(warning("RUNTIME_INSTALL_NOT_DETECTED", "No managed installed runtime was found; this is the source CLI."));
  }
  if (invalid.length > 0) {
    warnings.push(warning("EMAIL_TEMPLATE_INVALID", `${invalid.length} email template(s) are unavailable or invalid.`));
  }
  if (signature.mode === "default_no_signature") {
    warnings.push(warning("SIGNATURE_DEFAULT_EMPTY", "No shared signature was found; a selected template may supply its own signature."));
  } else if (signature.regular_file !== true) {
    warnings.push(warning("SIGNATURE_UNSAFE_PATH", "The installed signature is not a readable regular file."));
  } else if (!signature.valid) {
    warnings.push(warning("SIGNATURE_INVALID", "The installed signature failed the input or HTML validation for email templates."));
  }
  if (!policy.available) {
    warnings.push(warning("POLICY_UNAVAILABLE", "Recipient policy is unavailable; preview and sending will be refused."));
  }
  if (!webui.running) {
    warnings.push(warning("NATIVE_APP_NOT_RUNNING", "The native Zy-Mail App is not running; drafts can be prepared but cannot be approved until the App or its protected approval page is opened."));
  }

  const runtimeCompatible = !runtime.installed || runtime.matches_current === true;
  const templateReady = templates.length > 0 && invalid.length === 0 && signature.valid;
  const composeReady = identity.configured && runtimeCompatible;
  const approvalReady = webui.running && webui.healthy;
  return {
    identity,
    runtime,
    templates: {
      count: templates.length,
      valid_count: templates.length - invalid.length,
      ids: templates.filter((entry) => entry.valid === true).map((entry) => entry.id),
      invalid_ids: invalid.map((entry) => entry.id),
      builtin_root: templateData.builtin_root || null,
      user_root: templateData.user_root || null,
    },
    signature,
    policy,
    webui,
    readiness: {
      identity: identity.configured,
      runtime_compatible: runtimeCompatible,
      templates: templateReady,
      policy: policy.available,
      approval_ui: approvalReady,
      compose: composeReady,
      templated_compose: composeReady && templateReady,
      send: composeReady && policy.available && approvalReady,
    },
    warnings,
  };
}
