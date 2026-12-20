import { definePort } from "./contract.js";

/**
 * DraftStorePort — driven port for persisted drafts, immutable revisions and
 * their audit events. State-machine rules stay in the domain; this port only
 * persists and reads them.
 *
 * @typedef {object} DraftRecord
 * @property {string} draftId
 * @property {number} version Optimistic-concurrency counter.
 * @property {string|null} currentRevisionId
 * @property {"draft"|"awaiting_confirmation"|"sending"|"sent"|"sent_unverified"|"failed"|"cancelled"} status
 * @property {string|null} approvedRevisionId
 * @property {string|null} approvedContentHash
 * @property {string|null} approvalExpiresAt
 * @property {string|null} sentApiMid
 * @property {string|null} sentRfcMessageId
 * @property {string} createdAt
 * @property {string} updatedAt
 *
 * @typedef {object} DraftRevision
 * @property {string} revisionId
 * @property {string} draftId
 * @property {number} revisionNo
 * @property {string} contentHash Canonical `sha256:<hex>` digest.
 * @property {string[]} to
 * @property {string[]} cc
 * @property {string[]} bcc
 * @property {string} subject
 * @property {string} htmlBody
 * @property {"new"|"reply"|"threaded-forward"} mode
 * @property {string|null} replyToApiMid
 * @property {string|null} replyTargetRfcMessageId
 * @property {string[]} [attachmentIds] Managed attachment resource ids.
 * @property {string} createdBy
 * @property {string} createdAt
 *
 * @typedef {object} DraftEvent
 * @property {string} eventId
 * @property {string} draftId
 * @property {string|null} revisionId
 * @property {string} eventType
 * @property {string} actor
 * @property {string} createdAt
 *
 * @typedef {object} DraftStorePortContract
 * @property {(draftId: string) => Promise<DraftRecord|null>} getDraft
 * @property {(revisionId: string) => Promise<DraftRevision|null>} getRevision
 * @property {(query?: { status?: string|null, after?: string|null, pageSize?: number }) => Promise<{ items: DraftRecord[], nextCursor: string|null }>} listDrafts
 * @property {(draftId: string, query?: { after?: string|null, pageSize?: number }) => Promise<{ items: DraftEvent[], nextCursor: string|null }>} listEvents
 * @property {(draft: DraftRecord) => Promise<DraftRecord>} saveDraft
 * @property {(draftId: string, revision: DraftRevision, options?: { expectedVersion?: number }) => Promise<DraftRecord>} appendRevision
 * @property {(event: DraftEvent) => Promise<DraftEvent>} recordEvent
 */
export const DraftStorePort = definePort("DraftStorePort", [
  "getDraft",
  "getRevision",
  "listDrafts",
  "listEvents",
  "saveDraft",
  "appendRevision",
  "recordEvent",
]);
