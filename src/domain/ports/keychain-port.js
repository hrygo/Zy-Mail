import { definePort } from "./contract.js";

/**
 * KeychainPort — driven port for OS keychain and configured secret backends.
 * Secrets never travel in argv, logs or DTOs; the port returns values only to
 * the caller that needs them.
 *
 * @typedef {object} SecretReference
 * @property {string} service Keychain service / namespace.
 * @property {string} account Account or secret name inside the service.
 *
 * @typedef {object} KeychainPortContract
 * @property {(reference: SecretReference) => Promise<string|null>} getSecret
 * @property {(input: SecretReference & { value: string }) => Promise<void>} setSecret
 * @property {(reference: SecretReference) => Promise<boolean>} deleteSecret
 * @property {() => Promise<{ backend: string, available: boolean }>} describeBackend
 */
export const KeychainPort = definePort("KeychainPort", [
  "getSecret",
  "setSecret",
  "deleteSecret",
  "describeBackend",
]);
