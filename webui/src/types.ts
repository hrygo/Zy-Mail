export type MailboxSyncStatus = {
  last_sync_at?: string | null;
  last_success_at?: string | null;
  failed?: boolean;
  last_inserted_count?: number;
};

export type Health = {
  sessionState?: "healthy" | "unknown" | "stale" | "failed" | "needs_action";
  sync?: Partial<Record<"inbound" | "outbound", MailboxSyncStatus>>;
};

export type HealthResponse = Pick<Health, "sessionState"> & {
  dataVersion?: number;
  sync?: Partial<Record<"inbound" | "outbound", {
    last_attempt_at?: string | null;
    last_success_at?: string | null;
    consecutive_failures?: number;
    last_inserted_count?: number;
  }>>;
};
export type StatusComponent = {
  id: string;
  state: "healthy" | "unknown" | "not_started" | "stale" | "failed" | "needs_action" | "disabled";
  last_attempt_at?: string | null;
  last_success_at?: string | null;
  next_expected_at?: string | null;
  message: string;
  action?: string | null;
};

export type DataFlowInfo = {
  category: string;
  local_storage: boolean | string;
  agent_processing: boolean | string;
  feishu_dispatch: string;
  obsidian_write: string;
};

export type SystemStatus = {
  overall: "healthy" | "unknown" | "stale" | "failed" | "needs_action";
  components: StatusComponent[];
  data_flows: DataFlowInfo[];
};

export type TodayFailure = {
  id: number;
  component: "sync.inbound" | "sync.outbound";
  status: "failed" | "interrupted";
  occurred_at: string;
  message: string;
};

export type MailSearchDirection = "all" | "inbound" | "outbound";
export type MailSearchLevel = "all" | "P0" | "P1" | "P2";
export type MailSearchReadStatus = "all" | "read" | "unread";
export type MailSearchTriageState = "all" | "open" | "handled" | "snoozed" | "spam";
export type MailSearchAttachmentFilter = "all" | "true" | "false";
export type MailSearchSort = "relevance" | "latest";
export type MailSearchKeywordMode = "phrase" | "all_words";
export type MailSearchMatchField =
  | "sender"
  | "subject"
  | "body"
  | "attachment_name"
  | "attachment_summary";

export type MailSearchFilters = {
  direction: MailSearchDirection;
  level: MailSearchLevel;
  readStatus: MailSearchReadStatus;
  triageState: MailSearchTriageState;
  includeSpam: boolean;
  hasAttachment: MailSearchAttachmentFilter;
  since: string;
  until: string;
  sender: string;
  recipient: string;
  cc: string;
};

export type MailSearchContext = {
  query: string;
  keywordMode: MailSearchKeywordMode;
  filters: MailSearchFilters;
  page: number;
  pageSize: number;
  sort: MailSearchSort;
  selectedEmailId: number | null;
  scrollTop: number;
  degraded: boolean;
  requestId: string | null;
};

export type MailSearchRecord = {
  id: string;
  query: string;
  keywordMode: MailSearchKeywordMode;
  filters: MailSearchFilters;
  sort: MailSearchSort;
};

export type MailSearchQuery = {
  keyword?: string;
  keyword_mode?: MailSearchKeywordMode;
  direction?: MailSearchDirection;
  level?: Exclude<MailSearchLevel, "all">;
  read_status?: Exclude<MailSearchReadStatus, "all">;
  triage_state?: Exclude<MailSearchTriageState, "all">;
  include_spam?: boolean;
  has_attachment?: Exclude<MailSearchAttachmentFilter, "all">;
  since?: string;
  until?: string;
  sender?: string;
  recipient?: string;
  cc?: string;
  page?: number;
  limit?: number;
  sort?: MailSearchSort;
};

export type MailSearchMeta = {
  mode: "fts" | "like";
  degraded: boolean;
  keyword_mode?: MailSearchKeywordMode;
};

export type Mail = {
  id: number;
  message_id?: string;
  api_mid?: string;
  subject: string;
  from_name?: string;
  from_addr?: string;
  to_addr?: string;
  to_list?: string | string[];
  cc_addr?: string;
  cc_list?: string | string[];
  date: string;
  level?: string;
  intent?: string;
  direction?: "inbound" | "outbound";
  has_attachment?: number | boolean;
  is_read?: number;
  snippet?: string;
  reply_status?: "replied" | "unreplied" | "unknown" | "not_applicable";
  triage_state?: "open" | "handled" | "snoozed" | "spam" | null;
  triage_version?: number;
  pending_action_count?: number;
  action_count?: number;
  thread_id?: string;
  match_fields?: MailSearchMatchField[];
  match_excerpt?: {
    field: MailSearchMatchField;
    text: string;
    highlight_start: number;
    highlight_end: number;
    attachment_name?: string;
  };
};

export type MailSearchResponse = {
  count: number;
  total: number;
  page: number;
  pageCount: number;
  limit: number;
  results: Mail[];
  search?: MailSearchMeta | null;
  request_id?: string | null;
};

export type TodaySummary = {
  generated_at: string;
  actions: { total: number; items: ActionItem[] };
  open_p0: { total: number; items: Mail[] };
  unread_threads: { total: number; items: ThreadSummary[] };
  failures: { total: number; items: TodayFailure[] };
  situations?: TodaySituations | null;
  system_status?: SystemStatus | null;
  latest_report?: {
    title: string;
    date: string | null;
    deployed_at: string | null;
    status: string;
  } | null;
};

export type SituationStatus = "active" | "waiting" | "snoozed" | "completed";
export type SituationAttentionKind = "overdue" | "due" | "new_mail" | "open";

export type TodaySituation = {
  situation_id: string;
  version: number;
  title: string;
  description?: string | null;
  priority: PriorityLevel;
  status: SituationStatus;
  deadline_at?: string | null;
  next_follow_up_at?: string | null;
  waiting_on?: string | null;
};

export type TodaySituationAttention = {
  kind: SituationAttentionKind;
  has_new_linked_mail: boolean;
  latest_linked_inbound_at?: string | null;
};

export type TodaySituationItem = {
  situation: TodaySituation;
  links: {
    email_ids: number[];
    thread_ids: string[];
  };
  attention: TodaySituationAttention;
};

export type TodaySituations = {
  schema_version: number;
  as_of: string;
  timezone: string;
  total: number;
  items: TodaySituationItem[];
};

export type ActionItem = {
  outcome?: string | null;
  id: number;
  version?: number;
  email_id: number;
  task?: string;
  description?: string;
  status: "pending" | "done" | "skipped";
  due_date?: string;
  deadline?: string;
  assignee?: string;
  priority?: "high" | "normal";
  subject?: string;
  from_name?: string;
  from_addr?: string;
  date?: string;
  feishu_linked?: boolean;
  warning?: string | null;
  situation_id?: string | null;
  planned_for?: string | null;
  snoozed_until?: string | null;
};

export type Attachment = {
  id: number;
  remote_id?: string;
  filename: string;
  mime_type?: string;
  size?: number;
  content_summary?: string;
  category?: string;
  availability: "preview" | "download" | "not_extracted" | "missing";
  preview_kind: "text" | "image" | "none";
  downloadable?: boolean;
  content_url?: string;
  download_url?: string;
};

export type ThreadMail = {
  id: number;
  message_id?: string;
  subject: string;
  direction?: "inbound" | "outbound";
  from_name?: string;
  from_addr?: string;
  to_addr?: string;
  cc_addr?: string;
  to_list?: string | string[];
  cc_list?: string | string[];
  date: string;
  text_body?: string;
  level?: string;
  intent?: string;
  is_read?: number;
  triage_state?: "open" | "handled" | "snoozed" | "spam" | null;
  attachment_count?: number;
  action_count?: number;
};

export function isSpamEmail(email?: { direction?: string | null; triage_state?: string | null; intent?: string | null } | null): boolean {
  if (!email) return false;
  if (email.direction === "outbound") return false;
  if (email.triage_state === "spam") return true;
  if (email.intent === "spam" && !email.triage_state) return true;
  return false;
}

export type ThreadData = {
  thread_id?: string | null;
  count: number;
  summary: ThreadSummaryData;
  emails: ThreadMail[];
};

export type MailboxFolder = "inbound" | "outbound";
export type ListMode = "thread" | "mail";
export type MailDetailTab = "body" | "actions" | "attachments" | "thread";

export type WorkspaceSelection =
  | { kind: "thread"; anchorEmailId: number }
  | { kind: "mail"; emailId: number; initialTab?: MailDetailTab; returnToThreadId?: string | null; historySample?: boolean }
  | null;

export type ThreadParticipant = { name: string; email: string };

export type ThreadSummary = {
  thread_id: string | null;
  anchor_email_id: number;
  subject: string;
  latest_date: string;
  latest_direction: "inbound" | "outbound";
  latest_from_name?: string;
  latest_from_addr?: string;
  latest_snippet: string;
  highest_level?: "P0" | "P1" | "P2" | null;
  participants: ThreadParticipant[];
  participant_count: number;
  message_count: number;
  inbound_count: number;
  outbound_count: number;
  unread_count: number;
  attachment_count: number;
  pending_action_count: number;
};

export type ThreadPage = {
  count: number;
  total: number;
  page: number;
  pageCount: number;
  limit: number;
  results: ThreadSummary[];
};

export type ThreadSummaryData = {
  thread_id: string | null;
  subject: string;
  highest_level?: "P0" | "P1" | "P2" | null;
  participants: ThreadParticipant[];
  participant_count: number;
  first_date: string;
  latest_date: string;
  attachment_count: number;
  pending_action_count: number;
};

export type EmailDailyInsight = {
  run_id: string;
  report_date: string;
  title: string;
  level: "P0" | "P1" | "P2";
  action_state: string | null;
  interpretation: string | null;
  risk: string | null;
  has_evidence_gap: boolean;
};

export type MailDetailData = {
  email: Mail & {
    text_body?: string;
    html_body?: string;
    classified_by?: string | null;
    reason_code?: string | null;
    reasoning?: string | null;
    snoozed_until?: string | null;
  };
  actions?: ActionItem[];
  attachments?: Attachment[];
  threadMails?: ThreadMail[];
  latest_daily_insight?: EmailDailyInsight | null;
};

export type Dashboard = {
  total: number;
  unreadTotal?: number;
  byDirection?: { direction: string; cnt: number; unread_cnt?: number }[];
  spamCount?: number;
  spamUnread?: number;
  awaitingDraftsCount?: number;
  todayFocusCount?: number;
  todayOverdueCount?: number;
};

export type FileRoot = {
  id: string;
  label: string;
  description?: string;
  available: boolean;
};

export type FileEntry = {
  name: string;
  path: string;
  type: "directory" | "file";
  size?: number;
  previewKind?: "text" | "image" | "none";
  previewAvailable?: boolean;
  downloadable?: boolean;
  contentUrl?: string;
  downloadUrl?: string;
};

export type FileResult =
  | { type: "directory"; path: string; entries: FileEntry[] }
  | { type: "file"; path: string; content?: string; size: number; previewKind: "text" | "image" | "none"; previewAvailable?: boolean; downloadable: boolean; contentUrl?: string; downloadUrl?: string };

export type JobStatus = {
  id: number;
  type: string;
  status: "running" | "succeeded" | "failed" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  log: string;
  error?: string;
  trigger?: "manual" | "schedule" | string;
};

export type JobResponse = {
  current: JobStatus | null;
  history: JobStatus[];
  running?: JobStatus | null;
};

export type ClassificationSuggestion = {
  id: number;
  type: "sender" | "keyword";
  pattern: string;
  proposed_level: "P0" | "P1" | "P2";
  evidence_count: number;
  status: "pending" | "accepted" | "rejected";
  created_at: string;
};

export type PriorityLevel = "P0" | "P1" | "P2";
export type PriorityRuleType = "sender" | "keyword";
export type PriorityRuleMatch = "exact" | "contains";
export type PriorityRuleSource = "user" | "legacy";
export type PriorityRuleMode = "fixed" | "watch";

export type PriorityRule = {
  id: string;
  enabled: boolean;
  type: PriorityRuleType;
  pattern: string;
  match: PriorityRuleMatch;
  level: PriorityLevel;
  mode: PriorityRuleMode;
  source: PriorityRuleSource;
};

export type PriorityRulesSnapshot = {
  schema_version: 1;
  revision: number;
  updated_at: string;
  rules: PriorityRule[];
  recovered_from_backup?: boolean;
  degraded?: boolean;
};

export type ProtectedRecipientsSnapshot = {
  schema_version: 1;
  available: boolean;
  status: "ready" | "expired" | "invalid" | "unavailable";
  policy_version: string | null;
  expires_at: string | null;
  profile_present: boolean;
  recipients: string[];
  history: string[];
};

export type ProtectedRecipientsSaveResult = {
  status: string;
  policy_version: string;
  recipients: string[];
};

export type NavigateMailboxOptions = {
  folder?: MailboxFolder;
  mode?: "mail" | "thread";
  levelFilter?: string;
  readStatusFilter?: string;
  triageFilter?: string;
  searchQuery?: string;
};

export type FocusSection = "today" | "upcoming" | "review" | "waiting" | "tracking";

export type FocusReason =
  | "overdue"
  | "due_today"
  | "follow_up"
  | "reminder"
  | "upcoming"
  | "planned"
  | "new_mail"
  | "direct_mail"
  | "today_p1"
  | "invalid_date"
  | "waiting"
  | "tracking"
  | "snoozed";

export type FocusEmailSummary = {
  id: number;
  subject?: string | null;
  from_name?: string | null;
  from_addr?: string | null;
  date?: string | null;
  is_read?: number;
  has_attachment?: number | boolean;
  reply_status?: "replied" | "unreplied" | "unknown" | "not_applicable" | null;
  pending_action_count?: number;
  level?: PriorityLevel | null;
};

export type FocusSituation = {
  situation_id: string;
  version: number;
  title: string;
  description?: string | null;
  status: SituationStatus | "ignored";
  priority: PriorityLevel;
  deadline_at: string | null;
  next_follow_up_at: string | null;
  waiting_on: string | null;
  reviewed_inbound_id: number;
  latest_inbound_id: number;
  email_ids: number[];
  thread_ids: string[];
};

export type FocusAction = {
  id: number;
  version: number;
  email_id: number;
  description: string;
  status: "pending" | "done" | "skipped";
  priority: "high" | "normal" | "low";
  deadline: string | null;
  situation_id: string | null;
  planned_for: string | null;
  snoozed_until: string | null;
};

export type FocusCard = {
  key: string;
  section: FocusSection;
  title: string;
  reasons: FocusReason[];
  situation: FocusSituation | null;
  actions: FocusAction[];
  email_ids: number[];
  email_summaries?: FocusEmailSummary[];
  thread_ids: string[];
  mail?: Mail | null;
};

export type TodayFocusCounts = {
  today: { work_count: number; action_count: number };
  upcoming?: { work_count: number; action_count: number };
  review: { work_count: number; action_count: number };
  waiting?: { work_count: number; action_count: number };
  tracking: { work_count: number; action_count: number };
};

export type DailyReportCounts = {
  total: number;
  p0: number;
  p1: number;
  p2: number;
};

export type DailyReportDeliveryStatus = "local_ready" | "delivered" | "partial" | "failed";

export type DailyReportProgress = {
  total_emails: number;
  handled_emails: number;
  priority_total: number;
  priority_handled: number;
  unhandled_priority_count: number;
  created_actions: number;
  completed_actions: number;
  suggest_total: number;
  suggest_adopted: number;
  suggest_pending_count: number;
};

export type DailyReportListItem = {
  run_id: string;
  report_date: string;
  batch_seq: number;
  after_run_id: string | null;
  source_kind: "daily_workflow" | "legacy_pipeline";
  title: string;
  summary_preview: string;
  counts: DailyReportCounts;
  delivery_status: DailyReportDeliveryStatus;
  markdown_root: string | null;
  markdown_path: string | null;
  generated_at: string;
  delivered_at: string | null;
  reviewed_at: string | null;
  progress: DailyReportProgress;
};

export type DailyReportEmailLive = {
  exists: boolean;
  subject: string | null;
  from_name: string | null;
  from_addr: string | null;
  date: string | null;
  thread_id: string | null;
  is_read: number;
  has_attachment: number;
  level: "P0" | "P1" | "P2" | null;
  triage_state: "open" | "handled" | "snoozed" | "spam" | null;
  triage_version: number;
  reply_status: "replied" | "unreplied" | "not_applicable" | "unknown";
  pending_action_count: number;
};

export type DailyReportSignals = {
  risk_count: number;
  action_create_count: number;
  action_relate_count: number;
  action_suggest_count: number;
  action_needs_evidence_count: number;
  gap_count: number;
};

export type DailyReportPriorityItem = {
  mail_index: number;
  level: "P0" | "P1" | "P2";
  subject: string;
  facts?: string[];
  interpretation?: string;
  action_state?: string;
  risk?: string;
  evidence_gaps?: string[];
  email_live: DailyReportEmailLive;
};

export type DailyReportOtherItem = {
  mail_index: number;
  level: "P2";
  subject: string;
  facts?: string[];
  interpretation?: string;
  action_state?: string;
  risk?: string;
  evidence_gaps?: string[];
  email_live: DailyReportEmailLive;
};

export type DailyReportActionItem = {
  index: number;
  mail_index: number;
  disposition: "create" | "relate" | "suggest" | "needs_evidence";
  description: string;
  deadline?: string | null;
  priority?: "high" | "normal" | "low";
  outcome?: string | null;
  existing_action?: { action_id: number; version: number } | null;
  email_live: DailyReportEmailLive;
  live_action: {
    id: number;
    email_id: number;
    description: string;
    deadline: string | null;
    priority: "high" | "normal" | "low";
    status: "pending" | "done" | "skipped";
    version: number;
    planned_for: string | null;
    snoozed_until: string | null;
    situation_id: string | null;
    feishu_linked?: boolean;
  } | null;
};

export type DailyReportConnectionItem = {
  description?: string;
  summary?: string;
  topic?: string;
  title?: string;
  reason?: string;
  relation?: string;
  note?: string;
  linked_emails: Array<{
    mail_index: number;
    exists: boolean;
    subject: string;
    triage_state: string | null;
  }>;
};

export type DailyReportDetail = {
  run_id: string;
  report_date: string;
  batch_seq: number;
  after_run_id: string | null;
  source_kind: "daily_workflow" | "legacy_pipeline";
  report_version: number;
  title: string;
  summary: string;
  counts: DailyReportCounts;
  delivery_status: DailyReportDeliveryStatus;
  delivery: Record<string, { status?: string; reason_code?: string }> | null;
  markdown: { file_root: string; file_path: string } | null;
  generated_at: string;
  delivered_at: string | null;
  reviewed_at: string | null;
  progress: DailyReportProgress;
  signals?: DailyReportSignals;
  promoted_p2_risks?: DailyReportPriorityItem[];
  priorities: DailyReportPriorityItem[];
  actions: DailyReportActionItem[];
  other_messages: DailyReportOtherItem[];
  connections: DailyReportConnectionItem[];
};

export type TodayWorkSummary = {
  pending_actions_total: number;
  completed_actions_today: number;
  handled_mails_today: number;
  awaiting_drafts_count?: number;
  unverified_deliveries_count?: number;
  unverified_target?: "personal" | "done" | "draft" | null;
  failed_jobs_count?: number;
  session_needs_action?: boolean;
  session_message?: string | null;
  latest_report?: {
    run_id?: string | null;
    report_date?: string | null;
    batch_seq?: number;
    title: string;
    date: string | null;
    deployed_at: string | null;
    generated_at?: string | null;
    status: string;
    delivery_status?: DailyReportDeliveryStatus;
    counts?: DailyReportCounts;
    reviewed_at?: string | null;
    unhandled_priority_count?: number;
    suggest_action_count?: number;
    has_structured_report?: boolean;
    file_root?: string | null;
    file_path?: string | null;
  } | null;
};

export type MatchedOpenSituation = {
  situation_id: string;
  version: number;
  title: string;
  status: string;
  waiting_on?: string | null;
  next_follow_up_at?: string | null;
  reviewed_inbound_id: number;
  latest_inbound_id: number;
  email_ids: number[];
  thread_ids: string[];
};

export type WaitingCandidate = {
  email_id: number;
  thread_id: string;
  subject: string;
  to_addr: string;
  date: string;
  snippet: string;
};

export type TodayFocusFeed = {
  schema_version: 1;
  as_of: string;
  timezone: string;
  snapshot_version: string;
  section: FocusSection;
  items: FocusCard[];
  total: number;
  action_count: number;
  next_offset: number | null;
  counts: TodayFocusCounts;
};
