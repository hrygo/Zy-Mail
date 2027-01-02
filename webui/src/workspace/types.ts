export type WorkspaceSection = "overview" | "review" | "knowledge" | "contexts" | "sources" | "publishing" | "audit";
export type WorkspaceSourceView = "resources" | "evidence" | "local-files";

export type WorkspaceEntry = {
  app_view: "knowledge-workbench";
  section: WorkspaceSection;
  source_view?: WorkspaceSourceView;
};

export type WorkspaceSelection = {
  type: "candidate" | "knowledge" | "context" | "resource" | "evidence" | "projection" | "export" | "audit";
  id: string;
  version?: number;
};

export type WorkspaceDegraded = {
  code: string;
  reason: string;
  source?: string;
  source_high_water?: number;
  indexed_high_water?: number;
};

export type WorkspaceCollection<T> = {
  data: T[];
  next_page_token: string | null;
  snapshot_version: number;
  degraded: WorkspaceDegraded | null;
  request_id: string;
};

/**
 * Knowledge V2 types.
 *
 * These mirror `schemas/knowledge-v2/*.schema.json` and are deliberately not a
 * prettified version of them. The one thing worth calling out is
 * `Sensitivity`: V2 spells the middle level `sensitive`, where V1 said
 * `confidential`. That is a different word for the same level, and it is the
 * word the service accepts -- a UI that kept offering `confidential` would let
 * a person fill in a form the write refuses.
 */
export type Sensitivity = "normal" | "sensitive" | "restricted";

export type KnowledgeKind =
  | "analysis"
  | "fact"
  | "decision"
  | "constraint"
  | "rule"
  | "lesson"
  | "relationship"
  | "recipient_group";

export type KnowledgeStatus = "draft" | "active" | "archived" | "merged" | "quarantined";

export type KnowledgeCoverage = "complete" | "budget_limited" | "index_unavailable";

/** One row of `knowledge_search`, and the cheap half of `knowledge_read`. */
export type KnowledgeSummary = {
  entry_id: string;
  revision_id: string;
  version: number;
  title: string;
  claim: string;
  kind: KnowledgeKind;
  status: KnowledgeStatus;
  sensitivity: Sensitivity;
  updated_at: string;
  review_due: boolean;
  source_count: number;
  matched_fields: Array<"title" | "claim" | "body" | "tag" | "identity">;
  warnings: string[];
};

export type KnowledgeSearchResult = {
  schema_version: 2;
  items: KnowledgeSummary[];
  next_cursor: string | null;
  search_complete: boolean;
  coverage: KnowledgeCoverage;
  warnings: string[];
};

export type KnowledgeDocumentBlock = {
  id: string;
  kind: "paragraph" | "heading" | "quote" | "list_item" | "code";
  text: string;
  citation_ids: string[];
  level?: number;
};

export type KnowledgeDocument = {
  schema_version: 1;
  blocks: KnowledgeDocumentBlock[];
};

export type KnowledgeCitationSelector = {
  type: "text_quote" | "line_range" | "whole";
  start_line?: number;
  end_line?: number;
  prefix?: string;
  suffix?: string;
};

export type KnowledgeCitation = {
  id: string;
  excerpt: string;
  selector?: KnowledgeCitationSelector;
  source_version_id: string;
};

export type KnowledgeRecipientCandidate = {
  contact_id?: string;
  email: string;
  role?: string;
};

/**
 * The mutable facts about an entry, as opposed to the current revision of its
 * content. `origin` is how a migrated entry says so; the UI shows it rather
 * than pretending the entry was born here.
 */
export type KnowledgeState = {
  schema_version: 1;
  scope_id: string;
  kind: KnowledgeKind;
  status: KnowledgeStatus;
  identity_key: string | null;
  sensitivity: Sensitivity;
  tags: string[];
  verified_at: string | null;
  review_due_at: string | null;
  valid_until: string | null;
  merged_into_id: string | null;
  recipient_group: {
    confirmed_by_user: true;
    confirmation_ref: string;
    recipient_candidates: KnowledgeRecipientCandidate[];
  } | null;
  origin: {
    migration_id?: string;
    source_row_hash?: string;
    archive_manifest_hash?: string;
    legacy_artifact_source_version_id?: string;
    original_entry_status?: string;
    empty_legacy_entry?: boolean;
  };
};

export type KnowledgeRevisionSummary = {
  revision_id: string;
  revision_no: number;
  action: string;
  created_at: string;
  created_by: string;
  title: string;
};

/**
 * How well the source behind a citation can be vouched for.
 *
 * `missing` is the one the source drawer exists for: the citation still names
 * what it cited and still carries its excerpt, but the bytes are gone. Showing
 * that as an error would be wrong -- the conclusion stands, the evidence is
 * unavailable -- and showing it as fine would be worse.
 */
export type KnowledgeSourceVerification = "captured" | "reference_verified" | "unverifiable" | "missing";

export type KnowledgeReadItem =
  | { view: "summary"; summary: KnowledgeSummary }
  | {
      view: "document";
      summary: KnowledgeSummary;
      document: KnowledgeDocument;
      citations: KnowledgeCitation[];
      truncated: boolean;
      next_cursor: string | null;
      content_hash: string;
      warnings: string[];
      state: KnowledgeState;
      current_revision_id: string;
    }
  | {
      view: "history";
      entry_id: string;
      revisions: KnowledgeRevisionSummary[];
      next_cursor: string | null;
    }
  | {
      view: "source";
      source_version_id: string;
      source_kind: string;
      verification: KnowledgeSourceVerification;
      display_name: string;
      text: string;
      truncated: boolean;
      next_cursor: string | null;
      warnings: string[];
    }
  | { view: "error"; error: KnowledgeError };

export type KnowledgeReadResult = {
  schema_version: 2;
  items: KnowledgeReadItem[];
  returned_chars: number;
};

export type KnowledgeErrorNextAction =
  | "none"
  | "fix_fields"
  | "read_current_and_rebase"
  | "request_authorization"
  | "retry_later"
  | "inspect_source"
  | "choose_different_entry";

export type KnowledgeError = {
  code: string;
  message: string;
  retryable: boolean;
  next_action: KnowledgeErrorNextAction;
  details: Record<string, unknown>;
};

/**
 * A citation as it goes *into* a write, which is one of two different things.
 *
 * `source_version_id` re-sends a citation already pinned to an immutable
 * version -- what "keep this one" means. `source_ref` names something to be
 * resolved now -- what "cite this mail" means. The contract is a union of the
 * two and the editor needs both: sending a `source_ref` for a citation that
 * already has a version would re-resolve it against the mailbox, and a
 * conclusion would quietly start citing a later version of a message.
 */
export type KnowledgeCitationInput = {
  id: string;
  excerpt: string;
  selector?: KnowledgeCitationSelector;
  source_version_id?: string;
  source_ref?: {
    source_kind: "email" | "attachment" | "file" | "derived" | "user_assertion";
    locator: {
      account_key?: string;
      api_mid?: string;
      remote_id?: string;
      relative_path?: string;
      assertion_id?: string;
      parent_source_version_id?: string;
    };
    expected_fingerprint?: string;
  };
};

export type KnowledgeCreateCommand = {
  request_id: string;
  scope_id: string;
  action: "create";
  title: string;
  claim: string;
  document: KnowledgeDocument;
  citations: KnowledgeCitationInput[];
  kind: KnowledgeKind;
  sensitivity: Sensitivity;
  identity_key?: string | null;
  tags?: string[];
  capture_context: { mode: "human" | "daily" | "explicit_agent"; run_id?: string };
  initial_status?: "active" | "draft";
  recipient_group?: {
    confirmed_by_user: true;
    confirmation_ref: string;
    recipient_candidates: KnowledgeRecipientCandidate[];
  };
};

export type KnowledgePatch = {
  title?: string;
  claim?: string;
  document?: KnowledgeDocument;
  citations?: KnowledgeCitationInput[];
  kind?: KnowledgeKind;
  identity_key?: string | null;
  sensitivity?: Sensitivity;
  tags?: string[];
  review_due_at?: string | null;
  valid_until?: string | null;
};

export type KnowledgeReviseCommand = {
  request_id: string;
  scope_id: string;
  action: "revise";
  entry_id: string;
  expected_revision_id: string;
  patch: KnowledgePatch;
};

/**
 * The lifecycle commands.
 *
 * All four are "semantically major": they change what an entry *is* rather than
 * what it says. `archive` and `restore` change whether it is found at all;
 * `merge` folds one entry into another and is not undoable by editing the one
 * that survived; `verify` is a claim, not a fact, and the ledger is what makes
 * it one. Each carries the revision it was decided against, so a decision made
 * about one version cannot be applied to another by the time it lands.
 */
export type KnowledgeArchiveCommand = {
  request_id: string;
  scope_id: string;
  action: "archive";
  entry_id: string;
  expected_revision_id: string;
  reason: string;
};

export type KnowledgeVerifyCommand = {
  request_id: string;
  scope_id: string;
  action: "verify";
  entry_id: string;
  expected_revision_id: string;
  reason: string;
};

export type KnowledgeRestoreCommand = {
  request_id: string;
  scope_id: string;
  action: "restore";
  entry_id: string;
  expected_revision_id: string;
  restore_revision_id: string;
  reason: string;
};

export type KnowledgeMergeCommand = {
  request_id: string;
  scope_id: string;
  action: "merge";
  entry_id: string;
  expected_revision_id: string;
  into_entry_id: string;
  into_expected_revision_id: string;
  /** What the surviving entry should say afterwards. */
  replacement: KnowledgePatch;
  reason: string;
};

export type KnowledgeWriteCommand =
  | KnowledgeCreateCommand
  | KnowledgeReviseCommand
  | KnowledgeArchiveCommand
  | KnowledgeVerifyCommand
  | KnowledgeRestoreCommand
  | KnowledgeMergeCommand;

/**
 * `Omit` over a union collapses it to the keys every arm shares, which for the
 * write commands is `request_id` and `scope_id` and nothing else. Dropping the
 * request id is how the editor computes the fingerprint a stable id is minted
 * against, so the omission has to distribute over the arms.
 */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type KnowledgeWriteOutcome =
  | "created"
  | "revised"
  | "archived"
  | "restored"
  | "merged"
  | "verified"
  | "no_change"
  | "replayed"
  | "failed";

export type KnowledgeWriteItem = {
  operation_id: string | null;
  request_id: string;
  outcome: KnowledgeWriteOutcome;
  entry_id?: string;
  revision_id?: string;
  version?: number;
  changed_fields?: string[];
  index_state?: string;
  warnings?: string[];
  error?: KnowledgeError;
  /**
   * The entry as it stands now, present only when the write asked for
   * `return_view: "summary"`. It is what lets the panel update from the write
   * instead of re-reading, which is the difference between showing what was
   * written and showing whatever a second read happens to return.
   */
  summary?: KnowledgeSummary;
};

export type KnowledgeWriteResult = {
  schema_version: 2;
  results: KnowledgeWriteItem[];
  side_effects: Record<string, boolean>;
};

export type KnowledgeSyncReceipt = {
  state: "verified" | "unavailable" | "too_large";
  batch_operation_id?: string;
  remote_operation_id?: string | null;
  quota_day?: string;
  usage?: "unknown";
};

export type KnowledgeOperationResult = {
  schema_version: 2;
  operation_id: string;
  status: "pending" | "running" | "succeeded" | "failed" | "needs_action" | "cancelled";
  effect_state: "none" | "prepared" | "executing" | "applied" | "unknown";
  retry_after_ms: number | null;
  result: KnowledgeWriteItem | KnowledgeSyncReceipt | null;
  error: KnowledgeError | null;
};

export type WorkspaceSituation = {
  schema_version: 1;
  situation_id: string;
  version: number;
  title: string;
  description: string;
  priority: string;
  status: string;
  deadline_at: string | null;
  next_follow_up_at: string | null;
  waiting_on: string | null;
  reviewed_inbound_id?: number;
  created_at: string;
  updated_at: string;
};

export type WorkspaceSituationDetail = {
  situation: WorkspaceSituation;
  links: { email_ids: number[]; thread_ids: string[] };
  history: unknown[];
  request_id: string;
};

export type MailDraftMode = "new" | "reply" | "threaded-forward";
export type MailDraftStatus =
  | "draft"
  | "awaiting_confirmation"
  | "sending"
  | "sent"
  | "sent_unverified"
  | "failed"
  | "cancelled";

export type MailDraftAttachment = {
  resource_id: string;
  filename: string;
  media_type: string;
  size: number;
  content_hash: string;
};

export type MailDraftRevision = {
  schema_version: 1;
  revision_id: string;
  draft_id: string;
  revision_no: number;
  content_hash: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html_body: string;
  mode: MailDraftMode;
  reply_to_api_mid: string | null;
  reply_target_rfc_message_id: string | null;
  attachments: MailDraftAttachment[];
  created_by: string;
  created_at: string;
};

export type MailDraftSummary = {
  schema_version: 1;
  draft_id: string;
  version: number;
  status: MailDraftStatus;
  current_revision_id: string | null;
  subject: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  mode: MailDraftMode | null;
  reply_to_api_mid: string | null;
  reply_target_rfc_message_id: string | null;
  content_hash: string | null;
  attachment_count: number;
  approved_revision_id: string | null;
  approved_content_hash: string | null;
  approval_expires_at: string | null;
  approval_confirmed_at: string | null;
  sent_api_mid: string | null;
  sent_rfc_message_id: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  created_at: string;
  updated_at: string;
};

export type MailDraft = {
  schema_version: 1;
  draft_id: string;
  version: number;
  status: MailDraftStatus;
  current_revision_id: string | null;
  current_revision: MailDraftRevision | null;
  approved_revision_id: string | null;
  approved_content_hash: string | null;
  approval_expires_at: string | null;
  approval_confirmed_at: string | null;
  sent_api_mid: string | null;
  sent_rfc_message_id: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  created_at: string;
  updated_at: string;
};

export type MailDraftListResponse = {
  data: MailDraftSummary[];
  next_after: string | null;
};

export type MailDraftEvent = {
  schema_version: 1;
  event_id: string;
  draft_id: string;
  revision_id: string | null;
  event_type: string;
  payload_hash: string;
  payload: Record<string, unknown>;
  actor: string;
  created_at: string;
};

export type MailDraftEventListResponse = {
  data: MailDraftEvent[];
  next_after: string | null;
};

export type HumanComposeStatus = "editing" | "sending" | "sent_verified" | "sent_unverified" | "failed" | "discarded";

export type HumanComposeMode = "new" | "reply" | "forward";

export type HumanComposeReplyScope = "sender" | "all";

export type HumanComposeSource = {
  subject: string;
  from: {
    name: string;
    email: string;
  };
  to: string[];
  cc: string[];
  date: string | null;
  attachment_count: number;
};

export type HumanComposeIntent = {
  mode: HumanComposeMode;
  reply_scope: HumanComposeReplyScope;
  source_email_id?: number | null;
  source: HumanComposeSource | null;
};

export type HumanComposeSender = {
  name: string;
  email: string;
};

export type HumanComposeAttachment = {
  attachment_id: string;
  filename: string;
  media_type: string;
  size: number;
  content_hash: string;
  status: "staged";
  created_at: string;
};

export type HumanComposeSession = {
  schema_version: 1;
  compose_id: string;
  version: number;
  status: HumanComposeStatus;
  from: HumanComposeSender;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html_body: string;
  text_body: string;
  content_hash: string;
  intent: HumanComposeIntent;
  attachments: HumanComposeAttachment[];
  active_send_id: string | null;
  last_send_id: string | null;
  sent_api_mid: string | null;
  sent_rfc_message_id: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
  discarded_at: string | null;
  draft_value?: "ephemeral" | "trivial" | "substantive" | null;
  expires_at?: string | null;
};

export type HumanComposeSessionListResponse = {
  schema_version: 1;
  items: HumanComposeSession[];
  total: number;
  next: null;
};

export type HumanComposeCreateInput = {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  html_body?: string;
  mode?: HumanComposeMode;
  reply_scope?: HumanComposeReplyScope;
  source_email_id?: number;
  include_attachments?: boolean;
};

export type HumanComposeUpdateInput = {
  request_id?: string;
  expected_version: number;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  html_body?: string;
};

export type ContactCandidate = {
  name: string;
  email: string;
  source: string;
  duty?: string;
  dept?: string;
};

export type ContactSearchResponse = {
  schema_version: 1;
  query: string;
  candidates: ContactCandidate[];
  total: number;
  self_dept?: string;
  frequent_emails?: string[];
  bound_emails?: string[];
  cooccurring_emails?: string[];
  request_id: string;
};

export type AttachmentCandidate = {
  attachment_id: number;
  filename: string | null;
  media_type: string | null;
  size: number | null;
  resource_id: string | null;
  email_id: number;
  email_subject: string;
  from_addr: string | null;
  email_date: string | null;
  registered: boolean;
};

export type AttachmentCandidateSearchResponse = {
  schema_version: 1;
  query: string;
  candidates: AttachmentCandidate[];
  total: number;
  request_id: string;
};

export type HumanComposeSendInput = {
  expected_version: number;
  force?: boolean;
};

export type EmailTemplateCapabilities = {
  dynamic_html: boolean;
  interactive_controls: boolean;
  clickable_links: boolean;
  reason: string;
};

export type EmailTemplateSummary = {
  id: string;
  name: string | null;
  version: string | null;
  description: string;
  accentColor: string;
  valid: boolean;
  error?: string;
};

export type EmailTemplateListResponse = {
  schema_version: 1;
  templates: EmailTemplateSummary[];
  capabilities: EmailTemplateCapabilities;
};

export type EmailTemplateRenderInput = {
  template_id: string;
  source: string;
  source_format: "markdown" | "text" | "html";
};

export type EmailTemplateRenderResult = {
  schema_version: 1;
  template_id: string;
  format: "markdown" | "text" | "html";
  html: string;
  warnings: Array<{ code: string; message: string }>;
  capabilities: EmailTemplateCapabilities;
};

export type HumanComposeVerification = {
  ok: boolean;
  attempts: number;
  sent_mid: string | null;
  sent_server_mid: string | null;
  failures: string[];
};

export type HumanComposeAttachmentMaterialization = {
  status: "ready" | "pending";
  total: number;
  materialized: number;
  pending: Array<{ filename: string }>;
  errors: Array<{ reason: string }>;
};

export type HumanComposeSendAttempt = {
  schema_version: 1;
  send_id: string;
  compose_id: string;
  request_id: string;
  state: "sending" | "completed";
  status: "sent_verified" | "sent_unverified" | "failed_before_accept" | "blocked" | "send_in_progress" | null;
  server_accepted: boolean;
  sent_api_mid: string | null;
  sent_rfc_message_id: string | null;
  verification: HumanComposeVerification;
  result: {
    attachment_materialization?: HumanComposeAttachmentMaterialization | null;
    [key: string]: unknown;
  } | null;
  error_code: string | null;
  error_message?: string | null;
  started_at: string;
  finished_at: string | null;
};

export type HumanComposeSendResult = {
  schema_version: 1;
  compose_id: string;
  send_id: string | null;
  request_id?: string;
  status: "sent_verified" | "sent_unverified" | "failed_before_accept" | "blocked" | "send_in_progress";
  server_accepted: boolean;
  sent_api_mid: string | null;
  sent_rfc_message_id: string | null;
  verification?: HumanComposeVerification;
  attachment_materialization?: HumanComposeAttachmentMaterialization | null;
  reply_target?: {
    email_id: number;
    related_pending_count: number;
    ambiguous: boolean;
  } | null;
  session: HumanComposeSession;
  attempt: HumanComposeSendAttempt | null;
};

export type MailDraftListQuery = {
  status?: MailDraftStatus | null;
  page_size?: number;
  after?: string | null;
};

export type MailDraftEventListQuery = {
  page_size?: number;
  after?: string | null;
};

export type MailDraftCreateInput = {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html_body: string;
  mode?: MailDraftMode;
  reply_to_api_mid?: string | null;
  reply_target_rfc_message_id?: string | null;
  attachments?: string[];
};

export type MailDraftRevisionInput = MailDraftCreateInput & {
  expected_revision_id: string;
};

export type MailDraftMutationResponse = MailDraft & {
  request_id: string;
  revision_id: string;
  revision_no: number;
  event_id: string;
};

export type MailDraftPreviewInput = {
  ttl_ms?: number;
};

export type MailDraftPreviewAttachment = {
  filename: string;
  size: number;
  media_type: string;
};

export type MailDraftPreviewContent = {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html: string;
  attachments: MailDraftPreviewAttachment[];
  mode: MailDraftMode;
  reply_to?: string;
  /**
   * Whether `reply_to` resolves against this machine's mailbox.
   *
   * The mid on its own gives an approver nothing to judge — a real one and an
   * invented one are the same shape. This is the only signal that the message
   * being answered is a message this machine actually holds.
   */
  reply_target_resolved?: boolean;
  reply_target_standing?: string;
};

export type MailDraftPreview = {
  draft_id: string;
  status: "awaiting_confirmation";
  revision_id: string;
  content_hash: string;
  content_digest: string;
  approval_token: string;
  expires_at: string;
  approval_expires_at: string;
  force_required: boolean;
  preview: MailDraftPreviewContent;
};

export type MailDraftSendInput = {
  approval_token: string;
  force?: boolean;
};

/**
 * An agent-initiated send waiting on a human. `approval_request_id` is a
 * locator, not a credential: the row must still match the draft's current
 * revision and policy before the page can grant anything, which is what
 * `binding_current` reports.
 */
export type MailDraftApprovalSummary = {
  approval_request_id: string;
  draft_id: string;
  revision_id: string;
  content_hash: string;
  requested_actor: string;
  purpose: string;
  status: "pending" | "approved" | "rejected" | "revoked" | "expired" | "consumed";
  created_at: string;
  expires_at: string;
  approved_at: string | null;
  approved_by: string | null;
  force_approved: boolean;
  consumed_delivery_id: string | null;
  binding_current: boolean;
  expired: boolean;
  actionable: boolean;
};

export type MailDraftApprovalRequest = MailDraftApprovalSummary & {
  content_digest?: string;
  force_required?: boolean;
  confirmation_channel?: string;
  /** Present only while `binding_current` — stale requests show no content. */
  preview?: MailDraftPreviewContent;
};

export type MailRecallApprovalRequest = {
  approval_request_id: string;
  status: "pending" | "approved" | "rejected" | "revoked" | "expired" | "consumed";
  email_id: number;
  server_mid: string;
  mboxa?: string;
  preview_hash: string;
  expires_at: string;
  created_at?: string;
  approved_at?: string;
  binding_current: boolean;
  expired: boolean;
  actionable: boolean;
  preview?: {
    subject: string;
    to: string[];
    cc: string[];
    bcc?: string[];
    sent_at: string | null;
  };
};

export type MailDraftApprovalListResponse = {
  data: MailDraftApprovalSummary[];
};

export type MailDraftApprovalApproveInput = {
  expected_revision_id: string;
  expected_content_hash: string;
  force_approved?: boolean;
};

export type MailDraftApprovalApproveResponse = MailDraftApprovalRequest & {
  next_action?: string;
  sent: false;
};

export type MailDraftApprovalRevokeResponse = {
  draft_id: string;
  revoked: number;
};

export type MailDraftCancelInput = {
  actor: string;
  reason?: string;
};

export type MailDraftVerification = {
  ok: boolean;
  attempts: number;
  failures: string[];
};

export type MailDraftAttachmentMaterialization = {
  status: "ready" | "pending";
  total: number;
  materialized: number;
  pending_count: number;
  error_count: number;
  reasons: string[];
};

export type MailDraftUnverifiedResolution = "confirm_sent" | "mark_failed" | "dismiss";

export type MailDraftDeliveryFallbackApprovalStatus =
  | "reconfirmation_required"
  | "awaiting_confirmation"
  | "approved"
  | "confirmed_and_sent"
  | "superseded_by_newer_revision";

export type MailDraftDeliveryFallback = {
  applied: true;
  reason: string;
  previous_mode: MailDraftMode;
  next_mode: MailDraftMode;
  previous_revision_id: string;
  revision_id: string;
  revision_no: number;
  approval_status: MailDraftDeliveryFallbackApprovalStatus;
};

export type MailDraftDeliveryResponse = {
  draft_id: string;
  revision_id: string;
  status: "sent" | "sent_unverified" | "failed" | "cancelled";
  server_accepted?: boolean;
  sent_api_mid: string | null;
  sent_rfc_message_id: string | null;
  last_error_code: string | null;
  verification: MailDraftVerification;
  attachment_materialization: MailDraftAttachmentMaterialization;
  reply_target?: {
    email_id: number;
    related_pending_count: number;
    ambiguous: boolean;
  } | null;
  fallback?: MailDraftDeliveryFallback | null;
};

export type SearchResult = {
  type: "knowledge" | "evidence";
  id: string;
  title?: string;
  claim?: string;
  status: string;
  matched_fields: string[];
  supporting_evidence_count: number;
  why_matched: string;
  semantic_reranked: boolean;
  sensitivity: Sensitivity;
  [key: string]: unknown;
};

export type SearchResponse = WorkspaceCollection<SearchResult> & {
  degraded_reason: string | null;
  fallback_type: string | null;
  query_class: "user_search" | "agent_context" | "maintenance";
  semantic_reranked: boolean;
};

export type CandidateDecisionResult = {
  request_id: string;
  candidate_id: string;
  candidate_version: number;
  status: "accepted" | "rejected" | "deferred";
  entry_id: string | null;
  entry_version: number | null;
  revision_id: string | null;
  job_id: string | null;
  job_status: string | null;
  audit_event_id: string;
};

export type OriginalEmailSummary = {
  id: number;
  subject: string;
  from_name: string;
  from_addr: string;
  date: string;
  thread_id?: string | null;
  snippet: string;
  text_body: string;
};
export type KnowledgeTrustChannel = {channel_id:string;source_match:{sender:string;subject_prefix?:string};knowledge_types:('formal_rule'|'decision')[];scope:'personal';enabled:boolean};
export type KnowledgeTrustPolicy = {version:number;account_namespace:string;channels:KnowledgeTrustChannel[]};
