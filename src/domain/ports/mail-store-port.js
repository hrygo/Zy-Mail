import { definePort } from "./contract.js";

/**
 * MailStorePort — driven port for the local persisted mail read model.
 *
 * Implementations live in `src/infrastructure/sqlite/**` (or an in-memory test
 * double). Use cases depend on this contract, never on SQLite statements.
 *
 * @typedef {object} MailRecord
 * @property {string} messageId Stable RFC Message-ID used as the cache key.
 * @property {string|null} apiMid Server Coremail id (`api_mid`), when known.
 * @property {string} subject
 * @property {string} fromAddress
 * @property {string} toAddress
 * @property {string} date
 * @property {string|null} threadId
 * @property {boolean} isRead
 * @property {boolean} localReadOverride Preserved local read override.
 * @property {string|null} textBody
 * @property {string|null} htmlBody
 * @property {"inbound"|"outbound"} direction
 *
 * @typedef {object} MailQuery
 * @property {string|null} [folder] Folder id, or null for all folders.
 * @property {boolean} [unreadOnly]
 * @property {string|null} [threadId]
 * @property {string|null} [after] Opaque cursor (exclusive).
 * @property {number} [limit] Page size (1..200).
 *
 * @typedef {object} MailPage
 * @property {MailRecord[]} items
 * @property {string|null} nextCursor null when there is no next page.
 *
 * @typedef {object} MailThread
 * @property {string} threadId
 * @property {string} subject
 * @property {string[]} messageIds
 * @property {string|null} latestDate
 *
 * @typedef {object} MailStorePortContract
 * @property {(messageId: string) => Promise<MailRecord|null>} getMessage
 * @property {(query?: MailQuery) => Promise<MailPage>} listMessages
 * @property {(messages: MailRecord[]) => Promise<{ inserted: number, updated: number }>} upsertMessages
 * @property {(messageIds: string[], options: { read: boolean, localReadOverride?: boolean }) => Promise<{ updated: number }>} markRead
 * @property {(threadId: string) => Promise<MailThread|null>} getThread
 * @property {(query?: { after?: string|null, limit?: number }) => Promise<{ items: MailThread[], nextCursor: string|null }>} listThreads
 */
export const MailStorePort = definePort("MailStorePort", [
  "getMessage",
  "listMessages",
  "upsertMessages",
  "markRead",
  "getThread",
  "listThreads",
]);
