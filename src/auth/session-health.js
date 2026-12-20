/**
 * Legacy entry point for the Coremail session-health probe.
 * Implementation: `src/infrastructure/coremail/session-health.js`.
 */
import { assertProductProfileAvailable } from "../product-profile.js";
import { coremailFetch } from "./coremail-transport.js";
import { pingSession as pingCoremailSession } from "../infrastructure/coremail/session-health.js";

export { coremailJsonEndpoint, isCoremailSessionRejection } from "../infrastructure/coremail/session-health.js";

export function pingSession(session, options = {}) {
  return pingCoremailSession(session, {
    resolveBase: () => assertProductProfileAvailable().coremailApiBase,
    defaultFetch: coremailFetch,
    ...options,
  });
}
