import { describe, expect, test, vi } from "vitest";
import { upsertWaitingSituation, type TrackProgressApiSubset } from "./track-progress";

function makeBasePayload(overrides: Record<string, unknown> = {}) {
  return {
    title: "测试环境联调窗口",
    waiting_on: "partner@example.com",
    next_follow_up_at: "2026-09-10T09:00:00+08:00",
    priority: "P1" as const,
    email_ids: [10],
    thread_ids: ["th-10"],
    existingSituation: null,
    ...overrides,
  };
}

describe("upsertWaitingSituation", () => {
  test("creates a new waiting situation when no open match exists", async () => {
    const api: TrackProgressApiSubset = {
      situationMatch: vi.fn().mockResolvedValue({ situation: null }),
      createSituation: vi.fn().mockResolvedValue({
        situation: { situation_id: "sit_new_1", version: 1 },
        links: { email_ids: [10], thread_ids: ["th-10"] },
        history: [],
        request_id: "req_1",
        version: 1,
      }),
      updateSituation: vi.fn(),
    };

    const result = await upsertWaitingSituation(api, makeBasePayload(), {
      reason: "Tracked from test",
    });

    expect(api.situationMatch).toHaveBeenCalledWith({
      emailIds: [10],
      threadIds: ["th-10"],
    });
    expect(api.createSituation).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "测试环境联调窗口",
        status: "waiting",
        waiting_on: "partner@example.com",
        email_ids: [10],
        thread_ids: ["th-10"],
      }),
    );
    expect(api.updateSituation).not.toHaveBeenCalled();
    expect(result).toEqual({
      mode: "created",
      situationId: "sit_new_1",
      version: 1,
      hasThreadBinding: true,
    });
  });

  test("reuses open match, attaches missing links, advances reviewed_inbound_id, and updates to waiting", async () => {
    const callOrder: string[] = [];
    const api: TrackProgressApiSubset = {
      situationMatch: vi.fn().mockResolvedValue({
        situation: {
          situation_id: "sit_open_1",
          version: 3,
          title: "测试环境联调窗口",
          status: "active",
          waiting_on: "partner@example.com",
          next_follow_up_at: null,
          reviewed_inbound_id: 5,
          latest_inbound_id: 9,
          email_ids: [5],
          thread_ids: ["th-10"],
        },
      }),
      createSituation: vi.fn(),
      attachSituationThread: vi.fn(async () => {
        callOrder.push("attachThread");
        return { situation: { version: 4 }, version: 4 } as never;
      }),
      attachSituationEmail: vi.fn(async () => {
        callOrder.push("attachEmail");
        return { situation: { version: 4 }, version: 4 } as never;
      }),
      reviewSituation: vi.fn(async () => {
        callOrder.push("review");
        return { situation: { version: 5 }, version: 5 } as never;
      }),
      updateSituation: vi.fn(async () => {
        callOrder.push("update");
        return { situation: { version: 6 }, version: 6 } as never;
      }),
    };

    const result = await upsertWaitingSituation(
      api,
      makeBasePayload({ email_ids: [10], thread_ids: ["th-10"] }),
      { reason: "Multi-turn update" },
    );

    expect(api.createSituation).not.toHaveBeenCalled();
    expect(api.attachSituationThread).not.toHaveBeenCalled();
    expect(api.attachSituationEmail).toHaveBeenCalledWith("sit_open_1", {
      expected_version: 3,
      email_id: 10,
    });
    expect(api.reviewSituation).toHaveBeenCalledWith("sit_open_1", {
      expected_version: 4,
      observed_inbound_id: 9,
    });
    expect(api.updateSituation).toHaveBeenCalledWith("sit_open_1", {
      expected_version: 5,
      status: "waiting",
      waiting_on: "partner@example.com",
      next_follow_up_at: "2026-09-10T09:00:00+08:00",
      reason: "Multi-turn update",
    });
    expect(callOrder).toEqual(["attachEmail", "review", "update"]);
    expect(result).toEqual({
      mode: "updated",
      situationId: "sit_open_1",
      version: 6,
      hasThreadBinding: true,
    });
  });

  test("ignores 409 already-linked errors and proceeds to update", async () => {
    const api: TrackProgressApiSubset = {
      createSituation: vi.fn(),
      attachSituationThread: vi.fn().mockRejectedValue({
        status: 409,
        code: "SITUATION_THREAD_ALREADY_LINKED",
      }),
      updateSituation: vi.fn().mockResolvedValue({
        situation: { situation_id: "sit_2", version: 3 },
        version: 3,
      } as never),
    };

    const result = await upsertWaitingSituation(
      api,
      makeBasePayload({ email_ids: [], thread_ids: ["th-existing"] }),
      {
        reason: "Retry attach",
        matchedSituation: {
          situation_id: "sit_2",
          version: 2,
          reviewed_inbound_id: 4,
          latest_inbound_id: 4,
          email_ids: [],
          thread_ids: [],
        },
      },
    );

    expect(api.updateSituation).toHaveBeenCalledWith("sit_2", expect.objectContaining({
      expected_version: 2,
      status: "waiting",
    }));
    expect(result.mode).toBe("updated");
    expect(result.version).toBe(3);
  });
});
