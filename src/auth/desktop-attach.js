/**
 * Legacy-compatible desktop attach discovery. Implementation lives in
 * `src/infrastructure/desktop-ipc/instance-lock.js`.
 */
export {
  resolveDesktopLocalDir,
  resolveLegacyDesktopLocalDirs,
  discoverDesktopAttach,
  discoverDesktopControl,
  readInstanceLock,
  validInstanceLock,
} from "../infrastructure/desktop-ipc/instance-lock.js";
