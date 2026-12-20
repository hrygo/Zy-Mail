/**
 * ui-container.js — the protected Zy-Mail UI composition root.
 *
 * This is the only module allowed to assemble the ApproveDraft grant use
 * case, and the only composition root that accepts an ApprovalAuthorityPort.
 * `scripts/check-imports.js` rejects any other importer of an approval-grant
 * module and rejects any headless root that can reach one. The UI container
 * builds on the headless container for every shared port so the two roots
 * cannot drift.
 *
 * P3-03 binds the protected WebUI/sidecar routes to this container; P3-01
 * fixes the boundary and the use-case seam.
 */
import { createApproveDraftUseCase, APPROVE_DRAFT_USE_CASE } from "../application/draft/approve-draft.js";
import { ApprovalAuthorityPort } from "../domain/ports/approval-authority-port.js";
import { DraftStorePort } from "../domain/ports/draft-store-port.js";
import { createHeadlessContainer } from "./headless-container.js";

export const UI_CONTAINER_KIND = "ui";
export const UI_CONTAINER_VERSION = 1;

/** Use cases that are reachable only from this composition root. */
export const UI_ONLY_USE_CASES = Object.freeze([APPROVE_DRAFT_USE_CASE]);

function assertPlainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

/**
 * Create the UI composition root.
 *
 * `approvalAuthority` is accepted only here (top-level, or as
 * `ports.approvalAuthority`); it is stripped before the shared headless
 * container is built so headless ports never carry grant authority.
 *
 * @param {{
 *   ports?: Record<string, object>,
 *   approvalAuthority?: object,
 *   useCases?: Record<string, object>,
 *   clock?: () => number|Date,
 * }} [dependencies]
 */
export function createUiContainer({ ports = {}, approvalAuthority, useCases = {}, clock = () => Date.now() } = {}) {
  assertPlainObject(ports, "UiContainer.ports");
  assertPlainObject(useCases, "UiContainer.useCases");
  const authority = approvalAuthority ?? ports.approvalAuthority;
  ApprovalAuthorityPort.assert(authority, "UiContainer.approvalAuthority");

  const { approvalAuthority: _stripped, ...sharedPorts } = ports;
  const headless = createHeadlessContainer({ ports: sharedPorts, useCases, clock });
  const draftStore = headless.ports.draftStore;
  DraftStorePort.assert(draftStore, "UiContainer.ports.draftStore");

  const approveDraft = createApproveDraftUseCase({ draftStore, approvalAuthority: authority, clock });

  return Object.freeze({
    ...headless,
    kind: UI_CONTAINER_KIND,
    version: UI_CONTAINER_VERSION,
    capabilities: Object.freeze([...headless.capabilities, APPROVE_DRAFT_USE_CASE]),
    ports: Object.freeze({ ...headless.ports, approvalAuthority: authority }),
    useCases: Object.freeze({ ...headless.useCases, approveDraft }),
    approveDraft,
  });
}
