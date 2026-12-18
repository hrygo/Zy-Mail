/**
 * The draft read contract, owned by neither entry point.
 *
 * `list`, `show`, `revision` and `events` have been reachable on the CLI since
 * the draft state machine landed, and until now only the CLI script knew how
 * they were shaped: which receipt code each one produced, and how a service
 * page became the `{items, has_more, next_after}` an agent reads. Exposing them
 * on the MCP entry meant either restating both here or copying them into the
 * tool, and a copy is a second answer to "what does listing a draft return".
 *
 * The paging shape is the part that is easy to get wrong. The service already
 * asks for one row more than the page size and decides `has_more` from the
 * extra row; the CLI script then re-derived it from the presence of a cursor.
 * Both entries now take it from here, so neither can publish a list that stops
 * at the page size while implying it is complete — which is the failure mode
 * the knowledge list shape exists to prevent.
 *
 * Only the read side lives here. Writes keep their approval and delivery
 * semantics in the delivery service, and `show` stays on its own tool
 * (`zymail_get_draft`) rather than being folded in here: that name is what the
 * revise and preview descriptions already point an agent at, and a rename
 * would break the host tool lists that have it cached for no byte saved.
 */
import { createAgentResult } from "../cli/agent-result.js";

export const DRAFT_COMMAND = "draft";

/** The read subcommands, and the receipt each one produces on both entries. */
const READ_DESCRIPTORS = Object.freeze({
  list: ["DRAFT_LIST_READY", "Drafts listed"],
  show: ["DRAFT_SHOW_READY", "Draft loaded"],
  revision: ["DRAFT_REVISION_READY", "Draft revision loaded"],
  events: ["DRAFT_EVENTS_READY", "Draft events listed"],
});

export const DRAFT_READ_SUBCOMMANDS = Object.freeze(new Set(Object.keys(READ_DESCRIPTORS)));

/**
 * A service page as the caller sees it.
 *
 * `has_more` is read off the cursor rather than recomputed from the row count:
 * the service already fetched the extra row and dropped it, so the cursor is
 * the only place that answer still exists.
 */
function pageFor(key, page) {
  const nextAfter = page?.next_after ?? null;
  return {
    [key]: page?.data ?? [],
    has_more: Boolean(nextAfter),
    next_after: nextAfter,
  };
}

export function draftListPage(service, { status = null, limit, after = null } = {}) {
  return pageFor("drafts", service.listDrafts({ status, pageSize: limit, after }));
}

export function draftEventPage(service, draftId, { limit, after = null } = {}) {
  return pageFor("events", service.listEvents(draftId, { pageSize: limit, after }));
}

export function draftReadResultFor(subcommand, data) {
  const descriptor = READ_DESCRIPTORS[subcommand];
  if (!descriptor) throw new TypeError(`Unsupported draft read subcommand: ${String(subcommand)}`);
  const [code, message] = descriptor;
  return createAgentResult({
    command: DRAFT_COMMAND,
    code,
    message,
    data,
    // Every operation here reads local state and nothing else. Publishing a
    // write here would make a receipt an agent reasons about before approving
    // something untrue.
    sideEffects: { localRead: true, localWrite: false },
    retryable: false,
  });
}
