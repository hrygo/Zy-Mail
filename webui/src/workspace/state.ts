import { CandidateDecisionResult, WorkspaceEntry, WorkspaceSection, WorkspaceSelection } from "./types";

export type PrimaryAppView = "today" | "mail" | "compose" | "search" | "mail-drafts" | "actions" | "knowledge-workbench" | "settings";
export type LegacyWorkspaceView = "files" | "workspace-review" | "workspace-knowledge" | "workspace-evidence" | "workspace-exports" | "workspace-audit";
export type LegacySettingsView = "jobs" | "priority-rules" | "protected-recipients" | "service-status";
export type InitialAppView = PrimaryAppView | LegacyWorkspaceView | LegacySettingsView;

export type SettingsRouteSection = "general" | "notifications" | "account" | "rules" | "integration" | "shortcuts";
export type SettingsRouteEntry = {
  app_view: "settings";
  settings_section: SettingsRouteSection;
  settings_rules_tab?: "priority" | "protected";
  settings_account_focus?: "activity";
};

export type ResolvedAppEntry =
  | WorkspaceEntry
  | SettingsRouteEntry
  | { app_view: Exclude<PrimaryAppView, "knowledge-workbench" | "settings"> };

const CONCLUSIONS_SECTION: WorkspaceEntry = { app_view: "knowledge-workbench", section: "knowledge" };

const LEGACY_ENTRIES: Record<LegacyWorkspaceView, WorkspaceEntry> = {
  "workspace-review": CONCLUSIONS_SECTION,
  "workspace-knowledge": CONCLUSIONS_SECTION,
  "workspace-evidence": CONCLUSIONS_SECTION,
  "workspace-exports": CONCLUSIONS_SECTION,
  "workspace-audit": CONCLUSIONS_SECTION,
  files: CONCLUSIONS_SECTION,
};

const LEGACY_SETTINGS_ENTRIES: Record<LegacySettingsView, SettingsRouteEntry> = {
  "service-status": { app_view: "settings", settings_section: "account" },
  jobs: { app_view: "settings", settings_section: "account", settings_account_focus: "activity" },
  "priority-rules": { app_view: "settings", settings_section: "rules", settings_rules_tab: "priority" },
  "protected-recipients": { app_view: "settings", settings_section: "rules", settings_rules_tab: "protected" },
};

export function resolveWorkspaceEntry(view: InitialAppView): ResolvedAppEntry {
  if (view === "knowledge-workbench") return { ...CONCLUSIONS_SECTION };
  if (view === "settings") return { app_view: "settings", settings_section: "general" };
  if (Object.hasOwn(LEGACY_ENTRIES, view)) return { ...LEGACY_ENTRIES[view as LegacyWorkspaceView] };
  if (Object.hasOwn(LEGACY_SETTINGS_ENTRIES, view)) return { ...LEGACY_SETTINGS_ENTRIES[view as LegacySettingsView] };
  return { app_view: view as Exclude<PrimaryAppView, "knowledge-workbench" | "settings"> };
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
