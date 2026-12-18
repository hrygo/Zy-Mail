import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";

const classifyMock = mock.fn(() => "P0");

mock.module("../src/constants.js", {
  namedExports: {
    classify: classifyMock,
    MY_NAME: "Test User",
    normalizeSubject: (subject) => {
      let value = String(subject || "").trim();
      let previous;
      do {
        previous = value;
        value = value.replace(/^(Re|回复|答复|Fw|转发|Fwd)\s*[:：]\s*/i, "");
      } while (value !== previous);
      return value.replace(/\s+/g, " ").trim().toLowerCase();
    },
    extractEmail: (address) => {
      const match = String(address || "").match(/<([^>]+)>/);
      return (match ? match[1] : String(address || "")).toLowerCase().trim();
    },
  },
});

const {
  textLimitForCount,
  guidanceForDate,
  extractDeadlines,
  buildAnalysisHints,
  categorizeAttachment,
  buildRepliedMap,
  buildBriefing,
  attachmentReadMode,
} = await import("../src/briefing.js");

describe("buildBriefing historical classification boundary", () => {
  it("preserves valid persisted levels and downgrades missing or invalid levels to P2", () => {
    classifyMock.mock.resetCalls();

    const briefing = buildBriefing([
      { message_id: "persisted-p0", level: "P0", subject: "new-rule-hit", date: "2026-08-27T08:00:00+08:00" },
      { message_id: "persisted-p1", level: "P1", subject: "new-rule-hit", date: "2026-08-27T08:01:00+08:00" },
      { message_id: "persisted-p2", level: "P2", subject: "new-rule-hit", date: "2026-08-27T08:02:00+08:00" },
      { message_id: "missing-level", subject: "new-rule-hit", from: "new-rule-sender@example.com", date: "2026-08-27T08:03:00+08:00" },
      { message_id: "invalid-level", level: "P9", subject: "new-rule-hit", from: "new-rule-sender@example.com", date: "2026-08-27T08:04:00+08:00" },
    ], [], "2026-08-27");

    assert.deepEqual(briefing.emails.map((email) => email.level), ["P0", "P1", "P2", "P2", "P2"]);
    assert.equal(classifyMock.mock.callCount(), 0);
  });
});

describe("attachmentReadMode", () => {
  it("classifies only formats the daily run can read", () => {
    assert.equal(attachmentReadMode({ filename: "a.txt", media_type: "text/plain" }), "text");
    assert.equal(attachmentReadMode({ filename: "b.md", media_type: null }), "text");
    assert.equal(attachmentReadMode({ filename: "c.xlsx", media_type: "application/octet-stream" }), "xlsx");
    assert.equal(attachmentReadMode({ filename: "d.pdf", media_type: "application/pdf" }), "pdf");
    assert.equal(attachmentReadMode({ filename: "e.docx", media_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), "docx");
    assert.equal(attachmentReadMode({ filename: "e.PPTX", media_type: "application/octet-stream" }), "pptx");
    assert.equal(attachmentReadMode({ filename: "scan.tiff", media_type: "application/octet-stream" }), "ocr_required");
    assert.equal(attachmentReadMode({ filename: "f.xls", media_type: "application/vnd.ms-excel" }), "unsupported");
    assert.equal(attachmentReadMode({ filename: "g.zip", media_type: null }), "unsupported");
  });

  it("carries the mode into the briefing attachment DTO", () => {
    const briefing = buildBriefing([{
      message_id: "m", level: "P1", subject: "s", date: "2026-08-27T08:00:00+08:00",
      attachments: [
        { filename: "a.txt", media_type: "text/plain" },
        { filename: "b.pdf", media_type: "application/pdf" },
        { filename: "c.xlsx", media_type: "application/octet-stream" },
        { filename: "scan", mimeType: "image/png" },
      ],
    }], [], "2026-08-27");
    assert.deepEqual(briefing.emails[0].attachments.map((a) => a.read_mode), ["text", "pdf", "xlsx", "ocr_required"]);
  });
});

describe("textLimitForCount", () => {
  it("returns 4000 for 1-3 emails", () => {
    assert.equal(textLimitForCount(1), 4000);
    assert.equal(textLimitForCount(3), 4000);
  });

  it("returns 1500 for 4-10 emails", () => {
    assert.equal(textLimitForCount(4), 1500);
    assert.equal(textLimitForCount(10), 1500);
  });

  it("returns 800 for 11-20 emails", () => {
    assert.equal(textLimitForCount(11), 800);
    assert.equal(textLimitForCount(20), 800);
  });

  it("returns 500 for 20+ emails", () => {
    assert.equal(textLimitForCount(21), 500);
    assert.equal(textLimitForCount(100), 500);
  });
});

describe("guidanceForDate", () => {
  it("returns DEEP for small counts", () => {
    assert.ok(guidanceForDate(1).startsWith("DEEP"));
    assert.ok(guidanceForDate(3).startsWith("DEEP"));
  });

  it("returns STANDARD for moderate counts", () => {
    assert.ok(guidanceForDate(4).startsWith("STANDARD"));
    assert.ok(guidanceForDate(10).startsWith("STANDARD"));
  });

  it("returns COMPACT for higher counts", () => {
    assert.ok(guidanceForDate(11).startsWith("COMPACT"));
  });

  it("returns BRIEF for heavy counts", () => {
    assert.ok(guidanceForDate(21).startsWith("BRIEF"));
  });
});

describe("extractDeadlines", () => {
  it("extracts dates before action verbs", () => {
    const result = extractDeadlines("请在2026年6月15日前完成");
    assert.ok(result.some(d => d.includes("2026")));
  });

  it("extracts deadline after 截止", () => {
    const result = extractDeadlines("截止日期：2026.06.30");
    assert.ok(result.some(d => d.includes("2026")));
  });

  it("returns empty for no deadlines", () => {
    assert.deepEqual(extractDeadlines("普通邮件内容"), []);
    assert.deepEqual(extractDeadlines(""), []);
    assert.deepEqual(extractDeadlines(null), []);
  });
});

describe("buildAnalysisHints", () => {
  it("requires body reading for P0", () => {
    const hints = buildAnalysisHints("P0", { is_read: false }, [], [], []);
    assert.ok(hints.some(h => h.includes("正文")));
    assert.ok(hints.some(h => h.includes("行动项")));
  });

  it("notes read status for P0", () => {
    const hints = buildAnalysisHints("P0", { is_read: true }, [], [], []);
    assert.ok(hints.some(h => h.includes("已读")));
  });

  it("requires attachment reference for P1 with atts", () => {
    const atts = [{ filename: "report.xlsx" }];
    const hints = buildAnalysisHints("P1", { is_read: false }, atts, [], []);
    assert.ok(hints.some(h => h.includes("附件")));
  });

  it("notes thread peers", () => {
    const peers = [{ subject: "Re: test" }];
    const hints = buildAnalysisHints("P0", { is_read: false }, [], [], peers);
    assert.ok(hints.some(h => h.includes("线程")));
  });

  it("returns empty for P2", () => {
    const hints = buildAnalysisHints("P2", { is_read: false }, [], [], []);
    assert.equal(hints.length, 0);
  });
});

describe("categorizeAttachment", () => {
  it("categorizes budget files", () => {
    assert.equal(categorizeAttachment("预算表.xlsx", ""), "budget");
    assert.equal(categorizeAttachment("report.pdf", "费用总计100万元"), "budget");
  });

  it("categorizes procurement files", () => {
    assert.equal(categorizeAttachment("招标文件.docx", ""), "procurement");
  });

  it("categorizes policy files", () => {
    assert.equal(categorizeAttachment("管理办法.pdf", ""), "policy");
  });

  it("categorizes report files", () => {
    assert.equal(categorizeAttachment("周报.xlsx", ""), "report");
  });

  it("categorizes meeting files", () => {
    assert.equal(categorizeAttachment("会议纪要.docx", ""), "meeting");
  });

  it("returns general as default", () => {
    assert.equal(categorizeAttachment("data.csv", "some content"), "general");
  });
});
describe("buildRepliedMap", () => {
  it("Layer 1: matches via In-Reply-To exact message-id", () => {
    const inbound = [{ message_id: "inbound-A", subject: "Re: AI training", from_addr: "trainer@example.test", date: "2026-06-29T10:00:00+08:00" }];
    const sent = [{ message_id: "sent-1", subject: "Re: AI training", in_reply_to: "inbound-A", to_list: ["trainer@example.test"], date: "2026-06-29T11:00:00+08:00" }];
    const map = buildRepliedMap(sent, inbound);
    assert.ok(map.has("inbound-A"), "should mark inbound-A as replied");
    assert.equal(map.get("inbound-A").replied_at, "2026-06-29T11:00:00+08:00");
  });

  it("Layer 2: falls back to normalized subject + recipient∈sender when no In-Reply-To", () => {
    const inbound = [{ message_id: "inbound-B", subject: "AI培训通知", from_addr: "hr@example.test", date: "2026-06-29T09:00:00+08:00" }];
    const sent = [{ message_id: "sent-2", subject: "Re: AI培训通知", in_reply_to: null, to_addr: "hr@example.test", date: "2026-06-29T12:00:00+08:00" }];
    const map = buildRepliedMap(sent, inbound);
    assert.ok(map.has("inbound-B"), "subject+recipient fallback should match");
  });

  it("Layer 2 negative: subject matches but recipient∉sender — no false positive", () => {
    const inbound = [{ message_id: "inbound-C", subject: "AI培训通知", from_addr: "hr@example.test", date: "2026-06-29T09:00:00+08:00" }];
    const sent = [{ message_id: "sent-3", subject: "Re: AI培训通知", in_reply_to: null, to_addr: "someone-else@example.test", date: "2026-06-29T12:00:00+08:00" }];
    const map = buildRepliedMap(sent, inbound);
    assert.equal(map.size, 0, "must NOT match when recipient differs from sender");
  });

  it("returns empty map when nothing relates", () => {
    const inbound = [{ message_id: "inbound-D", subject: "budget review", from_addr: "cfo@example.test", date: "2026-06-29T09:00:00+08:00" }];
    const sent = [{ message_id: "sent-4", subject: "weekend plans", in_reply_to: null, to_addr: "friend@example.test", date: "2026-06-29T12:00:00+08:00" }];
    const map = buildRepliedMap(sent, inbound);
    assert.equal(map.size, 0);
  });
});

describe("buildBriefing CST grouping, surrogate safety and attachment state", () => {
  it("groups UTC midnight emails into their CST date and avoids orphan surrogates", () => {
    const text = "A".repeat(799) + "😀" + "tail";
    const briefing = buildBriefing([
      {
        id: 1,
        message_id: "<m1@example.test>",
        level: "P2",
        subject: "UTC midnight mail",
        date: "2026-08-27T20:00:00.000Z", // 2026-08-28 04:00 CST
        text,
        attachments: [
          { id: 10, filename: "bin.pdf", media_type: "application/pdf", parsed_path: "1/bin.pdf", category: "report" },
          { id: 11, filename: "note.txt", media_type: "text/plain", parsed_path: "1/note.txt", content_summary: "关键摘要" },
        ],
      },
    ], [], "2026-08-28");
    assert.deepEqual(briefing.dates.map((d) => [d.date, d.count]), [["2026-08-28", 1]]);
    const outText = briefing.emails[0].text;
    assert.equal(outText.length, 799);
    assert.equal(outText.includes("\uFFFD"), false);
    const [pdfAtt, txtAtt] = briefing.emails[0].attachments;
    assert.equal(pdfAtt.local_text_available, false);
    assert.equal(pdfAtt.availability, "raw_only");
    assert.equal(txtAtt.local_text_available, true);
    assert.equal(txtAtt.availability, "unread");
    assert.equal(txtAtt.content_summary, "关键摘要");
    assert.equal(briefing.attachments.length, 1);
    assert.deepEqual(briefing.attachments[0].attachments, [{ filename: "note.txt", category: "general", content: "关键摘要" }]);
  });
});
