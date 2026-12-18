export const DAILY_REPORTS_SQL = `
CREATE TABLE IF NOT EXISTS daily_reports (
  run_id          TEXT PRIMARY KEY,
  report_date     TEXT NOT NULL,
  batch_seq       INTEGER NOT NULL DEFAULT 1 CHECK(batch_seq >= 1),
  after_run_id    TEXT,
  source_kind     TEXT NOT NULL CHECK(source_kind IN ('daily_workflow', 'legacy_pipeline')),
  report_version  INTEGER NOT NULL DEFAULT 2,
  report_hash     TEXT NOT NULL,
  title           TEXT NOT NULL,
  summary         TEXT NOT NULL,
  counts_json     TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'local_ready'
                  CHECK(delivery_status IN ('local_ready', 'delivered', 'partial', 'failed')),
  delivery_json   TEXT,
  markdown_root   TEXT CHECK(markdown_root IS NULL OR markdown_root IN ('obsidian-output', 'obsidian-archive')),
  markdown_path   TEXT,
  generated_at    TEXT NOT NULL,
  delivered_at    TEXT,
  reviewed_at     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_daily_reports_date
  ON daily_reports(report_date DESC, batch_seq DESC, generated_at DESC);

CREATE TABLE IF NOT EXISTS daily_report_emails (
  run_id           TEXT NOT NULL REFERENCES daily_reports(run_id) ON DELETE CASCADE,
  email_id         INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
  level            TEXT NOT NULL CHECK(level IN ('P0', 'P1', 'P2')),
  ordinal          INTEGER NOT NULL DEFAULT 0,
  action_state     TEXT,
  interpretation   TEXT,
  risk             TEXT,
  has_evidence_gap INTEGER NOT NULL DEFAULT 0 CHECK(has_evidence_gap IN (0, 1)),
  PRIMARY KEY (run_id, email_id)
);
CREATE INDEX IF NOT EXISTS idx_daily_report_emails_email
  ON daily_report_emails(email_id, run_id DESC);
`;

const REQUIRED_REPORT_COLUMNS = Object.freeze([
  "run_id",
  "report_date",
  "batch_seq",
  "source_kind",
  "report_version",
  "report_hash",
  "title",
  "summary",
  "counts_json",
  "payload_json",
  "delivery_status",
  "generated_at",
  "reviewed_at",
]);

const REQUIRED_REPORT_EMAIL_COLUMNS = Object.freeze([
  "run_id",
  "email_id",
  "level",
  "ordinal",
  "action_state",
  "interpretation",
  "risk",
  "has_evidence_gap",
]);

export const dailyReportsMigration = Object.freeze({
  id: "v2-003-daily-reports",
  checksum: "sha256:66486dd7243520628c0a4d4dceeedf7e685205e9853968b004d55a50f309a014",
  up: (db) => db.exec(DAILY_REPORTS_SQL),
  verify: (db) => {
    const reportCols = new Set(db.prepare("PRAGMA table_info(daily_reports)").all().map((c) => c.name));
    const emailCols = new Set(db.prepare("PRAGMA table_info(daily_report_emails)").all().map((c) => c.name));
    const hasDateIdx = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_daily_reports_date'").get(),
    );
    const hasEmailIdx = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_daily_report_emails_email'").get(),
    );
    return {
      ok:
        REQUIRED_REPORT_COLUMNS.every((col) => reportCols.has(col))
        && REQUIRED_REPORT_EMAIL_COLUMNS.every((col) => emailCols.has(col))
        && hasDateIdx
        && hasEmailIdx,
    };
  },
});
