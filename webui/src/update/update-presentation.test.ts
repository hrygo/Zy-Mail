import { describe, expect, it } from "vitest";
import {
  deriveUpdatePresentation,
  updateBadgeKind,
  updateBadgeProgressPercent,
  updateBadgeStatusLabel,
  type UpdatePresentationInput,
  type UpdatePresentationKind,
  type UpdateStatusLike,
} from "./update-presentation";

const candidateId = "a".repeat(64);

const baseStatus: UpdateStatusLike = {
  status: "available",
  current_version: "1.20.1",
  candidate: { candidate_id: candidateId, version: "1.21.0" },
  previous_candidate: null,
  last_success_at: "2026-11-21T00:00:00.000Z",
  error: null,
  apply: null,
};

const runningApply: NonNullable<UpdateStatusLike["apply"]> = {
  candidate_id: candidateId,
  target_version: "1.21.0",
  state: "running",
  phase: "preparing",
  message: "正在下载",
  resume_available: false,
  error_code: null,
  job_id: "up_1",
};

const knownHandoffs = new Set(["HANDOFF_AUTOMATION_TO_AGENT"]);

const derive = (input: Partial<UpdatePresentationInput> = {}) =>
  deriveUpdatePresentation({ status: baseStatus, knownHandoffCodes: knownHandoffs, ...input });

const kindOf = (input: Partial<UpdatePresentationInput> = {}): UpdatePresentationKind => derive(input).kind;

describe("update presentation", () => {
  it("reaches every state in the design taxonomy", () => {
    const seen = new Set<UpdatePresentationKind>([
      kindOf({ status: null }),
      kindOf({ status: { ...baseStatus, status: "not_configured" } }),
      kindOf({ status: { ...baseStatus, error: { code: "UPDATE_CHECK_NOT_RUN" } } }),
      kindOf({ checking: true, status: { ...baseStatus, status: "up_to_date", candidate: null } }),
      kindOf({ status: { ...baseStatus, status: "up_to_date", candidate: null } }),
      kindOf(),
      kindOf({ status: { ...baseStatus, apply: { ...runningApply } } }),
      kindOf({ status: { ...baseStatus, apply: { ...runningApply, phase: "installing" } } }),
      kindOf({ status: { ...baseStatus, apply: { ...runningApply, phase: "verifying" } } }),
      kindOf({ status: { ...baseStatus, apply: { ...runningApply } }, reconnectDelayed: true }),
      kindOf({ status: { ...baseStatus, apply: {
        ...runningApply, state: "needs_user_action", phase: "handoff", resume_available: true,
        next_actions: [{ code: "HANDOFF_AUTOMATION_TO_AGENT" }],
      } } }),
      kindOf({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "failed", resume_available: true } } }),
      kindOf({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "failed", resume_available: false } } }),
      kindOf({ needsFreshCheck: true }),
      kindOf({ status: { ...baseStatus, apply: {
        ...runningApply, state: "ready", phase: "ready",
        migration_handoff: { status: "pending" },
      } } }),
      kindOf({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "recovery_required", resume_available: false } } }),
      kindOf({ verifiedVersion: "1.21.0" }),
      kindOf({ status: { ...baseStatus, status: "check_failed", candidate: null, error: { code: "UPDATE_REGISTRY_NETWORK" } } }),
    ]);
    expect(seen.size).toBe(18);
  });

  it("never describes a running job or a pending migration as ready to refresh", () => {
    const running = derive({ status: { ...baseStatus, apply: { ...runningApply } }, verifiedVersion: "1.21.0" });
    expect(running.kind).toBe("preparing");
    expect(running.primary?.label).toBe("在后台继续");

    const migration = derive({
      verifiedVersion: "1.21.0",
      status: { ...baseStatus, apply: { ...runningApply, state: "needs_user_action", phase: "migration_handoff", migration_handoff: { status: "pending" } } },
    });
    expect(migration.kind).toBe("migration_pending");
    expect(migration.primary?.label).toBe("复制迁移交接");
    expect(migration.secondary.map((action) => action.label)).toContain("稍后处理");
  });

  it("keeps recovery and unknown handoffs on the support path", () => {
    const recovery = derive({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "recovery_required", resume_available: true } } });
    expect(recovery.kind).toBe("needs_support");
    expect(recovery.tone).toBe("danger");

    const unknownHandoff = derive({ knownHandoffCodes: new Set(), status: { ...baseStatus, apply: {
      ...runningApply, state: "needs_user_action", phase: "handoff", resume_available: true,
      next_actions: [{ code: "SOMETHING_NEW" }],
    } } });
    expect(unknownHandoff.kind).toBe("needs_support");
  });

  it("keeps an actionable candidate visible while a re-check runs", () => {
    expect(kindOf({ checking: true })).toBe("available");
    expect(kindOf({ checking: true, status: { ...baseStatus, status: "up_to_date", candidate: null } })).toBe("checking");
  });

  it("requires a fresh check before offering a stale candidate", () => {
    const stale = derive({ needsFreshCheck: true });
    expect(stale.kind).toBe("fresh_check_required");
    expect(stale.primary?.label).toBe("重新检查");

    const changedTarget = derive({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "failed", error_code: "UPDATE_TARGET_CHANGED" } } });
    expect(changedTarget.kind).toBe("fresh_check_required");
  });

  it("separates a resumable failure from an unrecoverable one", () => {
    const resumable = derive({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "failed", resume_available: true } } });
    expect(resumable.kind).toBe("failed_resumable");
    expect(resumable.primary?.label).toBe("继续更新");
    expect(resumable.primary?.enabled).toBe(true);

    const notResumable = derive({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "failed", resume_available: false } } });
    expect(notResumable.kind).toBe("failed_not_resumable");
    expect(notResumable.primary?.label).toBe("重新检查更新");
  });

  it("reports the current file only when the server confirms its total", () => {
    const withTotal = derive({ status: { ...baseStatus, apply: { ...runningApply, download: { received_bytes: 400, total_bytes: 1000 } } } });
    expect(withTotal.fileProgress).toEqual({ receivedBytes: 400, totalBytes: 1000 });

    const withoutTotal = derive({ status: { ...baseStatus, apply: { ...runningApply, download: { received_bytes: 400, total_bytes: 0 } } } });
    expect(withoutTotal.fileProgress).toBeUndefined();
  });

  it("protects unsaved work only where starting the action could disturb it", () => {
    expect(derive({ composing: true }).requiresWorkGuard).toBe(false);
    expect(derive().requiresWorkGuard).toBe(true);
    expect(derive({ status: { ...baseStatus, status: "up_to_date", candidate: null } }).requiresWorkGuard).toBe(false);
  });

  it("does not claim success without a verified service version", () => {
    const applied = derive({ status: { ...baseStatus, apply: { ...runningApply, state: "ready", phase: "ready" } } });
    expect(applied.kind).not.toBe("ready_to_refresh");

    const verified = derive({ verifiedVersion: "1.21.0" });
    expect(verified.kind).toBe("ready_to_refresh");
    expect(verified.tone).toBe("success");
  });

  it("keeps the header and the detail on one derivation", () => {
    const cases: Array<[Partial<UpdatePresentationInput>, UpdatePresentationKind]> = [
      [{ status: { ...baseStatus, apply: { ...runningApply } } }, "preparing"],
      [{ verifiedVersion: "1.21.0" }, "ready_to_refresh"],
      [{}, "available"],
    ];
    for (const [input, expected] of cases) {
      expect(kindOf(input)).toBe(expected);
    }
  });

  it("derives integrated header badge kinds, concise labels, and download percentages from one presentation", () => {
    const checking = derive({ checking: true, status: { ...baseStatus, status: "up_to_date", candidate: null } });
    expect(updateBadgeKind(checking)).toBe("checking");
    expect(updateBadgeStatusLabel(checking)).toBe("检查中");
    expect(updateBadgeProgressPercent(checking)).toBeUndefined();

    const available = derive();
    expect(updateBadgeKind(available)).toBe("available");
    expect(updateBadgeStatusLabel(available)).toBe("有新版");

    const preparing = derive({ status: { ...baseStatus, apply: { ...runningApply, download: { received_bytes: 400, total_bytes: 1000 } } } });
    expect(updateBadgeKind(preparing)).toBe("running");
    expect(updateBadgeProgressPercent(preparing)).toBe(40);
    expect(updateBadgeStatusLabel(preparing)).toBe("下载 40%");

    const preparingUnknownSize = derive({ status: { ...baseStatus, apply: { ...runningApply, download: { received_bytes: 400, total_bytes: 0 } } } });
    expect(updateBadgeProgressPercent(preparingUnknownSize)).toBeUndefined();
    expect(updateBadgeStatusLabel(preparingUnknownSize)).toBe("下载中");

    expect(updateBadgeStatusLabel(derive({ status: { ...baseStatus, apply: { ...runningApply, phase: "installing" } } }))).toBe("安装中");
    expect(updateBadgeStatusLabel(derive({ status: { ...baseStatus, apply: { ...runningApply, phase: "verifying" } } }))).toBe("核验中");
    expect(updateBadgeStatusLabel(derive({ status: { ...baseStatus, apply: { ...runningApply } }, reconnectDelayed: true }))).toBe("重连中");

    const reconnectingEarly = derive({
      status: { ...baseStatus, apply: { ...runningApply, download: { received_bytes: 400, total_bytes: 1000 } } },
      reconnecting: true,
    });
    expect(reconnectingEarly.reconnecting).toBe(true);
    expect(reconnectingEarly.fileProgress).toBeUndefined();
    expect(updateBadgeProgressPercent(reconnectingEarly)).toBeUndefined();
    expect(updateBadgeStatusLabel(reconnectingEarly)).toBe("重连中");

    const ready = derive({ verifiedVersion: "1.21.0" });
    expect(updateBadgeKind(ready)).toBe("ready");
    expect(updateBadgeStatusLabel(ready)).toBe("待刷新");

    const migration = derive({ status: { ...baseStatus, apply: { ...runningApply, state: "ready", phase: "ready", migration_handoff: { status: "pending" } } } });
    expect(updateBadgeKind(migration)).toBe("migration");
    expect(updateBadgeStatusLabel(migration)).toBe("待迁移");

    const resumable = derive({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "failed", resume_available: true } } });
    expect(updateBadgeKind(resumable)).toBe("resumable");
    expect(updateBadgeStatusLabel(resumable)).toBe("待继续");

    const needsSupport = derive({ status: { ...baseStatus, apply: { ...runningApply, state: "failed", phase: "recovery_required", resume_available: false } } });
    expect(updateBadgeKind(needsSupport)).toBe("needs_support");
    expect(updateBadgeStatusLabel(needsSupport)).toBe("需协助");

    const checkFailed = derive({ status: { ...baseStatus, status: "check_failed", candidate: null, error: { code: "UPDATE_REGISTRY_NETWORK" } } });
    expect(updateBadgeKind(checkFailed)).toBe("unavailable");
    expect(updateBadgeStatusLabel(checkFailed)).toBe("待检查");

    const upToDate = derive({ status: { ...baseStatus, status: "up_to_date", candidate: null } });
    expect(updateBadgeKind(upToDate)).toBeNull();
    expect(updateBadgeStatusLabel(upToDate)).toBeNull();
  });
});
