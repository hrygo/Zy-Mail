/**
 * Legacy-compatible AuthBroker client. Implementation lives in
 * `src/infrastructure/desktop-ipc/**`.
 */
import { getRuntimeHandshake } from "./runtime-handshake.js";
import {
  requestBrokerAuth as requestDesktopIpcAuth,
  sendHttpRequest,
} from "../infrastructure/desktop-ipc/auth-broker-client.js";

export { sendHttpRequest };

export async function requestBrokerAuth(options = {}) {
  return requestDesktopIpcAuth({
    ...options,
    broker: options.broker ?? getRuntimeHandshake()?.authBroker,
  });
}

export {
  DesktopIpcAuthBroker,
  createDesktopIpcAuthBroker,
  discoverDesktopIpcAuthBroker,
} from "../infrastructure/desktop-ipc/auth-broker.js";
