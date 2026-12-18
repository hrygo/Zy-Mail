/**
 * How a direct knowledge entry list is shaped for a caller.
 *
 * The paging rule is not obvious and it is not the service's: it asks for one
 * row more than the page size and uses the extra row to decide whether to
 * publish `has_more` and a `next_after` cursor. That lived in the knowledge CLI
 * script, so an agent on the other entry would have had to reimplement it -- and
 * a list that quietly stops at the page size with no cursor is an agent that
 * believes it has seen everything.
 *
 * `summary` drops the body and the paragraphs, keeping the fields a caller
 * needs to decide which entry to read next.
 */
export function listDirectEntryPage(service, { limit, after = null, summary = false } = {}) {
  const page = service.listDirectEntries({ pageSize: limit + 1, after });
  const hasMore = page.data.length > limit;
  let entries = hasMore ? page.data.slice(0, limit) : page.data;
  if (summary) {
    entries = entries.map((entry) => ({
      entry_id: entry.entry_id,
      version: entry.version,
      kind: entry.kind,
      status: entry.status,
      sensitivity: entry.sensitivity,
      title: entry.current_revision?.title ?? entry.title ?? "",
      claim: entry.current_revision?.claim ?? entry.claim ?? "",
      revision_no: entry.current_revision?.revision_no ?? entry.revision_no ?? 1,
      updated_at: entry.updated_at,
    }));
  }
  return {
    entries,
    has_more: hasMore,
    next_after: hasMore ? entries.at(-1)?.entry_id || null : null,
    snapshot_version: page.snapshot_version,
    degraded: Boolean(page.degraded),
  };
}
