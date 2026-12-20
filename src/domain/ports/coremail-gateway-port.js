import { definePort } from "./contract.js";

/**
 * CoremailGatewayPort — driven port for the remote Coremail HTTP/EML surface.
 * The concrete HTTP client belongs in `src/infrastructure/coremail/**`; this
 * domain contract says nothing about transport, cookies or retry mechanics.
 *
 * @typedef {object} RemoteMessageSummary
 * @property {string} messageId
 * @property {string|null} apiMid
 * @property {string} subject
 * @property {string} from
 * @property {string} date
 * @property {boolean} [isRead]
 *
 * @typedef {object} RemoteMessageDetail
 * @property {string} messageId
 * @property {string|null} apiMid
 * @property {string} subject
 * @property {string} from
 * @property {string[]} to
 * @property {string[]} [cc]
 * @property {string} date
 * @property {string|null} htmlBody
 * @property {string|null} textBody
 * @property {string|Buffer|null} [rawEml]
 * @property {Array<{ attachmentId: string, filename?: string, mediaType?: string, size?: number }>} [attachments]
 *
 * @typedef {object} OutgoingMail
 * @property {string[]} to
 * @property {string[]} [cc]
 * @property {string[]} [bcc]
 * @property {string} subject
 * @property {string} htmlBody
 * @property {"new"|"reply"|"threaded-forward"} [mode]
 * @property {string|null} [replyToApiMid]
 * @property {Array<object>} [attachments]
 *
 * @typedef {object} CoremailGatewayPortContract
 * @property {() => Promise<string[]>} getInboxFids
 * @property {(options: { folderId?: string|number, pageSize?: number, page?: number }) => Promise<{ items: RemoteMessageSummary[], nextPage?: string|number|null }>} listMessages
 * @property {(messageId: string, options?: { includeEmlFallback?: boolean, signal?: AbortSignal }) => Promise<RemoteMessageDetail>} readMessage
 * @property {(messageId: string, attachmentId: string) => Promise<{ data: Uint8Array, filename?: string, mediaType?: string }>} downloadAttachment
 * @property {(mail: OutgoingMail) => Promise<{ apiMid: string, rfcMessageId: string|null }>} sendMail
 * @property {(apiMid: string, options?: { mailbox?: string }) => Promise<{ recalled: boolean }>} recallMessage
 * @property {(messageIds: string[], flags: { read?: boolean, flagged?: boolean }) => Promise<{ updated: number }>} updateMessageInfos
 * @property {(options?: { folderId?: string|number, pageSize?: number, page?: number }) => Promise<{ items: object[], nextPage?: string|number|null }>} listThreads
 * @property {(query: string, options?: { limit?: number }) => Promise<{ items: RemoteMessageSummary[], nextCursor?: string|null }>} searchMessages
 */
export const CoremailGatewayPort = definePort("CoremailGatewayPort", [
  "getInboxFids",
  "listMessages",
  "readMessage",
  "downloadAttachment",
  "sendMail",
  "recallMessage",
  "updateMessageInfos",
  "listThreads",
  "searchMessages",
]);
