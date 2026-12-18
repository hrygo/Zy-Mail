import { STORE_ID } from "../install/store-location.js";

const [instanceId, ...other] = process.argv.slice(2);
if (!STORE_ID.test(instanceId) || other.length) {
  process.exitCode = 2;
} else {
  try {
    const { startWebui } = await import("../webui/server.js");
    await startWebui({ port: 0, openBrowser: false, sharedInstanceId: instanceId });
  } catch {
    process.exitCode = 1;
  }
}
