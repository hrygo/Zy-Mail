import { describe, expect, it } from "vitest";
import {
  computeDateMorningIso,
  computeLaterTodayIso,
  computeNextMondayMorningIso,
  computeNextMorningIso,
  formatChineseDateWithWeekday,
  formatFocusDate,
  formatRelativeDeadline,
  formatRelativeMailAge,
  getCstTodayDateStr,
  primaryFocusReason,
} from "./today-presentation";
import type { FocusCard } from "../types";

describe("today-presentation", () => {
  describe("computeNextMorningIso", () => {
    it("computes next morning 09:00 CST (01:00 UTC) when snoozed in the afternoon", () => {
      // 2026-09-11 15:30:00 CST -> 2026-09-11T07:30:00.000Z
      const afternoon = new Date("2026-09-11T07:30:00.000Z");
      const iso = computeNextMorningIso(1, 9, afternoon);
      // Next day morning 09:00 CST -> 2026-09-12T01:00:00.000Z
      expect(iso).toBe("2026-09-12T01:00:00.000Z");
    });

    it("supports multi-day snooze", () => {
      const afternoon = new Date("2026-09-11T07:30:00.000Z");
      const iso = computeNextMorningIso(3, 9, afternoon);
      expect(iso).toBe("2026-09-14T01:00:00.000Z");
    });

    it("handles month rollover correctly", () => {
      // 2026-09-30 22:00:00 CST -> 2026-09-30T14:00:00.000Z
      const monthEnd = new Date("2026-09-30T14:00:00.000Z");
      const iso = computeNextMorningIso(1, 9, monthEnd);
      // 2026-10-01 09:00:00 CST -> 2026-10-01T01:00:00.000Z
      expect(iso).toBe("2026-10-01T01:00:00.000Z");
    });

    it("supports custom morning hour", () => {
      const morning = new Date("2026-09-11T01:00:00.000Z"); // 09:00 CST
      const iso = computeNextMorningIso(1, 10, morning); // 10:00 CST next morning -> 02:00 UTC
      expect(iso).toBe("2026-09-12T02:00:00.000Z");
    });
  });

  describe("primaryFocusReason", () => {
    it("returns highest priority reason according to reason order", () => {
      const card: FocusCard = {
        key: "action:1",
        section: "today",
        title: "Test Task",
        reasons: ["planned", "overdue", "tracking"],
        situation: null,
        actions: [],
        email_ids: [],
        thread_ids: [],
      };
      expect(primaryFocusReason(card)).toBe("overdue");
    });

    it("orders reminder ahead of upcoming ahead of planned", () => {
      const card: FocusCard = {
        key: "action:upcoming-1",
        section: "today",
        title: "Upcoming Task",
        reasons: ["planned", "upcoming"],
        situation: null,
        actions: [],
        email_ids: [],
        thread_ids: [],
      };
      expect(primaryFocusReason(card)).toBe("upcoming");
      expect(primaryFocusReason({ ...card, reasons: ["upcoming", "reminder"] })).toBe("reminder");
    });

    it("falls back to tracking if no reason matches", () => {
      const card: FocusCard = {
        key: "action:2",
        section: "today",
        title: "Empty Task",
        reasons: [],
        situation: null,
        actions: [],
        email_ids: [],
        thread_ids: [],
      };
      expect(primaryFocusReason(card)).toBe("tracking");
    });
  });

  describe("formatFocusDate", () => {
    it("formats CST date and time correctly", () => {
      const formatted = formatFocusDate("2026-09-11T01:00:00.000Z");
      expect(formatted).toContain("9月11日");
      expect(formatted).toContain("09:00");
    });

    it("formats date only when requested", () => {
      const formatted = formatFocusDate("2026-09-11T01:00:00.000Z", true);
      expect(formatted).toBe("9月11日");
    });
  });

  describe("getCstTodayDateStr & relative formatters & snooze helpers", () => {
    it("computes CST today string across midnight boundaries", () => {
      // 2026-09-11T17:30:00Z is 2026-09-12 01:30 CST
      expect(getCstTodayDateStr(new Date("2026-09-11T17:30:00.000Z"))).toBe("2026-09-12");
    });

    it("computes computeLaterTodayIso before 13:00, between 13:00-18:59, and after 19:00 CST", () => {
      // 10:00 CST -> 15:00 CST same day (07:00Z)
      expect(computeLaterTodayIso(new Date("2026-09-11T02:00:00.000Z"))).toBe("2026-09-11T07:00:00.000Z");
      // 15:30 CST -> 17:00 CST same day (09:00Z)
      expect(computeLaterTodayIso(new Date("2026-09-11T07:30:00.000Z"))).toBe("2026-09-11T09:00:00.000Z");
      // 20:00 CST -> next morning 09:00 CST (01:00Z next day)
      expect(computeLaterTodayIso(new Date("2026-09-11T12:00:00.000Z"))).toBe("2026-09-12T01:00:00.000Z");
    });

    it("computes next Monday 09:00 CST correctly from Friday and Monday", () => {
      // 2026-09-11 is Friday -> next Monday is 2026-09-14 09:00 CST (01:00Z)
      expect(computeNextMondayMorningIso(new Date("2026-09-11T04:00:00.000Z"))).toBe("2026-09-14T01:00:00.000Z");
      // 2026-09-14 is Monday -> next Monday is 2026-09-21 09:00 CST (01:00Z)
      expect(computeNextMondayMorningIso(new Date("2026-09-14T04:00:00.000Z"))).toBe("2026-09-21T01:00:00.000Z");
    });

    it("converts YYYY-MM-DD to CST 09:00 ISO with computeDateMorningIso", () => {
      expect(computeDateMorningIso("2026-09-20")).toBe("2026-09-20T01:00:00.000Z");
    });

    it("formats relative deadlines and mail ages accurately", () => {
      const asOf = new Date("2026-09-11T02:00:00.000Z"); // 2026-09-11 CST
      expect(formatRelativeDeadline("2026-09-09", asOf)).toBe("逾期 2 天");
      expect(formatRelativeDeadline("2026-09-11", asOf)).toBe("今日截止");
      expect(formatRelativeDeadline("2026-09-12", asOf)).toBe("明天截止");
      expect(formatRelativeDeadline("2026-09-15", asOf)).toBe("4 天后截止");
      expect(formatRelativeMailAge("2026-09-11T01:00:00.000Z", asOf)).toBe("今日");
      expect(formatRelativeMailAge("2026-09-10T01:00:00.000Z", asOf)).toBe("昨天");
      expect(formatRelativeMailAge("2026-09-08T01:00:00.000Z", asOf)).toBe("3 天前");
    });

    it("formats YYYY-MM-DD as Chinese date with weekday", () => {
      expect(formatChineseDateWithWeekday("2026-12-28")).toBe("2026年12月28日（周一）");
      expect(formatChineseDateWithWeekday("2026-09-13")).toBe("2026年9月13日（周日）");
      expect(formatChineseDateWithWeekday("invalid")).toBe("invalid");
    });
  });
});
