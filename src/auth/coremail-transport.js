/**
 * Legacy entry point for Coremail transport helpers.
 * Implementation: `src/infrastructure/coremail/transport.js`.
 */
import { assertProductProfileAvailable } from "../product-profile.js";
import { createCoremailConnector, createCoremailFetch } from "../infrastructure/coremail/transport.js";

export { createCoremailConnector };

export const coremailFetch = createCoremailFetch({
  getApiBase: () => assertProductProfileAvailable().coremailApiBase,
});
