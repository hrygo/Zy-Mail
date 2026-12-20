/**
 * Legacy entry point for verified session import.
 * Orchestration: `src/application/auth/session-import.js`.
 */
import { existsSync } from "node:fs";
import { createSessionCandidate } from "./session-store.js";
import { pingSession } from "./session-health.js";
import { getDb, recordVerifiedSessionState } from "../db/index.js";
import { paths } from "../paths.js";
import { assertProductProfileAvailable } from "../product-profile.js";
import {
  createCoremailBrowserCookieUrl,
  createSessionImportUseCase,
} from "../application/auth/session-import.js";

export { SESSION_RETRY_HINT } from "../application/auth/session-import.js";

export const coremailBrowserCookieUrl = createCoremailBrowserCookieUrl({
  getProfile: () => assertProductProfileAvailable(),
});

export const persistAndVerifySession = createSessionImportUseCase({
  createCandidate: createSessionCandidate,
  pingSession,
  recordVerifiedSessionState,
  getDb,
  existsSync,
  defaultDbPath: paths.db,
});
