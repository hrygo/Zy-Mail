import { useCallback, useEffect, useRef, useState } from "react";
import type { FocusSection, TodayFocusFeed } from "../types";
import { createWorkspaceApi } from "../workspace/api";

export type FeedState = {
  feed: TodayFocusFeed | null;
  loading: boolean;
  error: string | null;
};

export type TodayActiveTab = "today" | "waiting" | "tracking";

const empty = (): FeedState => ({ feed: null, loading: false, error: null });

const ALL_SECTIONS: readonly FocusSection[] = [
  "today",
  "upcoming",
  "review",
  "waiting",
  "tracking",
];

function sectionsForTab(tab: TodayActiveTab, includePlanning = false): FocusSection[] {
  const base: FocusSection[] =
    tab === "today"
      ? ["today", "review", "upcoming"]
      : tab === "waiting"
        ? ["waiting"]
        : ["tracking"];
  if (includePlanning) {
    for (const s of ["upcoming", "tracking"] as const) {
      if (!base.includes(s)) base.push(s);
    }
  }
  return base;
}

export function useTodayFeeds(
  version: number,
  activeTab: TodayActiveTab,
  includePlanning = false,
) {
  const [states, setStates] = useState<Record<FocusSection, FeedState>>({
    today: empty(),
    upcoming: empty(),
    review: empty(),
    waiting: empty(),
    tracking: empty(),
  });
  const current = useRef(states);
  const generations = useRef<Record<FocusSection, number>>({
    today: 0,
    upcoming: 0,
    review: 0,
    waiting: 0,
    tracking: 0,
  });
  const controllers = useRef<Partial<Record<FocusSection, AbortController>>>({});
  const api = useRef(createWorkspaceApi()).current;

  const load = useCallback(
    async (section: FocusSection, append = false, silent = false) => {
      const prior = current.current[section].feed;
      if (
        append &&
        (!prior ||
          prior.next_offset === null ||
          current.current[section].loading)
      )
        return;
      const generation = ++generations.current[section];
      controllers.current[section]?.abort();
      const controller = new AbortController();
      controllers.current[section] = controller;
      const update = (next: FeedState) => {
        current.current = { ...current.current, [section]: next };
        setStates(current.current);
      };
      const isSilentRefresh = silent && !append && prior !== null;
      if (!isSilentRefresh) {
        update({ feed: prior, loading: true, error: null });
      }
      try {
        const pageSize = append
          ? 20
          : Math.min(50, Math.max(20, prior?.items.length || 0));
        let result = await api.todayFocus(
          {
            section,
            page_size: pageSize,
            offset: append ? prior!.next_offset! : 0,
            ...(append ? { snapshot_version: prior!.snapshot_version } : {}),
          },
          controller.signal,
        );
        if (generation !== generations.current[section]) return;
        if (
          result.schema_version !== 1 ||
          result.section !== section ||
          !Array.isArray(result.items)
        )
          throw new Error("工作列表暂不可用，请重试");
        // Refresh the already-visible window so completing a later item does not
        // collapse pagination and send the user back to the first page.
        while (
          !append &&
          result.items.length < (prior?.items.length || 0) &&
          result.next_offset !== null
        ) {
          const next = await api.todayFocus(
            {
              section,
              page_size: pageSize,
              offset: result.next_offset,
              snapshot_version: result.snapshot_version,
            },
            controller.signal,
          );
          if (generation !== generations.current[section]) return;
          if (!next.items.length) break;
          result = { ...next, items: [...result.items, ...next.items] };
        }
        update({
          feed: append
            ? {
                ...result,
                items: [
                  ...prior!.items,
                  ...result.items.filter(
                    (c) => !prior!.items.some((p) => p.key === c.key),
                  ),
                ],
              }
            : result,
          loading: false,
          error: null,
        });
      } catch (error) {
        if (
          generation !== generations.current[section] ||
          controller.signal.aborted
        )
          return;
        if (isSilentRefresh) {
          if (current.current[section].loading) {
            update({ feed: prior, loading: false, error: current.current[section].error });
          }
          return;
        }
        const message =
          (error as { code?: string })?.code === "TODAY_SNAPSHOT_CHANGED"
            ? "工作列表已有变化，请刷新后继续查看"
            : error instanceof Error
              ? error.message
              : "无法加载工作列表";
        update({ feed: prior, loading: false, error: message });
      }
    },
    [api],
  );

  const refresh = useCallback(async () => {
    const targets = sectionsForTab(activeTab, includePlanning);
    await Promise.all(targets.map((section) => load(section)));
  }, [activeTab, includePlanning, load]);

  const patchMailReadStates = useCallback(
    (changes: Array<{ emailId: number; isRead: boolean }>) => {
      if (changes.length === 0) return;
      const changeById = new Map(changes.map((c) => [c.emailId, c.isRead ? 1 : 0]));
      let anySectionChanged = false;
      const prevStates = current.current;
      const nextStates: Record<FocusSection, FeedState> = { ...prevStates };

      for (const section of ALL_SECTIONS) {
        const feedState = prevStates[section];
        const feed = feedState.feed;
        if (!feed || feed.items.length === 0) continue;

        let sectionChanged = false;
        const nextItems = feed.items.map((card) => {
          const nextMailRead = card.mail ? changeById.get(card.mail.id) : undefined;
          const mailNeedsUpdate = nextMailRead !== undefined && card.mail!.is_read !== nextMailRead;

          let summariesChanged = false;
          const nextSummaries = card.email_summaries?.map((summary) => {
            const nextSummaryRead = changeById.get(summary.id);
            if (nextSummaryRead !== undefined && summary.is_read !== nextSummaryRead) {
              summariesChanged = true;
              return { ...summary, is_read: nextSummaryRead };
            }
            return summary;
          });

          if (!mailNeedsUpdate && !summariesChanged) return card;
          sectionChanged = true;
          return {
            ...card,
            ...(mailNeedsUpdate && card.mail ? { mail: { ...card.mail, is_read: nextMailRead } } : {}),
            ...(summariesChanged && nextSummaries ? { email_summaries: nextSummaries } : {}),
          };
        });

        if (sectionChanged) {
          anySectionChanged = true;
          nextStates[section] = {
            ...feedState,
            feed: { ...feed, items: nextItems },
          };
        }
      }

      if (anySectionChanged) {
        current.current = nextStates;
        setStates(nextStates);
      }
    },
    [],
  );

  const initializedTodayVersionRef = useRef<number | null>(null);
  const initializedWaitingVersionRef = useRef<number | null>(null);
  const initializedTrackingVersionRef = useRef<number | null>(null);

  useEffect(() => {
    const isSilent =
      initializedTodayVersionRef.current !== null &&
      initializedTodayVersionRef.current !== version;
    initializedTodayVersionRef.current = version;
    void load("today", false, isSilent);
    void load("review", false, isSilent);
    void load("upcoming", false, isSilent);
  }, [load, version]);

  useEffect(() => {
    if (activeTab !== "waiting") return;
    const isSilent =
      initializedWaitingVersionRef.current !== null &&
      initializedWaitingVersionRef.current !== version;
    initializedWaitingVersionRef.current = version;
    void load("waiting", false, isSilent);
  }, [activeTab, load, version]);

  useEffect(() => {
    if (activeTab !== "tracking" && !includePlanning) return;
    const isSilent =
      initializedTrackingVersionRef.current !== null &&
      initializedTrackingVersionRef.current !== version;
    initializedTrackingVersionRef.current = version;
    void load("tracking", false, isSilent);
  }, [activeTab, includePlanning, load, version]);

  useEffect(
    () => () => {
      for (const section of ALL_SECTIONS) {
        ++generations.current[section];
        controllers.current[section]?.abort();
      }
    },
    [],
  );

  return { states, load, refresh, patchMailReadStates };
}
