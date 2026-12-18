import { DependencyList, useEffect, useState } from "react";

import { WorkspaceApiError } from "./api";

type WorkspaceLoadState<T> = {
  data: T | null;
  loading: boolean;
  error: WorkspaceApiError | Error | null;
};

export function useWorkspaceData<T>(loader: (signal: AbortSignal) => Promise<T>, dependencies: DependencyList): WorkspaceLoadState<T> {
  const [state, setState] = useState<WorkspaceLoadState<T>>({ data: null, loading: true, error: null });

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ data: current.data, loading: true, error: null }));
    loader(controller.signal)
      .then((data) => setState({ data, loading: false, error: null }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ data: null, loading: false, error: error instanceof Error ? error : new Error("无法加载数据") });
      });
    return () => controller.abort();
    // The caller owns the dependency boundary for its loader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, dependencies);

  return state;
}
