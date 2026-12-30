import { expect, test } from "vitest";

import { invalidationsForCandidateDecision, reconcileSelection, resolveWorkspaceEntry } from "./state";

test("resolves every legacy workspace entry to the single conclusions surface", () => {
  const legacyViews = ["workspace-review", "workspace-knowledge", "workspace-evidence", "workspace-exports", "workspace-audit", "files"] as const;
  for (const legacy of legacyViews) {
    expect(resolveWorkspaceEntry(legacy)).toEqual({ app_view: "knowledge-workbench", section: "knowledge" });
  }
});

test("resolves legacy standalone settings views to unified SettingsPanel sections", () => {
  expect(resolveWorkspaceEntry("service-status")).toEqual({ app_view: "settings", settings_section: "account" });
  expect(resolveWorkspaceEntry("jobs")).toEqual({ app_view: "settings", settings_section: "account", settings_account_focus: "activity" });
  expect(resolveWorkspaceEntry("priority-rules")).toEqual({ app_view: "settings", settings_section: "rules", settings_rules_tab: "priority" });
  expect(resolveWorkspaceEntry("protected-recipients")).toEqual({ app_view: "settings", settings_section: "rules", settings_rules_tab: "protected" });
  expect(resolveWorkspaceEntry("settings")).toEqual({ app_view: "settings", settings_section: "general" });
});

test("leaves non-workspace entries unchanged and points a direct workbench entry at conclusions", () => {
  expect(resolveWorkspaceEntry("mail")).toEqual({ app_view: "mail" });
  expect(resolveWorkspaceEntry("mail-drafts")).toEqual({ app_view: "mail-drafts" });
  expect(resolveWorkspaceEntry("knowledge-workbench")).toEqual({ app_view: "knowledge-workbench", section: "knowledge" });
});

test("keeps a selected object when it remains in the refreshed collection and adopts its new version", () => {
  expect(reconcileSelection(
    { type: "candidate", id: "kc_abcdefghijklmnopqrstuvwxyz", version: 1 },
    [{ type: "candidate", id: "kc_abcdefghijklmnopqrstuvwxyz", version: 2 }],
  )).toEqual({ type: "candidate", id: "kc_abcdefghijklmnopqrstuvwxyz", version: 2 });
  expect(reconcileSelection(
    { type: "candidate", id: "kc_abcdefghijklmnopqrstuvwxyz", version: 1 },
    [{ type: "candidate", id: "kc_bbbbbbbbbbbbbbbbbbbbbbbbbb", version: 1 }],
  )).toBeNull();
});

test("candidate decisions invalidate only the affected task surfaces", () => {
  expect(invalidationsForCandidateDecision({ entry_id: "kn_abcdefghijklmnopqrstuvwxyz", job_id: null })).toEqual([
    "overview",
    "review",
    "knowledge",
    "audit",
  ]);
  expect(invalidationsForCandidateDecision({ entry_id: null, job_id: "job_abcdefghijklmnopqrstuvwxyz" })).toEqual([
    "overview",
    "review",
    "publishing",
    "audit",
  ]);
});
