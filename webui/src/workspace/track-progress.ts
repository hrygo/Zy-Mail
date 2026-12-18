import type { TrackProgressPayload } from "../components/TrackProgressForm";
import type { MatchedOpenSituation } from "../types";
import type { WorkspaceApi } from "./api";

export type TrackProgressApiSubset = Pick<
  WorkspaceApi,
  "createSituation" | "updateSituation"
> &
  Partial<
    Pick<
      WorkspaceApi,
      "reviewSituation" | "attachSituationEmail" | "attachSituationThread" | "situationMatch"
    >
  >;

export type UpsertWaitingResult = {
  mode: "created" | "updated";
  situationId: string;
  version: number;
  hasThreadBinding: boolean;
};

type MinimalExistingSituation = {
  situation_id: string;
  version: number;
  reviewed_inbound_id?: number;
  latest_inbound_id?: number;
  email_ids?: number[];
  thread_ids?: string[];
};

function isAlreadyLinkedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  const status = (err as { status?: number }).status;
  return (
    code === "SITUATION_THREAD_ALREADY_LINKED" ||
    code === "SITUATION_EMAIL_ALREADY_LINKED" ||
    (status === 409 && typeof code === "string" && code.endsWith("_ALREADY_LINKED"))
  );
}

export async function upsertWaitingSituation(
  api: TrackProgressApiSubset,
  payload: TrackProgressPayload,
  options: {
    reason: string;
    matchedSituation?: MinimalExistingSituation | MatchedOpenSituation | null;
  },
): Promise<UpsertWaitingResult> {
  const emailIds = Array.from(
    new Set(payload.email_ids.filter((id) => Number.isSafeInteger(id) && id > 0)),
  );
  const threadIds = Array.from(
    new Set(payload.thread_ids.map((t) => t.trim()).filter(Boolean)),
  );

  let matched: MinimalExistingSituation | null = options.matchedSituation ?? null;
  if (!matched && api.situationMatch && (emailIds.length > 0 || threadIds.length > 0)) {
    const res = await api
      .situationMatch({ emailIds, threadIds })
      .catch(() => null);
    if (res?.situation) {
      matched = res.situation;
    }
  }
  const target = matched || payload.existingSituation || null;

  if (target) {
    let version = target.version;
    const knownThreads = new Set(matched?.thread_ids ?? []);
    const knownEmails = new Set(matched?.email_ids ?? []);

    if (api.attachSituationThread) {
      for (const tid of threadIds) {
        if (knownThreads.has(tid)) continue;
        try {
          const res = await api.attachSituationThread(target.situation_id, {
            expected_version: version,
            thread_id: tid,
          });
          version = res?.situation?.version ?? version + 1;
          knownThreads.add(tid);
        } catch (err) {
          if (!isAlreadyLinkedError(err)) throw err;
        }
      }
    }

    if (api.attachSituationEmail) {
      for (const eid of emailIds) {
        if (knownEmails.has(eid)) continue;
        try {
          const res = await api.attachSituationEmail(target.situation_id, {
            expected_version: version,
            email_id: eid,
          });
          version = res?.situation?.version ?? version + 1;
          knownEmails.add(eid);
        } catch (err) {
          if (!isAlreadyLinkedError(err)) throw err;
        }
      }
    }

    const latestInboundId = Number(matched?.latest_inbound_id ?? 0);
    const reviewedInboundId = Number(matched?.reviewed_inbound_id ?? 0);
    if (latestInboundId > reviewedInboundId && api.reviewSituation) {
      const reviewed = await api.reviewSituation(target.situation_id, {
        expected_version: version,
        observed_inbound_id: latestInboundId,
      });
      version = reviewed?.situation?.version ?? version + 1;
    }

    const updated = await api.updateSituation(target.situation_id, {
      expected_version: version,
      status: "waiting",
      waiting_on: payload.waiting_on,
      next_follow_up_at: payload.next_follow_up_at,
      reason: options.reason,
    }) as { situation?: { version?: number } } | undefined;
    const nextVersion = updated?.situation?.version ?? version + 1;
    return {
      mode: "updated",
      situationId: target.situation_id,
      version: nextVersion,
      hasThreadBinding: threadIds.length > 0 || knownThreads.size > 0,
    };
  }

  const created = await api.createSituation({
    title: payload.title,
    status: "waiting",
    priority: payload.priority,
    waiting_on: payload.waiting_on,
    next_follow_up_at: payload.next_follow_up_at,
    email_ids: emailIds,
    thread_ids: threadIds,
    reason: options.reason,
  });

  return {
    mode: "created",
    situationId: created.situation.situation_id,
    version: created.situation?.version ?? 1,
    hasThreadBinding: threadIds.length > 0,
  };
}
