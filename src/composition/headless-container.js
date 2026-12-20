/**
 * headless-container.js — composition root for the CLI and dsh-mail host.
 *
 * It may assemble domain ports and non-approval application use cases. It
 * deliberately has no import path to the ApproveDraft grant use case or the
 * UI container: `scripts/check-imports.js` computes the transitive import
 * closure of this file and every CLI / dsh-mail entry and fails if it reaches
 * an approval-grant module. The object returned here also never carries an
 * approval-grant capability.
 *
 * P3-03 binds the CLI to this container; P3-01 only fixes the boundary.
 */
import { AuthBrokerPort } from "../domain/ports/auth-broker-port.js";
import { CoremailGatewayPort } from "../domain/ports/coremail-gateway-port.js";
import { DraftStorePort } from "../domain/ports/draft-store-port.js";
import { KeychainPort } from "../domain/ports/keychain-port.js";
import { MailStorePort } from "../domain/ports/mail-store-port.js";
import { PipelineCursorPort } from "../domain/ports/pipeline-cursor-port.js";

export const HEADLESS_CONTAINER_KIND = "headless";
export const HEADLESS_CONTAINER_VERSION = 1;

/** Port keys a headless container knows how to wire. No approval authority here. */
export const HEADLESS_PORT_KEYS = Object.freeze([
  "mailStore",
  "draftStore",
  "coremailGateway",
  "keychain",
  "authBroker",
  "pipelineCursor",
]);

const PORT_CONTRACTS = Object.freeze({
  mailStore: MailStorePort,
  draftStore: DraftStorePort,
  coremailGateway: CoremailGatewayPort,
  keychain: KeychainPort,
  authBroker: AuthBrokerPort,
  pipelineCursor: PipelineCursorPort,
});

const APPROVAL_GRANT_USE_CASE_KEYS = new Set([
  "approveDraft", "approveDraftUseCase", "ApproveDraft", "grantApproval",
]);

function assertPlainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function assertHeadlessUseCases(useCases) {
  for (const [key, useCase] of Object.entries(useCases)) {
    if (APPROVAL_GRANT_USE_CASE_KEYS.has(key) || useCase?.name === "ApproveDraft") {
      throw new TypeError("HeadlessContainer cannot register ApproveDraft; approval grants are wired only by createUiContainer");
    }
  }
}

/**
 * Create the headless composition root.
 *
 * @param {{
 *   ports?: Record<string, object>,
 *   useCases?: Record<string, object>,
 *   clock?: () => number|Date,
 * }} [dependencies]
 */
export function createHeadlessContainer({ ports = {}, useCases = {}, clock = () => Date.now() } = {}) {
  assertPlainObject(ports, "HeadlessContainer.ports");
  assertPlainObject(useCases, "HeadlessContainer.useCases");
  assertHeadlessUseCases(useCases);
  if (typeof clock !== "function") throw new TypeError("HeadlessContainer.clock must be a function");

  const wiredPorts = {};
  for (const key of HEADLESS_PORT_KEYS) {
    const port = ports[key];
    if (port === undefined || port === null) continue;
    PORT_CONTRACTS[key].assert(port, `HeadlessContainer.ports.${key}`);
    wiredPorts[key] = port;
  }

  return Object.freeze({
    kind: HEADLESS_CONTAINER_KIND,
    version: HEADLESS_CONTAINER_VERSION,
    capabilities: Object.freeze(Object.keys(wiredPorts)),
    ports: Object.freeze(wiredPorts),
    useCases: Object.freeze({ ...useCases }),
    clock,
  });
}
