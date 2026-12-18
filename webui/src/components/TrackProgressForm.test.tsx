import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeFollowUpDateOffset,
  formatDefaultWaitingOn,
  MAX_TRACK_FIELD_LENGTH,
  stripMailSubjectPrefix,
  TrackProgressForm,
} from "./TrackProgressForm";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe("TrackProgressForm", () => {
  it("strips Re:/Fw:/回复 prefixes and computes business-day follow-up defaults", () => {
    expect(stripMailSubjectPrefix("Re: 回复：Fwd: 确认周五窗口")).toBe("确认周五窗口");
    expect(stripMailSubjectPrefix("Re: ")).toBe("跟进回复进展");
    // 2026-09-04 is Friday -> 2 business days ahead is Tuesday 2026-09-08
    expect(computeFollowUpDateOffset(2, "business", "2026-09-04")).toBe("2026-09-08");
  });

  it("submits normalized waiting situation payload", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TrackProgressForm
          defaultTitle="Re: 提交预算核对"
          defaultWaitingOn="alice@example.com"
          emailIds={[42]}
          threadIds={["th-42"]}
          onSubmit={onSubmit}
          onCancel={vi.fn()}
        />,
      );
    });

    const titleInput = container.querySelector("#track-progress-title") as HTMLInputElement;
    const waitingInput = container.querySelector("#track-progress-waiting-on") as HTMLInputElement;
    expect(titleInput.value).toBe("提交预算核对");
    expect(waitingInput.value).toBe("alice@example.com");

    const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onSubmit).toHaveBeenCalledWith({
      title: "提交预算核对",
      waiting_on: "alice@example.com",
      next_follow_up_at: expect.stringMatching(/T01:00:00\.000Z$/),
      priority: "P1",
      email_ids: [42],
      thread_ids: ["th-42"],
      existingSituation: null,
    });
  });

  it("shows existing situation hint and propagates existingSituation on submit", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TrackProgressForm
          defaultTitle="忽略此标题"
          defaultWaitingOn="other@example.com"
          existingSituation={{
            situation_id: "sit_existing123",
            version: 3,
            title: "已有预算跟踪",
            waiting_on: "财务负责人",
            next_follow_up_at: "2026-09-12T01:00:00.000Z",
          }}
          onSubmit={onSubmit}
          onCancel={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("已存在关联跟踪「已有预算跟踪」");
    const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "已有预算跟踪",
        waiting_on: "财务负责人",
        existingSituation: { situation_id: "sit_existing123", version: 3 },
      }),
    );
  });

  it("summarizes 25 recipients cleanly and clamps waiting_on & title within 255 characters", async () => {
    const manyRecipients = Array.from({ length: 25 }, (_, idx) => `user${idx + 1}@example.com`).join(", ");
    const summarized = formatDefaultWaitingOn(manyRecipients);
    expect(summarized).toBe("user1@example.com, user2@example.com 等 25 人");
    expect(summarized.length).toBeLessThanOrEqual(MAX_TRACK_FIELD_LENGTH);

    const longSubject = `Re: ${"项目联调进展同步".repeat(50)}`;
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TrackProgressForm
          defaultTitle={longSubject}
          defaultWaitingOn={manyRecipients}
          emailIds={[99]}
          threadIds={["th-99"]}
          onSubmit={onSubmit}
          onCancel={vi.fn()}
        />,
      );
    });

    const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const submitted = onSubmit.mock.calls[0][0];
    expect(submitted.waiting_on).toBe(summarized);
    expect(submitted.title.length).toBeLessThanOrEqual(MAX_TRACK_FIELD_LENGTH);
  });
});
