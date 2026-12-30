import { CandidateDecisionResult, WorkspaceEntry, WorkspaceSection, WorkspaceSelection } from "./types";

export type PrimaryAppView = "today" | "mail" | "compose" | "search" | "mail-drafts" | "actions" | "jobs" | "priority-rules" | "protected-recipients" | "service-status" | "knowledge-workbench" | "settings";
export type LegacyWorkspaceView = "files" | "workspace-review" | "workspace-knowledge" | "workspace-evidence" | "workspace-exports" | "workspace-audit";
export type InitialAppView = PrimaryAppView | LegacyWorkspaceView;

export type ResolvedAppEntry = WorkspaceEntry | { app_view: Exclude<PrimaryAppView, "knowledge-workbench"> };

const CONCLUSIONS_SECTION: WorkspaceEntry = { app_view: "knowledge-workbench", section: "knowledge" };

const LEGACY_ENTRIES: Record<LegacyWorkspaceView, WorkspaceEntry> = {
  "workspace-review": CONCLUSIONS_SECTION,
  "workspace-knowledge": CONCLUSIONS_SECTION,
  "workspace-evidence": CONCLUSIONS_SECTION,
  "workspace-exports": CONCLUSIONS_SECTION,
  "workspace-audit": CONCLUSIONS_SECTION,
  files: CONCLUSIONS_SECTION,
};

export function resolveWorkspaceEntry(view: InitialAppView): ResolvedAppEntry {
  if (view === "knowledge-workbench") return { ...CONCLUSIONS_SECTION };
  if (Object.hasOwn(LEGACY_ENTRIES, view)) return { ...LEGACY_ENTRIES[view as LegacyWorkspaceView] };
  return { app_view: view as Exclude<PrimaryAppView, "knowledge-workbench"> };
}

export function reconcileSelection(selection: WorkspaceSelection | null, items: WorkspaceSelection[]): WorkspaceSelection | null {
  if (!selection) return null;
  const current = items.find((item) => item.type === selection.type && item.id === selection.id);
  return current ? { ...selection, ...current } : null;
}

export function invalidationsForCandidateDecision(result: Pick<CandidateDecisionResult, "entry_id" | "job_id">): WorkspaceSection[] {
  const sections: WorkspaceSection[] = ["overview", "review"];
  if (result.entry_id) sections.push("knowledge");
  if (result.job_id) sections.push("publishing");
  sections.push("audit");
  return sections;
}
