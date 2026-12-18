import { inspectInstallation } from "./shared-installation.js";
import { canonicalStoreDirectory, readStoreLocation } from "./store-location.js";
import { createSharedService } from "../managed/shared-service.js";

function serviceLocation(paths) {
  if (!paths?.appRoot || !paths.zymailHome) return null;
  const location = readStoreLocation();
  if (!location || canonicalStoreDirectory(paths.appRoot, { allowMissing: true }) !== location.app_root
    || canonicalStoreDirectory(paths.zymailHome, { allowMissing: true }) !== location.data_home) return null;
  return location;
}

function serviceFor(paths) {
  const location = serviceLocation(paths);
  if (!location) return null;
  const inspected = inspectInstallation();
  if (inspected.state !== "matched" || inspected.location?.store_id !== location.store_id) return null;
  return createSharedService({ installation: {
    storeId: location.store_id, dataHome: location.data_home, runtimeId: inspected.active_install.install_id,
  } });
}

export function withSharedNativeStart(paths, run, options) {
  const service = serviceFor(paths);
  return service ? service.withNativeStart(run, options) : run();
}

export function beginSharedUpgradeDrain(paths) {
  const location = serviceLocation(paths);
  if (!location) return null;
  // The same store owns the gate before and after the installer switches runtimes.
  return createSharedService({ installation: { storeId: location.store_id, dataHome: location.data_home } }).beginUpgradeDrain();
}

export function readSharedServiceMode(paths) {
  return serviceFor(paths)?.readServiceStatus().service_mode;
}
